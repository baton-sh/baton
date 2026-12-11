import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { resolve } from "node:path";
import {
  redactSecrets,
  type AgentDriver, type AgentRunRecord, type DispatchCallbacks, type DispatchHandle, type DispatchRequest,
  type DriverDoctorReport, type DriversConfig, type RunEvent,
} from "@baton-sh/core";
import { CapturedOutput, expandHome, probeCommand, spawnAgent, terminateProcess } from "./cli.js";

const MAX_FRAME_LENGTH = 4 * 1024 * 1024;
const MAX_SUMMARY_LENGTH = 1024 * 1024;
type JsonObject = Record<string, unknown>;
type RpcId = number | string;

function object(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}

function string(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

interface PermissionOption {
  optionId: string;
  kind: string;
}

interface Permission {
  id: RpcId;
  options: PermissionOption[];
  questionText: string;
}

class AcpConnection {
  private nextId = 0;
  private buffered = "";
  private failure?: Error;
  private readonly pending = new Map<number, { resolve: (result: JsonObject) => void; reject: (error: Error) => void }>();
  readonly closed: Promise<void>;
  readonly stderr = new CapturedOutput(16 * 1024);

  constructor(readonly child: ChildProcessWithoutNullStreams, onMessage: (message: JsonObject) => void) {
    this.closed = new Promise((resolve) => child.once("close", (code, signal) => {
      const error = this.stderr.text();
      this.fail(new Error(`ACP process exited with ${signal ?? `code ${code}`}${error ? `: ${error}` : ""}`));
      resolve();
    }));
    child.stderr.on("data", (chunk: Buffer) => this.stderr.append(chunk));
    child.on("error", (error) => this.fail(error));
    child.stdin.on("error", (error) => this.fail(error));
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (this.failure) return;
      const lines = (this.buffered + chunk).split("\n");
      this.buffered = lines.pop() ?? "";
      try {
        if (this.buffered.length > MAX_FRAME_LENGTH) throw new Error("ACP frame exceeds the size limit.");
        for (const line of lines) {
          if (!line.trim()) continue;
          if (line.length > MAX_FRAME_LENGTH) throw new Error("ACP frame exceeds the size limit.");
          const rpc = object(JSON.parse(line));
          if (rpc.jsonrpc !== "2.0") throw new Error("Invalid ACP JSON-RPC message.");
          if (typeof rpc.method === "string") {
            onMessage(rpc);
            continue;
          }
          const id = rpc.id;
          if (typeof id !== "number") continue;
          const pending = this.pending.get(id);
          if (!pending) continue;
          this.pending.delete(id);
          if (rpc.error) {
            pending.reject(new Error(string(object(rpc.error).message) ?? "ACP JSON-RPC error."));
          } else if ("result" in rpc) {
            pending.resolve(object(rpc.result));
          } else {
            pending.reject(new Error("ACP JSON-RPC response did not contain a result."));
          }
        }
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)));
        terminateProcess(child);
      }
    });
  }

  fail(error: Error): void {
    this.failure ??= error;
    for (const { reject } of this.pending.values()) reject(this.failure);
    this.pending.clear();
  }

  write(message: JsonObject): void {
    if (this.failure) throw this.failure;
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }

  async request(method: string, params: JsonObject, timeoutMs?: number): Promise<JsonObject> {
    if (this.failure) throw this.failure;
    const id = ++this.nextId;
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
      this.fail(new Error(`ACP ${method} timed out after ${timeoutMs} ms.`));
    }, timeoutMs);
    try {
      return await new Promise<JsonObject>((resolve, reject) => {
        this.pending.set(id, { resolve, reject });
        this.write({ method, id, params });
      });
    } finally {
      clearTimeout(timer);
      this.pending.delete(id);
    }
  }

  async shutdown(graceMs = 250): Promise<void> {
    this.child.stdin.end();
    const timer = setTimeout(() => terminateProcess(this.child), graceMs);
    try {
      await this.closed;
    } finally {
      clearTimeout(timer);
    }
  }
}

interface Session {
  runId: string;
  sessionId?: string;
  connection: AcpConnection;
  callbacks: DispatchCallbacks;
  autoApprove: boolean;
  permissions: Map<RpcId, Permission>;
  events: Promise<void>;
  summary: string;
  cancelled: boolean;
  finishing: boolean;
}

function permissionOptions(value: unknown): PermissionOption[] {
  return Array.isArray(value) ? value.flatMap((entry) => {
    const { optionId, kind } = object(entry);
    return typeof optionId === "string" && typeof kind === "string" ? [{ optionId, kind }] : [];
  }) : [];
}

function selectOption(options: PermissionOption[], answer: string): PermissionOption | undefined {
  const response = answer.trim();
  const exact = options.find(({ optionId }) => optionId === response);
  if (exact) return exact;
  if (/^(approve|yes|allow)$/i.test(response)) return options.find(({ kind }) => kind.startsWith("allow_"));
  if (/^(deny|no|reject)$/i.test(response)) return options.find(({ kind }) => kind.startsWith("reject_"));
  return undefined;
}

function respond(session: Session, permission: Permission, option?: PermissionOption): void {
  const outcome = option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" };
  session.connection.write({ id: permission.id, result: { outcome } });
  session.permissions.delete(permission.id);
}

function permissionEvent(permission: Permission): Pick<RunEvent, "type" | "questionText" | "meta"> {
  return {
    type: "needs_input",
    questionText: permission.questionText,
    meta: { permissionId: permission.id, permissionOptions: permission.options },
  };
}

export interface AcpDriverOptions {
  setupTimeoutMs?: number;
  probeFn?: (command: string, sshHost?: string) => Promise<void>;
}

export class AcpDriver implements AgentDriver {
  readonly kind = "acp";
  readonly displayName = "Agent Client Protocol";
  private readonly sessions = new Map<string, Session>();

  constructor(
    private readonly config: Pick<DriversConfig["acp"], "agents">,
    private readonly options: AcpDriverOptions = {},
  ) {}

  async doctor(): Promise<DriverDoctorReport> {
    const warnings: string[] = [];
    const probe = this.options.probeFn ?? probeCommand;
    const targets = await Promise.all(this.config.agents.map(async ({ id, name, command, sshHost }) => {
      try {
        await probe(command, sshHost);
        return { id, name, status: "available" };
      } catch (error) {
        warnings.push(`${id}: ${redactSecrets(String(error))}`);
        return { id, name, status: "unavailable" };
      }
    }));
    return { driver: this.kind, available: targets.some(({ status }) => status === "available"), targets, warnings };
  }

  async dispatch(req: DispatchRequest, callbacks: DispatchCallbacks): Promise<DispatchHandle> {
    const agent = this.config.agents.find(({ id }) => id === req.target);
    if (!agent) throw new Error(`Unknown ACP agent: ${req.target}`);
    if (this.sessions.has(req.runId)) throw new Error(`ACP run already active: ${req.runId}`);
    const requestedCwd = req.workspacePath ?? agent.cwd;
    const cwd = requestedCwd
      ? agent.sshHost ? requestedCwd : resolve(expandHome(requestedCwd))
      : agent.sshHost ? "." : process.cwd();
    const env = { ...agent.env, BATON_RUN_ID: req.runId, BATON_ISSUE: req.issueNumber?.toString() ?? "" };
    const child = spawnAgent({ ...agent, cwd: agent.sshHost ? undefined : cwd, env });
    const connection = new AcpConnection(child, (message) => this.onMessage(session, message));
    const session: Session = {
      runId: req.runId, connection, callbacks, autoApprove: agent.autoApprovePermissions,
      permissions: new Map(), events: Promise.resolve(), summary: "", cancelled: false, finishing: false,
    };
    this.sessions.set(req.runId, session);
    const timeout = this.options.setupTimeoutMs ?? 30_000;
    try {
      const initialized = await connection.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      }, timeout);
      if (initialized.protocolVersion !== 1) throw new Error("ACP agent did not negotiate protocol version 1.");
      const mcpServers = req.mcpEndpoint ? [{ name: "baton", url: req.mcpEndpoint, type: "http", headers: [] }] : [];
      const created = await connection.request("session/new", { cwd, mcpServers }, timeout);
      const sessionId = string(created.sessionId);
      if (!sessionId) throw new Error("ACP agent did not return a session ID.");
      session.sessionId = sessionId;
      await this.emit(session, { type: "started" });
      void this.prompt(session, req.prompt).catch(() => {});
      return { externalRunId: sessionId, status: "running", async: true };
    } catch (error) {
      this.sessions.delete(req.runId);
      await connection.shutdown();
      if (session.cancelled) return { externalRunId: session.sessionId, status: "cancelled" };
      throw error;
    }
  }

  private emit(session: Session, event: Partial<RunEvent> & Pick<RunEvent, "type">): Promise<void> {
    const next = session.events.then(() => session.callbacks.onEvent({
      runId: session.runId, externalRunId: session.sessionId, timestamp: new Date().toISOString(), ...event,
    }));
    session.events = next.catch((error) => session.connection.fail(error instanceof Error ? error : new Error(String(error))));
    return next;
  }

  private onMessage(session: Session, rpc: JsonObject): void {
    const params = object(rpc.params);
    const id = rpc.id;
    const request = typeof id === "number" || typeof id === "string";
    if (rpc.method === "session/request_permission" && request && session.sessionId !== undefined && params.sessionId === session.sessionId) {
      const tool = object(params.toolCall);
      const permission = {
        id, options: permissionOptions(params.options),
        questionText: string(tool.title) ?? string(object(tool.rawInput).command) ?? "Approve the agent's tool call?",
      };
      if (session.cancelled || session.finishing) return respond(session, permission);
      if (session.autoApprove) {
        return respond(session, permission, permission.options.find(({ kind }) => kind.startsWith("allow_")));
      }
      session.permissions.set(id, permission);
      if (session.permissions.size === 1) void this.emit(session, permissionEvent(permission)).catch(() => {});
      return;
    }
    if (request) {
      session.connection.write({ id, error: { code: -32601, message: "Method not supported by this ACP client." } });
      return;
    }
    if (rpc.method !== "session/update" || session.sessionId === undefined || params.sessionId !== session.sessionId || session.cancelled) return;
    const update = object(params.update);
    const kind = update.sessionUpdate;
    let message: string | undefined;
    switch (kind) {
      case "agent_message_chunk":
        message = string(object(update.content).text);
        if (message) session.summary += message.slice(0, Math.max(0, MAX_SUMMARY_LENGTH - session.summary.length));
        break;
      case "tool_call": case "tool_call_update":
        message = string(update.title) ?? string(update.status);
        break;
      case "plan":
        message = Array.isArray(update.entries)
          ? update.entries.map((entry) => string(object(entry).content)).filter(Boolean).join("\n")
          : undefined;
        break;
      default: return;
    }
    void this.emit(session, { type: "progress", message, meta: { sessionUpdate: kind } }).catch(() => {});
  }

  private async prompt(session: Session, prompt: string): Promise<void> {
    let event: Partial<RunEvent> & Pick<RunEvent, "type">;
    try {
      const result = await session.connection.request("session/prompt", {
        sessionId: session.sessionId, prompt: [{ type: "text", text: prompt }],
      });
      event = session.cancelled || result.stopReason === "cancelled" ? { type: "cancelled" } : {
        type: "completed", resultSummary: session.summary, meta: { stopReason: result.stopReason },
      };
    } catch (error) {
      event = session.cancelled ? { type: "cancelled" }
        : { type: "failed", errorMessage: error instanceof Error ? error.message : String(error) };
    }
    session.finishing = true;
    session.permissions.clear();
    try {
      await this.emit(session, event);
    } finally {
      await session.connection.shutdown();
      this.sessions.delete(session.runId);
    }
  }

  async answer(run: AgentRunRecord, answerText: string): Promise<RunEvent | null> {
    const session = this.sessions.get(run.id);
    if (!session || session.cancelled || session.finishing) return null;
    const permission = session.permissions.values().next().value;
    if (!permission) return null;
    const option = selectOption(permission.options, answerText);
    if (!option && !/^(deny|no|reject|cancel|cancelled)$/i.test(answerText.trim())) {
      throw new Error("Answer with approve, deny, or one of the available permission option IDs.");
    }
    respond(session, permission, option);
    const next = session.permissions.values().next().value;
    return {
      runId: run.id, externalRunId: session.sessionId, timestamp: new Date().toISOString(),
      ...(next ? permissionEvent(next) : { type: "progress", message: "ACP permission answered." }),
    };
  }

  async cancel(run: AgentRunRecord): Promise<boolean> {
    const session = this.sessions.get(run.id);
    if (!session || session.cancelled || session.finishing) return false;
    this.cancelSession(session);
    return true;
  }

  private cancelSession(session: Session): void {
    session.cancelled = true;
    try {
      if (session.sessionId) session.connection.write({ method: "session/cancel", params: { sessionId: session.sessionId } });
      for (const permission of session.permissions.values()) respond(session, permission);
    } catch {
      // The child may have exited between the cancellation request and the write.
    }
    void session.connection.shutdown();
  }

  async close(): Promise<void> {
    const sessions = [...this.sessions.values()];
    for (const session of sessions) {
      if (!session.cancelled && !session.finishing) this.cancelSession(session);
    }
    await Promise.all(sessions.map(({ connection }) => connection.closed));
  }
}
