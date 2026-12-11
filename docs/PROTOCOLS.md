# Baton Protocols & Extension Specification

Baton builds on open industry standards rather than bespoke agent wrappers.

## 1. Built-in MCP Server (`@baton-sh/mcp-server`)

Any MCP-capable coding agent (T3 Code, Claude Code, Codex, Gemini CLI, Cursor, OpenCode) can connect to Baton via:

- **Stdio**: `baton mcp serve`
- **Streamable HTTP**: `POST http://127.0.0.1:8799/mcp` (when `baton daemon start` is running)

### Exposed MCP Tools

| Tool | Purpose |
| :--- | :--- |
| `issue_list` | List/search Baton issues by state, label, workspace, priority, or FTS query |
| `issue_get` | Fetch full Issue `#N` including comments, external links, and linked runs |
| `issue_create` | Create a new issue (or sub-issue via `parentIssueNumber`) |
| `issue_comment` | Post a Markdown progress/question/resolution comment to an issue |
| `issue_update` | Update state, labels, priority, assignees, or workspace |
| `issue_link` | Attach external links (GitHub PR, commit, doc URL, external task ID) |
| `run_report_progress` | Update heartbeat and append progress on an active `AgentRun` |
| `run_request_input` | Mark a run `needs_input`, comment the question, and alert the user via `NotificationHub` |
| `run_complete` | Mark a run `completed` or `failed` with summary and artifacts, notifying the user |
| `hub_notify` | Send a direct notification across configured sinks (channel, ntfy, Bark, desktop, webhook) |

### Exposed MCP Resources

- `baton://issues/open` — JSON summary of open/active issues
- `baton://issues/{number}` — Compiled Markdown context for Issue `#N`
- `baton://runs/active` — JSON summary of queued, running, and `needs_input` runs

## 2. Agent Client Protocol (ACP) Driver (`@baton-sh/drivers`)

Implements JSON-RPC 2.0 over `stdio` (local process or over SSH):

1. `initialize` — negotiates protocol version and client capabilities
2. `session/new` — creates a session in `workspacePath`, passing Baton's MCP server endpoint when configured
3. `session/prompt` — delivers the compiled Issue context
4. Incoming `session/update` notifications stream agent text chunks, tool calls, and plans into `RunEvent`
5. Incoming `session/request_permission` requests either auto-approve (when explicitly enabled per agent) or transition the run to `needs_input` and wait for human resolution via `baton runs answer`, Web GUI, or Channel reply
6. `session/cancel` cancels an active turn cleanly

## 3. Agent2Agent (A2A v1.0) Driver (`@baton-sh/drivers`)

Connects to remote/cloud HTTP agents implementing Linux Foundation A2A:

1. Discovers capabilities via `GET <baseUrl>/.well-known/agent.json` (Agent Card)
2. Dispatches tasks via JSON-RPC `tasks/sendSubscribe` (SSE stream) or `tasks/send` + `tasks/get` polling
3. Maps A2A lifecycle (`submitted`, `working`, `input-required`, `completed`, `failed`, `canceled`) to Baton `RunStatus`
4. Supports answering `input-required` tasks (`tasks/send` with existing `taskId`) and cancelling (`tasks/cancel`)
5. Reads optional bearer token exclusively from configured environment variables

## 4. T3 Code Native Driver (`@baton-sh/drivers`)

- **Read-only discovery**: reads T3 projects from `statev2.sqlite` (`{ readOnly: true }`), `server-runtime.json`, `~/.t3/workflows/*.ts`, and linked remote machines via `t3 environment list`.
- **Dispatch**: `t3 thread start` / `t3 thread send` (stdin prompt) or `t3 workflow start`.
- **Interactive questions**: polls `t3 workflow questions` to surface waiting workflow prompts as `needs_input` notifications and resolves them via `t3 workflow signal`.

## 5. Agent Lifecycle Hooks (`@baton-sh/drivers`)

Zero-intrusion notification & status ingestion for manually started sessions:

- `baton hook install claude|codex|gemini [--dry-run]` installs non-destructive hooks into the target tool's settings file.
- `baton hook ingest --source claude|codex|gemini|generic` reads JSON on `stdin`, normalizes into `NormalizedHookEvent`, updates/creates an `AgentRun` (auto-linked to `BATON_ISSUE` if set), and triggers `NotificationHub`.
- Also exposed over HTTP at `POST /api/hooks/ingest`.

## 6. Authoring Custom Channel or Driver Plugins

- **Channel Plugin**: implement `ChannelPlugin` from `@baton-sh/core` (`start`, `stop`, `scan`, `executeAction`, `doctor`, optional `sendNotification`).
- **Agent Driver**: implement `AgentDriver` from `@baton-sh/core` (`doctor`, `dispatch`, optional `discoverWorkspaces`, `poll`, `answer`, `cancel`).
