#!/usr/bin/env bash
#
# Deploy an OpenClaw Gateway in rootless Podman, reachable only over the tailnet
# (host-managed `tailscale serve`). OpenClaw uses Codex subscription login for
# model calls and the household credential broker for calendar and search.
#
# Usage:
#   sudo ./openclaw/setup_openclaw.sh setup --cred-broker-url <url> --telegram-owner <id>
#       [--telegram-user <id>]... [--telegram-group <chat-id>]...
#       [--model openai/<model>] [--utility-model openai/<model>]
#   sudo ./openclaw/setup_openclaw.sh update [<version>|<image>] [--no-backup]
#   sudo ./openclaw/setup_openclaw.sh backup
#   sudo ./openclaw/setup_openclaw.sh cred-broker-tokens
#   sudo ./openclaw/setup_openclaw.sh telegram-token
#   sudo ./openclaw/setup_openclaw.sh --help
#
# Prerequisites:
#   - bootstrap_server.sh --tailscale has run; MagicDNS + HTTPS are enabled
#     for the tailnet (Tailscale admin console → DNS).
#   - An 'openclaw' rootless-Podman account exists:
#       sudo ./server/setup_rootless_podman.sh openclaw
#   - The broker is running and its MCP client token is at hand
#     (sudo cat /root/broker-client-tokens.txt on the broker droplet).
#   - A Telegram bot token from @BotFather and a ChatGPT subscription with Codex access.
#
# What `setup` does:
#   1. Saves settings to /etc/openclaw/setup.conf so re-runs need no flags.
#   2. Writes ~openclaw/.openclaw/.env (Gateway token, broker MCP client token,
#      Telegram bot token), prompting with hidden input for missing secrets.
#   3. Pulls the pinned OpenClaw image and writes a Quadlet unit that publishes
#      the Gateway on 127.0.0.1:18789 only.
#   4. Applies the managed config baseline (gateway auth, OpenAI models,
#      broker MCP server, restrictive tool policy, Telegram allowlists). Re-running
#      setup restores it if anything drifted.
#   5. Starts the Gateway, health-checks it, and points `tailscale serve`
#      (HTTPS on the MagicDNS name) at it.
#   6. Installs a daily backup cron job (14 days kept under /root).

set -Eeuo pipefail
IFS=$'\n\t'

# Shared helpers: from the clone, or from the installed copy used by cron.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# The common.sh actually sourced; install_backup_cron copies this one.
COMMON_SH=""
_common_found=false
for _common_candidate in \
    "$SCRIPT_DIR/../lib/common.sh" \
    "/usr/local/lib/selfhosted-scripts/common.sh"; do
    if [[ -f "$_common_candidate" ]]; then
        # shellcheck source=../lib/common.sh
        . "$_common_candidate"
        COMMON_SH="$_common_candidate"
        _common_found=true
        break
    fi
done
if [[ "$_common_found" != true ]]; then
    echo "[ERROR] Could not find lib/common.sh; run from a full clone of the repo." >&2
    exit 1
fi
unset _common_candidate _common_found

trap 'error "Failed at line $LINENO (command: $BASH_COMMAND)"' ERR

# ── Constants ─────────────────────────────────────────────────────────────────

# Pinned by tag AND multi-arch index digest; Podman pulls the digest, so a
# re-pushed tag can't change what runs. We track the `extended-stable` channel
# (releases that have been out for about a month). To bump the pin:
#   1. Find the version extended-stable points to:
#        T=$(curl -s "https://ghcr.io/token?scope=repository:openclaw/openclaw:pull" | jq -r .token)
#        A="Accept: application/vnd.oci.image.index.v1+json"
#        curl -sI -H "Authorization: Bearer $T" -H "$A" \
#          https://ghcr.io/v2/openclaw/openclaw/manifests/extended-stable | grep -i digest
#      and compare with .../manifests/<version> for recent versions.
#   2. Update tag and digest below (the -slim tag has the same digest).
#   3. Read the release notes, then: sudo ./openclaw/setup_openclaw.sh update
OC_IMAGE="ghcr.io/openclaw/openclaw:2026.10.34@sha256:6217432664538c5abf22144681659b5e328d5bdc2749814bc6767701304a8ecc"

OC_USER="openclaw"
OC_CONTAINER="openclaw"
OC_PORT=18789
# UID/GID of the image's 'node' user, which owns /home/node. The host user is
# mapped onto it (keep-id:uid=,gid=) so OpenClaw can write its home (temp dir
# under ~/.cache) while bind-mounted files stay owned by '$OC_USER' on the host.
# Running as the host UID instead (often 1001) fails: EACCES on /home/node/.cache.
OC_CONTAINER_UID=1000
OC_CONTAINER_GID=1000
OC_USERNS="keep-id:uid=$OC_CONTAINER_UID,gid=$OC_CONTAINER_GID"

# Default model for the Codex subscription.
OC_DEFAULT_MODEL="openai/gpt-6.2-sol"
OC_OAUTH_PROFILE="openai:codex-subscription"

# Proxies whose X-Forwarded-For the Gateway trusts. `tailscale serve` connects
# to 127.0.0.1:18789 on the host; rootless Podman 4.9 (slirp4netns +
# rootlessport) then delivers it from the container's own slirp address,
# 10.0.2.100 (observed on Ubuntu 24.04). Only reachable from inside this
# container's network namespace. If the Control UI fails with
# `proxy_attribution_required` (e.g. after a switch to pasta), look for
# "unattributable proxy-shaped traffic from <addr>" in `oc logs` and adjust.
OC_TRUSTED_PROXIES=("10.0.2.100")

SETUP_CONF_DIR="/etc/openclaw"
SETUP_CONF="$SETUP_CONF_DIR/setup.conf"
BACKUP_DIR="/root/openclaw-backups"
BACKUP_KEEP_DAYS=14
TOKEN_REVEAL_FILE="/root/openclaw-gateway-token.txt"
CRON_FILE="/etc/cron.d/openclaw-backup"
INSTALLED_SCRIPT="/usr/local/sbin/setup_openclaw.sh"
INSTALLED_COMMON="/usr/local/lib/selfhosted-scripts/common.sh"

HEALTH_RETRIES=36
HEALTH_INTERVAL=5

# Set by load_paths().
OC_HOME=""
OC_STATE_DIR=""
OC_ENV_FILE=""
OC_STAGING_DIR=""
QUADLET_DIR=""
QUADLET_FILE=""

# Settings (from setup.conf, overridden by flags).
CRED_BROKER_URL=""
TELEGRAM_OWNER=""
TELEGRAM_USERS=""
TELEGRAM_GROUPS=""
MODEL=""
UTILITY_MODEL=""

# ── Helpers ───────────────────────────────────────────────────────────────────

usage() {
    cat <<'EOF'
OpenClaw Gateway (rootless Podman + Tailscale Serve + credential broker).

Usage:
  sudo ./openclaw/setup_openclaw.sh setup [options]
  sudo ./openclaw/setup_openclaw.sh update [<version>|<image>] [--no-backup]
  sudo ./openclaw/setup_openclaw.sh backup
  sudo ./openclaw/setup_openclaw.sh cred-broker-tokens
  sudo ./openclaw/setup_openclaw.sh telegram-token
  sudo ./openclaw/setup_openclaw.sh --help

Subcommands:
  setup            Install, or re-apply the managed config baseline. Settings
                   are remembered in /etc/openclaw/setup.conf, so a plain
                   re-run restores the tool policy and allowlists.
  update           Back up state, move to a new image (default: the pinned
                   one), health-check, and roll back image + state on failure.
  backup           Daily `openclaw backup create --verify` into
                   /root/openclaw-backups (run by cron; 14 days kept,
                   including the pre-update state snapshots).
  cred-broker-tokens
                   Re-enter the broker MCP client token after rotation.
  telegram-token   Re-enter the Telegram bot token.

Setup options (required on first run, remembered afterwards):
  --cred-broker-url <url>     e.g. http://100.101.102.103:8787 (the broker's
                              Tailscale IP; use an IP, not a MagicDNS name).
  --telegram-owner <id>       Your numeric Telegram user id (owner commands).
  --telegram-user <id>        Another allowed person (repeatable).
  --telegram-group <chat-id>  Allowed group chat id, e.g. -1001234567890
                              (repeatable). The bot answers every message
                              there without an @mention.
  --model openai/<model>      Chat model (default: openai/gpt-6.2-sol).
  --utility-model openai/<model>
                              Model for titles and recaps (default: chat model).

Examples:
  sudo ./openclaw/setup_openclaw.sh setup --cred-broker-url http://100.64.0.7:8787 \
      --telegram-owner 111111111 --telegram-user 222222222
  # later, once the bot is in the family group:
  sudo ./openclaw/setup_openclaw.sh setup --telegram-group -1001234567890

Sign in after setup:
  sudo ./openclaw/oc models auth login --provider openai --device-code \
      --profile-id openai:codex-subscription

Admin commands inside the container: ./openclaw/oc <openclaw args>
EOF
}

load_paths() {
    OC_HOME=$(getent passwd "$OC_USER" | cut -d: -f6)
    OC_STATE_DIR="$OC_HOME/.openclaw"
    OC_ENV_FILE="$OC_STATE_DIR/.env"
    # Outside the state dir so backups don't include themselves.
    OC_STAGING_DIR="$OC_HOME/backup-staging"
    QUADLET_DIR="$OC_HOME/.config/containers/systemd"
    QUADLET_FILE="$QUADLET_DIR/openclaw.container"
}

preflight() {
    require_root
    require_ubuntu "24.04"
    require_rootless_podman_user "$OC_USER"
    load_paths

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

# Create private (0700) directories as the openclaw user.
#
# ~/.openclaw and ~/backup-staging are mounted read-write into the container,
# so anything inside them may be a symlink planted by a compromised Gateway.
# Root must not chown/chmod there: `install -d -o` follows a symlink to an
# existing directory and would hand e.g. /etc to openclaw. As the user, a
# planted link can only reach what the user could already change.
#
# Usage: user_private_dirs <dir>...
user_private_dirs() {
    run_as_user "$OC_USER" mkdir -p "$@"
    run_as_user "$OC_USER" chmod 700 "$@"
}

magicdns_name() {
    tailscale status --json 2>/dev/null | jq -r '.Self.DNSName // "" | rtrimstr(".")'
}

# ── Settings file ─────────────────────────────────────────────────────────────

load_settings() {
    [[ -f "$SETUP_CONF" ]] || return 0
    local key value
    # Parse key=value lines explicitly rather than sourcing the file.
    while IFS='=' read -r key value; do
        case "$key" in
            CRED_BROKER_URL) CRED_BROKER_URL="$value" ;;
            TELEGRAM_OWNER) TELEGRAM_OWNER="$value" ;;
            TELEGRAM_USERS) TELEGRAM_USERS="$value" ;;
            TELEGRAM_GROUPS) TELEGRAM_GROUPS="$value" ;;
            # Ignore the old provider's saved model IDs on the first run after migration.
            MODEL) [[ "$value" != anthropic/* ]] && MODEL="$value" ;;
            UTILITY_MODEL) [[ "$value" != anthropic/* ]] && UTILITY_MODEL="$value" ;;
        esac
    done <"$SETUP_CONF"
}

save_settings() {
    install -d -m 755 "$SETUP_CONF_DIR"
    cat >"$SETUP_CONF" <<EOF
# Managed by openclaw/setup_openclaw.sh — settings from the last 'setup' run.
# Edit via flags: sudo ./openclaw/setup_openclaw.sh setup --help
CRED_BROKER_URL=$CRED_BROKER_URL
TELEGRAM_OWNER=$TELEGRAM_OWNER
TELEGRAM_USERS=$TELEGRAM_USERS
TELEGRAM_GROUPS=$TELEGRAM_GROUPS
MODEL=$MODEL
UTILITY_MODEL=$UTILITY_MODEL
EOF
    chmod 644 "$SETUP_CONF"
}

validate_settings() {
    [[ "$CRED_BROKER_URL" =~ ^https?://[A-Za-z0-9.:-]+(:[0-9]+)?$ ]] \
        || error "Invalid or missing --cred-broker-url" \
            "(e.g. http://100.64.0.7:8787, no trailing path)."
    [[ "$TELEGRAM_OWNER" =~ ^[0-9]{3,15}$ ]] \
        || error "Invalid or missing --telegram-owner (numeric Telegram user id)."
    local id
    local -a ids
    IFS=',' read -ra ids <<<"$TELEGRAM_USERS"
    for id in "${ids[@]}"; do
        [[ "$id" =~ ^[0-9]{3,15}$ ]] || error "Invalid --telegram-user '$id' (numeric user id)."
    done
    IFS=',' read -ra ids <<<"$TELEGRAM_GROUPS"
    for id in "${ids[@]}"; do
        [[ "$id" =~ ^-[0-9]{5,20}$ ]] || error "Invalid --telegram-group '$id' (negative chat id)."
    done
    [[ "$MODEL" =~ ^openai/[A-Za-z0-9._:-]+$ ]] \
        || error "Invalid --model '$MODEL'. Use openai/<model>."
    [[ "$UTILITY_MODEL" =~ ^openai/[A-Za-z0-9._:-]+$ ]] \
        || error "Invalid --utility-model '$UTILITY_MODEL'. Use openai/<model>."
}

# Append <value> to a comma-separated list unless already present.
csv_add() {
    local list="$1" value="$2"
    [[ ",$list," == *",$value,"* ]] && {
        printf '%s' "$list"
        return
    }
    if [[ -z "$list" ]]; then printf '%s' "$value"; else printf '%s,%s' "$list" "$value"; fi
}

# ── .env (secrets) ────────────────────────────────────────────────────────────

# Print the .env file, read as the openclaw user. It lives in the
# container-writable state dir, so it may be a planted symlink; read as root,
# a link to e.g. /etc/shadow would be copied into the new .env by env_update.
env_read() {
    run_as_user "$OC_USER" cat "$OC_ENV_FILE" 2>/dev/null || true
}

env_get() {
    local key="$1" line
    line=$(env_read | grep -m1 "^${key}=" || true)
    printf '%s' "${line#*=}"
}

# Set KEY=VALUE, or remove KEY if no value is passed. Root writes a temp file
# and installs it as openclaw:openclaw 0600 (the Gateway reads it via
# EnvironmentFile=; the agent's file tools are workspace-only). `install`
# replaces a symlink at the destination rather than writing through it.
env_update() {
    local key="$1" tmp
    tmp=$(mktemp)
    env_read | grep -v "^${key}=" >"$tmp" || true
    if [[ $# -eq 2 ]]; then
        printf '%s=%s\n' "$key" "$2" >>"$tmp"
    fi
    install -m 600 -o "$OC_USER" -g "$OC_USER" "$tmp" "$OC_ENV_FILE"
    rm -f "$tmp"
}

# Usage: prompt_env <KEY> <prompt> <validation-regex>
prompt_env() {
    local key="$1" prompt="$2" regex="$3" value=""
    have_tty || error "No TTY available to prompt for $key."
    read -rsp "$prompt: " value </dev/tty || true
    echo >/dev/tty
    [[ "$value" =~ $regex ]] || error "That doesn't look like a valid value for $key."
    env_update "$key" "$value"
    success "Saved $key"
}

prompt_cred_broker_tokens() {
    info "Find the MCP token in /root/broker-client-tokens.txt on the broker droplet."
    local token_re='^[A-Za-z0-9_-]{32,}$'
    prompt_env CRED_BROKER_MCP_TOKEN "Broker MCP client token (hidden)" "$token_re"
}

prompt_telegram_token() {
    info "Telegram bot token from @BotFather (looks like 123456789:AA...)."
    prompt_env TELEGRAM_BOT_TOKEN "Telegram bot token (hidden)" '^[0-9]{5,}:[A-Za-z0-9_-]{30,}$'
}

ensure_env() {
    user_private_dirs "$OC_STATE_DIR" "$OC_STATE_DIR/workspace" "$OC_STAGING_DIR"

    if [[ -z "$(env_get OPENCLAW_GATEWAY_TOKEN)" ]]; then
        local token
        token=$(openssl rand -hex 32)
        env_update OPENCLAW_GATEWAY_TOKEN "$token"
        (
            umask 077
            cat >"$TOKEN_REVEAL_FILE" <<EOF
OpenClaw Gateway token — generated $(date)
Paste it into the Control UI's "Gateway secret" field once, then delete this file:
  sudo rm $TOKEN_REVEAL_FILE
(It stays in $OC_ENV_FILE; show it again with: sudo ./openclaw/oc gateway auth-token --show)

$token
EOF
        )
        success "Gateway token generated; reveal file: $TOKEN_REVEAL_FILE (root-only)"
    else
        info "Gateway token exists — keeping it"
    fi

    if [[ -z "$(env_get CRED_BROKER_MCP_TOKEN)" ]]; then
        prompt_cred_broker_tokens
    else
        info "Keeping the broker MCP client token. To replace it, run 'cred-broker-tokens'."
    fi

    if [[ -z "$(env_get TELEGRAM_BOT_TOKEN)" ]]; then
        prompt_telegram_token
    else
        info "Telegram bot token exists — keeping it (change: telegram-token)"
    fi
}

# ── Image + Quadlet ───────────────────────────────────────────────────────────

quadlet_image() {
    local line
    line=$(grep -m1 '^Image=' "$QUADLET_FILE" 2>/dev/null || true)
    printf '%s' "${line#Image=}"
}

# Pull <image> and print it pinned to the pulled digest if it had none.
pull_pinned() {
    local image="$1" digest
    info "Pulling $image..." >&2
    run_as_user "$OC_USER" podman pull "$image" >&2
    if [[ "$image" != *@sha256:* ]]; then
        digest=$(run_as_user "$OC_USER" podman image inspect --format '{{.Digest}}' "$image")
        [[ "$digest" =~ ^sha256:[a-f0-9]{64}$ ]] || error "Could not resolve digest for $image"
        image="$image@$digest"
    fi
    printf '%s' "$image"
}

# Based on OpenClaw's own scripts/podman/openclaw.container.in.
write_quadlet() {
    local image="$1"
    run_as_user "$OC_USER" mkdir -p "$QUADLET_DIR"
    run_as_user "$OC_USER" tee "$QUADLET_FILE" >/dev/null <<EOF
# OpenClaw Gateway — managed by openclaw/setup_openclaw.sh.
# Do not hand-edit Image=; use 'setup_openclaw.sh update'.
#
#   sudo -u $OC_USER XDG_RUNTIME_DIR=/run/user/\$(id -u $OC_USER) \\
#       systemctl --user {status,restart} openclaw
#   sudo -u $OC_USER XDG_RUNTIME_DIR=/run/user/\$(id -u $OC_USER) \\
#       journalctl --user-unit openclaw -f

[Unit]
Description=OpenClaw Gateway (rootless Podman)

[Container]
Image=$image
ContainerName=$OC_CONTAINER
Pull=never
# Host '$OC_USER' maps to the image's 'node' user: the bind-mounted state stays
# owned by '$OC_USER' on the host, and /home/node is writable in the container.
UserNS=$OC_USERNS
User=$OC_CONTAINER_UID:$OC_CONTAINER_GID
Volume=$OC_STATE_DIR:/home/node/.openclaw
Volume=$OC_STAGING_DIR:/home/node/backup-staging
EnvironmentFile=$OC_ENV_FILE
Environment=HOME=/home/node
Environment=TERM=xterm-256color
Environment=NPM_CONFIG_CACHE=/home/node/.openclaw/.npm
Environment=OPENCLAW_NO_RESPAWN=1
# Loopback only. Remote access is 'tailscale serve' on the host.
PublishPort=127.0.0.1:$OC_PORT:$OC_PORT
# 'lan' = 0.0.0.0 inside the container's own network namespace; the publish
# address above is what limits exposure (see OpenClaw's Podman docs).
Exec=node dist/index.js gateway --bind lan --port $OC_PORT
NoNewPrivileges=true
# Memory via PodmanArgs: Quadlet's Memory= key needs Podman 5.5; 24.04 has 4.9.
PodmanArgs=--memory=1536m
PidsLimit=512

[Service]
# The entrypoint runs Doctor (state migrations) before the Gateway starts.
TimeoutStartSec=300
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
EOF
    # As the user: root must not follow links under the user's home.
    run_as_user "$OC_USER" chmod 644 "$QUADLET_FILE"
}

# Run an openclaw CLI command in a throwaway container against the state dir.
# Used while the Gateway is stopped (config writes, offline checks).
# Usage: oc_offline <image> <openclaw args...>   (stdin is passed through)
oc_offline() {
    local image="$1"
    shift
    run_as_user "$OC_USER" podman run --rm -i \
        --userns="$OC_USERNS" --user "$OC_CONTAINER_UID:$OC_CONTAINER_GID" \
        -v "$OC_STATE_DIR:/home/node/.openclaw" \
        --env-file "$OC_ENV_FILE" -e HOME=/home/node \
        --network none --entrypoint node "$image" dist/index.js "$@"
}

service_stop() { systemctl_user "$OC_USER" stop openclaw.service || true; }

service_start() {
    systemctl_user "$OC_USER" daemon-reload
    if [[ "$(systemctl_user "$OC_USER" show -p LoadState --value openclaw.service)" != "loaded" ]]; then
        warn "Quadlet did not generate openclaw.service. Generator output:"
        run_as_user "$OC_USER" /usr/lib/systemd/user-generators/podman-user-generator \
            --dryrun >/dev/null || true
        return 1
    fi
    systemctl_user "$OC_USER" start openclaw.service
}

# Poll a health endpoint on the published loopback port.
# Usage: wait_for <path> (healthz = alive, readyz = channels ready too)
wait_for() {
    local path="$1" i
    info "Waiting for /$path on 127.0.0.1:$OC_PORT..."
    for ((i = 1; i <= HEALTH_RETRIES; i++)); do
        if curl -sf --max-time 3 "http://127.0.0.1:$OC_PORT/$path" >/dev/null; then
            success "Gateway /$path OK"
            return 0
        fi
        ((i == HEALTH_RETRIES)) && break
        sleep "$HEALTH_INTERVAL"
    done
    warn "Gateway /$path not OK after $((HEALTH_RETRIES * HEALTH_INTERVAL))s"
    return 1
}

show_logs_hint() {
    warn "Logs: sudo -u $OC_USER XDG_RUNTIME_DIR=/run/user/\$(id -u $OC_USER)" \
        "journalctl --user-unit openclaw -n 100"
}

# ── Managed config baseline ───────────────────────────────────────────────────

# JSON array from arguments: json_array a b c -> ["a","b","c"]
json_array() {
    jq -nc '$ARGS.positional' --args "$@"
}

# Print the config patch (JSON) that setup owns. Objects merge into the
# existing config; arrays (allowlists, deny lists) are replaced wholesale.
# `${VAR}` strings are OpenClaw env substitutions from .env, not shell.
config_patch() {
    local host="$1"
    local -a users=() groups=()
    [[ -n "$TELEGRAM_USERS" ]] && IFS=',' read -ra users <<<"$TELEGRAM_USERS"
    [[ -n "$TELEGRAM_GROUPS" ]] && IFS=',' read -ra groups <<<"$TELEGRAM_GROUPS"

    # shellcheck disable=SC2016 # $vars below are jq variables, not shell.
    jq -n \
        --arg host "$host" \
        --argjson port "$OC_PORT" \
        --arg broker "$CRED_BROKER_URL" \
        --arg owner "$TELEGRAM_OWNER" \
        --arg model "$MODEL" \
        --arg utility "$UTILITY_MODEL" \
        --arg oauthProfile "$OC_OAUTH_PROFILE" \
        --argjson users "$(json_array "${users[@]}")" \
        --argjson groups "$(json_array "${groups[@]}")" \
        --argjson proxies "$(json_array "${OC_TRUSTED_PROXIES[@]}")" \
        '{
        gateway: {
            mode: "local",
            port: $port,
            auth: {
                mode: "token",
                token: "${OPENCLAW_GATEWAY_TOKEN}",
                # Tailscale identity headers cannot be verified from inside
                # the container (no tailscaled socket): always want the token.
                allowTailscale: false
            },
            # Serve is managed on the host, not by OpenClaw.
            tailscale: { mode: "off" },
            publicOrigin: ("https://" + $host),
            controlUi: {
                allowedOrigins: [
                    ("https://" + $host),
                    ("http://127.0.0.1:" + ($port | tostring)),
                    ("http://localhost:" + ($port | tostring))
                ]
            },
            trustedProxies: $proxies,
            terminal: { enabled: false }
        },
        session: { dmScope: "per-channel-peer" },
        # Null removes the old proxy and any custom OpenAI API endpoint.
        models: { providers: { anthropic: null, openai: null } },
        auth: { order: { openai: [$oauthProfile] } },
        agents: {
            defaults: {
                model: { primary: $model, fallbacks: [] },
                utilityModel: $utility,
                # Keep the built-in runtime and its existing tool policy.
                # The Codex subscription provides auth, not a shell.
                models: {
                    ($model): { agentRuntime: { id: "openclaw" } },
                    ($utility): { agentRuntime: { id: "openclaw" } }
                }
            }
        },
        mcp: {
            servers: {
                broker: {
                    url: ($broker + "/mcp"),
                    transport: "streamable-http",
                    headers: { Authorization: "Bearer ${CRED_BROKER_MCP_TOKEN}" }
                }
            }
        },
        tools: {
            # Base profile, then deny everything the household use case does
            # not need. Calendar + search come from the broker MCP server.
            profile: "coding",
            deny: [
                "group:runtime",
                "group:web",
                "group:ui",
                "group:nodes",
                "group:media",
                "gateway",
                "plugins",
                "openclaw",
                "apply_patch",
                "skill_workshop",
                "skill_library",
                "secrets"
            ],
            # read/write/edit only inside ~/.openclaw/workspace (not .env).
            fs: { workspaceOnly: true },
            exec: { security: "deny", ask: "always" },
            elevated: { enabled: false },
            agentToAgent: { enabled: false },
            web: { search: { enabled: false }, fetch: { enabled: false } }
        },
        channels: {
            telegram: {
                enabled: true,
                dmPolicy: "allowlist",
                allowFrom: ([$owner] + $users),
                groupPolicy: "allowlist",
                groupAllowFrom: ([$owner] + $users),
                groups: ($groups | map({ key: ., value: { requireMention: false } }) | from_entries)
            }
        },
        commands: { ownerAllowFrom: [("telegram:" + $owner)] }
    }'
}

apply_config() {
    local image="$1" host="$2" patch
    patch=$(config_patch "$host")
    # Kept for debugging a rejected patch. Contains no secrets (only ${VAR} refs).
    printf '%s\n' "$patch" >"$SETUP_CONF_DIR/last-config-patch.json"
    chmod 644 "$SETUP_CONF_DIR/last-config-patch.json"

    info "Applying managed config baseline (OpenClaw validates it before saving)..."
    # The patch merges objects, so a group dropped from --telegram-group would
    # survive in the groups map. Clear it first (fails harmlessly if absent).
    # If the patch below then fails, the groups stay cleared: the bot answers
    # in fewer chats, never more.
    oc_offline "$image" config unset channels.telegram.groups </dev/null >/dev/null 2>&1 || true
    if ! printf '%s\n' "$patch" | oc_offline "$image" config patch --stdin; then
        warn "OpenClaw rejected the config patch. Inspect: $SETUP_CONF_DIR/last-config-patch.json"
        return 1
    fi
    success "Config baseline applied"
}

# ── Tailscale Serve ───────────────────────────────────────────────────────────

configure_serve() {
    # HTTPS on the MagicDNS name, proxied to the loopback-published Gateway.
    # tailscaled stores this and restores it after reboots. Requires HTTPS
    # certificates to be enabled for the tailnet (admin console → DNS).
    if ! tailscale serve --bg --https=443 "http://127.0.0.1:$OC_PORT" >/dev/null; then
        warn "tailscale serve failed. Enable MagicDNS and HTTPS in the Tailscale admin"
        warn "console (DNS page), then re-run setup."
        return 1
    fi
    success "tailscale serve: https://$(magicdns_name)/ -> 127.0.0.1:$OC_PORT"
}

# ── Backups ───────────────────────────────────────────────────────────────────

# Raw tarball of the state dir, taken with the Gateway stopped. Used by
# `update` for an exact rollback (Doctor migrations can't be undone).
# Prints the archive path.
snapshot_state() {
    local label="$1" file
    install -d -m 700 "$BACKUP_DIR"
    file="$BACKUP_DIR/state-$(date +%Y%m%d-%H%M%S)-$label.tar.gz"
    tar -C "$(dirname "$OC_STATE_DIR")" -czf "$file" "$(basename "$OC_STATE_DIR")"
    chmod 600 "$file"
    printf '%s' "$file"
}

restore_state() {
    local file="$1" aside
    aside="$OC_STATE_DIR.failed-$(date +%Y%m%d-%H%M%S)"
    mv "$OC_STATE_DIR" "$aside"
    tar -C "$(dirname "$OC_STATE_DIR")" -xzf "$file"
    warn "Restored state from $file; the failed state was moved to $aside"
}

# Install <src> as <dest> unless they're already the same file (running the
# installed copy itself).
install_copy() {
    local mode="$1" src="$2" dest="$3"
    if [[ -e "$dest" && "$(realpath "$src")" == "$(realpath "$dest")" ]]; then
        return 0
    fi
    install -m "$mode" "$src" "$dest"
}

# Note on retention: the find in cmd_backup prunes every *.tar.gz older than
# BACKUP_KEEP_DAYS, including the state-*-pre-<version> snapshots taken by
# `update`. That's deliberate: two weeks after an update, rolling back by
# hand is no longer sensible. Copy a snapshot elsewhere to keep it longer.
install_backup_cron() {
    # Install this script + helpers at fixed paths so cron keeps working even
    # if the clone moves. Called by both setup and update, so the copy cron
    # runs never lags behind the checkout.
    install_copy 755 "${BASH_SOURCE[0]}" "$INSTALLED_SCRIPT"
    install -d -m 755 "$(dirname "$INSTALLED_COMMON")"
    install_copy 644 "$COMMON_SH" "$INSTALLED_COMMON"
    cat >"$CRON_FILE" <<CRON
# OpenClaw daily backup — managed by openclaw/setup_openclaw.sh
30 3 * * * root $INSTALLED_SCRIPT backup >> /var/log/openclaw-backup.log 2>&1
CRON
    success "Daily backup cron installed ($CRON_FILE, keeps $BACKUP_KEEP_DAYS days)"
}

cmd_backup() {
    require_root
    require_rootless_podman_user "$OC_USER"
    load_paths
    install -d -m 700 "$BACKUP_DIR"
    user_private_dirs "$OC_STAGING_DIR"

    info "$(date -Is) creating backup..."
    # Online backup: OpenClaw snapshots its SQLite stores consistently while
    # the Gateway runs. --verify re-reads the archive after writing it.
    run_as_user "$OC_USER" podman exec "$OC_CONTAINER" \
        node dist/index.js backup create --verify --output /home/node/backup-staging

    # The staging dir is writable from the container, so an entry may be a
    # symlink (chown/chmod would follow it to any file on the host) or not a
    # file at all. mv renames the entry itself without following it; once it
    # is in root's backup dir the container can't swap it, so check it there.
    local f dest moved=0
    for f in "$OC_STAGING_DIR"/*.tar.gz; do
        [[ -e "$f" || -L "$f" ]] || continue
        dest="$BACKUP_DIR/$(basename "$f")"
        mv -T "$f" "$dest"
        if [[ -L "$dest" || ! -f "$dest" ]]; then
            warn "Discarding $(basename "$f"): not a regular file"
            rm -rf -- "$dest"
            continue
        fi
        chown -h root:root "$dest"
        chmod 600 "$dest"
        moved=$((moved + 1))
    done
    ((moved > 0)) || error "Backup command produced no archive"

    find "$BACKUP_DIR" -maxdepth 1 -name '*.tar.gz' -mtime +"$BACKUP_KEEP_DAYS" -print -delete
    success "Backup done; archives in $BACKUP_DIR"
}

# ══════════════════════════════════════════════════════════════════════════════
# Subcommands
# ══════════════════════════════════════════════════════════════════════════════

cmd_setup() {
    preflight
    load_settings

    local users_given=false groups_given=false
    local new_users="" new_groups=""
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --cred-broker-url)
                require_value "$@"
                CRED_BROKER_URL="$2"
                CRED_BROKER_URL="${CRED_BROKER_URL%/}"
                shift 2
                ;;
            --telegram-owner)
                require_value "$@"
                TELEGRAM_OWNER="$2"
                shift 2
                ;;
            --telegram-user)
                require_value "$@"
                users_given=true
                new_users=$(csv_add "$new_users" "$2")
                shift 2
                ;;
            --telegram-group)
                require_value "$@"
                groups_given=true
                new_groups=$(csv_add "$new_groups" "$2")
                shift 2
                ;;
            --model)
                require_value "$@"
                MODEL="$2"
                shift 2
                ;;
            --utility-model)
                require_value "$@"
                UTILITY_MODEL="$2"
                shift 2
                ;;
            -h | --help)
                usage
                exit 0
                ;;
            *) error "Unknown option: $1" ;;
        esac
    done
    # Given lists replace the remembered ones (so people can be removed).
    [[ "$users_given" == true ]] && TELEGRAM_USERS="$new_users"
    [[ "$groups_given" == true ]] && TELEGRAM_GROUPS="$new_groups"
    MODEL="${MODEL:-$OC_DEFAULT_MODEL}"
    UTILITY_MODEL="${UTILITY_MODEL:-$MODEL}"
    validate_settings

    local host
    host=$(magicdns_name)
    [[ -n "$host" ]] || error "No MagicDNS name for this machine; enable MagicDNS for the tailnet."

    section "Step 1: Settings"
    save_settings
    success "Saved $SETUP_CONF"
    if ! curl -sf --max-time 5 "$CRED_BROKER_URL/healthz" >/dev/null; then
        warn "Broker not reachable at $CRED_BROKER_URL/healthz (check the ACL and broker status)."
        warn "Continuing. Calendar and search will not work until the broker is reachable."
    else
        success "Broker reachable at $CRED_BROKER_URL"
    fi

    section "Step 2: Secrets (.env)"
    ensure_env

    section "Step 3: Image + Quadlet"
    local image
    image=$(quadlet_image)
    if [[ -n "$image" ]]; then
        info "Keeping installed image $image (use 'update' to change it)"
    else
        image=$(pull_pinned "$OC_IMAGE")
    fi
    write_quadlet "$image"
    success "Quadlet unit written to $QUADLET_FILE"

    section "Step 4: Config baseline"
    service_stop
    if ! apply_config "$image" "$host"; then
        # Don't leave the Gateway down: bring it back on the previous config.
        service_start || true
        error "Config baseline not applied; the Gateway was restarted on its previous config" \
            "(with Telegram groups cleared). Fix the patch and re-run setup."
    fi
    # Keep the old token until the patch succeeds so a rejected patch can roll back.
    if env_read | grep '^CRED_BROKER_ANTHROPIC_TOKEN=' >/dev/null; then
        env_update CRED_BROKER_ANTHROPIC_TOKEN
    fi

    section "Step 5: Start"
    service_start || error "Could not start openclaw.service."
    if ! wait_for healthz; then
        show_logs_hint
        error "Gateway failed its health check."
    fi
    wait_for readyz || warn "Gateway is up but not ready (Telegram?). Check: ./openclaw/oc channels status --probe"
    configure_serve || true

    section "Step 6: Backups"
    install_backup_cron

    section "OpenClaw ready: https://$host/"
    echo ""
    warn "Next steps:"
    if [[ -f "$TOKEN_REVEAL_FILE" ]]; then
        warn "1. Gateway token for the Control UI:"
        warn "     sudo cat $TOKEN_REVEAL_FILE   # then: sudo rm $TOKEN_REVEAL_FILE"
    fi
    warn "2. Open https://$host/ from a tailnet device, paste the token, then approve"
    warn "   the browser:  sudo ./openclaw/oc devices list && sudo ./openclaw/oc devices approve <id>"
    warn "3. If you have not signed in to Codex, run:"
    warn "     sudo ./openclaw/oc models auth login --provider openai --device-code" \
        "--profile-id $OC_OAUTH_PROFILE"
    warn "4. Check the broker tools: sudo ./openclaw/oc mcp doctor broker --probe"
    if [[ -z "$TELEGRAM_GROUPS" ]]; then
        warn "5. Add the bot to your family group (disable privacy mode in @BotFather"
        warn "   first: /setprivacy -> Disable), then re-run with --telegram-group <chat-id>."
    fi
    echo ""
}

cmd_update() {
    local target="" do_backup=true
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --no-backup)
                do_backup=false
                shift
                ;;
            -h | --help)
                usage
                exit 0
                ;;
            -*) error "Unknown option: $1" ;;
            *)
                [[ -z "$target" ]] || error "Unexpected extra argument: $1"
                target="$1"
                shift
                ;;
        esac
    done

    preflight
    [[ -f "$QUADLET_FILE" ]] || error "OpenClaw isn't set up yet; run 'setup' first."
    local current target_image
    current=$(quadlet_image)
    [[ -n "$current" ]] || error "No Image= line in $QUADLET_FILE"

    # (none) -> pinned OC_IMAGE; 2026.11.3 -> ghcr.io/openclaw/openclaw:2026.11.3;
    # anything with a '/' -> used verbatim.
    if [[ -z "$target" ]]; then
        target_image="$OC_IMAGE"
    elif [[ "$target" == */* ]]; then
        target_image="$target"
    else
        target_image="ghcr.io/openclaw/openclaw:$target"
    fi
    [[ "$target_image" =~ ^[A-Za-z0-9._/-]+(:[A-Za-z0-9._-]+)?(@sha256:[a-f0-9]{64})?$ ]] \
        || error "Invalid image reference: $target_image"
    if [[ "$current" == "$target_image" || "${current%@*}" == "$target_image" ]]; then
        success "Already running $current — nothing to do"
        return 0
    fi

    section "Updating OpenClaw"
    info "Current image: $current"
    info "Target image:  $target_image"
    target_image=$(pull_pinned "$target_image")

    service_stop
    local snapshot=""
    if [[ "$do_backup" == true ]]; then
        local tag="${target_image%@*}"
        snapshot=$(snapshot_state "pre-${tag##*:}")
        success "State snapshot: $snapshot"
    else
        warn "--no-backup: no state snapshot; a failed migration can't be rolled back"
    fi

    write_quadlet "$target_image"
    # Only liveness decides rollback. readyz also needs Telegram to be
    # reachable; a short Telegram outage shouldn't roll back a good update
    # (setup treats it the same way).
    if service_start && wait_for healthz; then
        success "OpenClaw updated to $target_image"
        wait_for readyz \
            || warn "Gateway is up but not ready (Telegram?). Check: ./openclaw/oc channels status --probe"
        install_backup_cron
        if ! run_as_user "$OC_USER" podman exec "$OC_CONTAINER" \
            node dist/index.js mcp doctor broker --probe >/dev/null 2>&1; then
            warn "Broker MCP probe failed; check: sudo ./openclaw/oc mcp doctor broker --probe"
        fi
        info "Old images are kept for rollback. Remove them once you're happy:"
        info "  cd / && sudo -u $OC_USER podman image prune -f"
        return 0
    fi

    warn "Update failed — rolling back to $current"
    service_stop
    [[ -n "$snapshot" ]] && restore_state "$snapshot"
    write_quadlet "$current"
    service_start || true
    show_logs_hint
    error "Update aborted; rolled back."
}

cmd_cred_broker_tokens() {
    preflight
    prompt_cred_broker_tokens
    systemctl_user "$OC_USER" restart openclaw.service
    wait_for healthz || show_logs_hint
}

cmd_telegram_token() {
    preflight
    prompt_telegram_token
    systemctl_user "$OC_USER" restart openclaw.service
    wait_for readyz || show_logs_hint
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
        backup) cmd_backup ;;
        cred-broker-tokens) cmd_cred_broker_tokens ;;
        telegram-token) cmd_telegram_token ;;
        -h | --help) usage ;;
        *)
            usage >&2
            exit 1
            ;;
    esac
}

main "$@"
