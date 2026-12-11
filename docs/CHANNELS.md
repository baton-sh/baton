# Channels

Channels are Baton's **pluggable boundary between people and the issue core**. A channel adapts an external
system — Feishu/Lark, Slack, Discord, GitHub, email, Telegram, or anything else — into one common event
shape (`ChannelEnvelope`) and executes policy-gated actions (`ChannelAction`) back through the same
interface.

The official Phase 1 channel is **`@baton-sh/channel-lark`**, which drives Feishu/Lark through the
[`lark-cli`](https://github.com/larksuite/cli) command line using your **personal identity (`--as user`)**.
This guide covers the plugin contract, the complete Lark setup, its safety model and owner commands, and
how to author your own channel.

- Architecture overview: see [`ARCHITECTURE.md`](./ARCHITECTURE.md)
- Agent/MCP protocols: see [`PROTOCOLS.md`](./PROTOCOLS.md)
- Deployment & service management: see [`OPERATIONS.md`](./OPERATIONS.md)

---

## 1. The `ChannelPlugin` contract

Every channel implements `ChannelPlugin` from `@baton-sh/core`
(`packages/core/src/types/channels.ts`). The interface is small on purpose: a channel only has to
**read events**, **perform actions**, and **report health**. Policy, approvals, quotas, storage, and
routing live in the core and are shared by every channel.

```ts
export interface ChannelPlugin {
  /** Stable machine name, e.g. "lark" or "slack". Extensible string union. */
  readonly kind: ChannelKind;
  /** Human-readable name shown in the web GUI and doctor output. */
  readonly displayName: string;

  /** Start long-lived ingest (event bus / webhook listener / pollers). */
  start(onEvent: (event: ChannelEnvelope) => Promise<void>): Promise<void>;

  /** Stop ingest and release child processes / timers. */
  stop(): Promise<void>;

  /** One-shot read-only scan, used by `baton channel scan` and routines. */
  scan(options?: ChannelScanOptions): Promise<ChannelScanResult>;

  /** Execute a policy-approved action. Must be safe to retry after approval. */
  executeAction(
    action: ChannelAction,
    options?: ActionExecutionOptions,
  ): Promise<ActionExecutionResult>;

  /** Non-destructive health + remediation report for `baton channel doctor`. */
  doctor(): Promise<ChannelDoctorReport>;

  /** Optional one-way push sink used by the Notification Hub. */
  sendNotification?(text: string, meta?: Record<string, unknown>): Promise<boolean>;
}
```

### The shared event shape

Inbound traffic is normalized to `ChannelEnvelope`:

```ts
export interface ChannelEnvelope {
  eventId: string;            // Idempotency key for the upstream event
  channel: ChannelKind;      // "lark" | "slack" | ...
  domain: InboundDomain;     // im_dm | im_group | doc_comment | calendar | task | board | webhook
  sourceRef: string;         // Stable upstream object id (chat/message/doc/...)
  threadKey: string;         // Conversation/thread grouping key
  senderId: string;
  senderName: string;
  isSelf: boolean;           // TRUE for messages Baton itself sent -> self-loop immunity
  isMentioned: boolean;
  text: string;
  title?: string;
  timestamp: string;         // ISO-8601
  externalLinks: Array<{ kind: ExternalLinkKind; externalId: string; url?: string; title?: string }>;
  meta: Record<string, unknown>;
  raw?: Record<string, unknown>;
}
```

Outbound writes are described as a `ChannelAction` and **never executed directly from a scan**. They flow
through the `PolicyBroker` first:

```
channel.scan() / start(onEvent)
        │  ChannelEnvelope
        ▼
  Router + Dual-Mode Triage  ──►  Issue (#N) + Comment timeline
        │
        ▼
  Context Compiler ──► Agent driver (T3 / ACP / A2A / CLI / Hook)
        │
        ▼
  PolicyBroker.propose(ChannelAction)
        │  (mode, high-risk gate, quota, pause, TTL)
        ▼
  human approval  ──►  channel.executeAction(action, { confirmed, editedText })
        │
        ▼
  sendNotification() / Notification Hub (ntfy, Bark, webhook, desktop, channels)
```

Key supporting types:

| Type | Purpose |
| :--- | :--- |
| `ChannelAction` | `actionType`, `targetRef`, `previewText`, editable text/field, `highRisk`, `requiresConfirm`, `payload`. |
| `ActionExecutionOptions` | `{ confirmed?, editedText?, dryRun? }`. A high-risk action only proceeds with `confirmed: true`. |
| `ActionExecutionResult` | `{ ok, requiresConfirm?, externalMessageId?, output?, error? }`. |
| `ChannelDoctorReport` | `{ channel, enabled, healthy, identity?, warnings[], remediation[], details? }`. |
| `ChannelScanOptions` | `{ domains?, dryRun?, dispatch? }`. |

`ChannelKind` is an extensible string union (`"lark" | "slack" | "discord" | "github" | "webhook" | "cli" | (string & {})`),
so a custom plugin does not need to modify core types.

---

## 2. Official channel: `@baton-sh/channel-lark`

The Lark channel is a **hybrid scanner** built on `lark-cli`. It works with your personal Feishu/Lark
account (`--as user`), so Baton can read and write the same chats, docs, calendars, tasks, and boards you
already use — with every outbound action gated by the policy broker.

### 2.1 What it covers — five domains

| Domain (`InboundDomain`) | Surface | Adapter | Ingest | Default poll interval |
| :--- | :--- | :--- | :--- | :--- |
| `im_dm` / `im_group` | Direct messages and group chats (mentions and/or all messages) | `adapters/im.ts` | `im.message.receive_v1` event bus + IM poller | `pollIntervals.imSeconds` (default `20`) |
| `doc_comment` | Doc/Drive comments and @-mentions (`docx`, `doc`, `sheet`, `bitable`, `wiki`, `file`) | `adapters/docs.ts` | `drive.notice.comment_add_v1` + docs poller | `pollIntervals.docsSeconds` (default `90`) |
| `calendar` | Calendar events, agenda, updates | `adapters/calendar.ts` | calendar poller | `pollIntervals.calendarSeconds` (default `120`) |
| `task` | Tasks and task lists | `adapters/task.ts` | `task.task.update_user_access_v2` + task poller | `pollIntervals.taskSeconds` (default `60`) |
| `board` | Base (Bitable) board/table records | `adapters/base.ts` | base poller | `pollIntervals.baseSeconds` (default `120`) |

The channel is **hybrid by design**: the real-time event bus (`eventBusEnabled: true`) streams changes
when the relevant event subscriptions are ready, and the per-domain pollers provide a seamless fallback
when an event key is not subscribed or is `blocked`. `baton channel lark doctor` reports the readiness of
each event key and prints the one-click subscription remediation when needed.

Watched targets are explicit and opt-in:

- `watchedChats` — `{ chatId, name?, workspaceId?, engageMode }` where `engageMode` is
  `mention_only` (default), `all`, or `disabled`.
- `watchedDocs` — `{ token, fileType, title?, workspaceId? }` with `fileType` one of
  `docx | doc | sheet | bitable | wiki | file`.
- `watchedBases` — `{ baseToken, tableId, title?, workspaceId? }`.
- `watchedTasklists` — list of task-list GUIDs.
- `calendarId` — calendar to scan (defaults to `"primary"`).

### 2.2 Prerequisites

- Node.js **22.5+** (the built-in `node:sqlite` module is used by the core; current Node 22 LTS / 24 /
  26 are recommended).
- The `lark-cli` binary installed and on `PATH`. Verify with `lark-cli --version`.
- A Feishu/Lark account you can log in to interactively (the device/DPoP OAuth flow).
- Baton installed or built from the repository:

```bash
# From a source checkout of baton-sh/baton
pnpm install
pnpm build
pnpm baton init          # creates ./config/baton.yaml and friends and detects lark-cli/t3/keys
```

If you installed the published CLI, replace `pnpm baton ...` with `baton ...` below.

### 2.3 Authenticate `lark-cli` as your user

First complete the normal personal login:

```bash
lark-cli auth login
lark-cli auth status
```

Baton sends every Lark command with `--as user` (unless `channels.lark.identity` is set to `bot`).
Sending messages **as you** requires the `im:message.send_as_user` scope in addition to the read scopes
`lark-cli` requests during login. If that scope is missing, grant it with the one-time device
authorization flow:

```bash
lark-cli auth login --scope "im:message.send_as_user" --no-wait --json
```

The command returns a JSON payload with a verification URL/code. Open the URL, approve the scope, and
then complete the flow as prompted by `lark-cli`. This exact command is also the remediation string that
Baton prints from the doctor report and from `LarkMissingScopeError`.

> Scope names are case-sensitive and use colon notation (`im:message.send_as_user`). Baton never asks
> for more than the scopes the configured domains need; you can grant additional read scopes later with
> the same `auth login --scope ...` form.

### 2.4 Enable and configure the channel

`baton init` copies `config/baton.example.yaml` to `config/baton.yaml` (keeping `channels.lark.enabled: false`
by default). Pass `--enable-lark` to enable it during initialization, or set the Lark block explicitly as follows:

```yaml
channels:
  lark:
    enabled: true
    binary: lark-cli
    identity: user
    # Fail closed: never silently downgrade a missing user-send scope to the bot identity.
    allowBotFallbackOnMissingUserSendScope: false
    # Default true in the schema/runtime: inject LARK_CLI_NO_PROXY=1 for every lark-cli child.
    noProxy: true
    # Optional owner identity. Prefer setting it in your local, git-ignored baton.yaml.
    # ownerOpenId: ou_your_open_id
    eventBusEnabled: true

    pollIntervals:
      imSeconds: 20
      calendarSeconds: 120
      taskSeconds: 60
      baseSeconds: 120
      docsSeconds: 90

    watchedChats:
      - chatId: oc_acme_platform
        name: Platform Engineering
        workspaceId: infra-ops
        engageMode: mention_only     # mention_only | all | disabled
      - chatId: oc_acme_backend
        name: Backend API
        workspaceId: backend-api
        engageMode: mention_only

    watchedDocs:
      - token: docx_acme_runbook
        fileType: docx
        title: Service Runbook
        workspaceId: backend-api

    watchedBases:
      - baseToken: bas_acme_board
        tableId: tbl_acme_tasks
        title: Sprint Board
        workspaceId: frontend-web

    watchedTasklists:
      - tls_acme_engineering
    calendarId: primary
```

All keys above mirror `LarkChannelConfig` in
`packages/core/src/types/config.ts`; the Zod defaults live in
`packages/core/src/config/schema.ts`.

### 2.5 Verify with doctor

Run the read-only Lark diagnostic:

```bash
baton channel lark doctor
```

> Depending on the CLI build, the same check is exposed as `baton channel doctor lark`;
> `baton channel doctor` reports every configured channel and `baton doctor` adds storage, triage, and
> driver checks.

The report checks, among other things:

1. `lark-cli` is installed and executable (`binary`, default `lark-cli`).
2. The **personal identity** (`--as user`) is available and its token is valid.
3. The **`im:message.send_as_user`** scope is granted. If missing, it prints the exact remediation:

   ```text
   lark-cli auth login --scope "im:message.send_as_user" --no-wait --json
   ```

4. Each real-time event key's readiness (`drive.notice.comment_add_v1`,
   `task.task.update_user_access_v2`, `im.message.receive_v1`) and whether the poller fallback is active.
5. Watched targets and poll intervals resolve correctly.

You can also run the aggregate health check, which covers storage, triage, drivers, and all channels:

```bash
baton doctor
baton channel list                  # configured channels and enabled state
baton channel scan lark             # one read-only scan; dry-run by default
baton channel scan lark --dispatch  # ingest and triage the found events
```

`channel scan <channel>` accepts `--domains im calendar task base docs` to restrict the scan and is
safe by default (it does not advance watermarks); pass `--dispatch` to ingest results.

The global `--json` flag emits machine-readable output (for example `baton --json doctor`).

### 2.6 Why `LARK_CLI_NO_PROXY=1` is the default

Every `lark-cli` child process spawned by the channel runs with `LARK_CLI_NO_PROXY=1` unless
`channels.lark.noProxy` is explicitly `false` (the runner applies this whenever `noProxy !== false`, and
the schema default is `true`):

```ts
// packages/channel-lark/src/cli-runner.ts
if (this.config.noProxy !== false) env.LARK_CLI_NO_PROXY = "1";
else delete env.LARK_CLI_NO_PROXY;
```

This is a **credential-hygiene and reliability default**, not a network restriction on Baton itself:

- `lark-cli` holds a personal OAuth/DPoP token and sends it (plus the request) to Lark API endpoints.
  Ambient `HTTP_PROXY` / `HTTPS_PROXY` variables (from a shell profile, VPN, or local relay) would route
  that traffic through an intermediate proxy. Setting `LARK_CLI_NO_PROXY=1` tells `lark-cli` to connect
  directly to the Lark endpoints, so personal credentials are not handed to an unrelated proxy and
  proxy/TLS/region failures cannot break the channel.
- It also prevents a common failure where a general-purpose proxy routes domestic Lark endpoints through
  an overseas exit and the API rejects the request.

If your network **requires** an explicit proxy to reach Lark (for example an isolated corporate egress
proxy), set `noProxy: false`. Baton then removes the hard no-proxy override and lets the standard proxy
environment variables apply to `lark-cli`. You can also export the variable yourself for ad-hoc `lark-cli` debugging:

```bash
LARK_CLI_NO_PROXY=1 lark-cli auth status
```

### 2.7 Why bot fallback is disabled by default

`allowBotFallbackOnMissingUserSendScope` defaults to `false`. When the user send scope is missing, Baton
**does not silently downgrade** the message to the companion bot identity. Instead:

1. The action is held and the doctor/error output prints the scope grant command.
2. Nothing is sent under a different identity than the one the owner expects.

This avoids the subtle failure mode where replies suddenly appear from a bot rather than the user, which
breaks attribution and can confuse chat participants. Set it to `true` only if you deliberately want the
bot identity to be used as a fallback.

---

## 3. Safety guardrails

The Lark channel is a *digital twin* acting on behalf of a real person, so every outbound write passes
through the `PolicyBroker`. These guardrails are non-bypassable by channel code.

### 3.1 Four policy modes

Set `policy.mode` (or control it at runtime with `/mode` / `baton daemon mode`):

| Mode | Outbound behavior |
| :--- | :--- |
| `observe_only` | Record and analyze inbound events and create issues, but **never perform outbound writes**. |
| `draft_confirm` | **Default.** Draft every outbound action into an approval record; a human approves (and may edit) before it is sent. |
| `semi_auto` | Low-risk actions run automatically; high-risk and confirmation-required actions still wait for approval. |
| `auto_safe` | Only the explicitly safe actions run automatically; everything else is held for approval. |

### 3.2 `draft_confirm` and editable drafts

In the default mode every proposed write becomes a pending `ApprovalRecord` containing a human-readable
`previewText`, the target, and an editable draft (`editableText` / `editableField`). The owner can
approve as-is, edit the text first, or reject — from Lark, the CLI, or the web GUI.
Approvals use a compare-and-swap state machine (`pending → approved → executed` / `rejected` /
`expired` / `failed`) so a decision is applied exactly once.

Pending approvals expire after `policy.approvalTtlMinutes` (default `60`). Expired approvals transition to
`expired` and must be re-proposed.

A configurable attribution suffix (`policy.signatureSuffix`, sample value `"\n— Baton"`) is appended to
drafted outbound text so recipients can tell that an AI-assisted reply was sent through Baton.

### 3.3 Cold-start protection: `mark_latest`

`policy.coldStartStrategy` defaults to `mark_latest`. The first time Baton sees a chat/doc/board it records
the current high-water cursor and **does not replay history**, so starting the daemon never floods an
existing conversation with old messages. Set it to `backfill_recent` only when you intentionally want to
scan recent history on first start.

### 3.4 Exit-10 high-risk confirmation gate

`lark-cli` returns **exit code `10`** with a `confirmation_required` / `high-risk-write` error for
dangerous operations (deleting files or calendar events, transferring organizers, changing public
permissions, bulk inviting, and similar). The runner converts this into `LarkConfirmationRequired`
(`exitCode: 10`). Baton **never** appends `--yes` to silence it automatically:

- The action is stored as high-risk (`highRisk: true`) and held as a pending approval.
- It is only executed after an explicit human confirmation, at which point the runner retries with the
  confirmation flag (`--yes`).
- In addition, any `actionType` listed in `policy.highRiskActions` is treated as high-risk regardless of
  the upstream exit code. The default list includes `im.send`, `calendar.create`, `calendar.update`,
  `calendar.delete`, `docs.overwrite`, `task.delete`, and `base.delete`. Extend this list for your own plugins.

### 3.5 Self-loop immunity

Every message Baton sends is recorded with its upstream message id, idempotency key, and content hash.
Inbound envelopes carry `isSelf`; the ingest path skips self-authored messages and actions, so Baton
cannot react to its own replies and create a feedback loop. This is enforced in the channel/polling layer
and is independent of policy mode.

### 3.6 Rate quotas

`policy.maxOutboundPerHour` (default `30`) is a **rolling one-hour quota per channel**. Before proposing
an action the broker counts outbound actions in the last hour (plus in-flight executions); when the quota
is reached the action is held with `Hourly outbound quota reached.` until the window rolls over. Tune it
for your tolerance and the platform's own rate limits.

### 3.7 Pause kill switch

`policy` writes can be frozen globally at any time from three surfaces:

- Lark: send `/pause` to an owner-controlled conversation.
- CLI: `baton daemon pause` (and `baton daemon resume`).
- Web GUI: the pause control (`POST /api/control/pause`).

While paused, every proposed outbound action is held with `Outbound actions are paused.` and new agent
dispatches are rejected with `Dispatch is paused.`; inbound scanning, triage, and issue creation continue normally.

### 3.8 Auditability

Channel commands, targets (with tokens/URLs redacted), exit codes, and approval decisions are written to
the audit log. Secrets and tokens are redacted in logs and error messages by `redaction` helpers, and
`lark-cli` arguments are spawned via argv arrays (never shell concatenation).

---

## 4. Owner slash commands

Owner commands are parsed from inbound text by `parseSlashCommands`
(`packages/core/src/utils/slash-commands.ts`). They are accepted only from the verified owner identity
(`channels.lark.ownerOpenId`) or from a self-originated control context; configure `ownerOpenId` in your
local `baton.yaml` and never commit a real id.

| Command | Example | Meaning |
| :--- | :--- | :--- |
| `/dispatch` | `/dispatch #backend-api fix the flaky reconnect test @t3` | Create/route work to a workspace and dispatch an agent. Supports `#workspace-tag` and `@driver:target` (`t3`, `acp`, `a2a`, `cli`, `hook`). |
| `/handoff` | `/handoff #acme-api to @acp:codex` | Hand an existing issue/thread to another driver or agent target. |
| `/approve` | `/approve a1b2c3` | Approve a pending draft action by short approval id and execute it. |
| `/reject` | `/reject a1b2c3` | Reject a pending action by approval id. |
| `/answer` | `/answer #42 use the existing retry helper` | Answer a run stuck in `needs_input` (or reply to an approval question). |
| `/close` | `/close #42 shipped in PR #128` | Close an issue with a resolution comment. |
| `/reopen` | `/reopen #42 regressed on main` | Reopen a closed issue. |
| `/pause` | `/pause` | Freeze all outbound writes (kill switch). |
| `/resume` | `/resume` | Re-enable outbound writes. |
| `/mode` | `/mode semi_auto` | Switch policy mode (`observe_only`, `draft_confirm`, `semi_auto`, `auto_safe`). |
| `/status` | `/status` | Show daemon health, pending approvals, active runs, pause state, and quotas. |

The parser also recognizes `/remind` and `/issue` for reminder and issue-management flows. Workspace
tags use `#name` and issue references use `#123`; driver mentions look like `@t3`, `@acp:local-acp`,
`@a2a:reviewer`, or `@cli:codex`.

Approvals can equally be handled outside Lark:

```bash
baton approvals list --status pending
baton approvals approve <id> --edit "Updated draft text"
# High-risk / exit-10 actions need the explicit confirmation flag:
baton approvals approve <id> --confirm-high-risk
baton approvals reject <id>
```

A rejection reason is supplied in chat with `/reject <id> [reason]` or through the web GUI; the CLI
`reject` command records the actor and decision.

---

## 5. Authoring a custom channel plugin

You can add Slack, Discord, GitHub, Email, Telegram, or any other surface without changing core. A channel
is a small package (for example `@baton-sh/channel-slack`) that implements `ChannelPlugin`, normalizes
upstream payloads into `ChannelEnvelope`, and maps `ChannelAction` onto the platform's write API.

### 5.1 Minimal implementation

```ts
import type {
  ChannelAction,
  ChannelDoctorReport,
  ChannelEnvelope,
  ChannelPlugin,
  ChannelScanOptions,
  ChannelScanResult,
  ActionExecutionOptions,
  ActionExecutionResult,
} from "@baton-sh/core";

export class SlackChannel implements ChannelPlugin {
  readonly kind = "slack" as const;
  readonly displayName = "Slack";

  constructor(private readonly opts: { token: string; signingSecret: string }) {}

  async start(onEvent: (event: ChannelEnvelope) => Promise<void>): Promise<void> {
    // Subscribe to the Events API / Socket Mode and call onEvent() for each message.
    // Normalize each payload to a ChannelEnvelope (see below).
  }

  async stop(): Promise<void> {
    // Close the listener / WebSocket and clear timers.
  }

  async scan(options?: ChannelScanOptions): Promise<ChannelScanResult> {
    // One-shot history read for the configured channels; honor options?.dryRun.
    return { channel: this.kind, scannedDomains: ["im_group"], eventsFound: 0, events: [], warnings: [] };
  }

  async executeAction(
    action: ChannelAction,
    options?: ActionExecutionOptions,
  ): Promise<ActionExecutionResult> {
    // High-risk actions must refuse until options?.confirmed === true.
    if (action.highRisk && !options?.confirmed) {
      return { ok: false, requiresConfirm: true };
    }
    // Post action.previewText / options?.editedText to action.targetRef.
    return { ok: true, externalMessageId: "ts-..." };
  }

  async doctor(): Promise<ChannelDoctorReport> {
    // Verify the token/scopes and return warnings + remediation commands.
    return { channel: this.kind, enabled: true, healthy: true, warnings: [], remediation: [] };
  }

  async sendNotification(text: string, meta?: Record<string, unknown>): Promise<boolean> {
    // Optional: push NotificationHub events to a default Slack channel/DM.
    return true;
  }
}
```

### 5.2 Mapping a platform event to an envelope

At minimum populate the fields that drive routing and safety:

```ts
const envelope: ChannelEnvelope = {
  eventId: event.ts,                         // upstream unique id -> idempotency
  channel: "slack",
  domain: event.channelType === "im" ? "im_dm" : "im_group",
  sourceRef: event.channel,                  // channel id
  threadKey: event.thread_ts ?? event.ts,    // thread grouping
  senderId: event.user,
  senderName: event.username ?? event.user,
  isSelf: event.bot_id != null,              // skip our own bot messages
  isMentioned: event.text.includes(`<@${botUserId}>`),
  text: event.text,
  timestamp: new Date(Number(event.ts) * 1000).toISOString(),
  externalLinks: [],
  meta: { team: event.team, channelName: event.channel_name },
};
```

### 5.3 Mapping domains for common platforms

| Platform | Natural domains | Notes |
| :--- | :--- | :--- |
| Slack | `im_dm`, `im_group` | Socket Mode or Events API; map threads to `threadKey`; treat bot messages as `isSelf`. |
| Discord | `im_group`, `im_dm` | Gateway intents + message content; map guild/channel/thread. |
| GitHub | `doc_comment`-style issue/PR comments, `board` (Projects) | Map issue/PR comments and review events; use `github_issue`/`github_pr` link kinds. |
| Email | `im_dm` | Poll IMAP or ingest webhooks; use `user@example.com`-style addresses as senders; sending is high-risk. |
| Telegram | `im_dm`, `im_group` | Bot API long polling/webhook; distinguish bot self-messages. |

### 5.4 Packaging and registration

1. Create a package named `@baton-sh/channel-<name>` with `ChannelPlugin` as its main export and a
   dependency on `@baton-sh/core`.
2. Add any connection settings to `BatonConfig` (or a plugin-local config section) and validate them with
   Zod in the same style as `LarkChannelConfig`.
3. Construct the plugin in the daemon's channel registry and pass it to `PolicyBroker` and
   `NotificationHub`; the broker and hub already accept any `ChannelPlugin`.
4. Expose a doctor command or reuse `baton channel list` / `baton channel scan <name>`.

### 5.5 Plugin checklist

- **Idempotent ingest:** use the upstream event id as `eventId` and persist seen ids.
- **Self-loop immunity:** set `isSelf` correctly and skip self-authored events.
- **Fail closed:** missing scopes/credentials produce a `doctor` remediation, never an identity
  downgrade.
- **Confirmation contract:** `executeAction` returns `requiresConfirm: true` for risky writes until
  `options.confirmed` is set; never auto-append a force/yes flag.
- **Secret hygiene:** read tokens from environment variables named by `*Env` config fields; never log
  them; use argv arrays / structured HTTP clients.
- **Rate limits:** respect platform limits and Baton's per-channel `maxOutboundPerHour`.
- **Timeouts and cleanup:** bound network calls and implement `stop()` for listeners/timers.
- **Tests:** cover normalization, self-skip, high-risk confirmation, and a dry-run scan.

See [`PROTOCOLS.md`](./PROTOCOLS.md#6-authoring-custom-channel-or-driver-plugins) for the extension
summary and [`OPERATIONS.md`](./OPERATIONS.md) for running the daemon and exposing channels over MCP.
