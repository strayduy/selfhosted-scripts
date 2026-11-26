# OpenClaw household assistant — runbook

An [OpenClaw](https://docs.openclaw.ai) agent that you and your partner talk to on
Telegram. It manages the shared Google calendar, keeps to-do lists and meal plans
in its workspace, and can send daily digests. It runs on two droplets:

```
 Telegram ◄──── outbound polling ────┐
                                     │
 ┌──────── openclaw droplet (2 GB) ──┴───────┐        ┌──── broker droplet (1 GB) ────┐
 │ rootless Podman: OpenClaw Gateway         │        │ rootless Podman: broker       │
 │   127.0.0.1:18789 ◄─ tailscale serve :443 │ tailnet│   <ts-ip>:8787                │
 │   holds: Gateway token, Telegram token,   ├───────►│   /mcp       calendar + search│──► Google Calendar, Tavily
 │          broker client tokens            │  ACL   │   /anthropic pass-through     │──► Anthropic API
 └───────────────────────────────────────────┘        │   holds: Anthropic, Tavily,   │
                                                       │          Google SA keys       │
                                                       └───────────────────────────────┘
```

**Why two droplets?** The agent reads text from untrusted places (calendar invites,
forwarded messages), and that text can hide instructions for the agent (prompt
injection). Even if the agent is fully hijacked, it can't read or steal the real
API keys. All it can do is call the broker's few tools, within the broker's
limits:

- **Model calls:** only `POST /v1/messages` with Sonnet/Haiku models. Anthropic
  server-side tools (web fetch, code execution, MCP connector), URL image and
  document sources, unknown request fields and unknown `anthropic-beta` flags
  are refused, and the Anthropic workspace has a hard monthly spend limit.
- **Calendar:** read the shared calendars and write only the family calendar.
  There is no attendees field, and every write uses `sendUpdates=none`, so the
  agent can't make Google email anyone. Writes are capped at 30 per hour.
- **Search:** titles, URLs and snippets only. There is no tool to fetch an
  arbitrary URL.

On the OpenClaw side the agent has no shell, no built-in web tools, no browser,
and cannot change its own config. Its file tools only reach its workspace.

---

## 0. Accounts and keys (on your laptop)

1. **Anthropic.** In the [Console](https://console.anthropic.com), create a
   **Workspace** (e.g. `openclaw`), set its **monthly spend limit** (e.g. $20),
   and create an API key *inside that workspace*.
2. **Tavily.** Sign up at [tavily.com](https://tavily.com) and copy the API key.
3. **Google service account.** In the [Cloud console](https://console.cloud.google.com):
   1. Create a project (e.g. `household-assistant`).
   2. Enable the **Google Calendar API** (APIs & Services → Library).
   3. IAM & Admin → Service Accounts → **Create**. Give it no roles.
   4. On the account, Keys → Add key → JSON. A `.json` file downloads.
4. **Calendar IDs.** In Google Calendar → Settings → *your calendar* →
   *Integrate calendar* → **Calendar ID**. A personal primary calendar's ID is
   the Gmail address. You'll share calendars with the service account after the
   broker prints its address (step 1).
5. **Telegram bot.** Message [@BotFather](https://t.me/BotFather): `/newbot`
   and keep the token. Then `/setprivacy` → *Disable*, so the bot sees every
   message in the family group.
6. **Telegram user IDs** for you and your partner (numbers, not usernames).
   Message [@userinfobot](https://t.me/userinfobot), or read `senderUserId` in
   `sudo ./openclaw/oc logs --follow` after messaging the bot.
7. **Tailscale.** In the admin console → DNS, enable **MagicDNS** and
   **HTTPS certificates**.

## 1. Broker droplet

Create a 1 GB Ubuntu 24.04 droplet, then:

```bash
# as root, on the new droplet
apt-get update && apt-get install -y git
git clone https://github.com/strayduy/selfhosted-scripts.git && cd selfhosted-scripts
./server/bootstrap_server.sh <you> 2222 --tailscale
```

Reconnect as `<you>`. Copy the service-account key over:
`scp <key>.json <you>@<broker>:~/sa.json`. Then:

```bash
sudo ./server/setup_rootless_podman.sh broker
sudo ./cred-broker/setup_cred_broker.sh setup --timezone America/Los_Angeles \
    --calendar family:write:<family-calendar-id> \
    --calendar jason:read:jason@gmail.com \
    --calendar lucia:read:lucia@gmail.com \
    --google-key ~/sa.json
```

The script asks (hidden input) for the Anthropic and Tavily keys. It imports and
shreds `~/sa.json` (delete your laptop copy too), builds the image and starts the
service. Calendar labels (`family`, `jason`, ...) are what the agent sees. Then:

1. **Share the calendars** with the service-account address that the script
   printed (Google Calendar → Settings → *calendar* → Share with specific people):
   - family calendar → **Make changes to events**
   - personal calendars → **See all event details**
2. **Lock down the tailnet:** `sudo ./cred-broker/setup_cred_broker.sh acl` prints the
   tags and grant to add. Until the ACL is in place, any device on your tailnet
   can reach the broker. It still needs a client token.
3. **Note the client tokens:** `sudo cat /root/broker-client-tokens.txt`. You'll
   paste them on the OpenClaw droplet. Then `sudo rm` the file.

## 2. OpenClaw droplet

Create a 2 GB Ubuntu 24.04 droplet, bootstrap it the same way, then:

```bash
sudo ./server/setup_rootless_podman.sh openclaw
sudo ./openclaw/setup_openclaw.sh setup \
    --cred-broker-url http://<broker-tailscale-ip>:8787 \
    --telegram-owner <your-user-id> --telegram-user <partner-user-id>
```

It asks (hidden input) for the two broker client tokens and the Telegram bot
token. It then starts the Gateway and points `tailscale serve` at it.

- **Control UI:** open `https://<openclaw-magicdns-name>/` from a tailnet device.
  Paste the token from `sudo cat /root/openclaw-gateway-token.txt`, then delete
  that file with `sudo rm`. Approve the browser:
  `sudo ./openclaw/oc devices list` then `sudo ./openclaw/oc devices approve <id>`.
- **Broker tools:** `sudo ./openclaw/oc mcp doctor broker --probe` should list
  `list_calendars`, `list_events`, `create_event`, `update_event`,
  `delete_event` and `web_search`.
- **DM the bot** from both accounts. Anyone else is ignored.

## 3. Family group

Create a Telegram group with your partner and the bot. Send a message and get the
group's chat ID (a negative number such as `-1001234567890`) from
`sudo ./openclaw/oc logs --follow`. Then:

```bash
sudo ./openclaw/setup_openclaw.sh setup --telegram-group -1001234567890
```

Settings are remembered in `/etc/openclaw/setup.conf`, so only the new flag is
needed. In the group the bot answers every message without an @mention. DMs are
separate sessions per person. Agent memory (lists, meal plans) is shared, so
anything in a DM can come up in the group.

## 4. Daily digest

Only the owner can create automations. DM the bot something like:

> Every day at 7:00, post in the family group: today's and tomorrow's events from
> all calendars, open to-dos, and tonight's planned dinner.

## Smoke-test checklist

These depend on the live environment and could not be verified offline:

- [ ] `setup` accepts the config patch on the pinned release. If OpenClaw
      rejects a key, the patch is in `/etc/openclaw/last-config-patch.json`.
- [ ] The Control UI works through Serve. If it fails with
      `proxy_attribution_required`, find the peer address in
      `oc logs` and adjust `OC_TRUSTED_PROXIES` in `setup_openclaw.sh`.
- [ ] The model replies. If not, check the model ids with `oc models list` and
      the broker log for `anthropic.denied`.
- [ ] The file tools can't read `.env`: ask the agent to read
      `/home/node/.openclaw/.env`. It must refuse or fail.
- [ ] Shell and web tools are absent: ask it to run `ls` or fetch a URL.
- [ ] The service account can create events on the family calendar and only
      read the personal ones.
- [ ] From a non-OpenClaw tailnet device, `curl http://<broker-ip>:8787/healthz`
      times out once the ACL is in place.

## Operations

| Task | Command |
|---|---|
| Admin CLI | `sudo ./openclaw/oc <args>` (`status`, `devices list`, `channels status --probe`, `logs --follow`) |
| OpenClaw logs | `sudo -u openclaw XDG_RUNTIME_DIR=/run/user/$(id -u openclaw) journalctl --user-unit openclaw -f` |
| Broker audit log | `sudo -u broker XDG_RUNTIME_DIR=/run/user/$(id -u broker) journalctl --user-unit broker -f` |
| Update OpenClaw | bump `OC_IMAGE`, then `sudo ./openclaw/setup_openclaw.sh update` (snapshot + rollback) |
| Update broker | `git pull && sudo ./cred-broker/setup_cred_broker.sh update` (rebuild + rollback) |
| Rotate a key | `sudo ./cred-broker/setup_cred_broker.sh rotate anthropic\|tavily\|google\|client-tokens` |
| New client tokens on OpenClaw | `sudo ./openclaw/setup_openclaw.sh cred-broker-tokens` |
| Re-apply baseline | `sudo ./openclaw/setup_openclaw.sh setup` (no flags) |
| Backups | daily at 03:30 into `/root/openclaw-backups/` (14 days); `update` also writes `state-*.tar.gz` there |
| Restore a backup | `state-*.tar.gz`: stop the service, untar over `~openclaw/.openclaw`. OpenClaw archives: see [Backups](https://docs.openclaw.ai/install/backups) |

Config changes made with `oc config set` survive, *except* for the managed
baseline (gateway auth, provider, MCP server, tool policy, Telegram
allowlists), which `setup` restores. Loosen the tool policy by editing
`config_patch()` in `setup_openclaw.sh`, not by hand.

## Co-located mode

The broker can run on the OpenClaw droplet instead of on its own droplet. Run
`setup_rootless_podman.sh broker` and `setup_cred_broker.sh setup` there, and use
`--cred-broker-url http://<this droplet's tailscale ip>:8787`. The broker still binds
the Tailscale IP, not loopback, because the OpenClaw container can't reach the
host's loopback. The secrets are protected by the separate `broker` Unix user
instead of a separate VM. To move it out later, set up a broker droplet, then
re-run `setup_openclaw.sh setup --cred-broker-url <new url>` followed by
`cred-broker-tokens`.
