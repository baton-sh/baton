import { constants } from "node:fs";
import { access, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  redactSecrets,
  type AgentDriver, type AgentRunRecord, type DispatchCallbacks, type DispatchHandle, type DispatchRequest,
  type DiscoveredWorkspace, type DriverDoctorReport, type DriversConfig, type RunEvent, type RunStatus,
} from "@baton-sh/core";
import { expandHome, runCommand, type CommandOptions } from "./cli.js";

export type T3ExecFn = (
  binary: string, args: string[], options?: CommandOptions,
) => Promise<string | { stdout: string }>;

export interface T3CodeDriverOptions extends Partial<DriversConfig["t3"]> {
  dbPath?: string;
  runtimePath?: string;
  workflowsDir?: string;
  execFn?: T3ExecFn;
  cliSyntax?: "flags" | "positional";
}

type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}

function string(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === "string" && value.trim() !== "");
}

function decode(output: string): unknown {
  try {
    return JSON.parse(output);
  } catch {
    // Some CLI versions print a plain ID or label instead of a JSON response.
    return output.trim();
  }
}

function rows(value: unknown, ...keys: string[]): JsonObject[] {
  if (Array.isArray(value)) return value.map(object);
  for (const key of keys) {
    const field = object(value)[key];
    if (Array.isArray(field)) return field.map(object);
  }
  return [];
}

function statusOf(value: unknown): RunStatus | undefined {
  const status = string(value)?.toLowerCase().replaceAll("-", "_").replaceAll(" ", "_");
  switch (status) {
    case "starting": case "active": case "in_progress": case "running": case "working":
      return "running";
    case "pending": case "queued": return "queued";
    case "awaiting_input": case "waiting_for_input": case "needs_input": return "needs_input";
    case "completed": case "succeeded": case "success": case "done": return "completed";
    case "failed": case "error": case "interrupted": return "failed";
    case "canceled": case "cancelled": return "cancelled";
    default: return undefined;
  }
}

function inspect(value: unknown, workflow: boolean) {
  const root = object(value);
  const data = object(workflow ? root.run : root.thread);
  const latestRun = object(data.latestRun ?? root.latestRun ?? data.latestTurn ?? root.latestTurn ?? root.run);
  const session = object(data.session ?? root.session);
  const status = statusOf(latestRun.status ?? latestRun.state)
    ?? statusOf(data.status ?? data.state)
    ?? statusOf(root.status ?? root.state)
    ?? statusOf(session.status ?? session.state)
    ?? statusOf(typeof value === "string" ? value.match(/(?:status|state):\s*([\w-]+)/i)?.[1] : undefined);
  const messages = data.messages ?? root.messages;
  const assistant = Array.isArray(messages)
    ? messages.map(object).findLast(({ role }) => role === "assistant")
    : undefined;
  return {
    id: workflow
      ? string(root.runId, root.workflowRunId, data.id, root.id)
      : string(root.threadId, data.id, root.id),
    status,
    summary: string(latestRun.summary, data.summary, root.summary, data.resultSummary, root.resultSummary,
      latestRun.result, data.result, root.result, data.detail, root.output, assistant?.text, assistant?.content),
    failure: string(latestRun.errorMessage, data.errorMessage, root.errorMessage,
      object(data.error ?? root.error).message, data.error, root.error, session.lastError, data.detail),
    question: string(data.questionText, root.questionText, object(data.question ?? root.question).text),
  };
}

function statusEvent(
  run: Pick<AgentRunRecord, "id" | "externalRunId" | "status">,
  status?: RunStatus,
  details?: ReturnType<typeof inspect>,
): RunEvent | null {
  if (!status || status === run.status || status === "queued") return null;
  const base = { runId: run.id, externalRunId: run.externalRunId, timestamp: new Date().toISOString() };
  switch (status) {
    case "running": return { ...base, type: "progress" };
    case "needs_input": return { ...base, type: "needs_input", questionText: details?.question ?? "T3 is waiting for input." };
    case "completed": return { ...base, type: "completed", resultSummary: details?.summary };
    case "failed": return { ...base, type: "failed", errorMessage: details?.failure ?? "T3 run failed." };
    case "cancelled": return { ...base, type: "cancelled" };
  }
}

export class T3CodeDriver implements AgentDriver {
  readonly kind = "t3";
  readonly displayName = "T3 Code";
  private readonly binary: string;
  private readonly dbPath: string;
  private readonly runtimePath: string;
  private readonly workflowsDir: string;
  private readonly execFn: T3ExecFn;
  private readonly autoDiscover: boolean;
  private syntax?: Promise<"flags" | "positional">;

  constructor(config: T3CodeDriverOptions = {}, options: T3CodeDriverOptions = {}) {
    const settings = { ...config, ...options };
    const home = expandHome(settings.homeDir ?? "~/.t3");
    this.binary = settings.binary ?? "t3";
    this.dbPath = settings.dbPath ?? join(home, "userdata", "statev2.sqlite");
    this.runtimePath = settings.runtimePath ?? join(home, "userdata", "server-runtime.json");
    this.workflowsDir = settings.workflowsDir ?? join(home, "workflows");
    this.autoDiscover = settings.autoDiscover ?? true;
    this.execFn = settings.execFn ?? ((binary, args, execOptions) =>
      runCommand({ command: binary, args, env: { T3CODE_HOME: home } }, execOptions));
    if (settings.cliSyntax || settings.execFn) {
      this.syntax = Promise.resolve(settings.cliSyntax ?? "flags");
    }
  }

  private async exec(args: string[], input?: string): Promise<string> {
    const result = await this.execFn(this.binary, args, { input, timeoutMs: 15_000 });
    return typeof result === "string" ? result : result.stdout;
  }

  private cliSyntax(): Promise<"flags" | "positional"> {
    if (!this.syntax) {
      const probe = this.exec(["thread", "start", "--help"])
        .then((help): "flags" | "positional" => help.includes("<project> <message>") ? "positional" : "flags")
        .catch((): "flags" => {
          this.syntax = undefined;
          return "flags";
        });
      this.syntax = probe;
    }
    return this.syntax;
  }

  private async projects(): Promise<JsonObject[]> {
    try {
      await access(this.dbPath, constants.R_OK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const [major, minor] = process.versions.node.split(".").map(Number);
    if ((major === 22 && minor < 12) || (major === 23 && minor < 2)) {
      throw new Error("T3 project discovery needs Node.js with read-only SQLite support (22.12+, 23.2+, or 24+).");
    }
    const db = new DatabaseSync(this.dbPath, { readOnly: true });
    try {
      const cols = new Set(
        db.prepare("PRAGMA table_info(projection_projects)").all().map((row) => String(object(row).name ?? "")),
      );
      if (cols.size === 0) return [];
      const idCol = cols.has("project_id") ? "project_id" : "id";
      const archivedClause = cols.has("archived_at") ? "AND archived_at IS NULL" : "";
      const foldersCol = cols.has("tracked_folders_json") ? ", tracked_folders_json" : "";
      return db.prepare(`
        SELECT ${idCol} AS id, title, workspace_root${foldersCol} FROM projection_projects
        WHERE deleted_at IS NULL ${archivedClause}
      `).all();
    } finally {
      db.close();
    }
  }

  private async workflows(): Promise<string[]> {
    let files: string[];
    try {
      files = await readdir(this.workflowsDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const names = await Promise.all(files.filter((file) => file.endsWith(".ts")).map(async (file) => {
      try {
        if ((await stat(join(this.workflowsDir, file))).isFile()) return file.slice(0, -3);
      } catch (error) {
        if (!["ENOENT", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
      return undefined;
    }));
    return names.filter((name): name is string => name !== undefined).sort();
  }

  private async environments(): Promise<JsonObject[]> {
    return rows(decode(await this.exec(["environment", "list", "--json"])), "environments", "linkedEnvironments");
  }

  async discoverWorkspaces(): Promise<DiscoveredWorkspace[]> {
    if (!this.autoDiscover) return [];
    const [projects, workflows, environments] = await Promise.all([
      this.projects(), this.workflows(), this.environments().catch(() => []),
    ]);
    const workspace = (id: string, name: string, path: string, environmentId?: string, defaultTarget?: string):
    DiscoveredWorkspace => ({
      id, name, path, aliases: [], keywords: [], defaultDriver: this.kind, defaultTarget,
      workflows: environmentId ? [] : workflows, environmentId, source: "t3", enabled: Boolean(path),
    });
    const local = projects.flatMap((row) => {
      const id = string(row.id);
      const path = string(row.workspace_root);
      if (!id || !path) return [];
      const name = string(row.title) ?? id;
      const ws = workspace(id, name, path, undefined, id);
      const slug = name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
      if (slug && slug !== id.toLowerCase()) ws.aliases.push(slug);
      if (typeof row.tracked_folders_json === "string") {
        try {
          const parsed = JSON.parse(row.tracked_folders_json) as unknown;
          if (Array.isArray(parsed)) {
            for (const entry of parsed) {
              const folderName = string(object(entry).name);
              if (folderName && !ws.keywords.includes(folderName)) ws.keywords.push(folderName);
            }
          }
        } catch {
          // Ignore malformed tracked_folders_json
        }
      }
      return [ws];
    });
    const remote = environments.flatMap((environment) => {
      const id = string(environment.environmentId, environment.id);
      if (!id || environment.local === true || environment.isLocal === true) return [];
      const projects = rows(environment, "projects", "workspaces").flatMap((project) => {
        const projectId = string(project.id, project.projectId);
        const path = string(project.workspace_root, project.workspaceRoot, project.path);
        return projectId && path
          ? [workspace(`${id}:${projectId}`, string(project.title, project.name) ?? projectId, path, id, projectId)]
          : [];
      });
      if (projects.length) return projects;
      const path = string(environment.workspace_root, environment.workspaceRoot, environment.path) ?? "";
      return [workspace(id, string(environment.name, environment.title) ?? id, path, id, string(environment.projectId))];
    });
    return [...local, ...remote];
  }

  async doctor(): Promise<DriverDoctorReport> {
    const [version, runtime, environments] = await Promise.allSettled([
      this.exec(["--version"]),
      readFile(this.runtimePath, "utf8").then((text) => JSON.parse(text) as unknown),
      this.environments(),
    ]);
    const warnings: string[] = [];
    if (version.status === "rejected") warnings.push(`T3 CLI: ${redactSecrets(String(version.reason))}`);
    if (runtime.status === "rejected") warnings.push("T3 runtime state is missing or unreadable.");
    if (environments.status === "rejected") warnings.push("Could not list T3 environments.");
    const targets = environments.status === "fulfilled" ? environments.value.flatMap((entry) => {
      const id = string(entry.environmentId, entry.id);
      return id ? [{ id, name: string(entry.name, entry.title) ?? id, status: string(entry.status) ?? "linked" }] : [];
    }) : [];
    const state = runtime.status === "fulfilled" ? object(runtime.value) : {};
    return {
      driver: this.kind, available: version.status === "fulfilled",
      version: version.status === "fulfilled" ? version.value.trim() : undefined,
      targets, warnings, details: { runtimeReadable: runtime.status === "fulfilled", pid: state.pid, port: state.port },
    };
  }

  async dispatch(req: DispatchRequest, callbacks: DispatchCallbacks): Promise<DispatchHandle> {
    const positional = await this.cliSyntax() === "positional";
    const environment = req.environmentId ? ["--environment", req.environmentId] : [];
    const args = req.workflowName
      ? ["workflow", "start", req.workflowName, ...(positional
        ? ["--key", req.runId, "--input", JSON.stringify({ prompt: req.prompt }), "--json"] : [])]
      : req.externalThreadId
        ? ["thread", "send", req.externalThreadId, ...(positional ? ["-", "--json"] : [])]
        : positional
          ? ["thread", "start", req.target, "-", "--json", ...environment]
          : ["thread", "start", "--project", req.target, ...environment];
    const output = decode(await this.exec(args, req.workflowName && positional ? undefined : req.prompt));
    const info = inspect(output, Boolean(req.workflowName));
    const plainId = typeof output === "string"
      ? output.match(/^(?:(?:thread|run|workflow run)(?: id)?:\s*)?([\w][-\w.:/]*)$/i)?.[1]
      : undefined;
    const externalRunId = info.id ?? req.externalThreadId ?? plainId;
    if (!externalRunId) throw new Error("T3 did not return a thread or workflow run ID.");
    const meta = { t3RunKind: req.workflowName ? "workflow" : "thread", workflowName: req.workflowName };
    const base = { runId: req.runId, externalRunId, meta, timestamp: new Date().toISOString() };
    await callbacks.onEvent({ ...base, type: "started" });
    const status = info.status === "queued" ? "running" : info.status ?? "running";
    const event = statusEvent({ id: req.runId, externalRunId, status: "running" }, status, info);
    if (event) await callbacks.onEvent({ ...event, meta });
    return {
      externalRunId, status, summary: info.summary, questionText: event?.questionText, meta,
      async: status === "running" || status === "needs_input",
    };
  }

  private isWorkflow(run: AgentRunRecord): boolean {
    return run.meta.t3RunKind === "workflow" || Boolean(run.meta.workflowName);
  }

  private async findQuestion(id: string): Promise<JsonObject | undefined> {
    const result = decode(await this.exec(["workflow", "questions", "--json"]));
    return rows(result, "questions", "openQuestions").find((entry) => {
      const runId = string(entry.runId, entry.workflowRunId, object(entry.run).id);
      return runId === id && entry.open !== false && !entry.answeredAt
        && !["closed", "answered", "resolved", "cancelled"].includes(string(entry.status) ?? "");
    });
  }

  async poll(run: AgentRunRecord): Promise<RunEvent | null> {
    if (!run.externalRunId) return null;
    const workflow = this.isWorkflow(run);
    const [output, question] = await Promise.all([
      this.exec([workflow ? "workflow" : "thread", "show", run.externalRunId, "--json"]),
      workflow ? this.findQuestion(run.externalRunId).catch(() => undefined) : undefined,
    ]);
    const info = inspect(decode(output), workflow);
    if (question && !["completed", "failed", "cancelled"].includes(info.status ?? "")) {
      const payload = object(question.question);
      const questionText = string(question.questionText, question.prompt, question.text, question.message,
        question.question, payload.prompt, payload.text, question.title, payload.title) ?? "T3 workflow is waiting for input.";
      const t3WaitName = string(question.waitName, question.name, object(question.wait).name, payload.name);
      if (run.status === "needs_input" && run.questionText === questionText && run.meta.t3WaitName === t3WaitName) {
        return null;
      }
      return {
        runId: run.id, externalRunId: run.externalRunId, type: "needs_input", questionText,
        meta: { t3WaitName }, timestamp: new Date().toISOString(),
      };
    }
    return statusEvent(run, info.status, info);
  }

  async answer(run: AgentRunRecord, answerText: string): Promise<RunEvent | null> {
    if (!run.externalRunId) return null;
    const positional = await this.cliSyntax() === "positional";
    if (this.isWorkflow(run)) {
      if (positional) {
        const question = await this.findQuestion(run.externalRunId).catch(() => undefined);
        const wait = string(
          question?.waitName,
          question?.name,
          object(question?.wait).name,
          object(question?.question).name,
          run.meta.t3WaitName,
        );
        if (!wait) throw new Error("T3 did not return a wait name for the workflow question.");
        await this.exec(["workflow", "signal", "--run", run.externalRunId, "--wait", wait,
          JSON.stringify({ choice: answerText })]);
      } else {
        await this.exec(["workflow", "signal", run.externalRunId], answerText);
      }
    } else {
      await this.exec(["thread", "send", run.externalRunId, ...(positional ? ["-", "--json"] : [])], answerText);
    }
    return statusEvent(run, "running");
  }

  async cancel(run: AgentRunRecord): Promise<boolean> {
    if (!run.externalRunId || !this.isWorkflow(run)) return false;
    await this.exec(["workflow", "cancel", run.externalRunId]);
    return true;
  }
}
