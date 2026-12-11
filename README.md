<div align="center">

# Baton

**Pass the baton across humans, issues, and coding agents.**

*A local-first, CLI-first **AI digital twin**, **GitHub-style issue & context core**, and **lightweight multi-agent dispatch & notification hub** — built on open protocols, not another agent harness.*

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 22.5](https://img.shields.io/badge/Node.js-%3E%3D22.5-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![CI](https://github.com/baton-sh/baton/actions/workflows/ci.yml/badge.svg)](https://github.com/baton-sh/baton/actions/workflows/ci.yml)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![pnpm](https://img.shields.io/badge/pnpm-12.x-F69220?logo=pnpm&logoColor=white)](https://pnpm.io/)

</div>

---

Baton is the connective tissue between **the chat apps you already live in**, **the coding agents you already use** (T3 Code, Claude Code, Codex, Gemini CLI, and friends), and a **single issue-centric source of truth**.

A message in a chat becomes a tracked issue. That issue — with its full comment timeline and typed links to threads, PRs, docs, and runs — is compiled into context and handed to an agent over MCP, ACP, A2A, or a plain CLI/SSH driver. When the agent needs a decision, Baton asks *you* (in the chat, the terminal, or the web GUI) and fans the result back out through notifications. Every outbound action from your personal identity is draft-gated, audit-logged, and fail-closed.

- **No cloud account required.** Runs on Node ≥ 22.5 with built-in `node:sqlite` (WAL + FTS5).
- **Zero API keys to start.** Triage falls back from an LLM to a local CLI to deterministic rules.
- **Protocol-first.** Speaks MCP, ACP, A2A v1.0, the T3 Code CLI, and agent lifecycle hooks.
- **Your identity, your rules.** Personal-identity Lark/Feishu in Phase 1, with a pluggable channel SDK for Slack, Discord, GitHub, and more.

> Baton is at **v0.1.0** and moving quickly. The core issue engine, daemon, web GUI, MCP server, drivers, and Lark channel are all implemented and tested; interfaces and config may still evolve before 1.0.

## Table of contents

- [Why Baton?](#why-baton)
- [Architecture](#architecture)
- [Protocol & ecosystem matrix](#protocol--ecosystem-matrix)
- [Quickstart (5 minutes)](#quickstart-5-minutes)
- [Connect your tools](#connect-your-tools)
- [CLI tour](#cli-tour)
- [Local web GUI](#local-web-gui)
- [Monorepo packages](#monorepo-packages)
- [Documentation](#documentation)
- [Inspiration & acknowledgements](#inspiration--acknowledgements)
- [Contributing & security](#contributing--security)
- [License](#license)

---

## Why Baton?

Most "agent orchestration" tools do one of two things: they wrap a single coding agent behind a new UI, or they push your work into a hosted SaaS. Baton takes a different route — **three small, composable pillars around one issue core**, so context never gets lost when work crosses a human, a chat channel, and an agent.

### Pillar 1 — Your personal AI digital twin

Baton meets you where your team already talks. The official Phase 1 channel is **`@baton-sh/channel-lark`**, which drives [Feishu/Lark](https://github.com/larksuite/cli) through the [`lark-cli`](https://github.com/larksuite/cli) command line using **your personal identity (`lark-cli --as user`)** — not a separate bot that nobody trusts.

It covers five surfaces out of the box:

| Surface | What Baton reads / acts on |
| :--- | :--- |
| **IM** | Direct messages and group chats (mentions or all messages) |
| **Docs** | Doc/Drive comments and @-mentions across docs, sheets, bitable, wiki, files |
| **Calendar** | Events, agenda, and updates |
| **Tasks** | Tasks and task lists |
| **Base boards** | Bitable/Base table records and sprint boards |

Safety is the product, not a footnote:

- **`draft_confirm` by default** — every outbound write becomes an editable approval draft before anything is sent. Approve as-is, edit the text, or reject — from Lark, the CLI, or the web GUI.
- **Exit-10 confirmation gate** — when `lark-cli` returns exit code `10` (`confirmation_required` / high-risk write), Baton holds the action as high-risk and **never** appends `--yes` silently. It runs only after explicit `--confirm-high-risk`.
- **Self-loop immunity** — every message Baton sends is fingerprinted; inbound events carry `isSelf` and self-authored messages are skipped, so Baton can't react to its own replies.
- **No silent bot fallback** — if the `im:message.send_as_user` scope is missing, Baton fails closed and prints the exact scope-grant command instead of quietly replying as a bot.
- **Cold-start protection (`mark_latest`)** — first contact records the high-water mark and never replays history into an existing conversation.
- **Rate quotas, a global pause switch, four policy modes** (`observe_only` / `draft_confirm` / `semi_auto` / `auto_safe`), owner-only slash commands (`/dispatch`, `/approve`, `/answer`, `/pause`, `/mode` …), and a full audit log.

Want Slack, Discord, GitHub, Email, or Telegram? Channels are a tiny **`ChannelPlugin`** SDK (`start`, `stop`, `scan`, `executeAction`, `doctor`, optional `sendNotification`). Policy, approvals, quotas, storage, and routing live in core and are shared by every channel — you only adapt the surface. See [docs/CHANNELS.md](./docs/CHANNELS.md).

### Pillar 2 — Lightweight multi-agent dispatch & notification hub

Baton never replaces T3 Code, Claude Code, Codex, or Gemini CLI. It speaks **open standards** to dispatch work, track lifecycle, collect artifacts, and notify humans:

- **T3 Code native driver** — read-only discovery of T3 projects, workflows, and linked remote machines; dispatch via `t3 thread start/send` and `t3 workflow start`; surface and resolve workflow questions.
- **MCP server** — built in, over **stdio** and **Streamable HTTP** (`/mcp`), exposing issue/run tools and `baton://` resources to any MCP client.
- **ACP driver** — JSON-RPC 2.0 over stdio (local or SSH) for [Agent Client Protocol](https://agentclientprotocol.com/) agents, including `session/request_permission` → `needs_input`.
- **A2A v1.0 driver** — [Agent2Agent](https://github.com/a2aproject/A2A) remote agents via Agent Card discovery, `tasks/sendSubscribe` (SSE) or send + poll, and `input-required` answering.
- **Generic CLI/SSH driver** — wrap any command-line agent, locally or over SSH.
- **Claude / Codex / Gemini lifecycle hooks** — zero-intrusion ingestion for sessions you start manually, installed non-destructively and also exposed at `POST /api/hooks/ingest`.

Runs move through a clear lifecycle: `queued → running → needs_input → completed / failed / cancelled`. The **Notification Hub** fans events out to Lark and other channels, **ntfy**, **Bark** (iOS), the desktop (via `notify-send` / `osascript`), and **HMAC-signed webhooks** — with **stuck-run escalation** that re-alerts unanswered `needs_input` runs and runs with stale heartbeats.

### Pillar 3 — Built-in GitHub-style issue & context core

Work in chat, the CLI, the web GUI, or an automated routine all lands in the same structured core:

- **Numbered issues (`#N`)** with Markdown bodies, states (`open`, `in_progress`, `blocked`, `in_review`, `closed`), priorities, labels, assignees, **sub-issues**, and a chronological **comment timeline**.
- **Typed external links** — `lark_chat`, `lark_message`, `lark_doc`, `lark_task`, `lark_event`, `lark_base`, `t3_thread`, `t3_workflow`, `acp_session`, `a2a_task`, `cli_run`, `hook_session`, `github_issue`, `github_pr`, `url`.
- **Context compiler** — assembles an issue, its comments, and its links into a single prompt for the dispatched agent, so switching agents never drops context.
- **Local-first storage** — SQLite via Node's built-in `node:sqlite`, with **WAL** and an **FTS5** full-text index. Export/import as **JSONL**, versioned **JSON**, or a Git-friendly **Markdown directory**; import is idempotent and conflict-safe.
- **Optional PostgreSQL** — point `BATON_PG_URL` at any standard PostgreSQL 14+ instance for durable remote storage (isolated schema, idempotent migrations, single-writer daemon model).
- **Dual-mode triage ("Option C")** — turns inbound events into structured issues using a configured LLM when a key/endpoint exists, and **automatically falls back to a local CLI or deterministic rules with zero API keys**. Provider errors are caught and logged without secrets.

---

## Architecture

```mermaid
flowchart TB
  subgraph P1["Pillar 1 — Personal AI Digital Twin"]
    LARK["@baton-sh/channel-lark<br/>Feishu / Lark via lark-cli --as user<br/>IM · groups · docs · calendar · tasks · Base"]
    SDK["ChannelPlugin SDK<br/>Slack · Discord · GitHub · Email …"]
  end

  subgraph P3["Pillar 3 — GitHub-Style Issue & Context Core"]
    TRIAGE["Dual-mode triage (Option C)<br/>LLM → local CLI → rules · zero-key"]
    ISSUES["Issues #N · states · labels · sub-issues<br/>comment timeline · typed external links"]
    COMPILE["Context compiler<br/>issue + comments + links → prompt"]
    POLICY["Policy broker<br/>draft_confirm · exit-10 gate · quotas · pause"]
    STORE[("SQLite WAL + FTS5<br/>Markdown/JSONL export · optional PostgreSQL")]
  end

  subgraph P2["Pillar 2 — Agent Dispatch & Notification Hub"]
    DRIVERS["Drivers: T3 Code · ACP · A2A v1.0<br/>Generic CLI/SSH · Claude/Codex/Gemini hooks"]
    MCP["Built-in MCP server<br/>stdio + Streamable HTTP /mcp"]
    HUB["Notification hub<br/>channels · ntfy · Bark · desktop · HMAC webhooks"]
  end

  subgraph UI["Interfaces"]
    CLI["baton CLI"]
    WEB["Local web GUI<br/>127.0.0.1:8799"]
  end

  LARK <-->|"ChannelEnvelope / policy-gated action"| POLICY
  SDK <--> POLICY
  TRIAGE --> ISSUES
  ISSUES <--> STORE
  ISSUES --> COMPILE
  COMPILE -->|"DispatchRequest"| DRIVERS
  DRIVERS -->|"RunEvent / progress"| ISSUES
  MCP <--> ISSUES
  DRIVERS --> HUB
  HUB -->|"push notifications"| LARK
  CLI <--> ISSUES
  CLI <--> DRIVERS
  WEB <--> ISSUES
  WEB <--> DRIVERS
```

The full design principles and package boundaries live in [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md).

---

## Protocol & ecosystem matrix

Baton is a **peer that speaks each protocol natively** — sometimes as a server, sometimes as a client.

| Protocol / integration | Baton's role | Transport | What it carries | Best for |
| :--- | :--- | :--- | :--- | :--- |
| **[MCP](https://modelcontextprotocol.io/)** | **Server** — Baton exposes tools & resources | stdio; Streamable HTTP at `/mcp` | `issue_*`, `run_*`, `hub_notify` tools; `baton://issues/*` and `baton://runs/active` resources | Let Claude Code, Cursor, Gemini CLI, OpenCode, etc. read/write issues and report run status |
| **[ACP](https://agentclientprotocol.com/)** | **Client** — Baton drives the agent | JSON-RPC 2.0 over stdio, local or over SSH | `initialize`, `session/new`, `session/prompt`, streamed `session/update`, `session/request_permission`, `session/cancel` | Headless control of ACP-compatible coding agents |
| **[A2A v1.0](https://github.com/a2aproject/A2A)** | **Client** — Baton calls remote agents | HTTP JSON-RPC + SSE; Agent Card discovery | `GET /.well-known/agent-card.json` (fallback `agent.json`), `SendMessage`/`SendStreamingMessage` & legacy `tasks/*` | Dispatching to remote/cloud Linux-Foundation A2A agents |
| **T3 Code** (native) | **Client + read-only discovery** | `t3` CLI, read-only `statev2.sqlite`, workflows | Projects, threads, workflows, remote environments, workflow questions/signals | First-class T3 Code threads and workflows |
| **Lifecycle hooks** | **Ingest endpoint** — Baton receives events | Settings-file hooks → stdin JSON; `POST /api/hooks/ingest` | Normalized Claude/Codex/Gemini hook events → runs + notifications | Tracking sessions you start manually, with no agent wrapping |
| **Generic CLI / SSH** | **Client** | argv subprocess, local or `sshHost` | Any CLI agent's stdout/exit/heartbeat | Bring-your-own-agent escape hatch |

Concurrency is bounded by `drivers.maxConcurrentRuns` (default `4`) and `drivers.maxConcurrentPerWorkspace` (default `2`). See [docs/PROTOCOLS.md](./docs/PROTOCOLS.md) for the complete tool/resource/driver reference.

---

## Quickstart (5 minutes)

**Requirements:** [Node.js](https://nodejs.org/) **22.5+** (22 LTS / 24 / 26 recommended; FTS5 is built in) and **pnpm 12+** (the repo pins `pnpm@12.26.0`). Git is required to clone.

```bash
# 1. Clone and build
git clone https://github.com/baton-sh/baton.git
cd baton
pnpm install
pnpm build            # tsc -b -> packages/*/dist

# 2. Initialize config and detect local tools / API keys
pnpm baton init       # creates config/baton.yaml, workspaces.yaml, routines.yaml, persona.md
pnpm baton doctor     # storage, triage, drivers, channels health report

# 3. Create your first issue (works with or without the daemon running)
pnpm baton issue create "Fix flaky reconnect" \
  --body "The reconnect test times out under load." \
  --priority high --label bug

# 4. Start the daemon, REST/SSE API, web GUI, and HTTP MCP endpoint
pnpm baton daemon start
```

Then open **<http://127.0.0.1:8799>** for the local web GUI. The HTTP MCP endpoint is available at `http://127.0.0.1:8799/mcp`.

> `pnpm baton <args>` runs the built CLI (`node packages/cli/dist/bin.js`). If you install the published `@baton-sh/cli` package globally, replace `pnpm baton` with `baton`.

A few things to try next:

```bash
pnpm baton issue list                 # FTS-capable issue table
pnpm baton dispatch 1 --to t3:backend-api  # hand issue #1 to a driver
pnpm baton runs list                   # watch agent runs
pnpm baton approvals list              # review gated outbound actions
```

For remote access to the loopback-only GUI, use SSH forwarding rather than exposing the port:

```bash
# Replace <ssh-host> with your SSH host alias or a user/host pair
ssh -L 8799:127.0.0.1:8799 <ssh-host>
# Then open http://127.0.0.1:8799 locally
```

### Optional: connect your personal Lark/Feishu identity

Install [`lark-cli`](https://github.com/larksuite/cli), complete the personal login, and grant the user-send scope:

```bash
lark-cli auth login
lark-cli auth status

# One-time scope grant for sending messages AS YOU (device authorization flow)
lark-cli auth login --scope "im:message.send_as_user" --no-wait --json
```

Enable the channel in `config/baton.yaml` (or run `pnpm baton init --enable-lark` on a fresh checkout):

```yaml
channels:
  lark:
    enabled: true
    identity: user
    allowBotFallbackOnMissingUserSendScope: false   # fail closed, never silently use the bot
    watchedChats:
      - chatId: oc_your_chat_id
        name: Engineering
        engageMode: mention_only                    # mention_only | all | disabled
```

Then verify with the read-only diagnostic:

```bash
pnpm baton channel lark doctor
pnpm baton channel scan lark          # safe dry-run; does not advance watermarks
pnpm baton channel scan lark --dispatch
```

The full five-domain setup, event subscriptions, owner commands, and safety model are in [docs/CHANNELS.md](./docs/CHANNELS.md).

### Optional: register Baton as an MCP server

For any MCP client that spawns a local process — e.g. Claude Code's `.mcp.json`:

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

From a source checkout without a global install, point the client at the built entrypoint instead:

```json
{
  "mcpServers": {
    "baton": {
      "command": "node",
      "args": ["/absolute/path/to/baton/packages/cli/dist/bin.js", "mcp", "serve"]
    }
  }
}
```

Or run the standalone Streamable-HTTP MCP server:

```bash
pnpm baton mcp serve --transport http --host 127.0.0.1 --port 8799
```

The ten MCP tools (`issue_list`, `issue_get`, `issue_create`, `issue_comment`, `issue_update`, `issue_link`, `run_report_progress`, `run_request_input`, `run_complete`, `hub_notify`) and three resources are documented in [docs/PROTOCOLS.md](./docs/PROTOCOLS.md).

---

## CLI tour

Every command is defined in [`packages/cli/src/program.ts`](./packages/cli/src/program.ts). The global flags `--config-dir <dir>`, `--data-dir <dir>`, and `--json` are accepted on the root command (use `baton --json <command>`). Commands talk to a running daemon when one is up and otherwise run against the local core directly.

### Setup & health

```bash
baton init [--force] [--enable-lark]
baton doctor                 # storage + triage + drivers + channels
baton --json doctor          # machine-readable report
baton workspaces             # configured and auto-discovered workspaces
baton --version
```

### Issues

```bash
baton issue create <title> \
  [-b, --body <markdown>] [-p, --priority low|medium|high|urgent] \
  [-l, --label <labels...>] [-w, --workspace <id>] \
  [--parent <number>] [--assignee <names...>]

baton issue list [-s, --state open|in_progress|blocked|in_review|closed|all] \
  [-l, --label <label>] [-w, --workspace <id>] [-q, --search <fts>] [--limit 50]

baton issue view <number>
baton issue edit <number> [--title ...] [--state ...] [--priority ...] \
  [--workspace ...] [--add-label <labels...>] [--remove-label <labels...>]
baton issue comment <number> [body] [-b, --body <text|->]
baton issue close <number>
baton issue reopen <number>
baton issue link <number> -k, --kind <kind> --id <externalId> [--url <url>] [--title <title>]

baton issue export [-f, --format jsonl|json|markdown] [-o, --out <path>]
baton issue import <file>     # idempotent; JSONL or versioned JSON bundle
```

### Dispatch & runs

```bash
baton dispatch <issueNumber> \
  [--to <driver:target>] [-w, --workspace <id>] \
  [--workflow <name>] [--env <environmentId>] [-p, --prompt <text>]
# e.g. baton dispatch 42 --to t3:backend-api -p "Use the retry helper"

baton runs list [--issue <number>] [--status queued|running|needs_input|completed|failed|cancelled|active|all] [--limit 30]
baton runs view <runId>
baton runs answer <runId> <answer...>
baton runs cancel <runId>
baton runs watch              # live SSE stream of run/notification events
```

### Approvals

```bash
baton approvals list [-s, --status pending|approved|rejected|executed|failed|expired|all]
baton approvals approve <id> [--edit "<revised draft>"] [--confirm-high-risk]
baton approvals reject <id>
```

### Channels

```bash
baton channel list
baton channel doctor [channel]
baton channel scan [channel] [--domains im calendar task base docs] [--dispatch] [--dry-run]
baton channel lark doctor
baton channel lark scan [--domains ...] [--dispatch]
```

`channel scan` is a safe read-only dry run by default and does not advance watermarks; pass `--dispatch` to ingest and triage the found events.

### Hooks & notifications

```bash
baton hook install <claude|codex|gemini> [--dry-run] [--config-path <path>] [--bin <path>]
baton hook ingest [-s, --source claude|codex|gemini|generic]   # JSON on stdin

baton notify "<title>" "<body...>" [--severity info|action_required|success|error] [--issue <number>]
```

### MCP, daemon & service

```bash
baton mcp serve [--transport stdio|http] [--host 127.0.0.1] [--port 8799]

baton daemon start [--host <host>] [--port <port>] [--no-web]
baton daemon status
baton daemon pause | resume
baton daemon mode <observe_only|draft_confirm|semi_auto|auto_safe>

baton service print [--platform linux|darwin]
baton service install | status | uninstall   # systemd --user or macOS launchd

baton completions <bash|zsh|fish>
```

The service generator renders a hardened `systemd --user` unit (`NoNewPrivileges=true`, canonical Node path, sanitized `PATH`) or a `launchd` plist. Full deployment, linger, secret drop-ins, and remote-access guidance are in [docs/OPERATIONS.md](./docs/OPERATIONS.md).

---

## Local web GUI

The web package (`@baton-sh/web`) serves a dependency-light Hono REST/SSE API and a GitHub-Issues-style dashboard at `http://127.0.0.1:8799`. It is loopback-bound by default and updates live over `/api/events` (SSE); the UI is server-rendered HTML plus vanilla JavaScript, so there is no separate frontend bundler or dev server.

- **Issues tab** — filterable issue list, Markdown issue detail with the full **comment timeline**, typed external links, sub-issues, labels/priorities, and a **dispatch bar** to send the issue to a driver/target (T3, ACP, A2A, CLI) with an optional extra prompt. Create and edit issues in a dialog.
- **Agent Runs tab** — a **live monitor** of queued/running/`needs_input` runs with heartbeats and streamed progress; answer blocked runs or cancel them inline.
- **Approvals tab** — the **draft editor** for outbound channel actions: read the proposed message, edit the text, approve (with the explicit high-risk confirmation for exit-10 writes), or reject.
- **Channels & System tab** — channel health and remediation from `doctor`, read-only scans, storage/triage/driver status, policy-mode switch, and the global **Pause** kill switch.
- **Live chrome** — connection status pill, policy selector, pause button, and light/dark theme.

The same server mounts the HTTP MCP endpoint at `/mcp` and exposes `GET /api/audit` for review of approvals, commands, hook ingestion, and deliveries.

---

## Monorepo packages

pnpm workspace with strict TypeScript project references (`pnpm build` runs `tsc -b`; CI typechecks, builds, and tests on Node 22 and 24).

| Package | What it contains |
| :--- | :--- |
| [`@baton-sh/core`](./packages/core) | Domain types, Zod config/schema, storage (SQLite WAL + FTS5 and PostgreSQL), `IssueService`, context compiler, dual-mode triage, router, `PolicyBroker`, `NotificationHub`, and the daemon orchestration. |
| [`@baton-sh/drivers`](./packages/drivers) | T3 Code, ACP, A2A v1.0, and generic CLI/SSH drivers plus the Claude/Codex/Gemini hook installer and event normalizer. |
| [`@baton-sh/mcp-server`](./packages/mcp-server) | Standard MCP server with the ten issue/run/notification tools and `baton://` resources over stdio and Streamable HTTP. |
| [`@baton-sh/channel-lark`](./packages/channel-lark) | Official Feishu/Lark digital-twin channel built on `lark-cli --as user` (IM, docs, calendar, tasks, Base) with hybrid event-bus + poller ingestion. |
| [`@baton-sh/web`](./packages/web) | Local Hono REST/SSE server, `/mcp` HTTP mount, and the offline GitHub-Issues-style GUI. |
| [`@baton-sh/cli`](./packages/cli) | The `baton` executable: interactive `init`, all command groups above, JSON output, shell completions, and systemd/launchd service generation. |

```bash
pnpm test          # vitest run
pnpm typecheck     # tsc --noEmit across the workspace
pnpm build         # emit every package's dist/
```

---

## Documentation

| Guide | What it covers |
| :--- | :--- |
| [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) | Three-pillar design, principles, Mermaid diagram, package boundaries |
| [docs/PROTOCOLS.md](./docs/PROTOCOLS.md) | MCP tools/resources, ACP & A2A flows, T3 driver, hooks, plugin contracts |
| [docs/CHANNELS.md](./docs/CHANNELS.md) | `ChannelPlugin` SDK, full Lark setup, safety model, owner slash commands |
| [docs/OPERATIONS.md](./docs/OPERATIONS.md) | Install, config/env, SQLite/Postgres, triage, notifications, services, troubleshooting, security checklist |
| [config/baton.example.yaml](./config/baton.example.yaml) | Annotated configuration template |
| [CONTRIBUTING.md](./CONTRIBUTING.md) | Development setup, testing, and PR guidelines |
| [SECURITY.md](./SECURITY.md) | Vulnerability reporting and the security model |
| [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) | Community code of conduct |

---

## Inspiration & acknowledgements

Baton stands on the shoulders of open standards and the agent-tooling community:

- [`larksuite/cli`](https://github.com/larksuite/cli) — the personal-identity Feishu/Lark CLI that powers the official channel.
- [Model Context Protocol](https://modelcontextprotocol.io/) — the open tool/resource standard implemented by Baton's MCP server.
- [Agent Client Protocol](https://agentclientprotocol.com/) — the JSON-RPC protocol behind Baton's ACP driver.
- [Agent2Agent (A2A) v1.0](https://github.com/a2aproject/A2A) — the Linux Foundation agent-interoperability protocol used by the A2A driver.
- [Hono](https://hono.dev/), [Commander](https://github.com/tj/commander.js), [Zod](https://zod.dev/), and [Croner](https://github.com/Hexagon/croner) — the web server, CLI framework, schema validation, and scheduling foundations.
- The broader community's ideas on issue-centric agent coordination and notifications, explored by projects such as `beads`, `vibe-kanban`, `agent-orchestrator`, `openai/symphony`, and `agent-notify` / `ccnotify`.

Thank you to every maintainer and contributor whose work informed this design.

---

## Contributing & security

Contributions are welcome — bug reports, docs improvements, new channel/driver plugins, and core work. Please read [CONTRIBUTING.md](./CONTRIBUTING.md) and the [Code of Conduct](./CODE_OF_CONDUCT.md) before opening a PR. Large changes are best discussed in an issue first.

**Security:** Baton can act through your personal accounts, so safe-by-default behavior is central. Please **do not open a public issue** for vulnerabilities — follow the private reporting process in [SECURITY.md](./SECURITY.md).

## License

Released under the [MIT License](./LICENSE) © 2026 Baton Contributors.
