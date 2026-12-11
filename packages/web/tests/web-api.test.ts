import { createHash } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { runInNewContext } from "node:vm";
import type {
  AgentRunRecord,
  ApprovalRecord,
  BatonController,
  BatonSseEvent,
  DaemonState,
  ExternalLink,
  IssueComment,
  IssueRecord,
  NormalizedHookEvent,
} from "@baton-sh/core";
import { describe, expect, it, vi } from "vitest";
import { createWebApp, startWebServer } from "../src/index.js";
import { appScript } from "../src/ui/app-script.js";

const timestamp = "2026-01-01T00:00:00.000Z";

function fixture() {
  const state: DaemonState = {
    running: true, paused: false, policyMode: "draft_confirm", activeRuns: 0, pendingApprovals: 1,
    openIssues: 0, storageDriver: "sqlite",
  };
  const issues: IssueRecord[] = [];
  const comments: IssueComment[] = [];
  const links: ExternalLink[] = [];
  const listeners = new Set<(event: BatonSseEvent) => void>();
  const run: AgentRunRecord = {
    id: "run/1", issueNumber: 1, driver: "t3", target: "backend", status: "needs_input", promptSummary: "Fix issue",
    questionText: "Which option?", artifacts: [], startedAt: timestamp, lastHeartbeatAt: timestamp, meta: {},
  };
  const approval: ApprovalRecord = {
    id: "approval/1", channel: "webhook", actionType: "send", targetRef: "local", targetSummary: "Local test",
    payload: {}, previewText: "Preview metadata", editableText: "Draft", requiresConfirm: true, highRisk: true,
    status: "pending", expiresAt: timestamp, createdAt: timestamp,
  };
  const workspaces = [{
    id: "docs", name: "Documentation", path: "/tmp/docs", aliases: [], keywords: [], defaultDriver: "t3" as const,
    workflows: [], source: "config" as const, enabled: true,
  }];
  const find = (number: number) => issues.find((issue) => issue.number === number);
  const forIssue = <T extends { issueNumber?: number }>(items: T[], number: number) =>
    items.filter((item) => item.issueNumber === number);
  const emit = (type: BatonSseEvent["type"], data: unknown) => {
    for (const listener of listeners) listener({ type, data, timestamp });
  };
  const controller = {
    getState: vi.fn(() => state),
    getSnapshot: vi.fn(async () => ({
      state, issues, runs: [run], approvals: [approval], workspaces, routines: [], recentAudit: [], recentNotifications: [],
    })),
    doctor: vi.fn(async () => ({
      ok: true, timestamp, storage: { driver: "sqlite" as const, healthy: true, details: {} }, drivers: [], channels: [],
      triage: { configuredProvider: "rules", resolvedProvider: "rules", hasApiKey: false }, warnings: [],
    })),
    createIssue: vi.fn(async (input: Parameters<BatonController["createIssue"]>[0]) => {
      const number = issues.length + 1;
      const issue: IssueRecord = {
        id: String(number), number, body: "", state: "open", priority: "medium", labels: [], assignees: [], blockedBy: [],
        createdBy: "local", createdAt: timestamp, updatedAt: timestamp, ...input,
      };
      issues.push(issue);
      emit("issue.created", issue);
      return issue;
    }),
    listIssues: vi.fn(async (filter?: Parameters<BatonController["listIssues"]>[0]) =>
      issues.filter((issue) =>
        (!filter?.state || filter.state === "all" || issue.state === filter.state)
        && (!filter?.label || issue.labels.includes(filter.label))
        && (!filter?.priority || issue.priority === filter.priority)
        && (!filter?.workspaceId || issue.workspaceId === filter.workspaceId)
        && (!filter?.search || issue.title.includes(filter.search)),
      ).slice(0, filter?.limit)),
    getIssue: vi.fn(async (number: number) => {
      const issue = find(number);
      return issue ? { issue, comments: forIssue(comments, number), links: forIssue(links, number), runs: forIssue([run], number) } : null;
    }),
    updateIssue: vi.fn(async (number: number, input: Parameters<BatonController["updateIssue"]>[1]) => {
      const issue = find(number);
      if (!issue) return null;
      Object.assign(issue, input);
      return issue;
    }),
    addComment: vi.fn(async (input: Parameters<BatonController["addComment"]>[0]) => {
      const comment: IssueComment = {
        id: "comment", authorType: "human", authorId: "local", authorName: "Local", kind: "comment", meta: {},
        createdAt: timestamp, updatedAt: timestamp, ...input,
      };
      comments.push(comment);
      return comment;
    }),
    addLink: vi.fn(async (input: Parameters<BatonController["addLink"]>[0]) => {
      const link = { id: "link", meta: {}, createdAt: timestamp, ...input };
      links.push(link);
      return link;
    }),
    exportIssues: vi.fn(async () => ({
      version: 1 as const, exportedAt: timestamp,
      issues: issues.map((issue) => ({ issue, comments: forIssue(comments, issue.number), links: forIssue(links, issue.number) })),
    })),
    importIssues: vi.fn(),
    listWorkspaces: vi.fn(async () => workspaces),
    dispatchIssue: vi.fn(async () => run),
    listRuns: vi.fn(async () => [run]),
    getRun: vi.fn(async (id: string) => id === run.id ? run : null),
    answerRun: vi.fn(async (id: string) => id === run.id ? { ...run, status: "running" as const } : null),
    cancelRun: vi.fn(async (id: string) => id === run.id),
    reportRunProgress: vi.fn(),
    reportRunNeedsInput: vi.fn(),
    reportRunComplete: vi.fn(),
    ingestHookEvent: vi.fn(async () => ({ run, issueNumber: run.issueNumber })),
    notify: vi.fn(async (input: Parameters<BatonController["notify"]>[0]) => ({ ...input, id: "notice", createdAt: timestamp })),
    ingestChannelEvent: vi.fn(),
    scanChannel: vi.fn(async (channel: string) => ({
      channel, scannedDomains: ["webhook"], eventsFound: 0, events: [], warnings: [],
    })),
    proposeAction: vi.fn(),
    listApprovals: vi.fn(async () => [approval]),
    approveAction: vi.fn(async (id: string) => id === approval.id ? { ...approval, status: "approved" as const } : null),
    rejectAction: vi.fn(async (id: string) => id === approval.id ? { ...approval, status: "rejected" as const } : null),
    setPaused: vi.fn(async (paused: boolean) => ({ ...state, paused })),
    setPolicyMode: vi.fn(async (policyMode: DaemonState["policyMode"]) => ({ ...state, policyMode })),
    listAudit: vi.fn(async () => []),
    subscribe: vi.fn((listener: (event: BatonSseEvent) => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    }),
  } satisfies BatonController;
  return { controller, run, approval, listeners, emit };
}

function json(body: unknown, method = "POST"): RequestInit {
  return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

describe("@baton-sh/web", () => {
  it("serves a self-contained dashboard with CSP hashes for its embedded assets", async () => {
    const { controller } = fixture();
    const response = await createWebApp(controller).request("/");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    const content = await response.text();
    expect(content).toContain("<title>Baton</title>");
    for (const marker of ["Issues", "Agent Runs", "Approvals", "Channels &amp; System", "live-status", "+ New Issue"]) {
      expect(content).toContain(marker);
    }
    expect(content).not.toMatch(/<(?:script|link|img)\b[^>]*(?:src|href)=/i);
    expect(content).not.toMatch(/@import\s|url\(["']?https?:/i);
    for (const asset of [/<script>([\s\S]*?)<\/script>/, /<style>([\s\S]*?)<\/style>/]) {
      const digest = createHash("sha256").update(content.match(asset)![1]).digest("base64");
      expect(response.headers.get("content-security-policy")).toContain("'sha256-" + digest + "'");
    }
  });

  it("renders escaped Markdown and keeps previews out of approval editors", () => {
    const node = { dataset: {}, addEventListener() {}, setAttribute() {} };
    const { approval } = fixture();
    const result = runInNewContext(appScript.replace(/void initialize\(\);\s*$/, "") + `
      ({
        markdown: markdown(payload),
        readOnly: approvalCard({ ...record, editableText: undefined }),
        editable: approvalCard({ ...record, editableText: "</textarea><svg onload=alert(1)>" })
      })
    `, {
      document: { querySelector: () => node, addEventListener() {}, body: node, documentElement: node },
      window: node, location: { hash: "" }, setInterval() {}, URL,
      record: approval,
      payload: '<img src=x onerror=alert(1)>\n\n**Bold** and `code`\n- [safe](https://example.com/a?x=1&y=2)\n- [unsafe](javascript:alert)\n\`\`\`js\n<script>text</script>\n\`\`\`',
    });
    expect(result.markdown).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(result.markdown).toContain("<strong>Bold</strong> and <code>code</code>");
    expect(result.markdown).toContain('<ul><li><a href="https://example.com/a?x=1&amp;y=2"');
    expect(result.markdown).toContain("<pre><code>&lt;script&gt;text&lt;/script&gt;</code></pre>");
    expect(result.markdown).not.toMatch(/<img|href="javascript:/);
    expect(result.readOnly).toContain('<pre class="preview">\nPreview metadata</pre>');
    expect(result.readOnly).not.toContain("<textarea");
    expect(result.editable).toContain('<textarea name="editedText">\n&lt;/textarea&gt;&lt;svg');
    expect(result.editable).toContain('name="confirmHighRisk"');
  });

  it("creates, filters, reads, and patches issues, and returns 404 for absent issues", async () => {
    const { controller } = fixture();
    const app = createWebApp(controller);
    const input = { title: "Document REST", body: "Body", labels: ["docs"], priority: "high", workspaceId: "docs" };
    const created = await app.request("/api/issues", json(input));
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ ...input, number: 1, state: "open" });
    const list = await app.request("/api/issues?state=open&label=docs&workspaceId=docs&priority=high&search=REST&limit=3");
    expect(await list.json()).toMatchObject([{ number: 1 }]);
    expect(controller.listIssues).toHaveBeenCalledWith({ state: "open", label: "docs", workspaceId: "docs", priority: "high", search: "REST", limit: 3 });

    const change = { title: "Published", body: "Updated", state: "closed", priority: "low", assignees: ["maintainer"], labels: ["done"], workspaceId: null };
    const updated = await app.request("/api/issues/1", json(change, "PATCH"));
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject(change);
    const detail = await app.request("/api/issues/1");
    expect(await detail.json()).toMatchObject({ issue: change, comments: [], links: [], runs: [{ id: "run/1" }] });
    expect((await app.request("/api/issues/999")).status).toBe(404);
    expect((await app.request("/api/issues/999", json(change, "PATCH"))).status).toBe(404);
  });

  it("forwards slash comments, external links, and dispatch options and exports the bundle", async () => {
    const { controller, run } = fixture();
    const app = createWebApp(controller);
    await app.request("/api/issues", json({ title: "Route tests" }));
    const comment = "/dispatch @t3:backend";
    const link = { kind: "github_pr", url: "https://example.com/pull/1", externalId: "1", title: "Pull request" };
    const dispatch = { driver: "t3", target: "backend", workspaceId: "docs", prompt: "Check the tests" };
    expect((await app.request("/api/issues/1/comments", json({ body: comment }))).status).toBe(201);
    expect(controller.addComment).toHaveBeenCalledWith({ issueNumber: 1, body: comment });
    expect((await app.request("/api/issues/1/links", json(link))).status).toBe(201);
    expect(controller.addLink).toHaveBeenCalledWith({ issueNumber: 1, ...link });
    const dispatched = await app.request("/api/issues/1/dispatch", json(dispatch));
    expect(dispatched.status).toBe(201);
    expect(await dispatched.json()).toEqual(run);
    expect(controller.dispatchIssue).toHaveBeenCalledWith(1, dispatch);
    const exported = await app.request("/api/issues/export");
    expect(exported.status).toBe(200);
    expect(await exported.json()).toMatchObject({
      version: 1, issues: [{ issue: { number: 1 }, comments: [{ body: comment }], links: [link] }],
    });
    const workspaces = await app.request("/api/workspaces");
    expect(await workspaces.json()).toMatchObject([{ id: "docs" }]);
    expect((await app.request("/api/issues/999/dispatch", { method: "POST" })).status).toBe(404);
  });

  it("lists, looks up, answers, and cancels runs and handles missing runs", async () => {
    const { controller, run } = fixture();
    const app = createWebApp(controller);
    const listed = await app.request("/api/runs?issueNumber=1&status=needs_input&limit=5");
    expect(await listed.json()).toEqual([run]);
    expect(controller.listRuns).toHaveBeenCalledWith({ issueNumber: 1, status: "needs_input", limit: 5 });
    expect(await (await app.request("/api/runs/run%2F1")).json()).toEqual(run);
    const answered = await app.request("/api/runs/run%2F1/answer", json({ answer: "First", actor: "local" }));
    expect(await answered.json()).toMatchObject({ status: "running" });
    expect(controller.answerRun).toHaveBeenCalledWith("run/1", "First", "local");
    const cancelled = await app.request("/api/runs/run%2F1/cancel", { method: "POST" });
    expect(await cancelled.json()).toEqual({ cancelled: true });
    expect(controller.cancelRun).toHaveBeenCalledWith("run/1", undefined);
    expect((await app.request("/api/runs/absent")).status).toBe(404);
    expect((await app.request("/api/runs/absent/answer", json({ answer: "First" }))).status).toBe(404);
    expect((await app.request("/api/runs/absent/cancel", { method: "POST" })).status).toBe(404);
    expect((await app.request("/api/runs?status=active")).status).toBe(200);
    expect(controller.listRuns).toHaveBeenLastCalledWith({ status: "active" });
  });

  it("lists approvals and forwards explicitly edited text and high-risk confirmation", async () => {
    const { controller, approval } = fixture();
    const app = createWebApp(controller);
    expect(await (await app.request("/api/approvals?status=pending")).json()).toEqual([approval]);
    expect(controller.listApprovals).toHaveBeenCalledWith("pending");
    const options = { editedText: "Corrected draft", confirmHighRisk: true, actor: "local" };
    const approved = await app.request("/api/approvals/approval%2F1/approve", json({ ...options, previewText: "Ignore me" }));
    expect(await approved.json()).toMatchObject({ status: "approved" });
    expect(controller.approveAction).toHaveBeenCalledWith("approval/1", options);
    const rejected = await app.request("/api/approvals/approval%2F1/reject", json({ actor: "local" }));
    expect(await rejected.json()).toMatchObject({ status: "rejected" });
    expect(controller.rejectAction).toHaveBeenCalledWith("approval/1", "local");
    expect((await app.request("/api/approvals/absent/reject", { method: "POST" })).status).toBe(404);
  });

  it("normalizes envelopes and direct hook payloads and accepts notifications", async () => {
    const { controller } = fixture();
    const app = createWebApp(controller);
    const wrapped = await app.request("/api/hooks/ingest", json({
      source: "claude", payload: { session_id: "fixture-session", hook_event_name: "Stop", message: "Finished" },
    }));
    expect(await wrapped.json()).toMatchObject({ run: { id: "run/1" }, issueNumber: 1 });
    expect(controller.ingestHookEvent).toHaveBeenLastCalledWith(expect.objectContaining({
      source: "claude", sessionId: "fixture-session", eventType: "completed", message: "Finished",
    }));
    const payload = { sessionId: "direct-session", eventType: "needs_input", message: "Answer?", issueNumber: 1 };
    expect((await app.request("/api/hooks/ingest", json(payload))).status).toBe(200);
    expect(controller.ingestHookEvent).toHaveBeenLastCalledWith(expect.objectContaining({ ...payload, source: "generic" }));
    const notification = { title: "Attention", body: "Ready", issueNumber: 1, runId: "run/1" };
    const sent = await app.request("/api/notify", json(notification));
    expect(sent.status).toBe(201);
    expect(await sent.json()).toMatchObject({ ...notification, severity: "info", kind: "custom" });
    expect(controller.notify).toHaveBeenCalledWith({ ...notification, severity: "info", kind: "custom" });
  });

  it("uses the configured hook normalizer for opaque payloads", async () => {
    const { controller } = fixture();
    const event: NormalizedHookEvent = {
      source: "codex", sessionId: "synthetic", eventType: "started", message: "Started", timestamp,
    };
    const hookNormalizer = vi.fn(() => event);
    const app = createWebApp(controller, { hookNormalizer });
    expect((await app.request("/api/hooks/ingest", json({ source: "codex", payload: ["opaque"] }))).status).toBe(200);
    expect(hookNormalizer).toHaveBeenCalledWith("codex", ["opaque"]);
    expect(controller.ingestHookEvent).toHaveBeenCalledWith(event);
  });

  it("serves health, snapshot, doctor, audit, channel scan, and daemon controls", async () => {
    const { controller } = fixture();
    const app = createWebApp(controller);
    expect(await (await app.request("/api/health")).json()).toMatchObject({ ok: true, state: { paused: false } });
    expect(await (await app.request("/api/snapshot")).json()).toMatchObject({ runs: [{ id: "run/1" }], workspaces: [{ id: "docs" }] });
    expect(await (await app.request("/api/doctor")).json()).toMatchObject({ ok: true, storage: { driver: "sqlite" } });
    const options = { domains: ["webhook"], dryRun: true, dispatch: false };
    expect(await (await app.request("/api/channels/webhook/scan", json(options))).json()).toMatchObject({ eventsFound: 0 });
    expect(controller.scanChannel).toHaveBeenCalledWith("webhook", options);
    expect(await (await app.request("/api/control/pause", json({ actor: "local" }))).json()).toMatchObject({ paused: true });
    expect(controller.setPaused).toHaveBeenCalledWith(true, "local");
    expect(await (await app.request("/api/control/resume", { method: "POST" })).json()).toMatchObject({ paused: false });
    expect(await (await app.request("/api/control/mode", json({ mode: "observe_only" }))).json()).toMatchObject({ policyMode: "observe_only" });
    expect(await (await app.request("/api/audit?limit=17")).json()).toEqual([]);
    expect(controller.listAudit).toHaveBeenCalledWith(17);
  });

  it("validates input and redacts unexpected error messages", async () => {
    const { controller } = fixture();
    const app = createWebApp(controller);
    const invalid = [
      app.request("/api/issues/no-number"),
      app.request("/api/issues?state=invalid"),
      app.request("/api/runs?limit=-1"),
      app.request("/api/issues", json({ title: "  " })),
      app.request("/api/issues", { method: "POST", body: "{broken" }),
      app.request("/api/control/mode", json({ mode: "invalid" })),
      app.request("/api/approvals/id/approve", json({ confirmHighRisk: "true" })),
      app.request("/api/hooks/ingest", json({ source: "codex", payload: {} })),
    ];
    for (const response of await Promise.all(invalid)) {
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: expect.any(String) });
    }
    expect(controller.createIssue).not.toHaveBeenCalled();
    expect(controller.approveAction).not.toHaveBeenCalled();
    const unknown = await app.request("/api/unknown");
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ error: "Route not found." });
    controller.getSnapshot.mockRejectedValueOnce(new Error("password=test-secret"));
    const failure = await app.request("/api/snapshot");
    expect(failure.status).toBe(500);
    expect(await failure.json()).toEqual({ error: "Internal server error." });
  });

  it("requires Bearer auth for the API and keeps the token out of the GUI HTML", async () => {
    const { controller } = fixture();
    const token = "synthetic-web-token";
    const app = createWebApp(controller, { authToken: token });
    const denied = await app.request("/api/health");
    expect(denied.status).toBe(401);
    expect(denied.headers.get("www-authenticate")).toBe("Bearer");
    expect((await app.request("/api/events")).status).toBe(401);
    expect((await app.request("/api/health", { headers: { Authorization: "Bearer incorrect" } })).status).toBe(401);
    expect((await app.request("/api/health", { headers: { Authorization: "Bearer " + token } })).status).toBe(200);
    const page = await (await app.request("/")).text();
    expect(page).toContain('data-auth-required="true"');
    expect(page).not.toContain(token);
  });

  it("forwards the raw request and response at the default and custom MCP mount", async () => {
    const { controller } = fixture();
    const mcpHandler = vi.fn(async (request: Request) =>
      Response.json({ method: request.method, authorization: request.headers.get("authorization"), data: await request.json() }, { status: 202 }));
    for (const mcpPath of [undefined, "/tools/mcp"]) {
      const app = createWebApp(controller, { mcpPath, mcpHandler });
      const path = mcpPath ?? "/mcp";
      const body = { jsonrpc: "2.0", method: "initialize", id: 1 };
      const response = await app.request(path, { ...json(body), headers: { Authorization: "Bearer mcp-credential" } });
      expect(response.status).toBe(202);
      expect(await response.json()).toEqual({ method: "POST", authorization: "Bearer mcp-credential", data: body });
      expect(new URL(mcpHandler.mock.calls.at(-1)![0].url).pathname).toBe(path);
    }
  });

  it("flushes the initial snapshot and later issue frames over real loopback HTTP and unsubscribes on disconnect", async () => {
    const { controller, listeners, emit } = fixture();
    const server = startWebServer(controller, { port: 0 });
    const abort = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      if (!server.listening) await once(server, "listening");
      const address = server.address() as AddressInfo;
      expect(address.address).toBe("127.0.0.1");
      const base = "http://127.0.0.1:" + address.port;
      const response = await fetch(base + "/api/events", { signal: abort.signal });
      expect(response.headers.get("content-type")).toContain("text/event-stream");
      reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let buffered = "";
      const frame = async () => {
        let boundary = buffered.indexOf("\n\n");
        while (boundary < 0) {
          const { done, value } = await reader!.read();
          if (done) throw new Error("Stream closed before a frame arrived.");
          buffered += decoder.decode(value, { stream: true });
          boundary = buffered.indexOf("\n\n");
        }
        const [event, payload] = buffered.slice(0, boundary).split("\n");
        buffered = buffered.slice(boundary + 2);
        return [event, JSON.parse(payload.slice(6))];
      };
      expect(await frame()).toEqual(["event: snapshot", expect.objectContaining({ state: expect.objectContaining({ running: true }) })]);
      expect(listeners.size).toBe(1);
      const created = await fetch(base + "/api/issues", json({ title: "Streamed issue" }));
      expect(created.status).toBe(201);
      expect(await frame()).toEqual(["event: issue.created", expect.objectContaining({ number: 1, title: "Streamed issue" })]);
      emit("daemon.state", { paused: true });
      expect(await frame()).toEqual(["event: daemon.state", { paused: true }]);
      await reader.cancel();
      await vi.waitFor(() => expect(listeners.size).toBe(0));
    } finally {
      abort.abort();
      reader?.releaseLock();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    }
  });

  it("sends heartbeats and removes the listener when the request is aborted", async () => {
    const { controller, listeners } = fixture();
    const abort = new AbortController();
    const request = new Request("http://localhost/api/events", { signal: abort.signal });
    vi.useFakeTimers();
    try {
      const response = await createWebApp(controller).request(request);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      expect(decoder.decode((await reader.read()).value)).toMatch(/^event: snapshot\n/);
      vi.advanceTimersByTime(15_000);
      expect(decoder.decode((await reader.read()).value)).toBe(": heartbeat\n\n");
      abort.abort();
      expect(await reader.read()).toMatchObject({ done: true });
      expect(listeners.size).toBe(0);
    } finally {
      abort.abort();
      vi.useRealTimers();
    }
  });

  it("closes a live event stream during normal HTTP server shutdown", async () => {
    const { controller, listeners } = fixture();
    const server = startWebServer(controller, { port: 0 });
    const abort = new AbortController();
    try {
      if (!server.listening) await once(server, "listening");
      const { port } = server.address() as AddressInfo;
      const response = await fetch("http://127.0.0.1:" + port + "/api/events", { signal: abort.signal });
      const reader = response.body!.getReader();
      expect((await reader.read()).done).toBe(false);
      expect(listeners.size).toBe(1);
      const closed = once(server, "close");
      server.close();
      expect(await reader.read()).toMatchObject({ done: true });
      await closed;
      expect(listeners.size).toBe(0);
    } finally {
      abort.abort();
      if (server.listening) server.close();
      server.closeAllConnections();
    }
  });

  it("blocks DNS rebinding on unauthenticated loopback APIs and enforces payload size caps", async () => {
    const { controller } = fixture();
    const unauthApp = createWebApp(controller);
    const rebind = await unauthApp.request(new Request("http://evil.example.test/api/health"));
    expect(rebind.status).toBe(403);
    const loopback = await unauthApp.request(new Request("http://127.0.0.1:8799/api/health"));
    expect(loopback.status).toBe(200);

    const tooLarge = await unauthApp.request("/api/issues", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": String(5 * 1024 * 1024) },
      body: JSON.stringify({ title: "Too big" }),
    });
    expect(tooLarge.status).toBe(413);

    const authApp = createWebApp(controller, { authToken: "secret-token" });
    const authedRemote = await authApp.request(
      new Request("https://baton.example.test/api/health", {
        headers: { Authorization: "Bearer secret-token" },
      }),
    );
    expect(authedRemote.status).toBe(200);
  });
});
