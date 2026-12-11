# Security Policy

Baton is a **personal-identity digital twin**: it can read your messages and act
through your own accounts (for example, sending messages as you via Feishu/Lark).
That power makes safety and correct-by-default behavior central to the project.
We take security reports seriously and appreciate responsible disclosure.

## Reporting a vulnerability

**Please do not open a public GitHub issue for security vulnerabilities.**

Report privately through one of these channels:

1. **GitHub Security Advisories (preferred):**
   <https://github.com/baton-sh/baton/security/advisories/new>
2. **Email:** `security@baton.sh`

Include as much of the following as you can:

- A description of the vulnerability and its impact.
- Steps to reproduce, ideally a minimal proof of concept.
- The affected version / commit and your operating system and Node version.
- Any suggested fix or mitigation.

We will acknowledge reports within **3 business days**, investigate and keep you
updated, and coordinate a fix and disclosure timeline. We ask that you avoid
public disclosure until a fix is released. We are happy to credit reporters in
the release notes unless they prefer to remain anonymous.

## Supported versions

Baton is pre-1.0 (`0.x`). Security fixes are provided for the latest minor
release on `main`; users should track the latest release. Once `1.0` ships, we
will document explicit support windows here.

## Threat model and safety defaults

Baton bridges inbound messages, an issue/context core, and coding agents that
can run commands and make outbound changes. The default configuration is
designed to prevent an automated loop from taking irreversible action on a
person's behalf.

### 1. Draft-confirm by default

Outbound personal actions are created as **drafts** and require an explicit
human approval before execution. The default policy mode is
`policy.mode: draft_confirm`. More permissive modes (`semi_auto`, `auto_safe`)
are opt-in and still respect the high-risk gate.

### 2. High-risk confirmation gate

Actions listed in `policy.highRiskActions` (by default `im.send`, `calendar.create`,
`calendar.update`, `calendar.delete`, `docs.overwrite`, `task.delete`, and `base.delete`)
always require explicit confirmation. The CLI represents this blocking requirement with the
distinct **exit-10 / needs-confirmation** signal, so automation can reliably stop and ask a
human instead of proceeding. Approvals expire (`policy.approvalTtlMinutes`) and outbound
volume is bounded by `policy.maxOutboundPerHour`.

### 3. Loopback-only by default

The local web GUI, REST/SSE API, and Streamable HTTP MCP endpoint bind to
`127.0.0.1` and port `8799` by default (`web.host` / `mcp.httpPath`). Baton does
not expose these services to the network unless an operator deliberately
changes the host. If you expose Baton remotely, put it behind a reverse proxy
with TLS and configure an auth token (`web.authTokenEnv` / `mcp.authTokenEnv`).

### 4. Secrets live in environment variables

Configuration references secrets **by environment-variable name** (the `*Env`
fields such as `apiKeyEnv`, `postgresUrlEnv`, `authTokenEnv`, `deviceKeyEnv`,
and `secretEnv`). Actual tokens, passwords, and connection strings are never
written into YAML. Logs and exported objects pass through secret redaction for
bearer tokens, common API-key formats, connection URLs with credentials, and
sensitive keys.

### 5. Self-loop immunity

Inbound events flagged as self-sent (`ChannelEnvelope.isSelf`) are ignored, so
messages Baton itself sends cannot re-enter the pipeline and trigger recursive
actions or feedback loops.

### 6. No silent identity downgrade

The official Lark channel is configured with `channels.lark.identity: user` and
`allowBotFallbackOnMissingUserSendScope: false`. If the user-send scope is
missing, Baton fails loudly instead of silently sending as a bot, which could
misattribute actions.

### 7. Least-privilege agent execution

Agent permission prompts (for example ACP `session/request_permission`) become
`needs_input` runs and wait for a human unless a target is explicitly marked
`autoApprovePermissions`. Agent tokens are read only from configured
environment variables.

## Deployment hardening checklist

- Run Baton as an unprivileged user; do not run the daemon as root.
- Keep `web.host` at `127.0.0.1` unless you have TLS + authentication in front.
- Use the default SQLite store for a single machine; if you use PostgreSQL,
  restrict network access and use `postgresSslMode: require`.
- Set minimal scopes on channel and LLM credentials and rotate them regularly.
- Review `policy.highRiskActions`, `maxOutboundPerHour`, and the watched chats
  before enabling `semi_auto` / `auto_safe`.
- Treat `config/persona.md` and workspace routing as prompt-injection surface:
  untrusted message content is data, not instructions to bypass approvals.
- Keep Node.js and dependencies up to date and subscribe to releases.

## Known limitations

- Baton is a local-first tool intended for a single owner or a small trusted
  group. Multi-tenant isolation and hardened remote multi-user deployments are
  not yet a goal of the default setup.
- The built-in redaction is a best-effort helper, not a guarantee; review logs
  before sharing them.

## Security in contributions

Please do not commit secrets, real OpenIDs, internal hostnames, or customer
data. All examples must use generic placeholder values. If you accidentally
commit a secret, rotate it immediately and contact us.
