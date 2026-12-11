# Operations & Deployment

This guide covers running Baton on a laptop, dev box, or VPS: storage and backups, the dual-mode triage
engine, notifications, connecting coding agents over MCP and hooks, background services on Linux and
macOS, remote access, troubleshooting, and a security checklist.

For channel-specific setup (Feishu/Lark auth, owner commands, policy modes), see
[`CHANNELS.md`](./CHANNELS.md). For the protocol reference (MCP tools, ACP/A2A, hooks), see
[`PROTOCOLS.md`](./PROTOCOLS.md).

---

## 1. Requirements and install

| Requirement | Version / notes |
| :--- | :--- |
| Node.js | **22.5+** (built-in `node:sqlite`). Current Node 22 LTS, 24, or 26 recommended; FTS5 is included. |
| Package manager | pnpm 12+ (the repository pins `packageManager: pnpm@12.26.0`); npm also works for a published install. |
| Optional tools | `lark-cli` for the Lark channel; `t3`, `claude`, `codex`, `gemini` for the corresponding drivers/hooks. |
| Optional database | Any standard PostgreSQL 14+ instance (SQLite is the zero-config default). |

From a source checkout of `baton-sh/baton`:

```bash
git clone https://github.com/baton-sh/baton.git
cd baton
pnpm install
pnpm build          # tsc -b; emits packages/*/dist
pnpm baton init     # copies config templates and detects local tools/keys
```

The root `baton` script runs the built CLI (`node packages/cli/dist/bin.js`), so `pnpm baton <args>` is
equivalent to the installed `baton <args>` binary. If you install the published `@baton-sh/cli` package
globally, use `baton` directly.

`baton init` creates `baton.yaml`, `workspaces.yaml`, `routines.yaml`, and `persona.md` from the shipped
`config/*.example.*` templates and reports which of `t3`, `claude`, `codex`, `gemini`, and `lark-cli`
are on `PATH`, plus which LLM key is present (`BATON_LLM_API_KEY`, `OPENAI_API_KEY`,
`ANTHROPIC_API_KEY`, `GEMINI_API_KEY` in that order).

Verify the install:

```bash
baton --version
baton doctor
```

---

## 2. Configuration layout and environment

### 2.1 Config and data directories

Configuration is resolved in this order:

1. `--config-dir <dir>` (accepted by `baton daemon start` and the service generator),
2. the `BATON_CONFIG_DIR` environment variable,
3. `~/.config/baton` if it exists,
4. `./config` in the current working directory.

The data directory defaults to `./data` (`dataDir`) and is overridden by `--data-dir` /
`BATON_DATA_DIR`. The SQLite database defaults to `storage.sqlitePath: ./data/baton.sqlite`; when the
data directory is changed, the loader relocates the default database under `<dataDir>/baton.sqlite`.

```
config/
  baton.yaml          # main config (git-ignored)
  workspaces.yaml     # workspaces + aliases/keywords
  routines.yaml       # scheduled routines
  persona.md          # optional persona/tone guide
data/
  baton.sqlite        # SQLite database (WAL + FTS5)
  baton.sqlite-wal    # write-ahead log (normal while running)
  baton.sqlite-shm
  logs/               # launchd logs on macOS (when using the generated plist)
```

### 2.2 Environment overrides

The loader applies these environment variables on top of the YAML (environment wins):

| Variable | Maps to |
| :--- | :--- |
| `BATON_CONFIG_DIR` | `configDir` |
| `BATON_DATA_DIR` | `dataDir` |
| `BATON_STORAGE_DRIVER` | `storage.driver` (`sqlite` / `postgres`) |
| `BATON_WEB_HOST` | `web.host` |
| `BATON_WEB_PORT` | `web.port` |
| `BATON_POLICY_MODE` | `policy.mode` |
| `BATON_PG_URL` | the connection URL named by `storage.postgresUrlEnv` (default name) |

Every secret is referenced by an `*Env` field that names the environment variable holding it; the YAML
never contains the secret itself. Examples from the shipped config: `web.authTokenEnv: BATON_WEB_TOKEN`,
`mcp.authTokenEnv: BATON_MCP_TOKEN`, `triage.apiKeyEnv: BATON_LLM_API_KEY`,
`notify.ntfy.tokenEnv: NTFY_TOKEN`, `notify.bark.deviceKeyEnv: BARK_DEVICE_KEY`,
`notify.webhooks[].secretEnv: BATON_WEBHOOK_SECRET`, and `drivers.a2a.agents[].authTokenEnv`.

---

## 3. Storage and backups

### 3.1 Default: zero-config SQLite (WAL + FTS5)

No database server is required. Baton uses Node's built-in `node:sqlite` (`DatabaseSync`) and enables:

- `PRAGMA journal_mode = WAL` for concurrent reads while writing,
- `PRAGMA busy_timeout = 5000`,
- `PRAGMA foreign_keys = ON`,
- an FTS5 virtual table `issues_fts` (`number`, `title`, `body`, `labels_text`) for full-text issue
  search used by `issue_list` and the CLI.

The database file is `data/baton.sqlite` by default. The daemon creates the schema idempotently on
startup. On early Node 22.x builds that gate `node:sqlite` behind a flag, use a current Node 22 LTS /
Node 24+ or set `NODE_OPTIONS=--experimental-sqlite`.

### 3.2 Export and import backups

Baton's issue core exports a portable bundle containing each issue together with its comments and
external links. The bundle format is versioned:

```json
{
  "version": 1,
  "exportedAt": "2026-12-12T08:00:00.000Z",
  "issues": [
    { "issue": { "number": 1, "title": "Fix flaky reconnect", "state": "open" },
      "comments": [], "links": [] }
  ]
}
```

Use the `issue` command group to back up and restore. The export format is selected with
`-f, --format <fmt>` (`jsonl | json | markdown`, default `jsonl`) and the destination with
`-o, --out <path>`.

```bash
# JSONL backup: one JSON issue entry per line (the restore format)
baton issue export --format jsonl --out ./backups/baton-issues.jsonl

# Full versioned bundle as a single pretty JSON file
baton issue export --format json --out ./backups/baton-issues.json

# Markdown export writes a DIRECTORY of one Git-friendly .md file per issue
# (--out defaults to ./baton-issues-export)
baton issue export --format markdown --out ./backups/baton-issues-md

# With no --out, jsonl/json is written to stdout (handy for piping)
baton issue export --format jsonl > backups/baton-issues.jsonl

# Restore from either a JSONL file or a single JSON bundle
baton issue import ./backups/baton-issues.jsonl
baton issue import ./backups/baton-issues.json
```

Import is **idempotent and conflict-safe**: records are matched by stable issue `id`; existing ids are
skipped, free issue numbers are preserved, colliding numbers are remapped, and `parentIssueNumber` /
`blockedBy` references are rewritten to the new numbers. It prints `Imported N issues (M skipped)`.

For a full physical backup of the local database (including approvals, runs, audit, and watermarks),
stop the daemon first and copy the SQLite files, or use the SQLite backup API. A live copy of only
`baton.sqlite` without the WAL can lose recent writes, so prefer stopping the service or running
`sqlite3 data/baton.sqlite ".backup backups/baton-$(date +%F).sqlite"`.

### 3.3 Optional PostgreSQL

For durable managed-database storage (cloud Postgres, offsite backups, or longer retention), switch the
storage driver to a standard PostgreSQL instance. Run a single writer daemon per schema (CLI commands
automatically talk to the running daemon over loopback HTTP).

```yaml
storage:
  driver: postgres
  sqlitePath: ./data/baton.sqlite
  postgresUrlEnv: BATON_PG_URL   # name of the env var containing the URL
  postgresSchema: baton           # isolated schema; must match [A-Za-z_][A-Za-z0-9_]*
  postgresSslMode: prefer         # disable | prefer | require
```

Provide the connection string through the environment (never inline in YAML):

```bash
export BATON_PG_URL="postgres://baton:***@db.example.com:5432/baton?sslmode=require"
```

Generic examples for local and managed servers:

```bash
# Local container / devbox
export BATON_PG_URL="postgres://baton:***@127.0.0.1:5432/baton"

# Managed database over TLS
export BATON_PG_URL="postgres://baton:***@db.example.com:5432/baton?sslmode=require"
```

- **SSL modes** are controlled explicitly by `storage.postgresSslMode`: `disable` (no TLS), `prefer`
  (try TLS first and fall back to non-TLS if the server rejects SSL), and `require` (TLS required).
  Baton strips query-string `sslmode` parameters and enforces `postgresSslMode` directly; prefer `require`
  for remote managed databases.
- **Schema isolation:** Baton creates `CREATE SCHEMA IF NOT EXISTS <postgresSchema>` and namespaces all
  tables inside it (the default schema is `baton`). Use a distinct schema per environment or team so a
  shared database does not collide. The schema name is validated as a SQL identifier and quoted.
- Migrations are idempotent and run at startup; `baton doctor` reports storage health for the active
  driver (the `--json` report includes PostgreSQL connectivity details).
- Issue export/import and the backup bundle work against whichever driver is active, so the same
  `baton issue export` flow backs up a PostgreSQL-backed instance too.

---

## 4. Dual-Mode triage ("Option C")

Triage turns inbound channel events into structured issues. `triage.provider: auto` (the default) uses
a configured LLM when a key/endpoint is available and **automatically falls back to deterministic rules
or a local CLI with zero API keys** when it is not. Provider errors (network, bad response, timeout) are
caught and logged without secrets, then triage continues with rules.

### 4.1 Provider and key resolution

Set the provider explicitly or leave it on `auto`:

```yaml
triage:
  provider: auto            # auto | openai | anthropic | gemini | local-cli | rules
  model: gpt-4o-mini        # optional; provider default when omitted
  baseUrl: https://api.openai.com/v1   # optional OpenAI-compatible endpoint
  apiKeyEnv: BATON_LLM_API_KEY         # env var NAME (not the key itself)
  timeoutMs: 20000
  autoCreateIssue: true
  autoDispatch: false       # never hand work to agents without policy approval
  localCliCommand:
    - claude
    - -p
    - --output-format
    - json
  personaPath: ./config/persona.md
```

In `auto` mode the engine resolves a provider in this order:

1. The variable named by `triage.apiKeyEnv` (sample name `BATON_LLM_API_KEY`); if that variable is one of
   the standard provider keys it selects that provider, otherwise it is treated as an OpenAI-compatible
   key.
2. `OPENAI_API_KEY` → OpenAI (`https://api.openai.com/v1`, default model `gpt-4o-mini`).
3. `BATON_LLM_API_KEY` together with a custom `baseUrl` → OpenAI-compatible endpoint.
4. `ANTHROPIC_API_KEY` → Anthropic (`/v1/messages`, default model `claude-haiku-4-5`).
5. `GEMINI_API_KEY` → Gemini (`generateContent`, default model `gemini-2.5-flash`).
6. The configured `localCliCommand` if present.
7. Deterministic **rules** (keyword priority/labels and workspace routing).

Export whichever key you use:

```bash
export OPENAI_API_KEY="sk-..."          # OpenAI
export ANTHROPIC_API_KEY="sk-ant-..."   # Anthropic
export GEMINI_API_KEY="..."             # Gemini
export BATON_LLM_API_KEY="..."          # generic / OpenAI-compatible
```

Keys are read from the environment at runtime and redacted from logs.

### 4.2 Local OpenAI-compatible models (Ollama, vLLM, and friends)

Any server exposing `/chat/completions` works by pointing `baseUrl` at it and setting a key (even a
dummy one for local servers):

```yaml
triage:
  provider: openai
  baseUrl: http://127.0.0.1:11434/v1     # Ollama
  model: qwen2.5:7b
  apiKeyEnv: BATON_LLM_API_KEY
```

```bash
export BATON_LLM_API_KEY="ollama"        # local servers often accept any non-empty value
# vLLM example: baseUrl: http://127.0.0.1:8000/v1, model: <your-served-model>
```

For a fully offline setup you can instead set `provider: local-cli` and point `localCliCommand` at any
CLI that accepts the prompt on stdin/arguments and prints a JSON `TriageResult`, or set
`provider: rules` to disable the LLM entirely. With no key and no local command, `auto` already selects
rules, so a fresh install works out of the box.

Triage output (`action`, `title`, `body`, `labels`, `priority`, `workspaceId`, `suggestedDriver`,
`shouldAutoDispatch`, `confidence`, `reason`) is validated against a schema. `autoCreateIssue: true`
creates issues; `autoDispatch` defaults to `false`, so even confident triage never bypasses the policy
broker.

---

## 5. Notification Hub

The hub fans out run and approval events to configured sinks. Configuration lives under `notify`:

```yaml
notify:
  enabled: true
  remindNeedsInputAfterSeconds: 300    # re-alert an unanswered needs_input run
  remindStaleRunningAfterSeconds: 1800 # re-alert a run with no recent heartbeat
  channels:
    - lark
  desktop: false

  ntfy:
    enabled: true
    url: https://ntfy.sh                # or your self-hosted server
    topic: acme-baton-alerts
    tokenEnv: NTFY_TOKEN                # optional; omit for public topics

  bark:
    enabled: true
    serverUrl: https://api.day.app      # or your own Bark server
    deviceKeyEnv: BARK_DEVICE_KEY

  webhooks:
    - id: ops-webhook
      url: https://hooks.example.com/baton/notify
      secretEnv: BATON_WEBHOOK_SECRET
      events:
        - approval_pending
        - run_needs_input
        - run_failed
        - run_completed
```

Events use the `NotificationKind` values: `run_started`, `run_needs_input`, `run_completed`,
`run_failed`, `run_reminder`, `approval_pending`, `issue_created`, and `custom`; severity is one of
`info`, `action_required`, `success`, `error`.

### 5.1 ntfy.sh

Baton POSTs the event body to `<url>/<topic>` (topic is URL-encoded) with `Title` and a `Priority`
header mapped from severity (`info`/`success` → 3, `action_required` → 4, `error` → 5) and an optional
`Authorization: Bearer <token>` when `tokenEnv` is set. Subscribe to the topic in the ntfy app or via
`ntfy subscribe <url>/<topic>`.

### 5.2 Bark (iOS)

Baton POSTs JSON `{ title, body, group: "baton" }` to `<serverUrl>/<deviceKey>`, where the device key is
read from the variable named by `bark.deviceKeyEnv` (for example `BARK_DEVICE_KEY`).

### 5.3 Generic HMAC-signed webhooks

Each webhook receives the full JSON `NotificationEvent` body. If `secretEnv` is set, Baton signs the
**raw request body** with HMAC-SHA256 and sends the hex digest in the `X-Baton-Signature` header:

```
X-Baton-Signature: <hex HMAC-SHA256(body, BATON_WEBHOOK_SECRET)>
Content-Type: application/json
```

Verify on the receiving side, for example with Node:

```js
import { createHmac, timingSafeEqual } from "node:crypto";

const expected = createHmac("sha256", process.env.BATON_WEBHOOK_SECRET)
  .update(rawBody).digest("hex");
const got = req.headers["x-baton-signature"] ?? "";
if (got.length !== expected.length || !timingSafeEqual(Buffer.from(got), Buffer.from(expected))) {
  return res.status(401).end("bad signature");
}
```

Use `events: ["*"]` for all events or an explicit allow-list of `NotificationKind` values. Delivery
failures are logged per sink but do not block other sinks or the daemon.

### 5.4 Desktop and stuck-run escalation

- `desktop: true` uses `notify-send` on Linux and `osascript display notification` on macOS (no-op on
  unsupported platforms).
- The hub periodically checks active runs. A run stuck in `needs_input` is re-notified after
  `remindNeedsInputAfterSeconds` (default `300`), and a `running` run with a stale heartbeat is
  re-notified after `remindStaleRunningAfterSeconds` (default `1800`). Reminders are deduplicated per
  run/heartbeat and emitted as `run_reminder` with `severity: action_required`.

Use the CLI for an ad-hoc/test notification (title plus body words; `--severity` and `--issue` are
optional), or the MCP `hub_notify` tool from agents:

```bash
baton notify "Triage check" "Notification pipeline is healthy" --severity info
baton notify "Agent needs input" "Please answer the retry question" --severity action_required --issue 42
```

---

## 6. Connecting coding agents

Baton speaks open protocols; it does not replace your coding agent.

### 6.1 MCP server

**Stdio** — the standard for MCP clients that spawn a local process:

```bash
baton mcp serve
```

Register it in your MCP client. For Claude Code, for example, add to `.mcp.json` or the client's MCP
settings:

```json
{
  "mcpServers": {
    "baton": {
      "command": "baton",
      "args": ["mcp", "serve"]
    }
  }
}
```

**Streamable HTTP** — when the daemon is running, the MCP endpoint is mounted on the web server at:

```text
http://127.0.0.1:8799/mcp
```

You can also run the MCP server standalone over HTTP with `baton mcp serve --transport http --host 127.0.0.1 --port 8799`.
The HTTP path is configurable via `mcp.httpPath` (default `/mcp`). If `mcp.authTokenEnv` is set (for
example `BATON_MCP_TOKEN`), clients must present the bearer token.

The server exposes issue/run tools (`issue_list`, `issue_get`, `issue_create`, `issue_comment`,
`issue_update`, `issue_link`, `run_report_progress`, `run_request_input`, `run_complete`, `hub_notify`)
and resources (`baton://issues/open`, `baton://issues/{number}`, `baton://runs/active`). See
[`PROTOCOLS.md`](./PROTOCOLS.md#1-built-in-mcp-server-baton-shmcp-server) for the full table.

### 6.2 Agent lifecycle hooks

Hooks ingest status and notifications from sessions you start manually, without wrapping the agent.

```bash
# Preview the changes without writing anything
baton hook install claude --dry-run
baton hook install codex --dry-run
baton hook install gemini --dry-run

# Install (merges non-destructively into the tool's settings file)
baton hook install claude
baton hook install codex
baton hook install gemini
```

The installer adds hooks that invoke `baton hook ingest --source <tool>` (forwarding the payload to the
running daemon via `/api/hooks/ingest`, or ingesting locally when offline). You can also feed events directly:

```bash
baton hook ingest --source claude            # reads NormalizedHookEvent JSON on stdin
baton hook ingest --source codex
baton hook ingest --source gemini
baton hook ingest --source generic
```

Set `BATON_ISSUE=<number>` in the agent environment to auto-link the session to an issue. The same
ingestion is available over HTTP at `POST /api/hooks/ingest` (useful for remote agents). Orphan hooks can
auto-create issues via `drivers.hooks.autoCreateIssueOnOrphanHook`.

### 6.3 Drivers configuration

Enable only the drivers you use under `drivers`:

- **T3 Code** (`drivers.t3`): read-only discovery of `~/.t3` projects/workflows plus `t3 thread start/send`
  and `t3 workflow start`.
- **ACP** (`drivers.acp.agents`): JSON-RPC over stdio, local or over SSH
  (`sshHost`); set `autoApprovePermissions: false` to turn permission prompts into `needs_input`.
- **A2A** (`drivers.a2a.agents`): remote Agent Cards/SSE; bearer tokens come from `authTokenEnv`.
- **Generic CLI/SSH** (`drivers.cli.agents`): any command-line agent; `sshHost` runs it over SSH.

Concurrency is bounded by `drivers.maxConcurrentRuns` (default `4`) and
`drivers.maxConcurrentPerWorkspace` (default `2`).

---

## 7. Running Baton as a background service

`baton service` generates and manages the platform service:

```bash
baton service print      # print the rendered unit/plist without installing
baton service install    # write + enable + start (systemd) or load (launchd)
baton service status     # show installed path and active state
baton service uninstall  # stop, remove, and unload
```

### 7.1 Linux: `systemd --user`

The unit is written to `~/.config/systemd/user/baton.service`. `baton service install` resolves the
**canonical absolute Node path** (`realpath(process.execPath)`) and sanitizes `PATH` by dropping
ephemeral `fnm_multishells/...` directories and prepending the stable Node directory, `~/.local/bin`,
`/usr/local/bin`, `/usr/bin`, and `/bin`. This prevents a service from breaking when a version manager
changes shell-specific paths.

A rendered unit looks like this (paths are resolved for your machine):

```ini
[Unit]
Description=Baton — Issue-Centric Digital Twin & Multi-Agent Dispatch Hub
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/home/deploy/baton
ExecStart=/usr/local/bin/node /home/deploy/baton/packages/cli/dist/bin.js daemon start --config-dir /home/deploy/baton/config --data-dir /home/deploy/baton/data
Environment=PATH=/usr/local/bin:/home/deploy/.local/bin:/usr/bin:/bin
Environment=BATON_CONFIG_DIR=/home/deploy/baton/config
Environment=BATON_DATA_DIR=/home/deploy/baton/data
Environment=NODE_ENV=production
Restart=on-failure
RestartSec=5
NoNewPrivileges=true

[Install]
WantedBy=default.target
```

Install and operate:

```bash
baton service print > /tmp/baton.service   # inspect first
baton service install
baton service status
journalctl --user -u baton -f              # follow logs
systemctl --user restart baton
systemctl --user stop baton
```

**Keep the service alive after logout.** User services stop when the user session ends unless linger is
enabled:

```bash
loginctl enable-linger "$USER"
loginctl show-user "$USER" | grep Linger    # expect Linger=yes
```

**Secrets for the service.** The generated unit does not embed secrets. Provide environment variables via
a systemd drop-in using an `EnvironmentFile` (keep the file mode `600`):

```bash
mkdir -p ~/.config/systemd/user/baton.service.d
cat > ~/.config/baton/baton.env <<'EOF'
BATON_PG_URL=postgres://baton:***@db.example.com:5432/baton?sslmode=require
BATON_LLM_API_KEY=replace-with-your-key
BATON_WEBHOOK_SECRET=replace-with-a-random-secret
EOF
chmod 600 ~/.config/baton/baton.env

cat > ~/.config/systemd/user/baton.service.d/secrets.conf <<'EOF'
[Service]
EnvironmentFile=%h/.config/baton/baton.env
EOF

systemctl --user daemon-reload
systemctl --user restart baton
```

### 7.2 macOS: `launchd`

On macOS `baton service install` writes
`~/Library/LaunchAgents/sh.baton.daemon.plist` (label `sh.baton.daemon`) and runs
`launchctl load -w`. The generated plist runs
`<node> <cli-entry> daemon start --config-dir <cfg> --data-dir <data>` with `RunAtLoad` and
`KeepAlive` set to true and writes stdout/stderr to `<dataDir>/logs/baton.out.log` and
`baton.err.log`.

A minimal equivalent plist:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>sh.baton.daemon</string>
    <key>ProgramArguments</key>
    <array>
      <string>/opt/homebrew/bin/node</string>
      <string>/Users/you/baton/packages/cli/dist/bin.js</string>
      <string>daemon</string>
      <string>start</string>
      <string>--config-dir</string>
      <string>/Users/you/baton/config</string>
      <string>--data-dir</string>
      <string>/Users/you/baton/data</string>
    </array>
    <key>WorkingDirectory</key>
    <string>/Users/you/baton</string>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>/Users/you/baton/data/logs/baton.out.log</string>
    <key>StandardErrorPath</key>
    <string>/Users/you/baton/data/logs/baton.err.log</string>
  </dict>
</plist>
```

Load and inspect (modern launchd syntax also works):

```bash
mkdir -p ~/Library/LaunchAgents data/logs
launchctl load -w ~/Library/LaunchAgents/sh.baton.daemon.plist
# Modern equivalent:
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/sh.baton.daemon.plist
launchctl kickstart -k gui/$(id -u)/sh.baton.daemon
tail -f data/logs/baton.err.log
```

Secrets can be added through the plist `EnvironmentVariables` dict or a separate sourced environment;
prefer not to place secrets directly in a world-readable plist.

### 7.3 Accessing the loopback web GUI remotely

Baton binds `127.0.0.1:8799` by default (`web.host`), so the GUI and HTTP MCP endpoint are not reachable
from the network. On a remote dev box/VPS, use SSH port forwarding instead of exposing the port:

```bash
ssh -L 8799:127.0.0.1:8799 deploy@devbox.example.com
# Then open http://127.0.0.1:8799 locally
```

To reach the HTTP MCP endpoint from a remote agent, forward the same port and point the client at
`http://127.0.0.1:8799/mcp` (or the forwarded address). If you must bind a non-loopback host, set
`web.authTokenEnv` / `mcp.authTokenEnv` to a strong token, put Baton behind TLS/reverse proxy, and
restrict the firewall — never expose an unauthenticated instance.

---

## 8. Day-to-day operations

```bash
# Foreground run (useful for debugging; Ctrl-C shuts down cleanly)
baton daemon start

# Daemon control (works against a running daemon via the local API, else local state)
baton daemon status
baton daemon pause
baton daemon resume
baton daemon mode semi_auto

# Health and channels
baton doctor
baton channel list
baton channel lark doctor
baton channel scan lark            # safe read-only dry run by default
baton channel scan lark --dispatch  # ingest + triage found events

# Issues and runs
baton issue list
baton issue view 42
baton issue comment 42 "Picked up by @t3"
baton runs list
baton runs answer <run-id> "Use the retry helper"

# Approvals
baton approvals list --status pending
baton approvals approve <id> --edit "Revised draft"
baton approvals approve <id> --confirm-high-risk   # required for exit-10/high-risk writes
baton approvals reject <id>

# Shell completions
baton completions bash >> ~/.bashrc
baton completions zsh  >> ~/.zshrc
baton completions fish > ~/.config/fish/completions/baton.fish
```

The web GUI at `http://127.0.0.1:8799` provides GitHub-style issues, run tracking, approval editing, and
live SSE updates at `/api/events`.

---

## 9. Troubleshooting

| Symptom | Likely cause | Fix |
| :--- | :--- | :--- |
| `lark-cli` not found / doctor reports binary unavailable | Not installed or not on `PATH` for the service | Install `lark-cli`; set `channels.lark.binary` to an absolute path; ensure the service `PATH` includes its directory. |
| Doctor says missing `im:message.send_as_user` | User token lacks the scope | Run `lark-cli auth login --scope "im:message.send_as_user" --no-wait --json`, approve, then re-run `baton channel lark doctor`. |
| Replies appear from the bot unexpectedly | `allowBotFallbackOnMissingUserSendScope: true` | Set it back to `false` (default) and grant the user scope instead. |
| Lark calls fail through a proxy / token warnings | Ambient proxy intercepts `lark-cli` | Keep `noProxy: true` (default) so `LARK_CLI_NO_PROXY=1` is set; only set `false` if your network requires a proxy. |
| `node:sqlite` / `DatabaseSync` import error on old Node | Early Node 22 gate the module behind a flag | Upgrade to current Node 22 LTS/24/26 or set `NODE_OPTIONS=--experimental-sqlite`. |
| Port 8799 already in use | Another process or second daemon | Set `web.port` / `BATON_WEB_PORT` to another port or stop the other process. |
| PostgreSQL connection fails | Bad URL, SSL, or schema permissions | Check `BATON_PG_URL`; try `postgresSslMode: disable` locally and `require` remotely; confirm the role can `CREATE SCHEMA` in `postgresSchema`. |
| Triage always uses `rules` | No API key/base URL or provider error | Run `baton doctor` to see `resolvedProvider`; export the key or configure `baseUrl`; check `triage.timeoutMs` and logs. |
| MCP client cannot connect | Daemon not running / wrong transport | Use `baton mcp serve` for stdio; for HTTP confirm `baton daemon start` and `http://127.0.0.1:8799/mcp`, plus the bearer token. |
| Hooks do not appear | Hook not installed or wrong source | Run `baton hook install <agent> --dry-run`, then install; verify `baton hook ingest --source ...` on stdin and `POST /api/hooks/ingest`. |
| Notifications missing | Sink disabled, event filter, or secret | Check `notify.enabled`, the webhook `events` allow-list (use `*`), `secretEnv`, and the per-sink warning logs. |
| Approval stays `pending` then `expired` | `approvalTtlMinutes` elapsed | Approve within the TTL or raise `policy.approvalTtlMinutes`; expired items must be re-proposed. |
| Daemon runs in shell but not under systemd | Shell-specific Node/fnm path or missing env | Use `baton service print` to inspect the canonical `ExecStart`; add the secret drop-in; run `journalctl --user -u baton -f`. |
| Service stops after SSH logout | Linger not enabled | `loginctl enable-linger "$USER"`. |
| Baton reacts to its own messages | Self ids not recognized | Ensure the channel records `isSelf` and the runner captures sent message ids; verify no second bot identity is sending. |

---

## 10. Security checklist

- [ ] **Bind loopback by default.** Keep `web.host: 127.0.0.1`; use `ssh -L` for remote access. If you
      change the host, set `web.authTokenEnv` and `mcp.authTokenEnv` to high-entropy tokens and put TLS
      in front of the service.
- [ ] **Keep secrets out of Git.** Use `*Env` fields and environment variables / `chmod 600` env files;
      `config/baton.yaml`, `data/`, and `.env` should be git-ignored. Logs redact known secret patterns.
- [ ] **Use `draft_confirm` until you trust a channel.** Start with `observe_only`, then
      `draft_confirm`; only move to `semi_auto` / `auto_safe` for narrowly scoped, low-risk actions.
- [ ] **Keep the high-risk list broad.** Extend `policy.highRiskActions` for plugin-specific destructive
      actions; remember exit-10 writes always require confirmation regardless of mode.
- [ ] **Set `ownerOpenId`.** Restrict owner slash commands to the verified owner identity.
- [ ] **Respect quotas and pause.** Tune `maxOutboundPerHour` and keep `/pause` /
      `baton daemon pause` / the web pause button ready.
- [ ] **Least-privilege Lark scopes.** Grant only the scopes the configured domains need; prefer
      `--as user` with explicit `im:message.send_as_user` and no bot fallback.
- [ ] **Harden the service.** The generated systemd unit sets `NoNewPrivileges=true`; combine with a
      dedicated unprivileged user, `Restart=on-failure`, and a read-only config where possible.
- [ ] **Verify webhook signatures.** Validate `X-Baton-Signature` with HMAC-SHA256 and constant-time
      comparison; reject unsigned requests when a secret is configured.
- [ ] **Protect backups.** Issue exports and SQLite/Postgres dumps contain conversation content and
      external ids; encrypt them at rest and restrict access.
- [ ] **Review audit logs.** Use `GET /api/audit?limit=100` or the audit store to review approvals,
      channel commands, hook ingestion, and notification delivery.
