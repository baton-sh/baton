import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import type { AgentRunRecord, BatonController, ExternalLink, IssueComment, IssueRecord } from "@baton-sh/core";
import { describe, expect, it, vi } from "vitest";
import { BatonMcpServer, BATON_MCP_TOOLS, createMcpHttpHandler, serveMcpStdio } from "../src/index.js";

const timestamp = "2025-03-26T12:00:00.000Z";
const issue: IssueRecord = {
  id: "issue-1",
  number: 1,
  title: "Write the release notes",
  body: "Summarize the changes for the next release.",
  state: "in_progress",
  priority: "medium",
  labels: ["docs"],
  assignees: [],
  workspaceId: "docs",
  blockedBy: [],
  createdBy: "maintainer",
  createdAt: timestamp,
  updatedAt: timestamp,
};
const comment: IssueComment = {
  id: "comment-1",
  issueNumber: 1,
  authorType: "agent",
  authorId: "writer",
  authorName: "Writer",
  body: "The draft is ready.",
  kind: "progress",
  meta: {},
  createdAt: timestamp,
  updatedAt: timestamp,
};
const link: ExternalLink = {
  id: "link-1",
  issueNumber: 1,
  kind: "url",
  externalId: "draft",
  url: "https://example.org/draft",
  title: "Draft notes",
  meta: {},
  createdAt: timestamp,
};
const run: AgentRunRecord = {
  id: "run-1",
  issueNumber: 1,
  driver: "cli",
  target: "writer",
  status: "running",
  promptSummary: "Draft the notes.",
  artifacts: [],
  startedAt: timestamp,
  lastHeartbeatAt: timestamp,
  meta: {},
};
const issueDetail = { issue, comments: [comment], links: [link], runs: [run] };
const closedIssue: IssueRecord = { ...issue, id: "issue-2", number: 2, state: "closed" };
const waitingRun: AgentRunRecord = { ...run, status: "needs_input", questionText: "Which version?" };
const artifact = { kind: "file", label: "Release notes", uri: "file:///release-notes.md" } as const;
const failedRun: AgentRunRecord = { ...run, status: "failed", errorMessage: "The draft is missing." };

function setup() {
  const controller = {
    listIssues: vi.fn<BatonController["listIssues"]>().mockResolvedValue([issue, closedIssue]),
    getIssue: vi.fn<BatonController["getIssue"]>().mockImplementation(async (number) => number === 1 ? issueDetail : null),
    createIssue: vi.fn<BatonController["createIssue"]>().mockResolvedValue(issue),
    addComment: vi.fn<BatonController["addComment"]>().mockResolvedValue(comment),
    updateIssue: vi.fn<BatonController["updateIssue"]>().mockResolvedValue({ ...issue, state: "in_review" }),
    addLink: vi.fn<BatonController["addLink"]>().mockResolvedValue(link),
    listRuns: vi.fn<BatonController["listRuns"]>().mockResolvedValue([
      run,
      { ...waitingRun, id: "run-2" },
      { ...run, id: "run-3", status: "queued" },
    ]),
    reportRunProgress: vi.fn<BatonController["reportRunProgress"]>().mockResolvedValue(run),
    reportRunNeedsInput: vi.fn<BatonController["reportRunNeedsInput"]>().mockResolvedValue(waitingRun),
    reportRunComplete: vi.fn<BatonController["reportRunComplete"]>().mockResolvedValue(failedRun),
    notify: vi.fn<BatonController["notify"]>().mockImplementation(async (event) => ({
      ...event,
      id: "notification-1",
      createdAt: timestamp,
    })),
  } satisfies Partial<BatonController>;
  return { controller, server: new BatonMcpServer(controller as unknown as BatonController) };
}

function rpc(method: string, params?: unknown, id: string | number = 1) {
  return { jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) };
}

const initialized = { jsonrpc: "2.0", method: "notifications/initialized" };

function success(result: unknown, id: string | number = 1) {
  return { jsonrpc: "2.0", id, result };
}

function toolMessage(name: string, args?: unknown) {
  return rpc("tools/call", { name, arguments: args });
}

function toolSuccess(result: unknown) {
  return success({ content: [{ type: "text", text: JSON.stringify(result, null, 2) }] });
}

describe("MCP JSON-RPC", () => {
  it.each(["2024-11-05", "2025-03-26", "2025-11-25"])("initializes a %s client with Baton's protocol version", async (protocolVersion) => {
    const { server } = setup();
    await expect(server.handleJsonRpc(rpc("initialize", { protocolVersion, capabilities: {}, clientInfo: { name: "client", version: "1" } })))
      .resolves.toEqual(success({
        protocolVersion: "2025-03-26",
        capabilities: { tools: { listChanged: false }, resources: { subscribe: false, listChanged: false } },
        serverInfo: { name: "baton-mcp", version: "0.1.0" },
      }));
    await expect(server.handleJsonRpc(initialized)).resolves.toBeNull();
  });

  it("responds to ping and preserves the request ID", async () => {
    const { server } = setup();
    await expect(server.handleJsonRpc(rpc("ping", {}, "ping-1"))).resolves.toEqual(success({}, "ping-1"));
  });

  it("lists all ten tools with strict object schemas", async () => {
    const { server } = setup();
    expect(BATON_MCP_TOOLS.map(({ name }) => name)).toEqual([
      "issue_list", "issue_get", "issue_create", "issue_comment", "issue_update", "issue_link",
      "run_report_progress", "run_request_input", "run_complete", "hub_notify",
    ]);
    expect(BATON_MCP_TOOLS.every(({ inputSchema }) => (
      inputSchema.type === "object" && inputSchema.additionalProperties === false
    ))).toBe(true);
    expect(BATON_MCP_TOOLS.find(({ name }) => name === "issue_list")?.inputSchema.required).toBeUndefined();
    expect(BATON_MCP_TOOLS.find(({ name }) => name === "issue_get")?.inputSchema).toMatchObject({
      properties: { issueNumber: { type: "integer", minimum: 1 } },
      required: ["issueNumber"],
    });
    expect(BATON_MCP_TOOLS.find(({ name }) => name === "run_complete")?.inputSchema).toMatchObject({
      properties: { artifacts: { items: { additionalProperties: false, required: ["kind", "label", "uri"] } } },
      required: ["runId", "summary"],
    });
    await expect(server.handleJsonRpc(rpc("tools/list"))).resolves.toEqual(success({ tools: BATON_MCP_TOOLS }));
  });

  it("answers the requests in a mixed batch and suppresses notification-only replies", async () => {
    const { server } = setup();
    await expect(server.handleJsonRpc([
      initialized,
      rpc("ping", {}, "first"),
      rpc("missing/method", {}, "second"),
      null,
    ])).resolves.toEqual([
      success({}, "first"),
      { jsonrpc: "2.0", id: "second", error: { code: -32601, message: "Method not found" } },
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } },
    ]);
    await expect(server.handleJsonRpc([initialized])).resolves.toBeNull();
    await expect(server.handleJsonRpc(success({}))).resolves.toBeNull();
    await expect(server.handleJsonRpc([])).resolves.toMatchObject({ id: null, error: { code: -32600 } });
  });

  it("reports an invalid envelope or parameters as a JSON-RPC error", async () => {
    const { server } = setup();
    await expect(server.handleJsonRpc({ ...rpc("ping"), id: true })).resolves
      .toMatchObject({ id: null, error: { code: -32600 } });
    await expect(server.handleJsonRpc(rpc("tools/call", {}))).resolves
      .toMatchObject({ id: 1, error: { code: -32602 } });
    await expect(server.handleJsonRpc(toolMessage("unknown"))).resolves
      .toMatchObject({ id: 1, error: { code: -32602, message: "Unknown tool: unknown" } });
  });
});

describe("MCP tool calls", () => {
  it("lists issues with optional filters and accepts omitted arguments", async () => {
    const { controller, server } = setup();
    const filters = { state: "all", label: "docs", workspaceId: "docs", priority: "medium", search: "release", limit: 2 };
    await expect(server.handleJsonRpc(toolMessage("issue_list", filters))).resolves.toEqual(toolSuccess([issue, closedIssue]));
    expect(controller.listIssues).toHaveBeenCalledWith(filters);
    await expect(server.handleJsonRpc(toolMessage("issue_list"))).resolves.toEqual(toolSuccess([issue, closedIssue]));
    expect(controller.listIssues).toHaveBeenLastCalledWith({});
  });

  it("gets an issue with its related records", async () => {
    const { controller, server } = setup();
    await expect(server.handleJsonRpc(toolMessage("issue_get", { issueNumber: 1 }))).resolves.toEqual(toolSuccess(issueDetail));
    expect(controller.getIssue).toHaveBeenCalledWith(1);
  });

  it("creates an issue with all supported fields", async () => {
    const { controller, server } = setup();
    const args = { title: issue.title, body: issue.body, labels: ["docs"], priority: "medium", workspaceId: "docs", parentIssueNumber: 2 };
    await expect(server.handleJsonRpc(toolMessage("issue_create", args))).resolves.toEqual(toolSuccess(issue));
    expect(controller.createIssue).toHaveBeenCalledWith(args);
  });

  it("posts a comment with the agent author type", async () => {
    const { controller, server } = setup();
    const args = { issueNumber: 1, body: comment.body, kind: "progress", authorName: "Writer" };
    await expect(server.handleJsonRpc(toolMessage("issue_comment", args))).resolves.toEqual(toolSuccess(comment));
    expect(controller.addComment).toHaveBeenCalledWith({ ...args, authorType: "agent" });
  });

  it("updates issue fields and can clear a workspace", async () => {
    const { controller, server } = setup();
    const changes = { state: "in_review", priority: "high", addLabels: ["review"], removeLabels: ["docs"], assignees: ["reviewer"], workspaceId: null };
    await expect(server.handleJsonRpc(toolMessage("issue_update", { issueNumber: 1, ...changes })))
      .resolves.toEqual(toolSuccess({ ...issue, state: "in_review" }));
    expect(controller.updateIssue).toHaveBeenCalledWith(1, changes);
  });

  it("adds an external link", async () => {
    const { controller, server } = setup();
    const args = { issueNumber: 1, kind: "url", externalId: "draft", url: link.url, title: link.title };
    await expect(server.handleJsonRpc(toolMessage("issue_link", args))).resolves.toEqual(toolSuccess(link));
    expect(controller.addLink).toHaveBeenCalledWith(args);
  });

  it("reports run progress with an optional actor", async () => {
    const { controller, server } = setup();
    const args = { runId: run.id, message: "The draft is ready.", actor: "writer" };
    await expect(server.handleJsonRpc(toolMessage("run_report_progress", args))).resolves.toEqual(toolSuccess(run));
    expect(controller.reportRunProgress).toHaveBeenCalledWith(run.id, args.message, args.actor);
  });

  it("marks a run as needing input", async () => {
    const { controller, server } = setup();
    const args = { runId: run.id, question: waitingRun.questionText, actor: "writer" };
    await expect(server.handleJsonRpc(toolMessage("run_request_input", args))).resolves.toEqual(toolSuccess(waitingRun));
    expect(controller.reportRunNeedsInput).toHaveBeenCalledWith(run.id, args.question, args.actor);
  });

  it("reports a run outcome with failure details and artifacts", async () => {
    const { controller, server } = setup();
    const options = { failed: true, error: failedRun.errorMessage, artifacts: [artifact], actor: "writer" };
    await expect(server.handleJsonRpc(toolMessage("run_complete", { runId: run.id, summary: "Draft failed.", ...options })))
      .resolves.toEqual(toolSuccess(failedRun));
    expect(controller.reportRunComplete).toHaveBeenCalledWith(run.id, "Draft failed.", options);
  });

  it("sends a custom notification and supplies the default severity", async () => {
    const { controller, server } = setup();
    const args = { title: issue.title, body: comment.body, issueNumber: 1, runId: run.id };
    const event = { ...args, kind: "custom", severity: "info" };
    await expect(server.handleJsonRpc(toolMessage("hub_notify", args)))
      .resolves.toEqual(toolSuccess({ ...event, id: "notification-1", createdAt: timestamp }));
    expect(controller.notify).toHaveBeenCalledWith(event);
    await server.handleJsonRpc(toolMessage("hub_notify", { ...args, severity: "success" }));
    expect(controller.notify).toHaveBeenLastCalledWith({ ...event, severity: "success" });
  });

  it.each([
    ["issue_get", { issueNumber: "1" }, "issueNumber"],
    ["issue_get", { issueNumber: 1.5 }, "issueNumber"],
    ["issue_create", { title: "Draft", surprise: true }, "surprise"],
    ["issue_create", {}, "title"],
    ["issue_comment", { issueNumber: 1, body: "Comment", kind: "event" }, "kind"],
    ["issue_link", { issueNumber: 1, kind: "other", externalId: "draft" }, "kind"],
    ["run_complete", { runId: "run-1", summary: "Done", artifacts: [{ ...artifact, kind: "other" }] }, "artifacts.0.kind"],
    ["hub_notify", null, "arguments"],
  ])("rejects invalid %s arguments before calling the controller", async (name, args, field) => {
    const { controller, server } = setup();
    await expect(server.handleJsonRpc(toolMessage(name, args))).resolves.toMatchObject(success({
      isError: true,
      content: [{ type: "text", text: expect.stringContaining(field) }],
    }));
    expect(Object.values(controller).every((method) => method.mock.calls.length === 0)).toBe(true);
  });

  it("reports a controller failure as a tool error", async () => {
    const { controller, server } = setup();
    controller.createIssue.mockRejectedValueOnce(new Error("Parent issue is missing"));
    await expect(server.handleJsonRpc(toolMessage("issue_create", { title: "Draft", parentIssueNumber: 9 })))
      .resolves.toEqual(success({ isError: true, content: [{ type: "text", text: "Parent issue is missing" }] }));
  });
});

describe("MCP resources", () => {
  it("advertises the two static resources and the issue template", async () => {
    const { server } = setup();
    await expect(server.handleJsonRpc(rpc("resources/list"))).resolves.toMatchObject(success({
      resources: [{ uri: "baton://issues/open" }, { uri: "baton://runs/active" }],
    }));
    await expect(server.handleJsonRpc(rpc("resources/templates/list"))).resolves.toMatchObject(success({
      resourceTemplates: [{ uriTemplate: "baton://issues/{number}", mimeType: "text/markdown" }],
    }));
  });

  it("reads the open-issue summary without closed issues", async () => {
    const { controller, server } = setup();
    const uri = "baton://issues/open";
    const text = JSON.stringify([{
      number: 1, title: issue.title, state: issue.state, priority: issue.priority, labels: issue.labels,
      assignees: issue.assignees, workspaceId: issue.workspaceId, updatedAt: timestamp,
    }], null, 2);
    await expect(server.handleJsonRpc(rpc("resources/read", { uri })))
      .resolves.toEqual(success({ contents: [{ uri, mimeType: "application/json", text }] }));
    expect(controller.listIssues).toHaveBeenCalledWith({ state: "all" });
  });

  it("compiles issue Markdown with its body, comments, links, runs, and metadata", async () => {
    const { controller, server } = setup();
    const uri = "baton://issues/1";
    const response = await server.handleJsonRpc(rpc("resources/read", { uri }));
    const expectedText = /Write the release notes[\s\S]+Summarize the changes[\s\S]+The draft is ready[\s\S]+Draft notes[\s\S]+run-1 · running/;
    expect(response).toMatchObject(success({
      contents: [{ uri, mimeType: "text/markdown", text: expect.stringMatching(expectedText) }],
      _meta: { issueNumber: 1, state: "in_progress", priority: "medium", labels: ["docs"], updatedAt: timestamp },
    }));
    expect(controller.getIssue).toHaveBeenCalledWith(1);
  });

  it("reads queued, running, and waiting runs", async () => {
    const { controller, server } = setup();
    const uri = "baton://runs/active";
    const statuses = /"status": "running"[\s\S]+"status": "needs_input"[\s\S]+"status": "queued"/;
    await expect(server.handleJsonRpc(rpc("resources/read", { uri }))).resolves.toMatchObject(success({
      contents: [{ uri, mimeType: "application/json", text: expect.stringMatching(statuses) }],
    }));
    expect(controller.listRuns).toHaveBeenCalledWith({ status: "active" });
  });

  it.each(["baton://issues/999", "baton://issues/9007199254740993", "baton://issues/1\n", "baton://other"])("reports missing resources for %j", async (uri) => {
    const { server } = setup();
    await expect(server.handleJsonRpc(rpc("resources/read", { uri })))
      .resolves.toMatchObject({ id: 1, error: { code: -32002, data: { uri } } });
  });
});

describe("MCP stdio", () => {
  it("round-trips newline-delimited requests and emits no line for notifications", async () => {
    const { server } = setup();
    const input = new PassThrough();
    const output = new PassThrough();
    const transport = serveMcpStdio(server, { input, output });
    const reader = createInterface({ input: output });
    const lines = reader[Symbol.asyncIterator]();
    try {
      input.write(`${JSON.stringify(initialized)}\n${JSON.stringify(rpc("ping", {}, "stdio"))}\r\n`);
      const reply = await lines.next();
      expect(JSON.parse(reply.value)).toEqual(success({}, "stdio"));
      input.end("bad-json\n");
      const error = await lines.next();
      expect(JSON.parse(error.value)).toMatchObject({ id: null, error: { code: -32700 } });
    } finally {
      transport.close();
      reader.close();
      output.end();
    }
  });

  it("reads split Content-Length frames by byte count and resumes newline framing", async () => {
    const { server } = setup();
    const input = new PassThrough();
    const output = new PassThrough();
    const transport = serveMcpStdio(server, { input, output });
    const reader = createInterface({ input: output });
    const lines = reader[Symbol.asyncIterator]();
    const payload = Buffer.from(JSON.stringify(rpc("ping", {}, "café"), null, 2));
    const split = payload.indexOf(Buffer.from("é")) + 1;
    try {
      input.write("Content-Len");
      input.write(`gth: ${payload.length}\r\nContent-Type: application/json\r\n\r`);
      input.write("\n");
      input.write(payload.subarray(0, split));
      input.end(Buffer.concat([payload.subarray(split), Buffer.from(JSON.stringify(rpc("ping", {}, 2)))]));
      expect(JSON.parse((await lines.next()).value)).toEqual(success({}, "café"));
      expect(JSON.parse((await lines.next()).value)).toEqual(success({}, 2));
    } finally {
      transport.close();
      reader.close();
      output.end();
    }
  });
});

describe("MCP HTTP", () => {
  const url = "http://localhost/mcp";

  function post(value: unknown, headers?: Record<string, string>) {
    return new Request(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify(value),
    });
  }

  it("initializes a session, accepts notifications, calls a tool, and deletes the session", async () => {
    const { server } = setup();
    const handle = createMcpHttpHandler(server);
    const response = await handle(post(rpc("initialize", { protocolVersion: "2025-03-26" })));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toMatchObject(success({ protocolVersion: "2025-03-26" }));
    const sessionId = response.headers.get("Mcp-Session-Id");
    expect(sessionId).toBeTruthy();
    const headers = { "Mcp-Session-Id": sessionId! };

    const notification = await handle(post(initialized, headers));
    expect(notification.status).toBe(202);
    expect(await notification.text()).toBe("");
    const call = await handle(post(toolMessage("issue_get", { issueNumber: 1 }), headers));
    expect(call.status).toBe(200);
    expect(call.headers.get("Mcp-Session-Id")).toBe(sessionId);
    expect(await call.json()).toEqual(toolSuccess(issueDetail));

    const deleted = await handle(new Request(url, { method: "DELETE", headers }));
    expect(deleted.status).toBe(204);
    expect((await handle(post(rpc("ping"), headers))).status).toBe(404);
  });

  it("requires a matching Bearer token when configured", async () => {
    const { server } = setup();
    const handle = createMcpHttpHandler(server, { authToken: "test-token" });
    const denied = await handle(post(rpc("ping")));
    expect(denied.status).toBe(401);
    expect(denied.headers.get("WWW-Authenticate")).toBe("Bearer");
    expect((await handle(post(rpc("ping"), { Authorization: "Bearer wrong" }))).status).toBe(401);
    expect((await handle(post(rpc("ping"), { Authorization: "Bearer test-toKen" }))).status).toBe(401);
    const allowed = await handle(post(rpc("ping"), { Authorization: "bearer test-token" }));
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toEqual(success({}));
  });

  it("serves health metadata to GET and declines an SSE connection", async () => {
    const { server } = setup();
    const handle = createMcpHttpHandler(server);
    const health = await handle(new Request(url));
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ name: "baton-mcp", protocolVersion: "2025-03-26", tools: 10 });
    const sse = await handle(new Request(url, { headers: { Accept: "text/event-stream" } }));
    expect(sse.status).toBe(405);
  });

  it("rejects cross-origin and rebinding-style browser requests", async () => {
    const { server } = setup();
    const handle = createMcpHttpHandler(server);
    expect((await handle(post(rpc("ping"), { Origin: "https://example.org" }))).status).toBe(403);
    expect((await handle(post(rpc("ping"), { Origin: "http://localhost" }))).status).toBe(200);
    const origin = "http://example.org";
    expect((await handle(new Request(`${origin}/mcp`, { headers: { Origin: origin } }))).status).toBe(403);
  });

  it("returns a parse error for an invalid JSON body", async () => {
    const { server } = setup();
    const handle = createMcpHttpHandler(server);
    const response = await handle(new Request(url, { method: "POST", body: "{" }));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32700 } });
  });

  it("blocks unauthenticated DNS rebinding, skips minting sessions on error, and drains piped stdio", async () => {
    const { controller, server } = setup();
    const handle = createMcpHttpHandler(server);

    const rebind = await handle(new Request("http://rebind.example.test/mcp"));
    expect(rebind.status).toBe(403);

    const invalidMethod = await handle(post({ jsonrpc: "2.0", id: 77, method: 123 }));
    expect(invalidMethod.status).toBe(200);
    expect(invalidMethod.headers.get("Mcp-Session-Id")).toBeNull();
    expect(await invalidMethod.json()).toMatchObject({ id: 77, error: { code: -32600 } });

    const oversized = await handle(
      new Request(url, {
        method: "POST",
        headers: { "Content-Length": String(5 * 1024 * 1024) },
        body: "{}",
      }),
    );
    expect(oversized.status).toBe(413);

    // Piped stdio drain() must complete an async tool call before resolving after EOF
    controller.getIssue.mockImplementationOnce(async () => {
      await new Promise((r) => setTimeout(r, 25));
      return issueDetail;
    });
    const input = new PassThrough();
    const output = new PassThrough();
    let collected = "";
    output.setEncoding("utf8");
    output.on("data", (chunk: string) => {
      collected += chunk;
    });
    const transport = serveMcpStdio(server, { input, output });
    input.end(`${JSON.stringify(rpc("tools/call", { name: "issue_get", arguments: { issueNumber: 1 } }, "eof-req"))}\n`);
    await transport.drain();
    transport.close();
    const parsedReply = JSON.parse(collected.trim()) as { id: string; result: { isError?: boolean; content: unknown[] } };
    expect(parsedReply).toMatchObject({ id: "eof-req", result: { content: expect.any(Array) } });
    expect(parsedReply.result.isError).toBeUndefined();
  });
});
