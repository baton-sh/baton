# Baton Architecture

**Baton** (*Pass the baton across humans, issues, and coding agents*) is an open-source, CLI-first **AI Digital Twin**, **Issue-Centric Context Hub**, and **Lightweight Multi-Agent Dispatch & Notification Hub**.

## Three Pillars

```mermaid
flowchart TB
  subgraph P1["Pillar 1: Digital Twin & Channel Plugins"]
    Lark["@baton-sh/channel-lark\n(Feishu/Lark via lark-cli --as user)"]
    Future["Future Channels\n(Slack, Discord, GitHub, Email)"]
  end

  subgraph P3["Pillar 3: Built-in GitHub-Style Issue & Context Core"]
    Issues["Issues (#N), Labels, States, Sub-Issues\nComment Timeline & External Links"]
    Triage["Dual-Mode Triage Engine\n(Lightweight LLM API -> Rules/CLI Fallback)"]
    Compiler["Context Compiler\n(Issue + Comments + Links -> Prompt)"]
    Storage["SQLite (WAL + FTS5 + Export/Import)\nor Optional Standard PostgreSQL"]
    Policy["Policy Broker\n(Draft-Confirm, Exit-10 Gate, Rate Quotas)"]
  end

  subgraph P2["Pillar 2: Lightweight Agent Dispatch & Notification Hub"]
    T3["T3 Code Driver\n(Threads, Workflows, Remote Environments)"]
    ACP["ACP Driver\n(Agent Client Protocol JSON-RPC stdio)"]
    A2A["A2A v1.0 Driver\n(Remote Agent Card + SSE)"]
    CLI["Generic CLI / SSH Driver"]
    Hooks["Agent Hooks Ingest\n(Claude, Codex, Gemini)"]
    MCP["Built-in MCP Server\n(stdio + Streamable HTTP /mcp)"]
    Notify["Notification Hub\n(Channels, ntfy, Bark, Desktop, Webhooks)"]
  end

  subgraph UI["Interfaces"]
    BatonCLI["baton CLI (Commander + JSON + Completions)"]
    WebGUI["Local Web GUI (GitHub-Style Issues + Runs + Approvals)"]
  end

  P1 <-->|ChannelEnvelope / Policy-Gated Action| P3
  Triage --> Issues
  Issues --> Compiler
  Issues <--> Storage
  Policy --> P1
  Compiler -->|DispatchRequest| P2
  P2 -->|RunEvent / MCP Tools / Hooks| Issues
  P2 --> Notify
  Notify --> P1
  UI <--> P3
  UI <--> P2
```

## Design Principles

1. **Issue-as-Anchor**: Every piece of work—whether born in Feishu, CLI, GUI, or an automated routine—lives as a structured Issue (`#N`) with a chronological Comment Timeline and typed External Links (`lark_*`, `t3_thread`, `t3_workflow`, `acp_session`, `a2a_task`, `github_pr`, etc.). Switching agents never drops context.
2. **Protocol-First, Never a Heavy Agent Harness**: Baton never replaces T3 Code, Claude Code, Codex, or Gemini CLI. It speaks open protocols (**MCP**, **ACP**, **A2A v1.0**, **T3 CLI**, **Agent Lifecycle Hooks**) to dispatch tasks, track lifecycle (`queued` -> `running` -> `needs_input` -> `completed`/`failed`), collect artifacts, and notify humans.
3. **Human-Safe Digital Twin**: Outbound personal actions default to `draft_confirm`, cold-start defaults to `mark_latest`, high-risk writes (`exit 10`) strictly require human confirmation, self-sent messages are ignored to prevent feedback loops, and user identity (`--as user`) never silently falls back to a bot identity.
4. **Zero-Config Local-First with Clean Scale-Out**: Runs out of the box on Node >= 22.5 with built-in `node:sqlite` + FTS5 and zero API keys required (Option C dual-mode triage gracefully falls back from LLM API to deterministic rules/local CLI). Optionally connects to any standard PostgreSQL instance via `BATON_PG_URL`.
5. **Clean Package Boundaries**:
   - `@baton-sh/core`: Pure domain types, config, storage (SQLite + Postgres), IssueService, ContextCompiler, Dual-Mode Triage, Router, PolicyBroker, NotificationHub, BatonDaemon.
   - `@baton-sh/drivers`: T3 Code, ACP, A2A v1.0, Generic CLI/SSH, and Claude/Codex/Gemini Hook Ingest & Installer.
   - `@baton-sh/mcp-server`: Standard MCP Server (`stdio` and Streamable HTTP).
   - `@baton-sh/channel-lark`: Official Feishu/Lark digital twin channel plugin.
   - `@baton-sh/web`: Local Hono REST/SSE server, `/mcp` HTTP mount, and offline GitHub-Issues-style GUI.
   - `@baton-sh/cli`: `baton` executable, interactive `init`, formatting, completions, and `systemd`/`launchd` service generator.
