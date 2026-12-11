import { execFileSync } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AddressInfo } from "node:net";
import type { AgentRunRecord, DispatchRequest, DriverKind, RunEvent } from "@baton-sh/core";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  installAgentHook, normalizeHookPayload, AcpDriver, A2aDriver, CliSshDriver, HookDriver, T3CodeDriver,
} from "../src/index.js";
import { spawnAgent } from "../src/cli.js";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});

async function directory(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "baton-drivers-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function request(driver: DriverKind, target: string, extra: Partial<DispatchRequest> = {}): DispatchRequest {
  return { driver, target, runId: "baton-run", prompt: "Review this change.\nPreserve $HOME and 'quotes'.", ...extra };
}

function run(req: DispatchRequest, fields: Partial<AgentRunRecord> = {}): AgentRunRecord {
  return {
    id: req.runId, target: req.target, driver: req.driver, status: "running", artifacts: [],
    promptSummary: req.prompt, startedAt: new Date().toISOString(), lastHeartbeatAt: new Date().toISOString(),
    meta: {}, ...fields,
  };
}

function events() {
  const received: RunEvent[] = [];
  return {
    onEvent: (event: RunEvent) => { received.push(event); },
    received,
    async wait(type: RunEvent["type"]) {
      const event = () => received.find((entry) => entry.type === type);
      await vi.waitFor(() => expect(event(), JSON.stringify(received)).toBeDefined(), { timeout: 3000 });
      return event()!;
    },
  };
}

describe("T3CodeDriver", () => {
  test("discovers current SQLite projects, workflow files and linked environments", async () => {
    const homeDir = await directory();
    const userdata = join(homeDir, "userdata");
    const workflows = join(homeDir, "workflows");
    await Promise.all([mkdir(userdata), mkdir(workflows)]);
    const dbPath = join(userdata, "statev2.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE projection_projects (id TEXT, title TEXT, workspace_root TEXT, deleted_at TEXT, archived_at TEXT);
      INSERT INTO projection_projects VALUES ('project-1', 'Demo Project', '/demo', NULL, NULL);
      INSERT INTO projection_projects VALUES ('project-2', 'Archived', '/old', NULL, '2025-01-01');
      INSERT INTO projection_projects VALUES ('project-3', 'Deleted', '/gone', '2025-01-01', NULL);
    `);
    db.close();
    await Promise.all([
      writeFile(join(userdata, "server-runtime.json"), JSON.stringify({ port: 8799, pid: 42 })),
      writeFile(join(workflows, "check.ts"), "export default {}"),
      mkdir(join(workflows, "folder.ts")),
    ]);
    await symlink("check.ts", join(workflows, "alias.ts"));
    await symlink("missing.ts", join(workflows, "broken.ts"));
    await symlink("loop.ts", join(workflows, "loop.ts"));
    const execFn = vi.fn(async (_binary: string, args: string[]) => {
      if (args[0] === "--version") return "t3 1.0.0";
      return JSON.stringify({ environments: [{ id: "remote-1", name: "Remote", projects: [
        { id: "remote-project", name: "Remote project", workspaceRoot: "/remote" },
      ] }] });
    });
    const driver = new T3CodeDriver({ homeDir, execFn });
    const original = await readFile(dbPath);
    const discovered = await driver.discoverWorkspaces();
    expect(discovered).toMatchObject([
      { id: "project-1", name: "Demo Project", path: "/demo", defaultTarget: "project-1", workflows: ["alias", "check"] },
      { name: "Remote project", path: "/remote", environmentId: "remote-1", defaultTarget: "remote-project" },
    ]);
    expect(await readFile(dbPath)).toEqual(original);
    expect(await driver.doctor()).toMatchObject({
      available: true, version: "t3 1.0.0", warnings: [], details: { runtimeReadable: true, pid: 42, port: 8799 },
      targets: [{ id: "remote-1", name: "Remote" }],
    });
  });

  test("discovers T3 projects using the project_id and tracked_folders_json schema", async () => {
    const homeDir = await directory();
    const userdata = join(homeDir, "userdata");
    await mkdir(userdata, { recursive: true });
    const dbPath = join(userdata, "statev2.sqlite");
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE projection_projects (
          project_id TEXT PRIMARY KEY,
          title TEXT,
          workspace_root TEXT,
          deleted_at TEXT,
          archived_at TEXT,
          tracked_folders_json TEXT
        );
        INSERT INTO projection_projects VALUES (
          'proj-uuid-1', 'Platform Services', '/srv/platform', NULL, NULL,
          '[{"name":"gateway","path":"/srv/platform/gateway"},{"name":"scheduler","path":"/srv/platform/scheduler"}]'
        );
      `);
    } finally {
      db.close();
    }
    const driver = new T3CodeDriver({ homeDir, execFn: async () => "[]" });
    const discovered = await driver.discoverWorkspaces();
    expect(discovered).toMatchObject([
      {
        id: "proj-uuid-1",
        name: "Platform Services",
        path: "/srv/platform",
        aliases: ["platform-services"],
        keywords: ["gateway", "scheduler"],
        defaultTarget: "proj-uuid-1",
      },
    ]);
  });

  test("handles missing local state and an unavailable environment list", async () => {
    const homeDir = await directory();
    const driver = new T3CodeDriver({ homeDir, execFn: async () => { throw new Error("offline"); } });
    expect(await driver.discoverWorkspaces()).toEqual([]);
    expect(await driver.doctor()).toMatchObject({ available: false, warnings: expect.arrayContaining([
      "T3 runtime state is missing or unreadable.", "Could not list T3 environments.",
    ]) });
  });

  test("starts, continues and polls threads using stdin", async () => {
    const execFn = vi.fn(async (_binary: string, args: string[], _options?: { input?: string }) => {
      if (args[1] === "show") return JSON.stringify({ thread: {
        id: "thread-1", latestRun: { status: "completed" }, messages: [{ role: "assistant", text: "Reviewed" }],
      } });
      return JSON.stringify({ threadId: "thread-1", status: "running" });
    });
    const driver = new T3CodeDriver({ execFn });
    const req = request("t3", "project-1", { environmentId: "env-1" });
    const callbacks = events();
    const started = await driver.dispatch(req, callbacks);
    expect(started).toMatchObject({ externalRunId: "thread-1", status: "running", async: true });
    expect(callbacks.received).toMatchObject([{ type: "started", externalRunId: "thread-1" }]);
    expect(execFn).toHaveBeenCalledWith("t3", ["thread", "start", "--project", "project-1", "--environment", "env-1"],
      expect.objectContaining({ input: req.prompt }));
    await driver.dispatch({ ...req, externalThreadId: "thread-1" }, callbacks);
    expect(execFn).toHaveBeenCalledWith("t3", ["thread", "send", "thread-1"], expect.objectContaining({ input: req.prompt }));
    const active = run(req, { externalRunId: started.externalRunId, meta: started.meta });
    expect(await driver.poll(active)).toMatchObject({ type: "completed", resultSummary: "Reviewed" });
    expect(await driver.poll({ ...active, status: "completed" })).toBeNull();
  });

  test("matches an open workflow question by run ID and signals the answer", async () => {
    const execFn = vi.fn(async (_binary: string, args: string[], _options?: { input?: string }) => {
      switch (args[1]) {
        case "start": return JSON.stringify({ run: { id: "workflow-1", status: "running" } });
        case "show": return JSON.stringify({ run: { id: "workflow-1", status: "waiting" } });
        case "questions": return JSON.stringify({ questions: [
          { runId: "another-run", prompt: "Wrong question" },
          { runId: "workflow-1", prompt: "Closed question", status: "answered" },
          { runId: "workflow-1", name: "review", prompt: "Proceed with review?" },
        ] });
        default: return "";
      }
    });
    const driver = new T3CodeDriver({ execFn });
    const req = request("t3", "project-1", { workflowName: "review" });
    const handle = await driver.dispatch(req, events());
    expect(execFn).toHaveBeenCalledWith("t3", ["workflow", "start", "review"], expect.objectContaining({ input: req.prompt }));
    const active = run(req, { externalRunId: handle.externalRunId, meta: handle.meta });
    const question = await driver.poll(active);
    expect(question).toMatchObject({ type: "needs_input", questionText: "Proceed with review?", meta: { t3WaitName: "review" } });
    const waiting = { ...active, status: "needs_input" as const, questionText: question?.questionText,
      meta: { ...active.meta, ...question?.meta } };
    expect(await driver.poll(waiting)).toBeNull();
    expect(await driver.answer(waiting, "approve")).toMatchObject({ type: "progress" });
    expect(execFn).toHaveBeenCalledWith("t3", ["workflow", "signal", "workflow-1"], expect.objectContaining({ input: "approve" }));
    expect(await driver.cancel(active)).toBe(true);
    expect(execFn).toHaveBeenCalledWith("t3", ["workflow", "cancel", "workflow-1"], expect.any(Object));
  });

  test("uses the positional CLI syntax when configured and handles a terminal dispatch", async () => {
    const execFn = vi.fn(async (_binary: string, _args: string[], _options?: { input?: string }) =>
      JSON.stringify({ threadId: "thread-1", status: "completed", output: "Reviewed" }));
    const driver = new T3CodeDriver({ execFn, cliSyntax: "positional" });
    const req = request("t3", "project-1");
    const callbacks = events();
    expect(await driver.dispatch(req, callbacks)).toMatchObject({ status: "completed", async: false, summary: "Reviewed" });
    expect(execFn).toHaveBeenCalledWith("t3", ["thread", "start", "project-1", "-", "--json"],
      expect.objectContaining({ input: req.prompt }));
    expect(callbacks.received.map(({ type }) => type)).toEqual(["started", "completed"]);
  });
});

const acpMock = String.raw`
  const assert = require("node:assert/strict");
  const { createInterface } = require("node:readline");
  const { writeFileSync } = require("node:fs");
  const mode = process.argv[1];
  const sessionId = "acp-session";
  let promptId;
  const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  const update = (update) => send({ method: "session/update", params: { sessionId, update } });
  createInterface({ input: process.stdin }).on("line", (line) => {
    const { method, id, params, result } = JSON.parse(line);
    switch (method) {
      case "initialize":
        assert.equal(params.protocolVersion, 1);
        assert.deepEqual(params.clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false });
        return send({ id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
      case "session/new":
        if (mode === "permission") {
          assert.equal(params.cwd, process.cwd());
          assert.deepEqual(params.mcpServers, [{ name: "baton", url: "http://127.0.0.1:8799/mcp", type: "http", headers: [] }]);
        }
        return send({ id, result: { sessionId } });
      case "session/prompt":
        assert.equal(params.sessionId, sessionId);
        assert.equal(params.prompt[0].type, "text");
        assert.ok(params.prompt[0].text.includes("$HOME"));
        if (mode === "error") return send({ id, error: { code: -32603, message: "Mock ACP failure" } });
        if (mode === "exit") return process.exit(7);
        promptId = id;
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Review " } });
        update({ sessionUpdate: "tool_call", toolCallId: "tool-1", title: "Check tests" });
        update({ sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "in_progress" });
        update({ sessionUpdate: "plan", entries: [{ content: "Run tests", priority: "high", status: "pending" }] });
        if (mode === "cancel") return;
        return send({ method: "session/request_permission", id: "permission-1", params: {
          sessionId, toolCall: { title: "Run the tests?" }, options: [
            { kind: "reject_once", optionId: "deny-option" }, { kind: "allow_once", optionId: "allow-option" },
          ],
        } });
      case "session/cancel":
        assert.equal(params.sessionId, sessionId);
        writeFileSync(process.argv[2], "cancel received");
        return send({ id: promptId, result: { stopReason: "cancelled" } });
      default:
        if (id !== "permission-1") throw new Error("Unexpected ACP message");
        assert.deepEqual(result.outcome, { outcome: "selected", optionId: mode === "deny" ? "deny-option" : "allow-option" });
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "finished." } });
        send({ id: promptId, result: { stopReason: "end_turn" } });
    }
  });
`;

function acp(mode: string, autoApprovePermissions = false, args: string[] = []) {
  const driver = new AcpDriver({ agents: [{
    id: "mock-acp", name: "Mock ACP", command: process.execPath,
    args: ["-e", acpMock, mode, ...args], autoApprovePermissions,
  }] });
  cleanups.push(() => driver.close());
  return driver;
}

describe("AcpDriver", () => {
  test("negotiates ACP, streams updates and resolves a permission over real stdio", async () => {
    const driver = acp("permission");
    const req = request("acp", "mock-acp", { workspacePath: await directory(), mcpEndpoint: "http://127.0.0.1:8799/mcp" });
    const callbacks = events();
    const handle = await driver.dispatch(req, callbacks);
    expect(handle).toMatchObject({ externalRunId: "acp-session", status: "running", async: true });
    expect(await callbacks.wait("needs_input")).toMatchObject({ questionText: "Run the tests?" });
    expect(callbacks.received.filter(({ type }) => type === "progress").map(({ message }) => message))
      .toEqual(["Review ", "Check tests", "in_progress", "Run tests"]);
    const waiting = run(req, { externalRunId: handle.externalRunId, status: "needs_input" });
    await expect(driver.answer(waiting, "maybe")).rejects.toThrow("available permission option IDs");
    expect(await driver.answer(waiting, "approve")).toMatchObject({ type: "progress" });
    expect(await callbacks.wait("completed")).toMatchObject({ resultSummary: "Review finished." });
    expect(await driver.doctor()).toMatchObject({ available: true, targets: [{ id: "mock-acp", status: "available" }] });
  });

  test("auto-approves only when configured", async () => {
    const driver = acp("approve", true);
    const callbacks = events();
    await driver.dispatch(request("acp", "mock-acp"), callbacks);
    expect(await callbacks.wait("completed")).toMatchObject({ resultSummary: "Review finished." });
    expect(callbacks.received.some(({ type }) => type === "needs_input")).toBe(false);
  });

  test("selects an exact rejection option", async () => {
    const driver = acp("deny");
    const req = request("acp", "mock-acp");
    const callbacks = events();
    const handle = await driver.dispatch(req, callbacks);
    await callbacks.wait("needs_input");
    await driver.answer(run(req, { externalRunId: handle.externalRunId }), "deny-option");
    expect(await callbacks.wait("completed")).toMatchObject({ resultSummary: "Review finished." });
  });

  test("sends session/cancel and closes the child", async () => {
    const marker = join(await directory(), "cancelled");
    const driver = acp("cancel", false, [marker]);
    const req = request("acp", "mock-acp");
    const callbacks = events();
    const handle = await driver.dispatch(req, callbacks);
    await callbacks.wait("progress");
    expect(await driver.cancel(run(req, { externalRunId: handle.externalRunId }))).toBe(true);
    expect(await callbacks.wait("cancelled")).toMatchObject({ externalRunId: "acp-session" });
    expect(await readFile(marker, "utf8")).toBe("cancel received");
  });

  test.each([["error", "Mock ACP failure"], ["exit", "ACP process exited with code 7"]])(
    "reports a failed prompt after %s", async (mode, errorMessage) => {
      const callbacks = events();
      await acp(mode).dispatch(request("acp", "mock-acp"), callbacks);
      expect(await callbacks.wait("failed")).toMatchObject({ errorMessage });
    },
  );
});

interface RpcRequest {
  jsonrpc: string;
  id: string;
  method: string;
  params: { id?: string; message?: { taskId?: string; role: string; parts: Array<{ text: string; type?: string }> } };
}

async function readRpc(req: IncomingMessage): Promise<RpcRequest> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function loopback(handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>): Promise<string> {
  const server = createServer((req, res) => {
    void Promise.resolve().then(() => handler(req, res)).catch((error) => {
      if (res.headersSent) res.destroy(error);
      else res.writeHead(500).end(String(error));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  cleanups.push(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function json(res: ServerResponse, value: unknown): void {
  res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(value));
}

describe("A2aDriver", () => {
  test("discovers an agent, streams fragmented SSE, answers and cancels over HTTP", async () => {
    vi.stubEnv("BATON_TEST_A2A_TOKEN", "test-token");
    const methods: string[] = [];
    const ids: string[] = [];
    let cardRequests = 0;
    const base = await loopback(async (req, res) => {
      expect(req.headers.authorization).toBe("Bearer test-token");
      if (req.url === "/.well-known/agent-card.json") {
        res.writeHead(404).end();
        return;
      }
      if (req.url === "/.well-known/agent.json") {
        cardRequests++;
        return json(res, { name: "Mock A2A", url: "/rpc", capabilities: { streaming: true }, skills: [{ id: "review" }] });
      }
      expect(req.url).toBe("/rpc");
      const { jsonrpc, id, method, params } = await readRpc(req);
      expect(jsonrpc).toBe("2.0");
      methods.push(method);
      const frame = (result: unknown) => JSON.stringify({ jsonrpc, id, result });
      if (method === "tasks/sendSubscribe") {
        ids.push(params.id!);
        expect(params.message).toEqual({ role: "user", parts: [{ type: "text", text: request("a2a", "mock").prompt }] });
        const taskId = params.id;
        const working = frame({ id: taskId, status: { state: "working" } });
        const waiting = frame({ taskId, status: { state: "input-required", message: { parts: [{ type: "text", text: "Continue?" }] } }, final: true });
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": heartbeat\r\ndata: " + working.slice(0, 12));
        setTimeout(() => {
          res.write(working.slice(12) + "\r\n\r");
          setTimeout(() => res.end("\ndata: " + waiting + "\n\n"), 10);
        }, 10);
        return;
      }
      if (method === "tasks/send") {
        expect(params.id).toBe(ids[0]);
        expect(params.message?.parts[0].text).toBe("yes");
        return json(res, { jsonrpc, id, result: {
          id: params.id, status: { state: "completed", message: { parts: [{ text: "Review complete." }] } },
          artifacts: [{ name: "Report", parts: [{ type: "file", file: { uri: "https://example.com/report" } }] }],
        } });
      }
      expect(method).toBe("tasks/cancel");
      expect(params.id).toBe(ids[1]);
      json(res, { jsonrpc, id, result: { id: params.id, status: { state: "canceled" } } });
    });
    const driver = new A2aDriver({ agents: [{
      id: "mock", name: "Mock A2A", baseUrl: base, authTokenEnv: "BATON_TEST_A2A_TOKEN", timeoutMs: 5000,
    }] });
    cleanups.push(() => driver.close());
    expect(await driver.doctor()).toMatchObject({ available: true });
    const req = request("a2a", "mock");
    const callbacks = events();
    const handle = await driver.dispatch(req, callbacks);
    expect(handle).toMatchObject({ status: "running", externalRunId: expect.any(String), async: true });
    expect(await callbacks.wait("needs_input")).toMatchObject({ questionText: "Continue?" });
    expect(callbacks.received.map(({ type }) => type)).toEqual(["started", "progress", "needs_input"]);
    const active = run(req, { externalRunId: handle.externalRunId, status: "needs_input" });
    expect(await driver.answer(active, "yes")).toMatchObject({ type: "completed", resultSummary: "Review complete." });
    expect(await callbacks.wait("artifact")).toMatchObject({ artifact: { kind: "file", uri: "https://example.com/report" } });
    const second = { ...req, runId: "second-run" };
    const secondHandle = await driver.dispatch(second, events());
    expect(await driver.cancel(run(second, { externalRunId: secondHandle.externalRunId }))).toBe(true);
    expect(methods).toEqual(["tasks/sendSubscribe", "tasks/send", "tasks/sendSubscribe", "tasks/cancel"]);
    expect(cardRequests).toBe(1);
  });

  test("polls non-streaming tasks by URL, reporting only changes", async () => {
    let state = "submitted";
    const base = await loopback(async (req, res) => {
      if (req.url === "/.well-known/agent-card.json") {
        res.writeHead(404).end();
        return;
      }
      if (req.url === "/.well-known/agent.json") return json(res, { name: "Polling agent", capabilities: { streaming: false } });
      const rpc = await readRpc(req);
      expect(["tasks/send", "tasks/get"]).toContain(rpc.method);
      json(res, { jsonrpc: "2.0", id: rpc.id, result: { id: rpc.params.id, status: { state } } });
    });
    const driver = new A2aDriver({ agents: [] }, { allowAdHocUrls: true });
    cleanups.push(() => driver.close());
    // By default (without allowAdHocUrls), unconfigured ad-hoc URLs are rejected to prevent SSRF
    const restricted = new A2aDriver({ agents: [] });
    await expect(restricted.dispatch(request("a2a", base), events())).rejects.toThrow(/Unknown A2A agent/);
    const req = request("a2a", base);
    const handle = await driver.dispatch(req, events());
    expect(handle).toMatchObject({ status: "queued", async: true });
    const active = run(req, { externalRunId: handle.externalRunId, status: "queued" });
    expect(await driver.poll(active)).toBeNull();
    state = "working";
    expect(await driver.poll(active)).toMatchObject({ type: "progress" });
    state = "failed";
    expect(await driver.poll({ ...active, status: "running" })).toMatchObject({ type: "failed" });
  });

  test("recovers all artifacts on a task dispatched before a driver restart", async () => {
    const base = await loopback(async (req, res) => {
      if (req.url === "/.well-known/agent-card.json") {
        res.writeHead(404).end();
        return;
      }
      if (req.url === "/.well-known/agent.json") return json(res, { name: "Recovery agent" });
      const rpc = await readRpc(req);
      expect(rpc.method).toBe("tasks/get");
      json(res, { jsonrpc: "2.0", id: rpc.id, result: {
        id: rpc.params.id, status: { state: "completed", message: { parts: [{ text: "Recovered" }] } },
        artifacts: [{ uri: "https://example.com/report" }, { uri: "https://example.com/diff" }],
      } });
    });
    const driver = new A2aDriver({ agents: [] }, { allowAdHocUrls: true });
    const active = run(request("a2a", base), { externalRunId: "persisted-task-id" });
    for (const uri of ["https://example.com/report", "https://example.com/diff"]) {
      const event = await driver.poll(active);
      expect(event).toMatchObject({ type: "artifact", artifact: { uri } });
      active.artifacts.push(event!.artifact!);
    }
    expect(await driver.poll(active)).toMatchObject({ type: "completed", resultSummary: "Recovered" });
  });

  test("uses the v1.0 JSON-RPC interface advertised by an Agent Card", async () => {
    const base = await loopback(async (req, res) => {
      if (req.url === "/.well-known/agent.json") {
        res.writeHead(404).end();
        return;
      }
      if (req.url === "/.well-known/agent-card.json") return json(res, {
        name: "V1 agent", supportedInterfaces: [{ url: "/v1", protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
      });
      expect(req.url).toBe("/v1");
      expect(req.headers["a2a-version"]).toBe("1.0");
      const rpc = await readRpc(req);
      expect(rpc.method).toBe("SendMessage");
      expect(rpc.params.message).toMatchObject({ role: "ROLE_USER", parts: [{ text: request("a2a", "").prompt }] });
      json(res, { jsonrpc: "2.0", id: rpc.id, result: {
        task: { id: "server-task-id", contextId: "context-1", status: {
          state: "TASK_STATE_COMPLETED", message: { role: "ROLE_AGENT", parts: [{ text: "Done" }] },
        } },
      } });
    });
    const driver = new A2aDriver({ agents: [{ id: "v1", name: "V1", baseUrl: base, timeoutMs: 5000 }] });
    const callbacks = events();
    expect(await driver.dispatch(request("a2a", "v1"), callbacks)).toMatchObject({
      externalRunId: "server-task-id", status: "completed", async: false, summary: "Done",
    });
    expect(callbacks.received.map(({ type }) => type)).toEqual(["started", "completed"]);
  });

  test("assembles v1.0 streaming artifact chunks before completing the task", async () => {
    const base = await loopback(async (req, res) => {
      if (req.url === "/.well-known/agent.json") {
        res.writeHead(404).end();
        return;
      }
      if (req.url === "/.well-known/agent-card.json") return json(res, {
        name: "Streaming v1 agent", capabilities: { streaming: true },
        supportedInterfaces: [{ url: "/v1", protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
      });
      const { id, method } = await readRpc(req);
      expect(method).toBe("SendStreamingMessage");
      const taskId = "server-task-id";
      const artifact = { artifactId: "report", name: "Report" };
      const frames = [
        { task: { id: taskId, status: { state: "TASK_STATE_WORKING" } } },
        { artifactUpdate: { taskId, lastChunk: false, artifact: { ...artifact, parts: [{ text: "Short " }] } } },
        { artifactUpdate: { taskId, append: true, lastChunk: true, artifact: { ...artifact, parts: [{ text: "report" }] } } },
        { statusUpdate: { taskId, status: { state: "TASK_STATE_COMPLETED" } } },
      ];
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(frames.map((result) => "data: " + JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n\n").join(""));
    });
    const driver = new A2aDriver({ agents: [{ id: "v1-stream", name: "V1 Stream", baseUrl: base, timeoutMs: 5000 }] });
    cleanups.push(() => driver.close());
    const callbacks = events();
    await driver.dispatch(request("a2a", "v1-stream"), callbacks);
    expect(await callbacks.wait("artifact")).toMatchObject({ artifact: {
      kind: "file", label: "Report", uri: `data:text/plain;charset=utf-8;base64,${Buffer.from("Short report").toString("base64")}`,
    } });
    expect(await callbacks.wait("completed")).toMatchObject({ resultSummary: "Short report" });
  });
});

function cli(script: string, timeoutMs = 3000, maxOutputBytes?: number) {
  const driver = new CliSshDriver({ agents: [{
    id: "mock-cli", name: "Mock CLI", command: process.execPath, args: ["-e", script], timeoutMs,
  }] }, { maxOutputBytes });
  cleanups.push(() => driver.close());
  return driver;
}

describe("CliSshDriver", () => {
  test("delivers the prompt on stdin and emits URL and pull request artifacts", async () => {
    const driver = cli(`
      let input = "";
      process.stdin.setEncoding("utf8").on("data", (data) => input += data).on("end", () => {
        console.log(input);
        console.log("Issue:", process.env.BATON_ISSUE);
        console.log("PR (https://example.com/org/repo/pull/12).");
        console.error("Report at https://example.net/report.");
      });
    `);
    const req = request("cli", "mock-cli", { issueNumber: 42 });
    const callbacks = events();
    expect(await driver.dispatch(req, callbacks)).toMatchObject({ status: "running", async: true });
    expect((await callbacks.wait("completed")).resultSummary).toContain(req.prompt + "\nIssue: 42");
    expect(callbacks.received.flatMap(({ artifact }) => artifact ? [artifact] : [])).toEqual([
      { kind: "pr", label: "Pull request", uri: "https://example.com/org/repo/pull/12" },
      { kind: "url", label: "URL", uri: "https://example.net/report" },
    ]);
  });

  test("quotes SSH arguments and keeps the prompt on stdin", async () => {
    const dir = await directory();
    const bin = join(dir, "ssh");
    await writeFile(bin, `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args[args.length - 2] !== "remote.example.com") process.exit(2);
const result = spawnSync("sh", ["-c", args.at(-1)], { stdio: "inherit" });
process.exit(result.status);
`, { mode: 0o755 });
    vi.stubEnv("PATH", dir + delimiter + process.env.PATH);
    const arg = "space 'quote' $HOME `literal`";
    const driver = new CliSshDriver({ agents: [{
      id: "mock-ssh", name: "Mock SSH", command: process.execPath, sshHost: "remote.example.com", timeoutMs: 3000,
      args: ["-e", 'console.log(process.argv[1]); process.stdin.pipe(process.stdout);', arg],
    }] });
    cleanups.push(() => driver.close());
    const req = request("cli", "mock-ssh");
    const callbacks = events();
    await driver.dispatch(req, callbacks);
    expect((await callbacks.wait("completed")).resultSummary).toBe(`${arg}\n${req.prompt}`);
  });

  test("cancels a long-running process", async () => {
    const driver = cli("process.stdin.resume(); setInterval(() => {}, 1000);");
    const req = request("cli", "mock-cli");
    const callbacks = events();
    const handle = await driver.dispatch(req, callbacks);
    await callbacks.wait("started");
    expect(await driver.cancel(run(req, { externalRunId: handle.externalRunId }))).toBe(true);
    await callbacks.wait("cancelled");
  });

  test("caps captured output and reports timeouts", async () => {
    const req = request("cli", "mock-cli");
    const capped = events();
    await cli('console.log("a".repeat(200));', 3000, 16).dispatch(req, capped);
    expect(await capped.wait("completed")).toMatchObject({ resultSummary: "a".repeat(16), meta: { outputTruncated: true } });
    const timed = events();
    await cli("setInterval(() => {}, 1000);", 100).dispatch(req, timed);
    expect(await timed.wait("failed")).toMatchObject({ errorMessage: "Command timed out after 100 ms" });
  });
});

describe("agent lifecycle hooks", () => {
  test.each([
    ["SessionStart", "started"], ["Notification", "needs_input"], ["Stop", "completed"],
    ["SubagentStop", "completed"], ["PostToolUseFailure", "failed"],
  ])("normalizes Claude Code %s", (hook_event_name, eventType) => {
    expect(normalizeHookPayload("claude", { hook_event_name, session_id: "session-1", cwd: "/demo", message: "Update" },
      { BATON_ISSUE: "42", BATON_RUN_ID: "run-from-env" })).toMatchObject({
      source: "claude", eventType, sessionId: "session-1", cwd: "/demo", message: "Update", issueNumber: 42, runId: "run-from-env",
    });
  });

  test("normalizes Codex notifications and Gemini CLI hooks", () => {
    expect(normalizeHookPayload("codex", {
      type: "agent-turn-complete", "thread-id": "thread-1", "last-assistant-message": "Ready",
    }, {})).toMatchObject({ eventType: "completed", sessionId: "thread-1", message: "Ready" });
    expect(normalizeHookPayload("codex", {
      type: "approval-requested", session_id: "session-1",
    }, {})).toMatchObject({ eventType: "needs_input", sessionId: "session-1" });
    expect(normalizeHookPayload("gemini", {
      hook_event_name: "AfterAgent", session_id: "session-2", prompt_response: "Finished",
    }, {})).toMatchObject({ eventType: "completed", sessionId: "session-2", message: "Finished" });
    expect(normalizeHookPayload("gemini", {
      hook_event_name: "Notification", session_id: "session-2", notification_type: "ToolPermission",
    }, {})).toMatchObject({ eventType: "needs_input", message: "ToolPermission" });
  });

  test("normalizes generic payloads and gives explicit issue and run IDs precedence", async () => {
    const artifacts = [{ kind: "url", label: "Report", uri: "https://example.com/report" }];
    expect(normalizeHookPayload("generic", {
      sessionId: "session-1", eventType: "progress", message: "Running", issueNumber: 5, runId: "payload-run", artifacts,
    }, { BATON_ISSUE: "42", BATON_RUN_ID: "env-run" })).toMatchObject({
      sessionId: "session-1", eventType: "progress", message: "Running", issueNumber: 5, runId: "payload-run", artifacts,
    });
    const driver = new HookDriver();
    expect(await driver.doctor()).toMatchObject({ driver: "hook", available: true });
    expect(await driver.dispatch(request("hook", "generic", { externalThreadId: "session-1" }), events()))
      .toMatchObject({ status: "running", async: true, externalRunId: "session-1" });
  });

  test.each(["claude", "gemini"] as const)("merges %s hooks, previews the write and installs idempotently", async (target) => {
    const configPath = join(await directory(), "settings.json");
    const original = JSON.stringify({
      otherSetting: { enabled: true }, hooks: { Notification: [{ hooks: [{ type: "command", command: "existing-hook" }] }] },
    });
    await writeFile(configPath, original);
    const dry = installAgentHook(target, { configPath, dryRun: true });
    expect(dry).toMatchObject({ changed: true, dryRun: true });
    expect(await readFile(configPath, "utf8")).toBe(original);
    const installed = installAgentHook(target, { configPath });
    expect(installed.preview).toBe(dry.preview);
    expect(await readFile(configPath, "utf8")).toBe(dry.preview);
    expect(JSON.parse(dry.preview)).toMatchObject({ otherSetting: { enabled: true }, hooks: { Notification: [
      { hooks: [{ command: "existing-hook" }] }, { hooks: [{ command: `baton hook ingest --source ${target} > /dev/null` }] },
    ] } });
    expect(installAgentHook(target, { configPath }).changed).toBe(false);
  });

  test("installs a root Codex notify command and relays its JSON argument to stdin", async () => {
    const dir = await directory();
    const configPath = join(dir, "config.toml");
    const batonBin = join(dir, "baton with spaces");
    const original = 'model = "example"\n\n[features]\nexample = true\n';
    await writeFile(configPath, original);
    await writeFile(batonBin, '#!/usr/bin/env node\nprocess.stdin.pipe(process.stdout);\n', { mode: 0o755 });
    const dry = installAgentHook("codex", { configPath, batonBin, dryRun: true });
    expect(await readFile(configPath, "utf8")).toBe(original);
    expect(installAgentHook("codex", { configPath, batonBin }).preview).toBe(dry.preview);
    expect(dry.preview).toBe(dry.snippet + "\n\n" + original);
    const [command, ...args] = JSON.parse(dry.snippet.slice("notify = ".length)) as string[];
    const payload = JSON.stringify({ type: "agent-turn-complete", "thread-id": "thread-1", message: "$HOME 'quoted'" });
    expect(execFileSync(command, [...args, payload], { encoding: "utf8" })).toBe(payload + "\n");
    expect(installAgentHook("codex", { configPath, batonBin }).changed).toBe(false);
  });

  test("preserves an existing custom Codex notify command", async () => {
    const configPath = join(await directory(), "config.toml");
    const original = 'notify = ["existing-command"]\n\n[features]\nexample = true\n';
    await writeFile(configPath, original);
    const result = installAgentHook("codex", { configPath });
    expect(result).toMatchObject({ changed: false, preview: original, snippet: expect.stringContaining("hook ingest --source codex") });
    expect(await readFile(configPath, "utf8")).toBe(original);
  });

  test("handles root multiline TOML arrays without duplicating notify and blocks SSH env option injection", async () => {
    const configPath = join(await directory(), "config.toml");
    const original = [
      "matrix = [",
      '  ["a", "b"],',
      "]",
      'notify = ["already-set"]',
      "",
      "[features]",
      "example = true",
      "",
    ].join("\n");
    await writeFile(configPath, original);
    const result = installAgentHook("codex", { configPath });
    expect(result.changed).toBe(false);
    expect(result.preview).toBe(original);

    expect(() =>
      spawnAgent({
        command: "echo",
        args: ["hi"],
        sshHost: "example.test",
        env: { "--split-string": "id" },
      }),
    ).toThrow(/Invalid environment variable name/);
  });
});
