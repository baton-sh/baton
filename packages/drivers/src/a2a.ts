import { randomUUID } from "node:crypto";
import {
  redactSecrets,
  type A2aAgentConfig, type AgentArtifact, type AgentDriver, type AgentRunRecord, type DispatchCallbacks, type DispatchHandle,
  type DispatchRequest, type DriverDoctorReport, type DriversConfig, type RunEvent, type RunStatus,
} from "@baton-sh/core";

type JsonObject = Record<string, unknown>;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_FRAME_LENGTH = 8 * 1024 * 1024;

export interface A2aAgentCard {
  name: string;
  url: string;
  capabilities: { streaming: boolean };
  skills: JsonObject[];
  protocolVersion?: string;
}

export interface A2aDriverOptions {
  fetchFn?: typeof fetch;
  /** Allow dispatching to unconfigured ad-hoc http(s):// target URLs. Disabled by default to prevent SSRF/exfiltration. */
  allowAdHocUrls?: boolean;
}

function object(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}

function objects(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.map(object) : [];
}

function string(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === "string" && value.length > 0);
}

function httpUrl(value: string, base?: string | URL): URL {
  const url = new URL(value, base);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("A2A endpoints must be HTTP(S) URLs without embedded credentials.");
  }
  return url;
}

function mapState(value: unknown): RunStatus | undefined {
  switch (string(value)?.toLowerCase().replace(/^task_state_/, "").replaceAll("_", "-")) {
    case "submitted": return "queued";
    case "working": return "running";
    case "input-required": case "auth-required": return "needs_input";
    case "completed": return "completed";
    case "failed": case "rejected": return "failed";
    case "canceled": case "cancelled": return "cancelled";
    default: return undefined;
  }
}

function isTerminal(status?: RunStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function partText(parts: unknown, separator = "\n"): string {
  return objects(parts).flatMap(({ text }) => typeof text === "string" ? [text] : []).join(separator);
}

function artifactParts(artifact: JsonObject): AgentArtifact[] {
  const refs = objects(artifact.parts).flatMap((part): AgentArtifact[] => {
    const file = object(part.file);
    const uri = string(part.url, part.uri, file.uri, file.url, object(part.data).url, object(part.data).uri);
    const label = string(artifact.name, part.filename, file.name, artifact.artifactId, artifact.id) ?? "A2A artifact";
    if (uri) return [{ kind: file.uri || file.url || part.filename ? "file" : "url", label, uri }];
    const raw = string(part.raw, file.bytes);
    if (!raw) return [];
    const mediaType = string(part.mediaType, file.mimeType) ?? "application/octet-stream";
    return [{ kind: "file", label, uri: `data:${mediaType};base64,${raw}` }];
  });
  const uri = string(artifact.uri, artifact.url);
  const label = string(artifact.name, artifact.label, artifact.artifactId, artifact.id) ?? "A2A artifact";
  const content = partText(artifact.parts, "");
  const kind = artifact.kind;
  if (uri) refs.push({
    kind: kind === "pr" || kind === "commit" || kind === "file" || kind === "diff" || kind === "log" ? kind : "url",
    label, uri,
  });
  if (content) refs.push({ kind: "file", label, uri: `data:text/plain;charset=utf-8;base64,${Buffer.from(content).toString("base64")}` });
  return refs;
}

interface Update {
  id?: string;
  contextId?: string;
  status?: RunStatus;
  message?: string;
  artifacts: JsonObject[];
  chunk?: JsonObject;
  append: boolean;
  lastChunk: boolean;
  final: boolean;
}

function readUpdate(value: unknown): Update {
  const root = object(value);
  const task = object(root.task ?? root.statusUpdate ?? root.artifactUpdate ?? value);
  const status = object(task.status);
  const message = object(status.message ?? task.message ?? (Array.isArray(task.parts) ? task : undefined));
  const standaloneMessage = !task.status && !task.artifact && Array.isArray(message.parts);
  const latestMessage = objects(task.history).findLast(({ role }) => role === "ROLE_AGENT" || role === "agent");
  return {
    id: string(task.taskId, task.id, message.taskId, message.messageId),
    contextId: string(task.contextId, message.contextId),
    status: mapState(status.state ?? task.state ?? task.status) ?? (standaloneMessage ? "completed" : undefined),
    message: (partText(message.parts) || string(status.message, task.message) || partText(latestMessage?.parts)) || undefined,
    artifacts: objects(task.artifacts),
    chunk: task.artifact && typeof task.artifact === "object" ? object(task.artifact) : undefined,
    append: task.append === true,
    lastChunk: task.lastChunk !== false,
    final: task.final === true,
  };
}

class RpcError extends Error {}

function rpcResult(value: unknown, id: string): unknown {
  const frame = object(value);
  if (frame.id !== undefined && frame.id !== null && frame.id !== id) {
    throw new RpcError("A2A JSON-RPC response id did not match the request.");
  }
  if (frame.error) throw new RpcError(string(object(frame.error).message) ?? "A2A JSON-RPC request failed.");
  if (!("result" in frame)) throw new RpcError("A2A JSON-RPC response did not contain a result.");
  return frame.result;
}

async function* sseFrames(response: Response): AsyncGenerator<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("A2A server returned an empty event stream.");
  const decoder = new TextDecoder();
  let buffer = "";
  let data: string[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      if (done && buffer) buffer += "\n";
      const lines = buffer.split(/\r\n|\n|\r(?!$)/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line && data.length) {
          const payload = data.join("\n");
          data = [];
          size = 0;
          if (payload === "[DONE]") return;
          yield JSON.parse(payload) as unknown;
        } else if (line.startsWith("data:") || line === "data") {
          const field = line.slice(5).replace(/^ /, "");
          size += field.length + 1;
          if (size > MAX_FRAME_LENGTH) throw new Error("A2A event exceeds the size limit.");
          data.push(field);
        }
      }
      if (buffer.length + size > MAX_FRAME_LENGTH) throw new Error("A2A event exceeds the size limit.");
      if (done) {
        if (data.length && data.join("\n") !== "[DONE]") yield JSON.parse(data.join("\n")) as unknown;
        return;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

interface Task {
  runId: string;
  id: string;
  contextId?: string;
  status?: RunStatus;
  question?: string;
  message?: string;
  callbacks?: DispatchCallbacks;
  artifacts: Map<string, AgentArtifact>;
  fragments: Map<string, JsonObject>;
  artifactSummary?: string;
  stream?: AbortController;
}

function eventFor(task: Task, status?: RunStatus): RunEvent | null {
  const base = {
    runId: task.runId, externalRunId: task.id, timestamp: new Date().toISOString(),
    meta: task.contextId ? { a2aContextId: task.contextId } : undefined,
  };
  switch (status) {
    case "running": return { ...base, type: "progress", message: task.message };
    case "needs_input": return { ...base, type: "needs_input", questionText: task.question };
    case "completed": return { ...base, type: "completed", resultSummary: task.message };
    case "failed": return { ...base, type: "failed", errorMessage: task.message ?? "A2A task failed." };
    case "cancelled": return { ...base, type: "cancelled" };
    default: return null;
  }
}

export class A2aDriver implements AgentDriver {
  readonly kind = "a2a";
  readonly displayName = "Agent2Agent";
  private readonly fetchFn: typeof fetch;
  private readonly allowAdHocUrls: boolean;
  private readonly cards = new Map<string, Promise<A2aAgentCard>>();
  private readonly tasks = new Map<string, Task>();

  constructor(
    private readonly config: Pick<DriversConfig["a2a"], "agents">,
    options: A2aDriverOptions = {},
  ) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.allowAdHocUrls = options.allowAdHocUrls === true;
  }

  private agent(target: string): A2aAgentConfig {
    const configured = this.config.agents.find(({ id, baseUrl }) => {
      if (id === target) return true;
      try {
        return /^https?:\/\//i.test(target) && httpUrl(baseUrl).href === httpUrl(target).href;
      } catch {
        return false;
      }
    });
    if (configured) return configured;
    if (this.allowAdHocUrls && /^https?:\/\//i.test(target)) {
      const url = httpUrl(target);
      return { id: target, name: url.host, baseUrl: url.href, timeoutMs: DEFAULT_TIMEOUT_MS };
    }
    throw new Error(`Unknown A2A agent: ${target}`);
  }

  private headers(agent: A2aAgentConfig, url: URL): Record<string, string> {
    const token = agent.authTokenEnv ? process.env[agent.authTokenEnv] : undefined;
    return token && url.origin === httpUrl(agent.baseUrl).origin ? { Authorization: `Bearer ${token}` } : {};
  }

  async fetchAgentCard(baseUrl: string): Promise<A2aAgentCard> {
    const parsed = httpUrl(baseUrl);
    const configured = this.config.agents.find((agent) => httpUrl(agent.baseUrl).href === parsed.href);
    return this.card(configured ?? { id: parsed.href, name: parsed.host, baseUrl: parsed.href, timeoutMs: DEFAULT_TIMEOUT_MS });
  }

  private card(agent: A2aAgentConfig): Promise<A2aAgentCard> {
    const key = JSON.stringify([agent.baseUrl, agent.authTokenEnv]);
    const cached = this.cards.get(key);
    if (cached) return cached;
    const pending = this.loadCard(agent).catch((error) => {
      this.cards.delete(key);
      throw error;
    });
    this.cards.set(key, pending);
    return pending;
  }

  private async loadCard(agent: A2aAgentConfig): Promise<A2aAgentCard> {
    const base = httpUrl(agent.baseUrl);
    const standard = new URL("/.well-known/agent-card.json", base);
    const legacy = new URL(base);
    legacy.pathname = legacy.pathname.replace(/\/$/, "") + "/.well-known/agent.json";
    legacy.search = "";
    legacy.hash = "";
    for (const url of [standard, legacy]) {
      const response = await this.fetchFn(url, {
        headers: { ...this.headers(agent, url), Accept: "application/json" },
        redirect: "error", signal: AbortSignal.timeout(agent.timeoutMs),
      });
      if ((response.status === 404 || response.status === 405) && url === standard) {
        await response.body?.cancel();
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`A2A Agent Card request failed with HTTP ${response.status}.`);
      }
      const card = object(await response.json());
      const name = string(card.name);
      if (!name) throw new Error("A2A Agent Card did not contain a name.");
      const iface = objects(card.supportedInterfaces).find(({ protocolBinding, protocolVersion }) =>
        typeof protocolBinding === "string" && /^JSONRPC$/i.test(protocolBinding) && protocolVersion === "1.0");
      if (!iface && Array.isArray(card.supportedInterfaces)) {
        throw new Error("A2A Agent Card does not offer a v1.0 JSON-RPC endpoint.");
      }
      return {
        name, url: httpUrl(string(iface?.url, card.url) ?? base.href, base).href,
        capabilities: { streaming: object(card.capabilities).streaming === true },
        skills: objects(card.skills), protocolVersion: string(iface?.protocolVersion),
      };
    }
    throw new Error("A2A Agent Card not found.");
  }

  private async rpc(
    agent: A2aAgentConfig, card: A2aAgentCard, method: string, params: JsonObject,
    stream?: AbortController,
  ): Promise<{ response: Response; id: string }> {
    const url = httpUrl(card.url);
    const id = randomUUID();
    const connectTimeout = stream ? new AbortController() : undefined;
    const connectTimer = connectTimeout
      ? setTimeout(() => connectTimeout.abort(new Error(`A2A ${method} timed out after ${agent.timeoutMs} ms`)), agent.timeoutMs)
      : undefined;
    connectTimer?.unref();
    const signal = stream && connectTimeout
      ? AbortSignal.any([connectTimeout.signal, stream.signal])
      : AbortSignal.timeout(agent.timeoutMs);
    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method: "POST",
        headers: {
          ...this.headers(agent, url), "Content-Type": "application/json",
          Accept: stream ? "text/event-stream, application/json" : "application/json",
          ...(card.protocolVersion ? { "A2A-Version": card.protocolVersion } : {}),
        },
        redirect: "error", signal,
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      });
    } finally {
      if (connectTimer) clearTimeout(connectTimer);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`A2A ${method} failed with HTTP ${response.status}.`);
    }
    return { response, id };
  }

  private messageParams(card: A2aAgentCard, text: string, taskId: string, contextId?: string, existing = false): JsonObject {
    if (card.protocolVersion) {
      return {
        message: {
          role: "ROLE_USER", messageId: existing ? randomUUID() : taskId, parts: [{ text }],
          ...(existing ? { taskId, contextId } : {}),
        },
      };
    }
    return { id: taskId, message: { role: "user", parts: [{ type: "text", text }] } };
  }

  async doctor(): Promise<DriverDoctorReport> {
    const warnings: string[] = [];
    const targets = await Promise.all(this.config.agents.map(async (agent) => {
      try {
        const card = await this.card(agent);
        return {
          id: agent.id, name: agent.name, status: "available",
          meta: { agentName: card.name, streaming: card.capabilities.streaming, skills: card.skills },
        };
      } catch (error) {
        warnings.push(`${agent.id}: ${redactSecrets(String(error))}`);
        return { id: agent.id, name: agent.name, status: "unavailable" };
      }
    }));
    return { driver: this.kind, available: targets.some(({ status }) => status === "available"), targets, warnings };
  }

  async dispatch(req: DispatchRequest, callbacks: DispatchCallbacks): Promise<DispatchHandle> {
    const agent = this.agent(req.target);
    const card = await this.card(agent);
    if (this.tasks.has(req.runId)) throw new Error(`A2A run already active: ${req.runId}`);
    const stream = card.capabilities.streaming ? new AbortController() : undefined;
    const task: Task = { runId: req.runId, id: randomUUID(), callbacks, artifacts: new Map(), fragments: new Map(), stream };
    this.tasks.set(req.runId, task);
    let frames: AsyncGenerator<unknown> | undefined;
    try {
      const method = card.protocolVersion
        ? stream ? "SendStreamingMessage" : "SendMessage"
        : stream ? "tasks/sendSubscribe" : "tasks/send";
      const { response, id } = await this.rpc(agent, card, method, this.messageParams(card, req.prompt, task.id), stream);
      if (stream && response.headers.get("content-type")?.includes("text/event-stream")) frames = sseFrames(response);
      const first = frames ? (await frames.next()).value : await response.json();
      const update = readUpdate(rpcResult(first, id));
      if (card.protocolVersion && !update.id) throw new Error("A2A agent did not return a task or message ID.");
      task.id = update.id ?? task.id;
      await callbacks.onEvent({
        runId: req.runId, externalRunId: task.id, type: "started", timestamp: new Date().toISOString(),
      });
      const event = await this.apply(task, update);
      if (event) await callbacks.onEvent(event);
      if (frames && task.stream && !update.final && !isTerminal(task.status) && task.status !== "needs_input") {
        void this.consume(task, task.stream, frames, id).catch(() => {});
      } else {
        task.stream = undefined;
        await frames?.return(undefined);
      }
      if (isTerminal(task.status)) this.tasks.delete(req.runId);
      return {
        externalRunId: task.id, status: task.status ?? "running", async: !isTerminal(task.status),
        summary: task.message, questionText: task.question, artifacts: [...task.artifacts.values()],
        meta: { a2aContextId: task.contextId },
      };
    } catch (error) {
      stream?.abort();
      await frames?.return(undefined);
      this.tasks.delete(req.runId);
      throw error;
    }
  }

  private async apply(task: Task, update: Update, streaming = false): Promise<RunEvent | null> {
    const { status, message } = update;
    if (update.contextId) task.contextId = update.contextId;
    if (message || (status && status !== task.status && task.status === "needs_input") || status === "failed") {
      task.message = message;
    }
    const previousQuestion = task.question;
    if (status === "needs_input") task.question = message ?? previousQuestion ?? "A2A agent is waiting for input.";
    else if (status) task.question = undefined;
    const changed = status && (task.status !== status || task.question !== previousQuestion);
    if (status) task.status = status;
    const artifacts = [...update.artifacts];
    if (update.chunk) {
      const id = string(update.chunk.artifactId, update.chunk.id) ?? "";
      const previous = update.append ? task.fragments.get(id) : undefined;
      const chunk = { ...previous, ...update.chunk, parts: [...objects(previous?.parts), ...objects(update.chunk.parts)] };
      if (update.lastChunk) {
        artifacts.push(chunk);
        task.fragments.delete(id);
      } else {
        task.fragments.set(id, chunk);
      }
    }
    if (isTerminal(status)) {
      artifacts.push(...task.fragments.values());
      task.fragments.clear();
    }
    const artifactText = artifacts.map(({ parts }) => partText(parts, "")).filter(Boolean).join("\n");
    if (artifactText) task.artifactSummary = artifactText;
    if (!message && status === "completed") task.message = task.artifactSummary ?? task.message;
    const callbacks = task.callbacks;
    for (const artifact of artifacts.flatMap(artifactParts)) {
      if (task.artifacts.has(artifact.uri)) continue;
      task.artifacts.set(artifact.uri, artifact);
      const event: RunEvent = {
        runId: task.runId, externalRunId: task.id, type: "artifact", timestamp: new Date().toISOString(), artifact,
        meta: task.contextId ? { a2aContextId: task.contextId } : undefined,
      };
      // A recovered run has no dispatch callback. Let Baton persist each artifact before the terminal transition.
      if (!callbacks) return event;
      await callbacks.onEvent(event);
    }
    return eventFor(task, changed || (streaming && status === "running" && message) ? status : undefined);
  }

  private async consume(
    task: Task, controller: AbortController, frames: AsyncGenerator<unknown>, id: string,
  ): Promise<void> {
    try {
      for await (const frame of frames) {
        if (controller.signal.aborted) break;
        const update = readUpdate(rpcResult(frame, id));
        if (update.id && update.id !== task.id) continue;
        const event = await this.apply(task, update, true);
        if (event) await task.callbacks?.onEvent(event);
        if (update.final || isTerminal(task.status) || task.status === "needs_input") break;
      }
    } catch (error) {
      if (!controller.signal.aborted && !isTerminal(task.status) && error instanceof RpcError) {
        const event = await this.apply(task, {
          status: "failed", message: error.message, artifacts: [], append: false, lastChunk: true, final: true,
        });
        if (event) await task.callbacks?.onEvent(event);
      }
      // Polling continues after a dropped or timed out SSE connection.
    } finally {
      if (task.stream === controller) task.stream = undefined;
      if (isTerminal(task.status)) this.tasks.delete(task.runId);
    }
  }

  private existingTask(run: AgentRunRecord, id: string): Task {
    return this.tasks.get(run.id) ?? {
      runId: run.id, id, contextId: string(run.meta.a2aContextId), status: run.status,
      question: run.questionText, message: run.resultSummary,
      artifacts: new Map(run.artifacts.map((artifact) => [artifact.uri, artifact])), fragments: new Map(),
    };
  }

  async poll(run: AgentRunRecord): Promise<RunEvent | null> {
    const id = run.externalRunId;
    if (!id) return null;
    const task = this.existingTask(run, id);
    if (task.stream || isTerminal(task.status)) return null;
    const agent = this.agent(run.target);
    const card = await this.card(agent);
    const rpc = await this.rpc(agent, card, card.protocolVersion ? "GetTask" : "tasks/get", { id });
    const update = readUpdate(rpcResult(await rpc.response.json(), rpc.id));
    const event = await this.apply(task, update);
    if (isTerminal(task.status)) this.tasks.delete(run.id);
    return event;
  }

  async answer(run: AgentRunRecord, answerText: string): Promise<RunEvent | null> {
    const id = run.externalRunId;
    if (!id) return null;
    const task = this.existingTask(run, id);
    const agent = this.agent(run.target);
    const card = await this.card(agent);
    task.stream?.abort();
    task.stream = undefined;
    const rpc = await this.rpc(agent, card, card.protocolVersion ? "SendMessage" : "tasks/send",
      this.messageParams(card, answerText, id, task.contextId, true));
    const update = readUpdate(rpcResult(await rpc.response.json(), rpc.id));
    const event = await this.apply(task, update);
    if (isTerminal(task.status)) this.tasks.delete(run.id);
    return event;
  }

  async cancel(run: AgentRunRecord): Promise<boolean> {
    const id = run.externalRunId;
    if (!id) return false;
    const agent = this.agent(run.target);
    const card = await this.card(agent);
    const rpc = await this.rpc(agent, card, card.protocolVersion ? "CancelTask" : "tasks/cancel", { id });
    rpcResult(await rpc.response.json(), rpc.id);
    this.tasks.get(run.id)?.stream?.abort();
    this.tasks.delete(run.id);
    return true;
  }

  async close(): Promise<void> {
    for (const task of this.tasks.values()) task.stream?.abort();
    this.tasks.clear();
  }
}
