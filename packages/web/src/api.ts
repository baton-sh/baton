import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import type {
  AddCommentInput,
  AddLinkInput,
  BatonController,
  BatonSseEvent,
  ChannelScanOptions,
  CreateIssueInput,
  DispatchIssueOptions,
  ListIssuesFilter,
  NormalizedHookEvent,
  NotificationEvent,
  PolicyMode,
  UpdateIssueInput,
} from "@baton-sh/core";
import { serve } from "@hono/node-server";
import { Hono, type Context } from "hono";
import { pageContentSecurityPolicy, renderPage } from "./ui/page.js";

export interface WebAppOptions {
  authToken?: string;
  mcpPath?: string;
  mcpHandler?: (req: Request) => Promise<Response>;
  hookNormalizer?: (source: string, body: unknown) => NormalizedHookEvent;
}

export interface WebServerOptions extends WebAppOptions {
  host?: string;
  port?: number;
}

class InputError extends Error {}
class PayloadTooLargeError extends Error {}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const MAX_JSON_BYTES = 4 * 1024 * 1024;

type JsonObject = Record<string, unknown>;
type Check = (value: unknown) => boolean;

const isString: Check = (value) => typeof value === "string";
const nonempty: Check = (value) => typeof value === "string" && value.trim().length > 0;
const positive: Check = (value) => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const boolean: Check = (value) => typeof value === "boolean";
const oneOf = (...values: string[]): Check => (value) => typeof value === "string" && values.includes(value);
const arrayOf = (check: Check): Check => (value) => Array.isArray(value) && value.every(check);
const nullable = (check: Check): Check => (value) => value === null || check(value);
const object = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

const states = ["open", "in_progress", "blocked", "in_review", "closed"];
const priority = oneOf("low", "medium", "high", "urgent");
const runStatus = oneOf("queued", "running", "needs_input", "completed", "failed", "cancelled", "active", "all");
const approvalStatus = oneOf("pending", "approved", "rejected", "expired", "executed", "failed", "all");
const policyMode = oneOf("observe_only", "draft_confirm", "semi_auto", "auto_safe");
const sources = oneOf("claude", "codex", "gemini", "generic");
const hookEvents = oneOf("started", "progress", "needs_input", "completed", "failed");

const issueFields = {
  title: nonempty,
  body: isString,
  state: oneOf(...states),
  priority,
  labels: arrayOf(isString),
  assignees: arrayOf(isString),
  workspaceId: nonempty,
  parentIssueNumber: positive,
  blockedBy: arrayOf(positive),
};

const linkFields = {
  kind: oneOf(
    "lark_chat", "lark_message", "lark_doc", "lark_task", "lark_event", "lark_base", "t3_thread",
    "t3_workflow", "acp_session", "a2a_task", "cli_run", "hook_session", "github_issue", "github_pr", "url",
  ),
  externalId: nonempty,
  url: isString,
  title: isString,
  meta: object,
};

function fields<T>(body: JsonObject, checks: Record<string, Check>, required: string[] = []): T {
  const selected: JsonObject = {};
  for (const [key, check] of Object.entries(checks)) {
    if (!Object.hasOwn(body, key)) {
      if (required.includes(key)) throw new InputError(`Missing ${key}.`);
      continue;
    }
    if (!check(body[key])) throw new InputError(`Invalid ${key}.`);
    selected[key] = body[key];
  }
  return selected as T;
}

async function readJson(c: Context, optional = false): Promise<unknown> {
  const declaredLen = Number(c.req.header("content-length"));
  if (Number.isFinite(declaredLen) && declaredLen > MAX_JSON_BYTES) {
    throw new PayloadTooLargeError("Request body exceeds size limit.");
  }
  const text = await c.req.text();
  if (Buffer.byteLength(text, "utf8") > MAX_JSON_BYTES) {
    throw new PayloadTooLargeError("Request body exceeds size limit.");
  }
  if (optional && text.trim() === "") return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new InputError("Expected valid JSON.");
  }
}

async function readObject(c: Context, optional = false): Promise<JsonObject> {
  const value = await readJson(c, optional);
  if (!object(value)) throw new InputError("Expected a JSON object.");
  return value;
}

function integer(value: string | undefined, field: string): number | undefined {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!/^\d+$/.test(value) || !positive(number)) throw new InputError(`Invalid ${field}.`);
  return number;
}

function queryEnum<T>(value: string | undefined, field: string, check: Check): T | undefined {
  if (value !== undefined && !check(value)) throw new InputError(`Invalid ${field}.`);
  return value as T | undefined;
}

function issueNumber(c: Context): number {
  return integer(c.req.param("number"), "issue number")!;
}

function notFound(c: Context, name: string) {
  return c.json({ error: `${name} not found.` }, 404);
}

function defaultHookNormalizer(source: NormalizedHookEvent["source"], payload: unknown): NormalizedHookEvent {
  if (!object(payload)) throw new InputError("Expected a hook payload object.");
  const body = payload;
  const eventName = body.eventType ?? body.event_type ?? body.hook_event_name ?? body.event ?? body.type;
  const aliases: Record<string, NormalizedHookEvent["eventType"]> = {
    SessionStart: "started",
    BeforeAgent: "started",
    PermissionRequest: "needs_input",
    Notification: "needs_input",
    Stop: "completed",
    SessionEnd: "completed",
    SubagentStop: "completed",
    PostToolUseFailure: "failed",
    AfterAgent: "completed",
    "agent-turn-complete": "completed",
    "approval-requested": "needs_input",
  };
  const eventType = typeof eventName === "string" && hookEvents(eventName)
    ? eventName as NormalizedHookEvent["eventType"]
    : typeof eventName === "string" && Object.hasOwn(aliases, eventName) ? aliases[eventName] : "progress";
  const runId = body.runId ?? body.run_id;
  const sessionId = body.sessionId ?? body.session_id ?? body.threadId ?? body.thread_id ?? body["thread-id"] ?? runId;
  if (typeof sessionId !== "string" || !sessionId.trim()) throw new InputError("A hook session, thread, or run ID is required.");
  const message = body.message ?? body.summary ?? body.last_assistant_message ?? body["last-assistant-message"] ?? body.error;
  const issue = body.issueNumber ?? body.issue_number;
  const issueNumber = typeof issue === "string" ? integer(issue, "issue number") : issue;
  const artifact = (value: unknown) => object(value)
    && oneOf("pr", "commit", "file", "url", "diff", "log")(value.kind)
    && nonempty(value.label) && nonempty(value.uri);
  return {
    ...fields<Partial<NormalizedHookEvent>>({ ...body, ...(runId === undefined ? {} : { runId }), ...(issueNumber === undefined ? {} : { issueNumber }) }, {
      cwd: isString, issueNumber: positive, runId: nonempty, title: isString, artifacts: arrayOf(artifact),
    }),
    source,
    sessionId,
    eventType,
    message: typeof message === "string" ? message : `${source} hook received`,
    raw: body,
    timestamp: typeof body.timestamp === "string" && Number.isFinite(Date.parse(body.timestamp))
      ? body.timestamp : new Date().toISOString(),
  };
}

async function eventStream(controller: BatonController, signal: AbortSignal): Promise<ReadableStream<Uint8Array>> {
  const encoder = new TextEncoder();
  const pending: BatonSseEvent[] = [];
  let output: ReadableStreamDefaultController<Uint8Array>;
  let stopListening: (() => void) | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let ready = false;
  let stopped = false;

  function cleanup() {
    if (stopped) return;
    stopped = true;
    pending.length = 0;
    signal.removeEventListener("abort", abort);
    clearInterval(heartbeat);
    stopListening?.();
  }

  function abort() {
    if (stopped) return;
    cleanup();
    try {
      output.close();
    } catch {
      // Stream may already be closed or errored.
    }
  }

  function send(type: string, data: unknown) {
    if (stopped) return;
    try {
      output.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify(data ?? null)}\n\n`));
    } catch {
      cleanup();
    }
  }

  const stream = new ReadableStream<Uint8Array>({
    start(stream) {
      output = stream;
    },
    cancel: cleanup,
  });
  if (signal.aborted) {
    abort();
    return stream;
  }
  signal.addEventListener("abort", abort, { once: true });
  try {
    stopListening = controller.subscribe((event) => {
      if (stopped) return;
      if (ready) send(event.type, event.data);
      else pending.push(event);
    });
    if (stopped) {
      stopListening();
      return stream;
    }
    const snapshot = await controller.getSnapshot();
    if (stopped) return stream;
    send("snapshot", snapshot);
    ready = true;
    for (const event of pending) send(event.type, event.data);
    pending.length = 0;
    heartbeat = setInterval(() => {
      if (stopped) return;
      try {
        output.enqueue(encoder.encode(": heartbeat\n\n"));
      } catch {
        cleanup();
      }
    }, 15_000);
    heartbeat.unref();
  } catch (error) {
    abort();
    throw error;
  }
  return stream;
}

export function createWebApp(controller: BatonController, options: WebAppOptions = {}) {
  return buildWebApp(controller, options);
}

function buildWebApp(controller: BatonController, options: WebAppOptions, shutdown?: AbortSignal) {
  const app = new Hono();
  const mcpPath = options.mcpPath ?? "/mcp";
  const token = options.authToken && options.authToken.length > 0 ? options.authToken : undefined;
  const tokenDigest = token === undefined ? undefined : createHash("sha256").update(token).digest();

  const isAllowedHost = (reqUrl: URL): boolean =>
    tokenDigest !== undefined || reqUrl.protocol === "https:" || LOOPBACK_HOSTS.has(reqUrl.hostname);

  app.onError((error, c) => {
    if (error instanceof PayloadTooLargeError) return c.json({ error: error.message }, 413);
    if (error instanceof InputError) return c.json({ error: error.message }, 400);
    return c.json({ error: "Internal server error." }, 500);
  });
  app.notFound((c) => notFound(c, "Route"));

  app.use("/api/*", async (c, next) => {
    c.header("X-Content-Type-Options", "nosniff");
    const reqUrl = new URL(c.req.url);
    if (!isAllowedHost(reqUrl)) {
      return c.json({ error: "Host not allowed without authentication." }, 403);
    }
    if (tokenDigest) {
      const provided = /^Bearer +([^\s]+)$/i.exec(c.req.header("Authorization") ?? "")?.[1] ?? "";
      const suppliedDigest = createHash("sha256").update(provided).digest();
      if (!timingSafeEqual(tokenDigest, suppliedDigest) || !provided) {
        c.header("WWW-Authenticate", "Bearer");
        return c.json({ error: "Authentication required." }, 401);
      }
    }
    const origin = c.req.header("Origin");
    if (origin && c.req.method !== "GET" && c.req.method !== "HEAD") {
      if (origin !== reqUrl.origin) {
        return c.json({ error: "Invalid request origin." }, 400);
      }
    }
    c.header("Cache-Control", "no-store");
    await next();
  });

  app.get("/", (c) => {
    const reqUrl = new URL(c.req.url);
    c.header("X-Content-Type-Options", "nosniff");
    if (!isAllowedHost(reqUrl)) {
      return c.text("Host not allowed without authentication.", 403);
    }
    c.header("Content-Security-Policy", pageContentSecurityPolicy);
    c.header("Cache-Control", "no-store");
    return c.html(renderPage({ authRequired: token !== undefined, mcpPath, mcpEnabled: !!options.mcpHandler }));
  });

  const mcpHandler = options.mcpHandler;
  if (mcpHandler) app.all(mcpPath, (c) => mcpHandler(c.req.raw));

  app.get("/api/health", (c) => c.json({ ok: true, state: controller.getState() }));
  app.get("/api/snapshot", async (c) => c.json(await controller.getSnapshot()));
  app.get("/api/doctor", async (c) => c.json(await controller.doctor()));
  app.get("/api/events", async (c) => {
    const signal = shutdown ? AbortSignal.any([c.req.raw.signal, shutdown]) : c.req.raw.signal;
    return new Response(await eventStream(controller, signal), {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
      },
    });
  });

  app.get("/api/issues", async (c) => {
    const query = c.req.query();
    return c.json(await controller.listIssues({
      state: queryEnum<ListIssuesFilter["state"]>(query.state, "state", oneOf(...states, "all")),
      label: query.label,
      workspaceId: query.workspaceId,
      priority: queryEnum<ListIssuesFilter["priority"]>(query.priority, "priority", priority),
      search: query.search,
      limit: integer(query.limit, "limit"),
    }));
  });
  app.post("/api/issues", async (c) => {
    const body = await readObject(c);
    const input = fields<CreateIssueInput>(body, {
      ...issueFields, sourceChannel: isString, sourceRef: isString, createdBy: nonempty,
    }, ["title"]);
    if (Object.hasOwn(body, "links")) {
      if (!Array.isArray(body.links)) throw new InputError("Invalid links.");
      input.links = body.links.map((link: unknown) => {
        if (!object(link)) throw new InputError("Invalid link.");
        return fields<Omit<AddLinkInput, "issueNumber">>(link, linkFields, ["kind", "externalId"]);
      });
    }
    return c.json(await controller.createIssue(input), 201);
  });
  app.get("/api/issues/export", async (c) => c.json(await controller.exportIssues()));
  app.get("/api/issues/:number", async (c) => {
    const result = await controller.getIssue(issueNumber(c));
    return result === null ? notFound(c, "Issue") : c.json(result);
  });
  app.patch("/api/issues/:number", async (c) => {
    const number = issueNumber(c);
    const input = fields<UpdateIssueInput>(await readObject(c), {
      ...issueFields,
      workspaceId: nullable(nonempty),
      parentIssueNumber: nullable(positive),
      addLabels: arrayOf(isString),
      removeLabels: arrayOf(isString),
      actor: nonempty,
    });
    const result = await controller.updateIssue(number, input);
    return result === null ? notFound(c, "Issue") : c.json(result);
  });
  app.post("/api/issues/:number/comments", async (c) => {
    const number = issueNumber(c);
    const input = fields<Omit<AddCommentInput, "issueNumber">>(await readObject(c), {
      body: nonempty, authorType: oneOf("human", "agent", "channel", "system"), authorId: nonempty,
      authorName: nonempty, kind: oneOf("comment", "event", "progress", "question", "resolution", "approval"),
      meta: object, externalRef: isString,
    }, ["body"]);
    if (!await controller.getIssue(number)) return notFound(c, "Issue");
    return c.json(await controller.addComment({ ...input, issueNumber: number }), 201);
  });
  app.post("/api/issues/:number/links", async (c) => {
    const number = issueNumber(c);
    const input = fields<Omit<AddLinkInput, "issueNumber">>(await readObject(c), linkFields, ["kind", "externalId"]);
    if (!await controller.getIssue(number)) return notFound(c, "Issue");
    return c.json(await controller.addLink({ ...input, issueNumber: number }), 201);
  });
  app.post("/api/issues/:number/dispatch", async (c) => {
    const number = issueNumber(c);
    const input = fields<DispatchIssueOptions>(await readObject(c, true), {
      driver: oneOf("t3", "acp", "a2a", "cli", "hook"), target: nonempty, workspaceId: nonempty,
      prompt: isString, workflowName: nonempty, environmentId: nonempty, actor: nonempty,
    });
    if (!await controller.getIssue(number)) return notFound(c, "Issue");
    return c.json(await controller.dispatchIssue(number, input), 201);
  });

  app.get("/api/workspaces", async (c) => c.json(await controller.listWorkspaces()));
  app.get("/api/runs", async (c) => {
    const query = c.req.query();
    return c.json(await controller.listRuns({
      issueNumber: integer(query.issueNumber, "issue number"),
      status: queryEnum<string>(query.status, "status", runStatus),
      limit: integer(query.limit, "limit"),
    }));
  });
  app.get("/api/runs/:id", async (c) => {
    const result = await controller.getRun(c.req.param("id"));
    return result === null ? notFound(c, "Run") : c.json(result);
  });
  app.post("/api/runs/:id/answer", async (c) => {
    const { answer, actor } = fields<{ answer: string; actor?: string }>(await readObject(c), {
      answer: nonempty, actor: nonempty,
    }, ["answer"]);
    const result = await controller.answerRun(c.req.param("id"), answer, actor);
    return result === null ? notFound(c, "Run") : c.json(result);
  });
  app.post("/api/runs/:id/cancel", async (c) => {
    const { actor } = fields<{ actor?: string }>(await readObject(c, true), { actor: nonempty });
    const id = c.req.param("id");
    const cancelled = await controller.cancelRun(id, actor);
    if (!cancelled && !await controller.getRun(id)) return notFound(c, "Run");
    return c.json({ cancelled });
  });

  app.post("/api/hooks/ingest", async (c) => {
    const body = await readJson(c);
    const input = object(body) ? body : {};
    const { source = "generic" } = fields<{ source?: NormalizedHookEvent["source"] }>(input, { source: sources });
    const payload = Object.hasOwn(input, "payload") ? input.payload : body;
    let event;
    try {
      event = (options.hookNormalizer ?? defaultHookNormalizer)(source, payload);
    } catch (error) {
      if (error instanceof InputError) throw error;
      throw new InputError("Invalid hook payload.");
    }
    return c.json(await controller.ingestHookEvent(event));
  });
  app.post("/api/notify", async (c) => {
    const input = fields<Pick<NotificationEvent, "title" | "body" | "severity" | "issueNumber" | "runId">>(
      await readObject(c), {
        title: nonempty, body: isString, severity: oneOf("info", "action_required", "success", "error"),
        issueNumber: positive, runId: nonempty,
      }, ["title", "body"],
    );
    return c.json(await controller.notify({ ...input, kind: "custom", severity: input.severity ?? "info" }), 201);
  });

  app.get("/api/approvals", async (c) => {
    const status = queryEnum<Parameters<BatonController["listApprovals"]>[0]>(
      c.req.query("status"), "status", approvalStatus,
    );
    return c.json(await controller.listApprovals(status));
  });
  app.post("/api/approvals/:id/approve", async (c) => {
    const input = fields<NonNullable<Parameters<BatonController["approveAction"]>[1]>>(await readObject(c, true), {
      actor: nonempty, editedText: isString, confirmHighRisk: boolean,
    });
    const id = c.req.param("id");
    const result = await controller.approveAction(id, input);
    return result === null ? notFound(c, "Approval") : c.json(result);
  });
  app.post("/api/approvals/:id/reject", async (c) => {
    const { actor } = fields<{ actor?: string }>(await readObject(c, true), { actor: nonempty });
    const result = await controller.rejectAction(c.req.param("id"), actor);
    return result === null ? notFound(c, "Approval") : c.json(result);
  });
  app.post("/api/channels/:name/scan", async (c) => {
    const input = fields<ChannelScanOptions>(await readObject(c, true), {
      domains: arrayOf(nonempty), dryRun: boolean, dispatch: boolean,
    });
    return c.json(await controller.scanChannel(c.req.param("name"), input));
  });

  const changePause = (paused: boolean) => async (c: Context) => {
    const { actor } = fields<{ actor?: string }>(await readObject(c, true), { actor: nonempty });
    return c.json(await controller.setPaused(paused, actor));
  };
  app.post("/api/control/pause", changePause(true));
  app.post("/api/control/resume", changePause(false));
  app.post("/api/control/mode", async (c) => {
    const { mode, actor } = fields<{ mode: PolicyMode; actor?: string }>(await readObject(c), {
      mode: policyMode, actor: nonempty,
    }, ["mode"]);
    return c.json(await controller.setPolicyMode(mode, actor));
  });
  app.get("/api/audit", async (c) => c.json(await controller.listAudit(integer(c.req.query("limit"), "limit"))));

  return app;
}

export function startWebServer(controller: BatonController, options: WebServerOptions = {}): Server {
  const shutdown = new AbortController();
  const app = buildWebApp(controller, options, shutdown.signal);
  const server = serve({
    createServer,
    fetch: app.fetch,
    hostname: options.host ?? "127.0.0.1",
    port: options.port ?? 8799,
  }) as Server;
  const close = server.close.bind(server);
  server.close = (callback) => {
    shutdown.abort();
    return close(callback);
  };
  return server;
}
