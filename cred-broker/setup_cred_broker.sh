#!/usr/bin/env bash
#
# Deploy the household credential broker: one rootless Podman container that
# holds the Anthropic, Tavily and Google service-account credentials and exposes
#   - /mcp        a narrow Google Calendar + web search MCP server, and
#   - /anthropic  an allowlisted Anthropic Messages API pass-through
# on <tailscale-ip>:8787, so the OpenClaw droplet never stores those secrets.
#
# Usage:
#   sudo ./cred-broker/setup_cred_broker.sh setup --timezone <tz>
#       --calendar <label>:<read|write>:<id> ...
#                                       [--google-key <path>]
#   sudo ./cred-broker/setup_cred_broker.sh update
#   sudo ./cred-broker/setup_cred_broker.sh rotate <anthropic|tavily|google|client-tokens>
#       [--google-key <path>]
#   sudo ./cred-broker/setup_cred_broker.sh acl
#   sudo ./cred-broker/setup_cred_broker.sh --help
#
# Prerequisites:
#   - bootstrap_server.sh --tailscale has run and the droplet is on the tailnet.
#   - A 'broker' rootless-Podman account exists:
#       sudo ./server/setup_rootless_podman.sh broker
#   - An Anthropic API key (ideally in a Console workspace with a spend limit),
#     a Tavily API key and a Google service-account JSON key. See README.md.
#
# What `setup` does:
#   1. Writes /etc/broker/broker.json (calendars, time zone, model allowlist).
#   2. Stores missing secrets as rootless Podman secrets (hidden prompts; the
#      service-account key file is imported, then shredded).
#   3. Generates the two client tokens OpenClaw uses (reveal file under /root).
#   4. Builds the broker image from cred-broker/service (base image pinned by digest).
#   5. Writes a Quadlet unit, opens 8787/tcp on tailscale0 only, starts it and
#      health-checks it.

set -Eeuo pipefail
IFS=$'\n\t'

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
. "$SCRIPT_DIR/../lib/common.sh"

trap 'error "Failed at line $LINENO (command: $BASH_COMMAND)"' ERR

# ── Constants ─────────────────────────────────────────────────────────────────

CRED_BROKER_USER="broker"
CRED_BROKER_PORT=8787
CRED_BROKER_CONF_DIR="/etc/broker"
CRED_BROKER_CONF="$CRED_BROKER_CONF_DIR/broker.json"
# Not secret; kept so the "share your calendars with ..." hint can be repeated.
SA_EMAIL_FILE="$CRED_BROKER_CONF_DIR/service-account-email"
CRED_BROKER_SERVICE_SRC="$SCRIPT_DIR/service"
CRED_BROKER_IMAGE_REPO="localhost/cred-broker"
TOKEN_REVEAL_FILE="/root/broker-client-tokens.txt"

# Secret names. Keep in sync with SECRET_FILES in service/src/config.ts.
SECRET_ANTHROPIC="anthropic_api_key"
SECRET_TAVILY="tavily_api_key"
SECRET_GOOGLE="google_service_account"
SECRET_ANTHROPIC_CLIENT="anthropic_client_token"
SECRET_MCP_CLIENT="mcp_client_token"
ALL_SECRETS=(
    "$SECRET_ANTHROPIC" "$SECRET_TAVILY" "$SECRET_GOOGLE"
    "$SECRET_ANTHROPIC_CLIENT" "$SECRET_MCP_CLIENT"
)

# The node image's unprivileged user. UserNS=keep-id maps the host 'broker'
# user onto it, so files owned by broker (and group broker) are readable.
CONTAINER_UID=1000

HEALTH_RETRIES=12
HEALTH_INTERVAL=5

# Set by load_cred_broker_paths().
CRED_BROKER_HOME=""
QUADLET_DIR=""
QUADLET_FILE=""
BUILD_DIR=""

# ── Helpers ───────────────────────────────────────────────────────────────────

usage() {
    cat <<'EOF'
Household credential broker (rootless Podman + Tailscale).

Usage:
  sudo ./cred-broker/setup_cred_broker.sh setup --timezone <tz> \
        --calendar <label>:<read|write>:<calendar-id> [--calendar ...] \
        [--google-key <path>]
  sudo ./cred-broker/setup_cred_broker.sh update
  sudo ./cred-broker/setup_cred_broker.sh rotate <anthropic|tavily|google|client-tokens> \
        [--google-key <path>]
  sudo ./cred-broker/setup_cred_broker.sh acl
  sudo ./cred-broker/setup_cred_broker.sh --help

Subcommands:
  setup     Install or re-apply the broker. Safe to re-run: existing secrets
            and client tokens are kept; --timezone/--calendar rewrite
            /etc/broker/broker.json only when given.
  update    Rebuild the image from this checkout (git pull first), restart,
            health-check, and roll back to the previous image on failure.
            Also re-binds the port if this machine's Tailscale IP changed.
  rotate    Replace one credential and restart. 'client-tokens' generates new
            OpenClaw client tokens; re-run setup_openclaw.sh afterwards.
  acl       Print the Tailscale ACL snippet that limits who can reach the broker.

Options:
  --timezone <tz>       IANA time zone for calendar times, e.g. America/Los_Angeles.
  --calendar <spec>     <label>:<read|write>:<google-calendar-id>. Repeatable.
                        Labels are what the agent sees (lowercase, e.g. family).
                        Example: --calendar family:write:abc123@group.calendar.google.com
                                 --calendar alex:read:alex@gmail.com
  --google-key <path>   Service-account JSON key to import. The file is
                        shredded after import.
  -h, --help            Show this help.

Examples:
  sudo ./cred-broker/setup_cred_broker.sh setup --timezone America/Los_Angeles \
      --calendar family:write:abc123@group.calendar.google.com \
      --calendar alex:read:alex@gmail.com --calendar sam:read:sam@gmail.com \
      --google-key ~/openclaw-broker-sa.json
  sudo ./cred-broker/setup_cred_broker.sh rotate anthropic
EOF
}

load_cred_broker_paths() {
    CRED_BROKER_HOME=$(getent passwd "$CRED_BROKER_USER" | cut -d: -f6)
    QUADLET_DIR="$CRED_BROKER_HOME/.config/containers/systemd"
    QUADLET_FILE="$QUADLET_DIR/broker.container"
    BUILD_DIR="$CRED_BROKER_HOME/.cache/cred-broker-build"
}

preflight() {
    require_root
    require_ubuntu "24.04"
    require_rootless_podman_user "$CRED_BROKER_USER"
    load_cred_broker_paths

    if ! command -v jq &>/dev/null; then
        info "Installing jq..."
        apt-get update
        DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends jq
    fi

    command -v tailscale &>/dev/null || error "Tailscale is not installed."
    local state
    state=$(tailscale status --json 2>/dev/null | jq -r '.BackendState // ""' || true)
    [[ "$state" == "Running" ]] \
        || error "Tailscale is not running (state: ${state:-unknown}). Run finalize_tailscale.sh."
}

tailscale_ip() {
    local ip
    ip=$(tailscale ip -4 2>/dev/null | head -n1 || true)
    [[ -n "$ip" ]] || error "Could not determine this machine's Tailscale IPv4 address."
    printf '%s' "$ip"
}

secret_exists() {
    run_as_user "$CRED_BROKER_USER" podman secret inspect "$1" </dev/null &>/dev/null
}

# Store stdin as Podman secret <name>, replacing any existing one.
# stdin must be a pipe; Podman rejects a redirected regular file.
secret_store() {
    local name="$1"
    # The value travels over stdin, never argv. Podman 4.9 (Ubuntu 24.04) has a
    # bug: --replace on a secret that doesn't exist yet fails with "deleting
    # secret : : no secret data with ID". So only pass it when replacing.
    local args=(podman secret create)
    if secret_exists "$name"; then
        args+=(--replace)
    fi
    run_as_user "$CRED_BROKER_USER" "${args[@]}" "$name" - >/dev/null
}

# Prompt (hidden) for a secret and store it.
# Usage: prompt_secret <secret-name> <prompt> <expected-prefix>
prompt_secret() {
    local name="$1" prompt="$2" prefix="$3" value=""
    have_tty || error "No TTY available to prompt for $name."
    read -rsp "$prompt: " value </dev/tty || true
    echo >/dev/tty
    [[ -n "$value" ]] || error "No value entered for $name."
    if [[ -n "$prefix" && "$value" != "$prefix"* ]]; then
        error "That doesn't look right for $name (expected it to start with '$prefix')."
    fi
    printf '%s' "$value" | secret_store "$name"
    success "Stored secret $name"
}

# Validate, store and shred a Google service-account key file.
import_google_key() {
    local path="$1"
    [[ -f "$path" ]] || error "Service-account key not found: $path"
    jq -e '.type == "service_account" and (.client_email | type == "string")
        and (.private_key | type == "string")' "$path" >/dev/null 2>&1 \
        || error "$path is not a Google service-account JSON key."

    local email
    email=$(jq -r '.client_email' "$path")
    # Pipe, don't redirect: `podman secret create -` rejects stdin that isn't a
    # pipe ("if `-` is used, data must be passed into stdin").
    # shellcheck disable=SC2002
    cat "$path" | secret_store "$SECRET_GOOGLE"
    shred -u "$path"
    install -d -m 750 -o root -g "$CRED_BROKER_USER" "$CRED_BROKER_CONF_DIR"
    printf '%s\n' "$email" >"$SA_EMAIL_FILE"
    chmod 644 "$SA_EMAIL_FILE"
    success "Stored secret $SECRET_GOOGLE ($email); shredded $path"
    warn "Also delete the downloaded key on your laptop (e.g. ~/Downloads/*.json)."
    echo ""
    info "Share each calendar with this service account (Google Calendar →"
    info "Settings → <calendar> → Share with specific people):"
    info "    $email"
    info "  write calendars: 'Make changes to events'"
    info "  read calendars:  'See all event details'"
}

random_token() {
    # 32 random bytes, URL-safe base64 without padding (43 chars).
    openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n'
}

generate_client_tokens() {
    local anthropic_token mcp_token
    anthropic_token=$(random_token)
    mcp_token=$(random_token)
    printf '%s' "$anthropic_token" | secret_store "$SECRET_ANTHROPIC_CLIENT"
    printf '%s' "$mcp_token" | secret_store "$SECRET_MCP_CLIENT"

    local ts_ip
    ts_ip=$(tailscale_ip)
    (
        umask 077
        cat >"$TOKEN_REVEAL_FILE" <<EOF
Broker client tokens — generated $(date)
Paste these into setup_openclaw.sh's hidden prompts, then delete this file:
  sudo rm $TOKEN_REVEAL_FILE

Broker URL:              http://$ts_ip:$CRED_BROKER_PORT
Anthropic client token:  $anthropic_token
MCP client token:        $mcp_token
EOF
    )
    success "Client tokens generated; reveal file: $TOKEN_REVEAL_FILE (root-only)"
}

# ── Step 1: Config ────────────────────────────────────────────────────────────

# Usage: write_config <timezone> <calendar-spec>...
write_config() {
    local tz="$1"
    shift
    [[ -e "/usr/share/zoneinfo/$tz" ]] || error "Unknown time zone: $tz"

    local calendars="[]" spec label access id
    for spec in "$@"; do
        label="${spec%%:*}"
        spec="${spec#*:}"
        access="${spec%%:*}"
        id="${spec#*:}"
        [[ "$label" =~ ^[a-z][a-z0-9-]{0,31}$ ]] \
            || error "Invalid calendar label '$label' (lowercase letters, digits, dashes)."
        [[ "$access" == read || "$access" == write ]] \
            || error "Invalid access '$access' for calendar '$label' (read or write)."
        [[ -n "$id" && "$id" != "$access" ]] || error "Missing calendar ID for '$label'."
        calendars=$(jq -c --arg l "$label" --arg a "$access" --arg i "$id" \
            '. + [{label: $l, access: $a, id: $i}]' <<<"$calendars")
    done

    install -d -m 750 -o root -g "$CRED_BROKER_USER" "$CRED_BROKER_CONF_DIR"
    local tmp
    tmp=$(mktemp)
    jq -n --arg tz "$tz" --argjson cals "$calendars" --argjson port "$CRED_BROKER_PORT" '{
        port: $port,
        timezone: $tz,
        calendars: $cals,
        anthropic: { allowedModels: ["claude-sonnet-*", "claude-haiku-*"] },
        limits: { calendarWritesPerHour: 30, searchesPerHour: 60 }
    }' >"$tmp"
    # Root-owned so a compromised container (running as broker) can't loosen
    # its own policy; group-readable so the container can read it.
    install -m 640 -o root -g "$CRED_BROKER_USER" "$tmp" "$CRED_BROKER_CONF"
    rm -f "$tmp"
    success "Wrote $CRED_BROKER_CONF"
}

# ── Step 2–3: Secrets ─────────────────────────────────────────────────────────

ensure_secrets() {
    local google_key="$1"

    if secret_exists "$SECRET_ANTHROPIC"; then
        info "Secret $SECRET_ANTHROPIC exists — keeping it (use 'rotate anthropic' to change)"
    else
        prompt_secret "$SECRET_ANTHROPIC" "Anthropic API key (input hidden)" "sk-ant-"
    fi

    if secret_exists "$SECRET_TAVILY"; then
        info "Secret $SECRET_TAVILY exists — keeping it (use 'rotate tavily' to change)"
    else
        prompt_secret "$SECRET_TAVILY" "Tavily API key (input hidden)" "tvly-"
    fi

    if [[ -n "$google_key" ]]; then
        import_google_key "$google_key"
    elif secret_exists "$SECRET_GOOGLE"; then
        info "Secret $SECRET_GOOGLE exists — keeping it (use 'rotate google' to change)"
    else
        error "No Google service-account key stored yet. Pass --google-key <path>."
    fi

    if secret_exists "$SECRET_ANTHROPIC_CLIENT" && secret_exists "$SECRET_MCP_CLIENT"; then
        info "Client tokens exist — keeping them (use 'rotate client-tokens' to change)"
    else
        generate_client_tokens
    fi
}

# ── Step 4: Image ─────────────────────────────────────────────────────────────

# Build the image from cred-broker/service and print its reference on stdout.
build_image() {
    [[ -f "$CRED_BROKER_SERVICE_SRC/Containerfile" ]] \
        || error "Missing $CRED_BROKER_SERVICE_SRC/Containerfile — run from a full clone."

    # The clone usually lives under an admin's 0750 home that the broker user
    # can't read, so stage the build context into the broker's own home.
    # Both as the broker user: the path is under its home, so root must not
    # follow anything it may have planted there (e.g. ~/.cache as a symlink),
    # and a missing ~/.cache shouldn't be created root-owned.
    run_as_user "$CRED_BROKER_USER" rm -rf "$BUILD_DIR"
    run_as_user "$CRED_BROKER_USER" mkdir -p -m 700 "$BUILD_DIR"
    tar -C "$CRED_BROKER_SERVICE_SRC" --exclude=node_modules --exclude=dist -cf - . \
        | run_as_user "$CRED_BROKER_USER" tar -C "$BUILD_DIR" -xf -

    # Tag by content so an unchanged checkout rebuilds to the same tag.
    local hash tag
    hash=$(tar -C "$BUILD_DIR" --sort=name --mtime=@0 --owner=0 --group=0 -cf - . \
        | sha256sum | cut -c1-12)
    tag="$CRED_BROKER_IMAGE_REPO:$hash"

    info "Building $tag (npm ci + tsc; takes a minute on a small droplet)..." >&2
    run_as_user "$CRED_BROKER_USER" podman build --pull=missing -t "$tag" \
        -f "$BUILD_DIR/Containerfile" "$BUILD_DIR" >&2
    printf '%s' "$tag"
}

# ── Step 5: Quadlet + firewall ────────────────────────────────────────────────

# Usage: write_quadlet <image> <ts-ip>
write_quadlet() {
    local image="$1" ts_ip="$2"
    run_as_user "$CRED_BROKER_USER" mkdir -p "$QUADLET_DIR"

    local secret_lines="" name
    for name in "${ALL_SECRETS[@]}"; do
        secret_lines+="Secret=$name,type=mount,uid=$CONTAINER_UID,gid=$CONTAINER_UID,mode=0400"$'\n'
    done

    run_as_user "$CRED_BROKER_USER" tee "$QUADLET_FILE" >/dev/null <<EOF
# Household credential broker — managed by cred-broker/setup_cred_broker.sh.
# Do not hand-edit Image=; use 'setup_cred_broker.sh update'.
#
#   sudo -u $CRED_BROKER_USER XDG_RUNTIME_DIR=/run/user/\$(id -u $CRED_BROKER_USER) \\
#       systemctl --user {status,restart} broker
#   sudo -u $CRED_BROKER_USER XDG_RUNTIME_DIR=/run/user/\$(id -u $CRED_BROKER_USER) \\
#       journalctl --user-unit broker -f

[Unit]
Description=Household credential broker (MCP + Anthropic pass-through)
# Keep retrying: at boot the Tailscale IP may not exist yet, so the first
# bind can fail.
StartLimitIntervalSec=0

[Container]
Image=$image
ContainerName=broker
Pull=never
# Host 'broker' user == container 'node' user, so group-broker config and
# the mounted secrets are readable inside, and nothing runs as root.
UserNS=keep-id:uid=$CONTAINER_UID,gid=$CONTAINER_UID
Volume=$CRED_BROKER_CONF:/etc/broker/broker.json:ro
${secret_lines}# Tailscale interface only. Who may connect is decided by the tailnet ACL
# ('setup_cred_broker.sh acl') plus the client tokens. The IP is fixed when
# this file is written: if this machine's Tailscale IP ever changes, the
# bind fails and the unit keeps restarting. 'setup_cred_broker.sh update'
# notices and rewrites it.
PublishPort=$ts_ip:$CRED_BROKER_PORT:$CRED_BROKER_PORT
ReadOnly=true
NoNewPrivileges=true
DropCapability=all
# Memory via PodmanArgs: Quadlet's Memory= key needs Podman 5.5; 24.04 has 4.9.
PodmanArgs=--memory=256m
PidsLimit=128

[Service]
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
EOF
    # As the user: root must not follow links under the user's home.
    run_as_user "$CRED_BROKER_USER" chmod 644 "$QUADLET_FILE"
    success "Quadlet unit written to $QUADLET_FILE"
}

quadlet_image() {
    local line
    line=$(grep -m1 '^Image=' "$QUADLET_FILE" 2>/dev/null || true)
    printf '%s' "${line#Image=}"
}

# The host IP in PublishPort=<ip>:<port>:<port>.
quadlet_ip() {
    local line
    line=$(grep -m1 '^PublishPort=' "$QUADLET_FILE" 2>/dev/null || true)
    line="${line#PublishPort=}"
    printf '%s' "${line%%:*}"
}

open_firewall() {
    if ! command -v ufw &>/dev/null || ! ufw status | grep -q "Status: active"; then
        return 0
    fi
    # Only on tailscale0; the public interface stays closed. Idempotent.
    ufw allow in on tailscale0 to any port "$CRED_BROKER_PORT" proto tcp \
        comment 'cred-broker (tailnet only)' >/dev/null
    success "UFW: allowed $CRED_BROKER_PORT/tcp on tailscale0"
}

reload_and_restart() {
    systemctl_user "$CRED_BROKER_USER" daemon-reload
    local load_state
    load_state=$(systemctl_user "$CRED_BROKER_USER" show -p LoadState --value broker.service)
    if [[ "$load_state" != "loaded" ]]; then
        warn "Quadlet did not generate broker.service. Generator output:"
        run_as_user "$CRED_BROKER_USER" /usr/lib/systemd/user-generators/podman-user-generator \
            --dryrun >/dev/null || true
        return 1
    fi
    systemctl_user "$CRED_BROKER_USER" restart broker.service
}

wait_for_healthy() {
    local ts_ip="$1" i
    info "Waiting for the broker to answer on http://$ts_ip:$CRED_BROKER_PORT/healthz..."
    for ((i = 1; i <= HEALTH_RETRIES; i++)); do
        if curl -sf --max-time 3 "http://$ts_ip:$CRED_BROKER_PORT/healthz" >/dev/null; then
            success "Broker is healthy"
            return 0
        fi
        ((i == HEALTH_RETRIES)) && break
        sleep "$HEALTH_INTERVAL"
    done
    warn "Broker did not become healthy after $((HEALTH_RETRIES * HEALTH_INTERVAL))s"
    return 1
}

show_logs_hint() {
    warn "Logs: sudo -u $CRED_BROKER_USER XDG_RUNTIME_DIR=/run/user/\$(id -u $CRED_BROKER_USER)" \
        "journalctl --user-unit broker -n 50"
}

# ══════════════════════════════════════════════════════════════════════════════
# Subcommands
# ══════════════════════════════════════════════════════════════════════════════

cmd_setup() {
    local tz="" google_key=""
    local calendars=()
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --timezone)
                require_value "$@"
                tz="$2"
                shift 2
                ;;
            --calendar)
                require_value "$@"
                calendars+=("$2")
                shift 2
                ;;
            --google-key)
                require_value "$@"
                google_key="$2"
                shift 2
                ;;
            -h | --help)
                usage
                exit 0
                ;;
            *) error "Unknown option: $1" ;;
        esac
    done

    preflight

    section "Step 1: Broker config"
    if ((${#calendars[@]} > 0)) || [[ -n "$tz" ]]; then
        [[ -n "$tz" ]] || error "--timezone is required with --calendar."
        ((${#calendars[@]} > 0)) || error "At least one --calendar is required."
        write_config "$tz" "${calendars[@]}"
    elif [[ -f "$CRED_BROKER_CONF" ]]; then
        info "Keeping existing $CRED_BROKER_CONF"
    else
        error "No config yet: pass --timezone and at least one --calendar."
    fi

    section "Step 2: Secrets"
    ensure_secrets "$google_key"

    section "Step 3: Image"
    local image
    image=$(build_image)
    success "Built $image"

    section "Step 4: Service"
    local ts_ip
    ts_ip=$(tailscale_ip)
    write_quadlet "$image" "$ts_ip"
    open_firewall
    reload_and_restart || error "Could not start broker.service."
    if ! wait_for_healthy "$ts_ip"; then
        show_logs_hint
        error "Broker failed its health check."
    fi

    section "Broker ready on http://$ts_ip:$CRED_BROKER_PORT"
    echo ""
    warn "Next steps:"
    warn "1. Share the calendars with the service account:"
    warn "     $(cat "$SA_EMAIL_FILE" 2>/dev/null || echo '<see import output>')"
    warn "   write calendars: 'Make changes to events'; read: 'See all event details'"
    warn "2. Restrict who can reach the broker: sudo $0 acl"
    if [[ -f "$TOKEN_REVEAL_FILE" ]]; then
        warn "3. Copy the client tokens to the OpenClaw droplet's setup prompts:"
        warn "     sudo cat $TOKEN_REVEAL_FILE   # then: sudo rm $TOKEN_REVEAL_FILE"
    fi
    echo ""
}

cmd_update() {
    [[ $# -eq 0 ]] || error "update takes no arguments"
    preflight
    [[ -f "$QUADLET_FILE" ]] || error "Broker isn't set up yet; run 'setup' first."

    local current new ts_ip current_ip
    current=$(quadlet_image)
    current_ip=$(quadlet_ip)
    ts_ip=$(tailscale_ip)

    section "Updating broker"
    new=$(build_image)
    if [[ "$new" == "$current" && "$ts_ip" == "$current_ip" ]]; then
        success "Already running $current on $ts_ip — nothing to do"
        return 0
    fi
    info "Current image: $current"
    info "New image:     $new"
    if [[ "$ts_ip" != "$current_ip" ]]; then
        warn "Tailscale IP changed: $current_ip -> $ts_ip. Re-binding the broker;"
        warn "re-run setup_openclaw.sh setup --cred-broker-url http://$ts_ip:$CRED_BROKER_PORT"
    fi

    write_quadlet "$new" "$ts_ip"
    if reload_and_restart && wait_for_healthy "$ts_ip"; then
        success "Broker updated to $new"
        info "Remove old images once you're happy:"
        info "  cd / && sudo -u $CRED_BROKER_USER podman image prune -f"
        return 0
    fi

    warn "Update failed — rolling back to $current"
    write_quadlet "$current" "$ts_ip"
    reload_and_restart || true
    show_logs_hint
    error "Update aborted; rolled back."
}

cmd_rotate() {
    local what="${1:-}" google_key=""
    shift || true
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --google-key)
                require_value "$@"
                google_key="$2"
                shift 2
                ;;
            *) error "Unknown option: $1" ;;
        esac
    done

    preflight
    case "$what" in
        anthropic) prompt_secret "$SECRET_ANTHROPIC" "New Anthropic API key (input hidden)" "sk-ant-" ;;
        tavily) prompt_secret "$SECRET_TAVILY" "New Tavily API key (input hidden)" "tvly-" ;;
        google)
            [[ -n "$google_key" ]] || error "rotate google needs --google-key <path>"
            import_google_key "$google_key"
            ;;
        client-tokens)
            generate_client_tokens
            warn "OpenClaw can't reach the broker until it has the new tokens:"
            warn "  on the OpenClaw droplet: sudo ./openclaw/setup_openclaw.sh cred-broker-tokens"
            ;;
        *) error "rotate needs one of: anthropic, tavily, google, client-tokens" ;;
    esac

    # Mounted secrets are copied when the container is created, so restart.
    if [[ -f "$QUADLET_FILE" ]]; then
        systemctl_user "$CRED_BROKER_USER" restart broker.service
        wait_for_healthy "$(tailscale_ip)" || show_logs_hint
    fi
}

cmd_acl() {
    cat <<EOF
Tailscale ACL for the broker. In the admin console (Access controls):

1. Tag the two droplets. Either in the console (Machines → … → Edit ACL tags)
   or when (re)joining:
     broker droplet:   sudo tailscale up --advertise-tags=tag:broker
     openclaw droplet: sudo tailscale up --advertise-tags=tag:openclaw
   Tagged machines no longer belong to your user; check your SSH rules.

2. Merge into the policy file:

  "tagOwners": {
    "tag:broker":   ["autogroup:admin"],
    "tag:openclaw": ["autogroup:admin"]
  },
  "grants": [
    // Only OpenClaw may call the broker.
    { "src": ["tag:openclaw"], "dst": ["tag:broker"], "ip": ["tcp:$CRED_BROKER_PORT"] }
  ]

3. Make sure no broader rule still covers tag:broker. In particular the
   default policy ("src": ["*"], "dst": ["*"]) allows everything — replace it
   with rules for your own devices, e.g.:
     { "src": ["autogroup:member"], "dst": ["autogroup:self"], "ip": ["*"] }
   plus whatever admin access you need (e.g. SSH to tag:broker:22).

4. Verify from another tailnet device (should fail):
     curl -m 3 http://$(tailscale ip -4 2>/dev/null | head -n1 || echo '<broker-ip>'):$CRED_BROKER_PORT/healthz
EOF
}

# ══════════════════════════════════════════════════════════════════════════════
# Entrypoint
# ══════════════════════════════════════════════════════════════════════════════

main() {
    case "${1:-}" in
        setup)
            shift
            cmd_setup "$@"
            ;;
        update)
            shift
            cmd_update "$@"
            ;;
        rotate)
            shift
            cmd_rotate "$@"
            ;;
        acl) cmd_acl ;;
        -h | --help) usage ;;
        *)
            usage >&2
            exit 1
            ;;
    esac
}

main "$@"
