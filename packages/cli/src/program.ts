import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import type {
  AgentRunRecord,
  ApprovalRecord,
  ApprovalStatus,
  BatonController,
  ChannelScanResult,
  DaemonState,
  DiscoveredWorkspace,
  DoctorReport,
  DriverKind,
  ExternalLinkKind,
  IssueDetail,
  IssueExportBundle,
  IssuePriority,
  IssueRecord,
  IssueState,
  NotificationSeverity,
  PolicyMode,
} from "@baton-sh/core";
import type { CliContext } from "./cli-context.js";
import { renderCompletions, type ShellKind } from "./commands/completions.js";
import { runInit } from "./commands/init.js";
import { isConnectionRefusedError } from "./daemon-client.js";
import {
  c,
  formatApprovalsTable,
  formatDoctorReport,
  formatIssueDetail,
  formatIssuesTable,
  formatRunsTable,
  formatWorkspacesTable,
} from "./format.js";
import {
  getServiceStatus,
  installService,
  renderLaunchdPlist,
  renderSystemdUnit,
  uninstallService,
} from "./service.js";

function emit(ctx: CliContext, data: unknown, humanText: string): void {
  if (ctx.json) {
    console.log(JSON.stringify(data, null, 2));
  } else {
    console.log(humanText);
  }
}

async function readStdinText(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseIssueNum(raw: string): number {
  const cleaned = raw.replace(/^#/, "");
  if (!/^[1-9]\d*$/.test(cleaned)) {
    throw new Error(`Invalid issue number: "${raw}"`);
  }
  const num = Number(cleaned);
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new Error(`Invalid issue number: "${raw}"`);
  }
  return num;
}

function parsePortOption(raw?: string): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) throw new Error(`Invalid port: "${raw}"`);
  const port = Number(raw);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Port must be between 1 and 65535 (got "${raw}").`);
  }
  return port;
}

function parseToTarget(raw?: string): { driver?: DriverKind; target?: string } {
  if (!raw) return {};
  const idx = raw.indexOf(":");
  if (idx > 0) {
    const driver = raw.slice(0, idx).toLowerCase() as DriverKind;
    if (["t3", "acp", "a2a", "cli", "hook"].includes(driver)) {
      return { driver, target: raw.slice(idx + 1) || undefined };
    }
  }
  return { target: raw };
}

async function callDaemonOrLocal<T>(
  ctx: CliContext,
  daemonCall: () => Promise<T>,
  localCall: (controller: BatonController) => Promise<T>,
): Promise<T> {
  try {
    return await daemonCall();
  } catch (err) {
    if (!isConnectionRefusedError(err)) throw err;
    return await ctx.withController(localCall);
  }
}

export function buildProgram(
  contextFactory: (globalOpts: { configDir?: string; dataDir?: string; json?: boolean }) => CliContext,
): Command {
  const program = new Command();
  program
    .name("baton")
    .description("Pass the baton across humans, issues, and coding agents.")
    .version("0.1.0")
    .option("--config-dir <dir>", "Config directory (overrides BATON_CONFIG_DIR)")
    .option("--data-dir <dir>", "Data directory (overrides BATON_DATA_DIR)")
    .option("--json", "Output machine-readable JSON", false);

  const getCtx = (): CliContext => {
    const opts = program.opts<{ configDir?: string; dataDir?: string; json?: boolean }>();
    return contextFactory(opts);
  };

  // --- init ---
  program
    .command("init")
    .description("Initialize Baton configuration and detect installed coding agents & channels")
    .option("--force", "Overwrite existing config files", false)
    .option("--enable-lark", "Enable the Feishu/Lark channel in baton.yaml", false)
    .action((opts: { force?: boolean; enableLark?: boolean }) => {
      const ctx = getCtx();
      const result = runInit({
        configDir: ctx.configDir,
        templateDir: ctx.templateDir,
        force: opts.force,
        enableLark: opts.enableLark,
      });
      const lines = [
        `${c.bold("Baton initialized")} in ${c.cyan(result.configDir)}`,
        `  Created: ${result.created.length > 0 ? result.created.map((p) => path.basename(p)).join(", ") : "none"}`,
        `  Skipped: ${result.skipped.length > 0 ? result.skipped.map((p) => path.basename(p)).join(", ") : "none"}`,
        "",
        c.bold("Detected local tools:"),
        `  t3: ${result.detected.t3 ? c.green("found") : c.dim("not found")}  |  claude: ${result.detected.claude ? c.green("found") : c.dim("not found")}  |  codex: ${result.detected.codex ? c.green("found") : c.dim("not found")}  |  gemini: ${result.detected.gemini ? c.green("found") : c.dim("not found")}  |  lark-cli: ${result.detected.larkCli ? c.green("found") : c.dim("not found")}`,
        `  LLM API Key Env: ${result.detected.llmApiKeyEnv ? c.green(result.detected.llmApiKeyEnv) : c.dim("none (auto-fallback to rules/local CLI)")}`,
      ];
      emit(ctx, result, lines.join("\n"));
    });

  // --- doctor ---
  program
    .command("doctor")
    .description("Run read-only health checks across storage, drivers, channels, and triage")
    .action(async () => {
      const ctx = getCtx();
      const report = await callDaemonOrLocal<DoctorReport>(
        ctx,
        () => ctx.getDaemonClient().request("GET", "/api/doctor"),
        (ctrl) => ctrl.doctor(),
      );
      emit(ctx, report, formatDoctorReport(report));
    });

  // --- workspaces ---
  program
    .command("workspaces")
    .description("List configured and auto-discovered workspaces")
    .action(async () => {
      const ctx = getCtx();
      const workspaces = await callDaemonOrLocal<DiscoveredWorkspace[]>(
        ctx,
        () => ctx.getDaemonClient().request("GET", "/api/workspaces"),
        (ctrl) => ctrl.listWorkspaces(),
      );
      emit(ctx, workspaces, formatWorkspacesTable(workspaces));
    });

  // --- issue ---
  const issueCmd = program
    .command("issue")
    .description("Manage Baton's built-in GitHub-style issues, comments, and external links");

  issueCmd
    .command("create <title>")
    .description("Create a new issue")
    .option("-b, --body <text>", "Markdown body (use '-' to read from stdin)", "")
    .option("-p, --priority <priority>", "low | medium | high | urgent", "medium")
    .option("-l, --label <labels...>", "Labels to attach")
    .option("-w, --workspace <id>", "Workspace ID")
    .option("--parent <number>", "Parent issue number")
    .option("--assignee <names...>", "Assignees")
    .action(async (title: string, opts: {
      body?: string;
      priority?: IssuePriority;
      label?: string[];
      workspace?: string;
      parent?: string;
      assignee?: string[];
    }) => {
      const ctx = getCtx();
      const body = opts.body === "-" ? await readStdinText() : (opts.body ?? "");
      const payload = {
        title,
        body,
        priority: opts.priority ?? "medium",
        labels: opts.label ?? [],
        workspaceId: opts.workspace,
        parentIssueNumber: opts.parent ? parseIssueNum(opts.parent) : undefined,
        assignees: opts.assignee ?? [],
        createdBy: "cli",
      };
      const created = await callDaemonOrLocal<IssueRecord>(
        ctx,
        () => ctx.getDaemonClient().request("POST", "/api/issues", payload),
        (ctrl) => ctrl.createIssue(payload),
      );
      emit(ctx, created, `${c.green("Created")} ${c.bold(`#${created.number}`)} ${created.title}`);
    });

  issueCmd
    .command("list")
    .description("List or search issues")
    .option("-s, --state <state>", "open | in_progress | blocked | in_review | closed | all", "open")
    .option("-l, --label <label>", "Filter by label")
    .option("-w, --workspace <id>", "Filter by workspace ID")
    .option("-q, --search <query>", "Full-text search query (FTS5)")
    .option("--limit <n>", "Max results", "50")
    .action(async (opts: {
      state?: IssueState | "all";
      label?: string;
      workspace?: string;
      search?: string;
      limit?: string;
    }) => {
      const ctx = getCtx();
      const limit = Number.parseInt(opts.limit ?? "50", 10) || 50;
      const qs = new URLSearchParams();
      if (opts.state) qs.set("state", opts.state);
      if (opts.label) qs.set("label", opts.label);
      if (opts.workspace) qs.set("workspaceId", opts.workspace);
      if (opts.search) qs.set("search", opts.search);
      qs.set("limit", String(limit));

      const issues = await callDaemonOrLocal<IssueRecord[]>(
        ctx,
        () => ctx.getDaemonClient().request("GET", `/api/issues?${qs.toString()}`),
        (ctrl) =>
          ctrl.listIssues({
            state: opts.state,
            label: opts.label,
            workspaceId: opts.workspace,
            search: opts.search,
            limit,
          }),
      );
      emit(ctx, issues, formatIssuesTable(issues));
    });

  issueCmd
    .command("view <number>")
    .description("View full issue details, external links, runs, and comment timeline")
    .action(async (numRaw: string) => {
      const ctx = getCtx();
      const num = parseIssueNum(numRaw);
      const detail = await callDaemonOrLocal<IssueDetail | null>(
        ctx,
        () => ctx.getDaemonClient().request("GET", `/api/issues/${num}`),
        (ctrl) => ctrl.getIssue(num),
      );
      if (!detail) throw new Error(`Issue #${num} not found.`);
      emit(ctx, detail, formatIssueDetail(detail));
    });

  issueCmd
    .command("edit <number>")
    .description("Update an issue's title, state, priority, workspace, or labels")
    .option("--title <title>", "New title")
    .option("--state <state>", "open | in_progress | blocked | in_review | closed")
    .option("--priority <priority>", "low | medium | high | urgent")
    .option("--workspace <id>", "Workspace ID")
    .option("--add-label <labels...>", "Add labels")
    .option("--remove-label <labels...>", "Remove labels")
    .action(async (numRaw: string, opts: {
      title?: string;
      state?: IssueState;
      priority?: IssuePriority;
      workspace?: string;
      addLabel?: string[];
      removeLabel?: string[];
    }) => {
      const ctx = getCtx();
      const num = parseIssueNum(numRaw);
      const patch = {
        ...(opts.title ? { title: opts.title } : {}),
        ...(opts.state ? { state: opts.state } : {}),
        ...(opts.priority ? { priority: opts.priority } : {}),
        ...(opts.workspace ? { workspaceId: opts.workspace } : {}),
        ...(opts.addLabel ? { addLabels: opts.addLabel } : {}),
        ...(opts.removeLabel ? { removeLabels: opts.removeLabel } : {}),
        actor: "cli",
      };
      const updated = await callDaemonOrLocal<IssueRecord | null>(
        ctx,
        () => ctx.getDaemonClient().request("PATCH", `/api/issues/${num}`, patch),
        (ctrl) => ctrl.updateIssue(num, patch),
      );
      if (!updated) throw new Error(`Issue #${num} not found.`);
      emit(ctx, updated, `${c.green("Updated")} ${c.bold(`#${updated.number}`)} (${updated.state})`);
    });

  issueCmd
    .command("comment <number> [body]")
    .description("Post a comment (supports slash commands like '/dispatch @t3:backend')")
    .option("-b, --body <text>", "Comment text (or '-' for stdin)")
    .action(async (numRaw: string, bodyArg: string | undefined, opts: { body?: string }) => {
      const ctx = getCtx();
      const num = parseIssueNum(numRaw);
      const rawBody = opts.body ?? bodyArg ?? "";
      const body = rawBody === "-" ? await readStdinText() : rawBody;
      if (!body.trim()) throw new Error("Comment body cannot be empty.");
      const comment = await callDaemonOrLocal(
        ctx,
        () =>
          ctx.getDaemonClient().request("POST", `/api/issues/${num}/comments`, {
            body,
            authorType: "human",
            authorId: "cli",
            authorName: "owner",
          }),
        (ctrl) =>
          ctrl.addComment({
            issueNumber: num,
            body,
            authorType: "human",
            authorId: "cli",
            authorName: "owner",
          }),
      );
      emit(ctx, comment, `${c.green("Commented")} on ${c.bold(`#${num}`)}`);
    });

  issueCmd
    .command("close <number>")
    .description("Close an issue")
    .action(async (numRaw: string) => {
      const ctx = getCtx();
      const num = parseIssueNum(numRaw);
      const updated = await callDaemonOrLocal<IssueRecord | null>(
        ctx,
        () => ctx.getDaemonClient().request("PATCH", `/api/issues/${num}`, { state: "closed", actor: "cli" }),
        (ctrl) => ctrl.updateIssue(num, { state: "closed", actor: "cli" }),
      );
      if (!updated) throw new Error(`Issue #${num} not found.`);
      emit(ctx, updated, `${c.dim("Closed")} ${c.bold(`#${num}`)} ${updated.title}`);
    });

  issueCmd
    .command("reopen <number>")
    .description("Reopen a closed issue")
    .action(async (numRaw: string) => {
      const ctx = getCtx();
      const num = parseIssueNum(numRaw);
      const updated = await callDaemonOrLocal<IssueRecord | null>(
        ctx,
        () => ctx.getDaemonClient().request("PATCH", `/api/issues/${num}`, { state: "open", actor: "cli" }),
        (ctrl) => ctrl.updateIssue(num, { state: "open", actor: "cli" }),
      );
      if (!updated) throw new Error(`Issue #${num} not found.`);
      emit(ctx, updated, `${c.green("Reopened")} ${c.bold(`#${num}`)} ${updated.title}`);
    });

  issueCmd
    .command("link <number>")
    .description("Attach an external link (T3 thread, PR URL, Lark doc/chat/task, etc.)")
    .requiredOption("-k, --kind <kind>", "External link kind (github_pr, t3_thread, lark_doc, url, ...)")
    .requiredOption("--id <externalId>", "External identifier or URL")
    .option("--url <url>", "Clickable URL")
    .option("--title <title>", "Optional label")
    .action(async (numRaw: string, opts: { kind: ExternalLinkKind; id: string; url?: string; title?: string }) => {
      const ctx = getCtx();
      const num = parseIssueNum(numRaw);
      const payload = { kind: opts.kind, externalId: opts.id, url: opts.url, title: opts.title };
      const link = await callDaemonOrLocal(
        ctx,
        () => ctx.getDaemonClient().request("POST", `/api/issues/${num}/links`, payload),
        (ctrl) => ctrl.addLink({ issueNumber: num, ...payload }),
      );
      emit(ctx, link, `${c.green("Linked")} ${opts.kind}:${opts.id} -> ${c.bold(`#${num}`)}`);
    });

  issueCmd
    .command("export")
    .description("Export issues as portable JSONL or Git-friendly Markdown directory")
    .option("-f, --format <fmt>", "jsonl | json | markdown", "jsonl")
    .option("-o, --out <path>", "Output file or directory")
    .action(async (opts: { format?: string; out?: string }) => {
      const ctx = getCtx();
      const fmt = opts.format ?? "jsonl";
      if (!["jsonl", "json", "markdown"].includes(fmt)) {
        throw new Error(`Invalid export format "${fmt}". Use jsonl, json, or markdown.`);
      }
      if (fmt === "markdown") {
        const outDir = path.resolve(opts.out ?? "./baton-issues-export");
        const files = await ctx.exportIssueMarkdownDir(outDir);
        emit(ctx, { outDir, files }, `${c.green("Exported")} ${files.length} Markdown issue files to ${outDir}`);
        return;
      }
      const bundle = await callDaemonOrLocal<IssueExportBundle>(
        ctx,
        () => ctx.getDaemonClient().request("GET", "/api/issues/export"),
        (ctrl) => ctrl.exportIssues(),
      );
      const content =
        fmt === "json"
          ? JSON.stringify(bundle, null, 2)
          : bundle.issues.map((item) => JSON.stringify(item)).join("\n") + (bundle.issues.length ? "\n" : "");
      if (opts.out) {
        fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
        fs.writeFileSync(opts.out, content, "utf8");
        emit(ctx, { out: opts.out, count: bundle.issues.length }, `${c.green("Exported")} ${bundle.issues.length} issues to ${opts.out}`);
      } else {
        process.stdout.write(content);
      }
    });

  issueCmd
    .command("import <file>")
    .description("Import issues idempotently from a JSON or JSONL export file")
    .action(async (filePath: string) => {
      const ctx = getCtx();
      const raw = fs.readFileSync(filePath, "utf8").trim();
      let bundle: IssueExportBundle | undefined;
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === "object" && Array.isArray((parsed as { issues?: unknown }).issues)) {
          bundle = parsed as IssueExportBundle;
        }
      } catch {
        // Fall through to JSONL parsing.
      }
      if (!bundle) {
        const parsedLines = raw
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        let exportedAt = new Date().toISOString();
        const items: IssueExportBundle["issues"] = [];
        for (const entry of parsedLines) {
          if (entry && typeof entry === "object" && "version" in entry && !("issue" in entry)) {
            if (typeof entry.exportedAt === "string") exportedAt = entry.exportedAt;
            continue;
          }
          items.push(entry as unknown as IssueExportBundle["issues"][number]);
        }
        bundle = { version: 1, exportedAt, issues: items };
      }
      const res = await ctx.withController((ctrl) => ctrl.importIssues(bundle));
      emit(ctx, res, `${c.green("Imported")} ${res.imported} issues (${res.skipped} skipped)`);
    });

  // --- dispatch ---
  program
    .command("dispatch <issueNumber>")
    .description("Dispatch an issue to a coding agent via T3 Code, ACP, A2A, or CLI")
    .option("--to <driver:target>", "Target specification, e.g. t3:backend-api, acp:codex, a2a:reviewer")
    .option("-w, --workspace <id>", "Workspace ID override")
    .option("--workflow <name>", "Workflow name (for T3 driver)")
    .option("--env <environmentId>", "Remote linked T3 environment ID")
    .option("-p, --prompt <text>", "Additional instruction appended to compiled Issue context")
    .action(async (numRaw: string, opts: {
      to?: string;
      workspace?: string;
      workflow?: string;
      env?: string;
      prompt?: string;
    }) => {
      const ctx = getCtx();
      const num = parseIssueNum(numRaw);
      const parsed = parseToTarget(opts.to);
      const payload = {
        driver: parsed.driver,
        target: parsed.target,
        workspaceId: opts.workspace,
        workflowName: opts.workflow,
        environmentId: opts.env,
        prompt: opts.prompt,
        actor: "cli",
      };
      const run = await callDaemonOrLocal<AgentRunRecord>(
        ctx,
        () => ctx.getDaemonClient().request("POST", `/api/issues/${num}/dispatch`, payload),
        (ctrl) => ctrl.dispatchIssue(num, payload),
      );
      emit(
        ctx,
        run,
        `${c.green("Dispatched")} ${c.bold(`#${num}`)} -> ${c.cyan(`${run.driver}:${run.target}`)} (run ${c.bold(run.id)}, status: ${run.status})`,
      );
    });

  // --- runs ---
  const runsCmd = program
    .command("runs")
    .description("Inspect, answer, or cancel active and historical coding agent runs");

  runsCmd
    .command("list")
    .description("List agent runs")
    .option("--issue <number>", "Filter by issue number")
    .option("--status <status>", "queued | running | needs_input | completed | failed | cancelled | active | all")
    .option("--limit <n>", "Max results", "30")
    .action(async (opts: { issue?: string; status?: string; limit?: string }) => {
      const ctx = getCtx();
      const issueNumber = opts.issue ? parseIssueNum(opts.issue) : undefined;
      const limit = Number.parseInt(opts.limit ?? "30", 10) || 30;
      const qs = new URLSearchParams();
      if (issueNumber) qs.set("issueNumber", String(issueNumber));
      if (opts.status) qs.set("status", opts.status);
      qs.set("limit", String(limit));
      const runs = await callDaemonOrLocal<AgentRunRecord[]>(
        ctx,
        () => ctx.getDaemonClient().request("GET", `/api/runs?${qs.toString()}`),
        (ctrl) => ctrl.listRuns({ issueNumber, status: opts.status, limit }),
      );
      emit(ctx, runs, formatRunsTable(runs));
    });

  runsCmd
    .command("view <runId>")
    .description("Inspect a single agent run")
    .action(async (runId: string) => {
      const ctx = getCtx();
      const run = await callDaemonOrLocal<AgentRunRecord | null>(
        ctx,
        () => ctx.getDaemonClient().request("GET", `/api/runs/${encodeURIComponent(runId)}`),
        (ctrl) => ctrl.getRun(runId),
      );
      if (!run) throw new Error(`Run "${runId}" not found.`);
      emit(ctx, run, JSON.stringify(run, null, 2));
    });

  runsCmd
    .command("answer <runId> <answer...>")
    .description("Answer a blocked (needs_input) run to unblock it")
    .action(async (runId: string, answerParts: string[]) => {
      const ctx = getCtx();
      const answer = answerParts.join(" ");
      const run = await callDaemonOrLocal<AgentRunRecord | null>(
        ctx,
        () =>
          ctx.getDaemonClient().request("POST", `/api/runs/${encodeURIComponent(runId)}/answer`, {
            answer,
            actor: "cli",
          }),
        (ctrl) => ctrl.answerRun(runId, answer, "cli"),
      );
      if (!run) throw new Error(`Run "${runId}" not found.`);
      emit(ctx, run, `${c.green("Answered")} run ${c.bold(run.id)} -> status: ${run.status}`);
    });

  runsCmd
    .command("cancel <runId>")
    .description("Cancel an active agent run")
    .action(async (runId: string) => {
      const ctx = getCtx();
      const res = await callDaemonOrLocal<{ cancelled: boolean }>(
        ctx,
        () => ctx.getDaemonClient().request("POST", `/api/runs/${encodeURIComponent(runId)}/cancel`, {}),
        async (ctrl) => ({ cancelled: await ctrl.cancelRun(runId, "cli") }),
      );
      emit(ctx, res, res.cancelled ? `${c.yellow("Cancelled")} ${runId}` : `Run ${runId} could not be cancelled.`);
    });

  runsCmd
    .command("watch")
    .description("Stream live run and notification updates from the running Baton daemon (SSE)")
    .action(async () => {
      const ctx = getCtx();
      const client = ctx.getDaemonClient();
      const res = await client.openEventStream();
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let eventName = "";
      let dataLines: string[] = [];
      const flushFrame = () => {
        if (dataLines.length === 0) return;
        const payload = dataLines.join("\n");
        const ev = eventName || "message";
        dataLines = [];
        eventName = "";
        if (ctx.json) {
          try {
            console.log(JSON.stringify({ event: ev, data: JSON.parse(payload) }));
          } catch {
            console.log(JSON.stringify({ event: ev, data: payload }));
          }
        } else if (ev === "run.updated" || ev === "notification" || ev === "snapshot") {
          console.log(`${c.cyan(`[${ev}]`)} ${payload.slice(0, 220)}`);
        }
      };
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? "";
        for (const rawLine of lines) {
          if (rawLine === "") {
            flushFrame();
          } else if (rawLine.startsWith("event:")) {
            eventName = rawLine.slice(6).trim();
          } else if (rawLine.startsWith("data:")) {
            dataLines.push(rawLine.slice(5).replace(/^ /, ""));
          }
        }
      }
      flushFrame();
    });

  // --- hook ---
  const hookCmd = program
    .command("hook")
    .description("Install or ingest coding agent lifecycle hooks (Claude Code, Codex, Gemini CLI)");

  hookCmd
    .command("install <target>")
    .description("Install non-destructive Baton notification hook for claude | codex | gemini")
    .option("--dry-run", "Preview changes without modifying config files", false)
    .option("--config-path <path>", "Custom config file path")
    .option("--bin <path>", "Explicit baton binary path", "baton")
    .action((targetRaw: string, opts: { dryRun?: boolean; configPath?: string; bin?: string }) => {
      const ctx = getCtx();
      if (!["claude", "codex", "gemini"].includes(targetRaw)) {
        throw new Error(`Unsupported hook target "${targetRaw}". Use claude, codex, or gemini.`);
      }
      const result = ctx.installHook(targetRaw as "claude" | "codex" | "gemini", {
        dryRun: opts.dryRun,
        configPath: opts.configPath,
        batonBin: opts.bin,
      });
      const text = [
        `${c.bold(`Hook install (${result.target})`)} ${result.dryRun ? c.yellow("[DRY RUN]") : c.green("[APPLIED]")}`,
        `  Config: ${result.configPath}`,
        `  Changed: ${result.changed}`,
        "",
        result.preview,
      ].join("\n");
      emit(ctx, result, text);
    });

  hookCmd
    .command("ingest")
    .description("Ingest a lifecycle hook JSON payload from stdin")
    .option("-s, --source <source>", "claude | codex | gemini | generic", "generic")
    .action(async (opts: { source?: string }) => {
      const ctx = getCtx();
      const rawText = (await readStdinText()).trim();
      const payload = rawText ? JSON.parse(rawText) : {};
      const src = opts.source ?? "generic";
      if (!["claude", "codex", "gemini", "generic"].includes(src)) {
        throw new Error(`Invalid hook source "${src}". Use claude, codex, gemini, or generic.`);
      }
      const source = src as "claude" | "codex" | "gemini" | "generic";
      const normalized = ctx.normalizeHook(source, payload);
      const forwardedPayload =
        payload && typeof payload === "object" && !Array.isArray(payload)
          ? {
              ...(payload as Record<string, unknown>),
              ...(normalized.issueNumber !== undefined ? { issueNumber: normalized.issueNumber } : {}),
              ...(normalized.runId !== undefined ? { runId: normalized.runId } : {}),
            }
          : normalized;
      const res = await callDaemonOrLocal(
        ctx,
        () =>
          ctx.getDaemonClient().request("POST", "/api/hooks/ingest", {
            source,
            payload: forwardedPayload,
          }),
        (ctrl) => ctrl.ingestHookEvent(normalized),
      );
      emit(ctx, res, `${c.green("Ingested")} ${source} hook (${normalized.eventType})`);
    });

  // --- notify ---
  program
    .command("notify <title> <body...>")
    .description("Send a notification through Baton's NotificationHub")
    .option("--severity <level>", "info | action_required | success | error", "info")
    .option("--issue <number>", "Optional linked issue number")
    .action(async (title: string, bodyParts: string[], opts: { severity?: NotificationSeverity; issue?: string }) => {
      const ctx = getCtx();
      const payload = {
        kind: "custom" as const,
        severity: opts.severity ?? "info",
        title,
        body: bodyParts.join(" "),
        issueNumber: opts.issue ? parseIssueNum(opts.issue) : undefined,
      };
      const ev = await callDaemonOrLocal(
        ctx,
        () => ctx.getDaemonClient().request("POST", "/api/notify", payload),
        (ctrl) => ctrl.notify(payload),
      );
      emit(ctx, ev, `${c.green("Notification dispatched:")} ${title}`);
    });

  // --- mcp ---
  const mcpCmd = program
    .command("mcp")
    .description("Run Baton's built-in Model Context Protocol (MCP) server");

  mcpCmd
    .command("serve")
    .description("Serve Baton MCP tools & resources over stdio (default) or Streamable HTTP")
    .option("--transport <mode>", "stdio | http", "stdio")
    .option("--host <host>", "HTTP bind host (default 127.0.0.1)")
    .option("--port <port>", "HTTP port (default 8799)")
    .action(async (opts: { transport?: string; host?: string; port?: string }) => {
      const ctx = getCtx();
      const t = opts.transport ?? "stdio";
      if (t !== "stdio" && t !== "http") {
        throw new Error(`Invalid MCP transport "${t}". Use stdio or http.`);
      }
      await ctx.serveMcp({
        transport: t,
        host: opts.host,
        port: parsePortOption(opts.port),
      });
    });

  // --- channel ---
  const channelCmd = program
    .command("channel")
    .description("Inspect and scan configured digital twin channels (e.g. lark)");

  channelCmd
    .command("list")
    .description("List configured channels and their health status")
    .action(async () => {
      const ctx = getCtx();
      const report = await callDaemonOrLocal<DoctorReport>(
        ctx,
        () => ctx.getDaemonClient().request("GET", "/api/doctor"),
        (ctrl) => ctrl.doctor(),
      );
      const lines = report.channels.length
        ? report.channels.map(
            (ch) =>
              `${c.bold(ch.channel)}  enabled=${ch.enabled}  healthy=${ch.healthy}${ch.identity ? `  identity=${ch.identity.name} (${ch.identity.mode})` : ""}`,
          )
        : [c.dim("No channels registered.")];
      emit(ctx, report.channels, lines.join("\n"));
    });

  channelCmd
    .command("doctor [channel]")
    .description("Run read-only diagnostics for a specific channel (e.g. lark) or all channels")
    .action(async (channelName?: string) => {
      const ctx = getCtx();
      const report = await callDaemonOrLocal<DoctorReport>(
        ctx,
        () => ctx.getDaemonClient().request("GET", "/api/doctor"),
        (ctrl) => ctrl.doctor(),
      );
      const filtered = channelName
        ? report.channels.filter((ch) => ch.channel === channelName)
        : report.channels;
      if (channelName && filtered.length === 0) {
        throw new Error(`Channel "${channelName}" is not configured.`);
      }
      const lines = filtered.flatMap((ch) => [
        `${c.bold(ch.channel)}  enabled=${ch.enabled}  healthy=${ch.healthy ? c.green("true") : c.yellow("false")}`,
        ...ch.warnings.map((w) => `  ${c.yellow("!")} ${w}`),
        ...ch.remediation.map((r) => `  ${c.cyan("→")} ${r}`),
      ]);
      emit(ctx, filtered, lines.join("\n"));
    });

  channelCmd
    .command("scan [channel]")
    .description("Scan a channel for new events (defaults to lark and safe --dry-run)")
    .option("--domains <domains...>", "Domains to scan (e.g. im calendar task base docs)")
    .option("--dispatch", "Ingest and triage scanned events (disables dry-run)", false)
    .option("--dry-run", "Read-only scan without advancing watermarks", true)
    .action(async (channel = "lark", opts: { domains?: string[]; dispatch?: boolean; dryRun?: boolean }) => {
      const ctx = getCtx();
      const dryRun = opts.dispatch ? false : opts.dryRun !== false;
      const scanOpts = { domains: opts.domains, dryRun, dispatch: Boolean(opts.dispatch) };
      const res = await callDaemonOrLocal<ChannelScanResult>(
        ctx,
        () => ctx.getDaemonClient().request("POST", `/api/channels/${encodeURIComponent(channel)}/scan`, scanOpts),
        (ctrl) => ctrl.scanChannel(channel, scanOpts),
      );
      emit(
        ctx,
        res,
        `${c.bold(`Channel scan (${res.channel})`)} domains=[${res.scannedDomains.join(", ")}] events=${res.eventsFound}${dryRun ? c.dim(" (dry-run)") : ""}`,
      );
    });

  const larkChannelCmd = channelCmd
    .command("lark")
    .description("Convenience shortcuts for the official Feishu/Lark digital twin channel");

  larkChannelCmd
    .command("doctor")
    .description("Run read-only Feishu/Lark auth, scope, and event-bus diagnostics")
    .action(async () => {
      const ctx = getCtx();
      const report = await callDaemonOrLocal<DoctorReport>(
        ctx,
        () => ctx.getDaemonClient().request("GET", "/api/doctor"),
        (ctrl) => ctrl.doctor(),
      );
      const lark = report.channels.find((ch) => ch.channel === "lark");
      if (!lark) throw new Error('Channel "lark" is not registered.');
      const lines = [
        `${c.bold("lark")}  enabled=${lark.enabled}  healthy=${lark.healthy ? c.green("true") : c.yellow("false")}`,
        ...(lark.identity ? [`  identity: ${lark.identity.name} (${lark.identity.mode})`] : []),
        ...lark.warnings.map((w) => `  ${c.yellow("!")} ${w}`),
        ...lark.remediation.map((r) => `  ${c.cyan("→")} ${r}`),
      ];
      emit(ctx, lark, lines.join("\n"));
    });

  larkChannelCmd
    .command("scan")
    .description("Scan Feishu/Lark domains (defaults to safe --dry-run)")
    .option("--domains <domains...>", "Domains: im calendar task base docs")
    .option("--dispatch", "Ingest and triage scanned events (disables dry-run)", false)
    .option("--dry-run", "Read-only scan without advancing watermarks", true)
    .action(async (opts: { domains?: string[]; dispatch?: boolean; dryRun?: boolean }) => {
      const ctx = getCtx();
      const dryRun = opts.dispatch ? false : opts.dryRun !== false;
      const scanOpts = { domains: opts.domains, dryRun, dispatch: Boolean(opts.dispatch) };
      const res = await callDaemonOrLocal<ChannelScanResult>(
        ctx,
        () => ctx.getDaemonClient().request("POST", "/api/channels/lark/scan", scanOpts),
        (ctrl) => ctrl.scanChannel("lark", scanOpts),
      );
      emit(
        ctx,
        res,
        `${c.bold("Channel scan (lark)")} domains=[${res.scannedDomains.join(", ")}] events=${res.eventsFound}${dryRun ? c.dim(" (dry-run)") : ""}`,
      );
    });

  // --- approvals ---
  const approvalsCmd = program
    .command("approvals")
    .description("Review, edit, approve, or reject pending digital twin outbound actions");

  approvalsCmd
    .command("list")
    .description("List approval records")
    .option("-s, --status <status>", "pending | approved | rejected | executed | failed | expired | all", "pending")
    .action(async (opts: { status?: ApprovalStatus | "all" }) => {
      const ctx = getCtx();
      const status = opts.status ?? "pending";
      const list = await callDaemonOrLocal<ApprovalRecord[]>(
        ctx,
        () => ctx.getDaemonClient().request("GET", `/api/approvals?status=${encodeURIComponent(status)}`),
        (ctrl) => ctrl.listApprovals(status),
      );
      emit(ctx, list, formatApprovalsTable(list));
    });

  approvalsCmd
    .command("approve <id>")
    .description("Approve and execute a pending outbound action")
    .option("--edit <text>", "Override editable message text before sending")
    .option("--confirm-high-risk", "Explicitly confirm high-risk / exit-10 write actions", false)
    .action(async (id: string, opts: { edit?: string; confirmHighRisk?: boolean }) => {
      const ctx = getCtx();
      const payload = {
        actor: "cli",
        editedText: opts.edit,
        confirmHighRisk: Boolean(opts.confirmHighRisk),
      };
      const updated = await callDaemonOrLocal<ApprovalRecord | null>(
        ctx,
        () => ctx.getDaemonClient().request("POST", `/api/approvals/${encodeURIComponent(id)}/approve`, payload),
        (ctrl) => ctrl.approveAction(id, payload),
      );
      if (!updated) throw new Error(`Approval "${id}" not found or already resolved.`);
      const needsConfirm = updated.status === "pending" && (updated.requiresConfirm || updated.highRisk);
      if (needsConfirm) {
        process.exitCode = 10;
      } else if (updated.status !== "executed") {
        process.exitCode = 1;
      }
      const statusLabel =
        updated.status === "executed"
          ? c.green(updated.status)
          : needsConfirm
            ? c.yellow(`${updated.status} (confirmation required — re-run with --confirm-high-risk)`)
            : c.red(updated.status);
      const detail = updated.errorMessage ? `\n  ${c.dim(updated.errorMessage)}` : "";
      emit(ctx, updated, `${c.bold("Approval")} ${c.bold(updated.id)} -> ${statusLabel}${detail}`);
    });

  approvalsCmd
    .command("reject <id>")
    .description("Reject a pending outbound action")
    .action(async (id: string) => {
      const ctx = getCtx();
      const updated = await callDaemonOrLocal<ApprovalRecord | null>(
        ctx,
        () => ctx.getDaemonClient().request("POST", `/api/approvals/${encodeURIComponent(id)}/reject`, { actor: "cli" }),
        (ctrl) => ctrl.rejectAction(id, "cli"),
      );
      if (!updated) throw new Error(`Approval "${id}" not found or already resolved.`);
      emit(ctx, updated, `${c.yellow("Rejected")} ${c.bold(updated.id)}`);
    });

  // --- daemon ---
  const daemonCmd = program
    .command("daemon")
    .description("Run and control the Baton background daemon + local Web GUI");

  daemonCmd
    .command("start")
    .description("Start Baton daemon, Web GUI, SSE stream, and /mcp HTTP endpoint")
    .option("--host <host>", "Web bind host (default from config, 127.0.0.1)")
    .option("--port <port>", "Web bind port (default from config, 8799)")
    .option("--no-web", "Run daemon without starting HTTP server")
    .action(async (opts: { host?: string; port?: string; web?: boolean }) => {
      const ctx = getCtx();
      await ctx.startDaemon({
        host: opts.host,
        port: parsePortOption(opts.port),
        noWeb: opts.web === false,
      });
    });

  daemonCmd
    .command("status")
    .description("Show Baton daemon status")
    .action(async () => {
      const ctx = getCtx();
      const state = await callDaemonOrLocal<DaemonState>(
        ctx,
        async () => (await ctx.getDaemonClient().request<{ state: DaemonState }>("GET", "/api/health")).state,
        async (ctrl) => ctrl.getState(),
      );
      emit(
        ctx,
        state,
        `${c.bold("Baton Status")}  running=${state.running}  paused=${state.paused}  mode=${state.policyMode}  openIssues=${state.openIssues}  activeRuns=${state.activeRuns}  pendingApprovals=${state.pendingApprovals}`,
      );
    });

  daemonCmd
    .command("pause")
    .description("Pause outbound automation (kill switch)")
    .action(async () => {
      const ctx = getCtx();
      const state = await callDaemonOrLocal<DaemonState>(
        ctx,
        () => ctx.getDaemonClient().request("POST", "/api/control/pause", { actor: "cli" }),
        (ctrl) => ctrl.setPaused(true, "cli"),
      );
      emit(ctx, state, `${c.yellow("Paused")} Baton daemon.`);
    });

  daemonCmd
    .command("resume")
    .description("Resume Baton automation")
    .action(async () => {
      const ctx = getCtx();
      const state = await callDaemonOrLocal<DaemonState>(
        ctx,
        () => ctx.getDaemonClient().request("POST", "/api/control/resume", { actor: "cli" }),
        (ctrl) => ctrl.setPaused(false, "cli"),
      );
      emit(ctx, state, `${c.green("Resumed")} Baton daemon.`);
    });

  daemonCmd
    .command("mode <mode>")
    .description("Set policy mode: observe_only | draft_confirm | semi_auto | auto_safe")
    .action(async (modeRaw: string) => {
      if (!["observe_only", "draft_confirm", "semi_auto", "auto_safe"].includes(modeRaw)) {
        throw new Error(`Invalid policy mode "${modeRaw}".`);
      }
      const ctx = getCtx();
      const mode = modeRaw as PolicyMode;
      const state = await callDaemonOrLocal<DaemonState>(
        ctx,
        () => ctx.getDaemonClient().request("POST", "/api/control/mode", { mode, actor: "cli" }),
        (ctrl) => ctrl.setPolicyMode(mode, "cli"),
      );
      emit(ctx, state, `${c.green("Policy mode")} set to ${c.bold(state.policyMode)}`);
    });

  // --- service ---
  const serviceCmd = program
    .command("service")
    .description("Manage Linux systemd --user or macOS launchd background service");

  serviceCmd
    .command("print")
    .description("Print the generated systemd unit or macOS launchd plist")
    .option("--platform <platform>", "linux | darwin (default: current OS)")
    .action((opts: { platform?: string }) => {
      const ctx = getCtx();
      const plat = (opts.platform ?? process.platform) as NodeJS.Platform;
      const unitOpts = {
        cliEntrypoint: ctx.cliEntrypoint,
        workingDirectory: ctx.packageRoot,
        configDir: ctx.configDir,
        dataDir: ctx.dataDir,
      };
      const text = plat === "darwin" ? renderLaunchdPlist(unitOpts) : renderSystemdUnit(unitOpts);
      process.stdout.write(text);
    });

  serviceCmd
    .command("install")
    .description("Install and enable the user-level background service")
    .action(() => {
      const ctx = getCtx();
      const res = installService({
        cliEntrypoint: ctx.cliEntrypoint,
        workingDirectory: ctx.packageRoot,
        configDir: ctx.configDir,
        dataDir: ctx.dataDir,
      });
      emit(ctx, res, `${c.green("Installed")} service at ${res.unitPath}`);
    });

  serviceCmd
    .command("uninstall")
    .description("Disable and remove the user-level background service")
    .action(() => {
      const ctx = getCtx();
      const res = uninstallService();
      emit(ctx, res, `${c.yellow("Uninstalled")} service (${res.unitPath})`);
    });

  serviceCmd
    .command("status")
    .description("Check background service installation and active state")
    .action(() => {
      const ctx = getCtx();
      const res = getServiceStatus();
      emit(ctx, res, `${c.bold("Service:")} installed=${res.installed} active=${res.active} (${res.output})`);
    });

  // --- completions ---
  program
    .command("completions <shell>")
    .description("Print shell completion script (bash | zsh | fish)")
    .action((shellRaw: string) => {
      if (!["bash", "zsh", "fish"].includes(shellRaw)) {
        throw new Error(`Unsupported shell "${shellRaw}". Choose bash, zsh, or fish.`);
      }
      process.stdout.write(renderCompletions(shellRaw as ShellKind));
    });

  return program;
}

export async function runCli(argv: string[] = process.argv): Promise<void> {
  const { createRuntimeCliContext } = await import("./runtime.js");
  const program = buildProgram((opts) => createRuntimeCliContext(opts));
  await program.parseAsync(argv);
}
