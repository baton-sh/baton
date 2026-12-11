# Contributing to Baton

Thanks for your interest in Baton! Baton is an open-source, CLI-first AI digital
twin, issue-centric context hub, and multi-agent dispatch/notification hub. We
welcome bug reports, docs improvements, new channel/driver plugins, and core
contributions.

This project adheres to the [Contributor Covenant](CODE_OF_CONDUCT.md). By
participating, you agree to uphold it.

## Before you start

- Read [README](https://github.com/baton-sh/baton#readme) (when published),
  [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), and
  [`docs/PROTOCOLS.md`](docs/PROTOCOLS.md) for the design and extension model.
- For security issues, do **not** open a public issue — see
  [SECURITY.md](SECURITY.md).
- Search existing issues and PRs before starting work. For large changes, open
  an issue first to discuss the approach.

## Prerequisites

- **Node.js** `>= 22.5.0` (CI tests on Node 22 and 24; Node's built-in
  `node:sqlite` is used for the default storage).
- **pnpm** `12.x` (the repo pins `packageManager: pnpm@12.26.0`). Enable it
  with Corepack:

  ```bash
  corepack enable
  corepack prepare pnpm@12.26.0 --activate
  ```

- Git. Optional: PostgreSQL if you want to test the Postgres backend.

## Set up the monorepo

```bash
git clone https://github.com/baton-sh/baton.git
cd baton
pnpm install
```

The workspace contains:

| Package | Responsibility |
| :--- | :--- |
| `packages/core` | Domain types, config, storage (SQLite + Postgres), issue service, context compiler, triage, router, policy broker, notification hub, daemon |
| `packages/drivers` | T3 Code, ACP, A2A, generic CLI/SSH drivers, and hook ingest/installers |
| `packages/mcp-server` | MCP server (stdio + Streamable HTTP) |
| `packages/channel-lark` | Feishu/Lark channel plugin |
| `packages/web` | Hono REST/SSE server and local web GUI |
| `packages/cli` | `baton` CLI, init, completions, service generators |

Example configuration lives in [`config/`](config/): start from the
`*.example.yaml` / `*.example.md` files and copy them to their git-ignored
non-`example` names.

## Develop, typecheck, build, test

```bash
pnpm typecheck   # tsc --noEmit -p tsconfig.typecheck.json across all packages
pnpm build       # tsc -b
pnpm test        # vitest run (single pass)
pnpm test:watch  # vitest in watch mode
```

Run the CLI from a build with `pnpm baton -- --help` (or `node
packages/cli/dist/bin.js ...`).

A good local loop before pushing:

```bash
pnpm typecheck && pnpm build && pnpm test
```

## Adding a new ChannelPlugin

1. Implement `ChannelPlugin` from `@baton-sh/core`
   (`packages/core/src/types/channels.ts`): `kind`, `displayName`, `start`,
   `stop`, `scan`, `executeAction`, `doctor`, and optional
   `sendNotification`.
2. Normalize inbound traffic into `ChannelEnvelope` values and map channel
   actions through the policy broker — never send outbound messages directly.
3. Respect the human-safety model:
   - outbound personal actions default to `draft_confirm`;
   - high-risk actions require explicit confirmation;
   - ignore events where `isSelf` is true to prevent feedback loops;
   - never silently downgrade user identity to a bot identity.
4. Add configuration to `BatonConfig` (`packages/core/src/types/config.ts`)
   and an example block in `config/baton.example.yaml`.
5. Add unit tests for normalization, routing, and the confirmation path, plus a
   `doctor()` health report with actionable remediation.

See [PROTOCOLS.md §6](docs/PROTOCOLS.md) for the extension contract.

## Adding a new AgentDriver

1. Implement `AgentDriver` from `@baton-sh/core`
   (`packages/core/src/types/agents.ts`): `kind`, `displayName`, `doctor`,
   `dispatch`, and optional `discoverWorkspaces`, `poll`, `answer`, `cancel`,
   `close`.
2. Map the agent's lifecycle to Baton `RunStatus` values
   (`queued | running | needs_input | completed | failed | cancelled`) and emit
   `RunEvent`s through the dispatch callbacks.
3. Surface permission/input requests as `needs_input` rather than auto-
   approving unless the operator explicitly enabled it per target.
4. Prefer open protocols (MCP, ACP, A2A) over bespoke wrappers. Read secrets
   only from environment variables named in config (`*Env` fields).
5. Add the driver to `DriversConfig`, document it in
   `config/baton.example.yaml`, and add tests covering dispatch, polling,
   answers, and cancellation.

## Code style

- TypeScript strict mode, ESM (`NodeNext`), no implicit `any`.
- Keep packages boundary-clean: `core` must not import concrete drivers,
  channels, web, or CLI code.
- Keep functions small and prefer explicit types at module boundaries.
- Never commit secrets, real tokens, personal IDs, or internal URLs. The public
  repository uses generic examples (`acme-api`, `web-app`, `infra-ops`,
  `example.com`).
- Logs must pass through the secret redaction helpers.

## Pull request expectations

- Keep PRs focused; one logical change per PR where possible.
- Use [Conventional Commits](https://www.conventionalcommits.org/) for commit
  messages (e.g. `feat(core): add ...`, `fix(drivers): ...`, `docs: ...`).
- Ensure `pnpm typecheck`, `pnpm build`, and `pnpm test` all pass locally and
  in CI (Node 22 and 24).
- Add or update tests for behavior changes and update docs/examples when config
  keys or protocols change.
- Update `config/*.example.*` when you add or rename configuration keys so the
  examples always match `BatonConfig`.
- Describe the why, the approach, and any breaking changes in the PR body. Link
  the related issue.
- A maintainer will review your PR; please respond to feedback and keep the
  branch up to date with `main`.

## Reporting bugs

Use the [bug report template](.github/ISSUE_TEMPLATE/bug_report.md). Redact
secrets and personal identifiers before sharing logs or config.

## License

By contributing, you agree that your contributions will be licensed under the
[MIT License](LICENSE).
