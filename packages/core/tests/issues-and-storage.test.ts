import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { loadConfig, loadPersona } from "../src/config/loader.js";
import { BatonConfigSchema } from "../src/config/schema.js";
import { compileIssueContext } from "../src/issues/compiler.js";
import { IssueService } from "../src/issues/service.js";
import { PostgresStore } from "../src/storage/postgres.js";
import { SQLiteStore } from "../src/storage/sqlite.js";
import type { StorageConfig } from "../src/types/config.js";
import type { IssueExportBundle, IssueRecord } from "../src/types/issues.js";
import type { BatonStore, StoreMutation } from "../src/types/store.js";

const oldDate = "2025-01-01T00:00:00.000Z";
const laterDate = "2025-01-02T00:00:00.000Z";

const approval = {
  id: "approval-1",
  channel: "test",
  actionType: "im.send",
  targetRef: "reference",
  targetSummary: "Test inbox",
  previewText: "Ready for review",
  payload: { text: "Ready for review" },
  requiresConfirm: true,
  highRisk: true,
  status: "pending",
  expiresAt: laterDate,
  createdAt: oldDate,
} as const;

const testDir = fileURLToPath(new URL(".", import.meta.url));
const directories: string[] = [];
const stores: BatonStore[] = [];

async function temporaryDirectory(): Promise<string> {
  const path = await mkdtemp(join(testDir, ".issue-storage-test-"));
  directories.push(path);
  return path;
}

async function sqlite(path = ":memory:", onMutation?: (mutation: StoreMutation) => void): Promise<SQLiteStore> {
  const store = new SQLiteStore(path, { onMutation });
  await store.init();
  stores.push(store);
  return store;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  const closing = await Promise.allSettled(stores.splice(0).map((store) => store.close()));
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  for (const result of closing) {
    if (result.status === "rejected") throw result.reason;
  }
});

describe("Baton config", () => {
  beforeEach(() => {
    for (const name of [
      "BATON_CONFIG_DIR", "BATON_DATA_DIR", "BATON_STORAGE_DRIVER", "BATON_WEB_PORT",
      "BATON_WEB_HOST", "BATON_POLICY_MODE",
    ]) vi.stubEnv(name, undefined);
  });

  it("validates safe defaults with all YAML files absent", async () => {
    const configDir = await temporaryDirectory();
    const config = loadConfig({ configDir });
    expect(config).toMatchObject({
      appName: "baton",
      configDir,
      dataDir: "./data",
      logLevel: "info",
      storage: {
        driver: "sqlite", sqlitePath: "./data/baton.sqlite", postgresUrlEnv: "BATON_PG_URL",
        postgresSchema: "baton", postgresSslMode: "prefer",
      },
      web: { enabled: true, host: "127.0.0.1", port: 8799 },
      mcp: { enabled: true, httpPath: "/mcp" },
      policy: {
        mode: "draft_confirm", coldStartStrategy: "mark_latest", approvalTtlMinutes: 60,
        maxOutboundPerHour: 30,
        highRiskActions: [
          "im.send", "calendar.create", "calendar.update", "calendar.delete",
          "docs.overwrite", "task.delete", "base.delete",
        ],
      },
      triage: { provider: "auto", timeoutMs: 20_000, autoCreateIssue: true, autoDispatch: false },
      drivers: {
        defaultDriver: "t3", maxConcurrentRuns: 4, maxConcurrentPerWorkspace: 2,
        t3: { enabled: true, binary: "t3", homeDir: join(homedir(), ".t3"), autoDiscover: true, pollIntervalSeconds: 10 },
        acp: { enabled: true, agents: [] }, a2a: { enabled: true, agents: [] },
        cli: { enabled: true, agents: [] }, hooks: { enabled: true, autoCreateIssueOnOrphanHook: false },
      },
      notify: {
        enabled: true, remindNeedsInputAfterSeconds: 300, remindStaleRunningAfterSeconds: 1800,
        channels: ["lark"], desktop: false, webhooks: [],
      },
      channels: { lark: {
        enabled: false, binary: "lark-cli", identity: "user", allowBotFallbackOnMissingUserSendScope: false,
        noProxy: true, eventBusEnabled: true, calendarId: "primary",
        pollIntervals: { imSeconds: 20, calendarSeconds: 120, taskSeconds: 60, baseSeconds: 120, docsSeconds: 90 },
      } },
      workspaces: [],
      routines: [],
    });
    expect(loadPersona(config)).toBe("");
  });

  it("loads nested YAML and expands home-relative paths", async () => {
    const configDir = await temporaryDirectory();
    await writeFile(join(configDir, "baton.yaml"), `
appName: example
storage:
  sqlitePath: ~/custom/baton.sqlite
drivers:
  t3:
    homeDir: ~/custom/t3
triage:
  personaPath: ~/custom/persona.md
channels:
  lark:
    pollIntervals:
      imSeconds: 45
workspaces: []
`);
    await writeFile(join(configDir, "workspaces.yaml"), `
workspaces:
  - id: demo
    name: Demo
    path: ~/projects/demo
`);
    await writeFile(join(configDir, "routines.yaml"), `
- id: digest
  name: Digest
  cron: "0 8 * * *"
  action: issue_digest
`);
    const config = loadConfig({ configDir });
    expect(config.appName).toBe("example");
    expect(config.storage.sqlitePath).toBe(join(homedir(), "custom/baton.sqlite"));
    expect(config.drivers.t3.homeDir).toBe(join(homedir(), "custom/t3"));
    expect(config.drivers.t3.autoDiscover).toBe(true);
    expect(config.triage.personaPath).toBe(join(homedir(), "custom/persona.md"));
    expect(config.workspaces).toEqual([{
      id: "demo", name: "Demo", path: join(homedir(), "projects/demo"),
      aliases: [], keywords: [], defaultDriver: "t3", workflows: [], enabled: true,
    }]);
    expect(config.routines).toEqual([{
      id: "digest", name: "Digest", cron: "0 8 * * *", action: "issue_digest", enabled: true,
    }]);
    expect(config.channels.lark.pollIntervals).toMatchObject({ imSeconds: 45, calendarSeconds: 120 });
  });

  it("applies environment and explicit overrides above YAML", async () => {
    const configDir = await temporaryDirectory();
    const dataDir = join(configDir, "data");
    await writeFile(join(configDir, "baton.yaml"), "logLevel: warn\nweb:\n  enabled: false\n  port: 8000\n");
    vi.stubEnv("BATON_CONFIG_DIR", configDir);
    vi.stubEnv("BATON_DATA_DIR", dataDir);
    vi.stubEnv("BATON_STORAGE_DRIVER", "postgres");
    vi.stubEnv("BATON_WEB_PORT", "9090");
    vi.stubEnv("BATON_WEB_HOST", "localhost");
    vi.stubEnv("BATON_POLICY_MODE", "observe_only");
    const config = loadConfig();
    expect(config).toMatchObject({
      configDir, dataDir, logLevel: "warn",
      storage: { driver: "postgres", sqlitePath: join(dataDir, "baton.sqlite") },
      web: { enabled: false, host: "localhost", port: 9090 },
      policy: { mode: "observe_only" },
    });
    expect(loadConfig({ overrides: { web: { enabled: true, host: "127.0.0.1", port: 9999 } } }).web.port)
      .toBe(9999);
    vi.stubEnv("BATON_WEB_PORT", "invalid");
    expect(() => loadConfig()).toThrow(/port/);
  });

  it("loads the configured persona and falls back to the default file", async () => {
    const configDir = await temporaryDirectory();
    await writeFile(join(configDir, "persona.md"), "Default persona\n");
    await writeFile(join(configDir, "custom.md"), "Custom persona\n");
    await writeFile(join(configDir, "baton.yaml"), "triage:\n  personaPath: custom.md\n");
    const config = loadConfig({ configDir });
    expect(loadPersona(config)).toBe("Custom persona\n");
    await rm(join(configDir, "custom.md"));
    expect(loadPersona(config)).toBe("Default persona\n");
  });
});

describe("SQLiteStore", () => {
  it("stores issues with monotonic numbers and supports combined filters and pagination", async () => {
    const store = await sqlite();
    const root = store.createIssue({ title: "Root" });
    const child = store.createIssue({
      title: "Child", labels: ["defect", "defect"], assignees: ["reviewer"], workspaceId: "demo",
      parentIssueNumber: root.number, state: "blocked", priority: "high",
    });
    const unrelated = store.createIssue({ title: "Other", labels: ["defect"], state: "closed" });
    expect([root.number, child.number, unrelated.number]).toEqual([1, 2, 3]);
    expect(await store.health()).toMatchObject({ healthy: true });
    expect(store.getIssue(child.number)).toMatchObject({ labels: ["defect"], state: "blocked" });
    expect(store.listIssues({
      label: "defect", assignee: "reviewer", workspaceId: "demo", state: "blocked",
      parentIssueNumber: root.number, priority: "high",
    }).map((issue) => issue.number)).toEqual([2]);
    expect(store.listIssues({ state: "open" }).map((issue) => issue.number)).toEqual([1]);
    expect(store.listIssues({ state: "all", limit: 1, offset: 1 }).map((issue) => issue.number)).toEqual([2]);
    expect(store.updateIssue(99, { title: "Missing" })).toBeNull();
    expect(store.getIssue(99)).toBeNull();
  });

  it("indexes titles, descriptions, numbers and labels with safe punctuation handling", async () => {
    const store = await sqlite();
    const issue = store.createIssue({
      title: "Tokenizer regression", body: "Parsing a selector raised a 100% warning.", labels: ["parser"],
    });
    store.createIssue({ title: "Unrelated document" });
    for (const search of ["TOKENIZER", '"selector"*):', "parser", "#1", "%"]) {
      expect(store.listIssues({ search }).map((result) => result.number)).toEqual([issue.number]);
    }
    expect(store.listIssues({ search: 'missing" OR tokenizer:' })).toEqual([]);
    expect(store.listIssues({ search: "_" })).toEqual([]);
    store.updateIssue(issue.number, { title: "Lexer", body: "New details", labels: ["resolved"] });
    expect(store.listIssues({ search: "tokenizer" })).toEqual([]);
    expect(store.listIssues({ search: "lexer resolved" }).map((result) => result.number)).toEqual([issue.number]);
  });

  it("matches CJK substring search queries cleanly when FTS tokenization misses", async () => {
    const store = await sqlite(":memory:");
    const issue = store.createIssue({
      title: "修复冷启动超时问题",
      body: "飞书消息轮询和工作区路由需要去重",
      labels: ["稳定性"],
    });
    expect(store.listIssues({ search: "冷启动" }).map((item) => item.number)).toEqual([issue.number]);
    expect(store.listIssues({ search: "工作区路由" }).map((item) => item.number)).toEqual([issue.number]);
  });

  it("upserts links, orders comments, and emits successful mutations", async () => {
    const mutations: StoreMutation[] = [];
    const store = await sqlite(":memory:", (mutation) => mutations.push(mutation));
    const issue = store.createIssue({ title: "Discuss" });
    const first = store.addComment({ issueNumber: issue.number, body: "First" });
    const second = store.addComment({ issueNumber: issue.number, body: "Second" });
    expect(store.listComments(issue.number).map((comment) => comment.id)).toEqual([first.id, second.id]);
    expect(store.listComments(issue.number, 1)).toEqual([second]);
    const linked = store.addLink({ issueNumber: issue.number, kind: "url", externalId: "manual", meta: { rank: 1 } });
    const updated = store.addLink({ issueNumber: issue.number, kind: "url", externalId: "manual", title: "Manual" });
    expect(updated).toMatchObject({ id: linked.id, title: "Manual", meta: { rank: 1 } });
    expect(store.listLinks(issue.number)).toEqual([updated]);
    expect(store.findIssueByLink("url", "manual")?.number).toBe(issue.number);
    expect(() => store.addComment({ issueNumber: 999, body: "Orphan" })).toThrow(/FOREIGN KEY/);
    expect(mutations.map((mutation) => mutation.type)).toEqual([
      "issue.create", "comment.add", "comment.add", "link.add", "link.add",
    ]);
  });

  it("accepts only one approval CAS across two connections and expires pending approvals", async () => {
    const path = join(await temporaryDirectory(), "nested", "db.sqlite");
    const first = await sqlite(path);
    const second = await sqlite(path);
    first.createApproval(approval);
    const [approved, rejected] = await Promise.all([
      Promise.resolve().then(() => first.transitionApprovalCas(approval.id, "pending", "approved", { decidedBy: "reviewer" })),
      Promise.resolve().then(() => second.transitionApprovalCas(approval.id, "pending", "rejected")),
    ]);
    expect(approved).toMatchObject({ status: "approved", decidedBy: "reviewer" });
    expect(rejected).toBeNull();
    expect(second.getApproval(approval.id)?.status).toBe("approved");
    first.createApproval({ ...approval, id: "overdue" });
    first.createApproval({ ...approval, id: "upcoming", expiresAt: "2099-01-01T00:00:00.000Z" });
    expect(second.expirePendingApprovals(laterDate)).toBe(1);
    expect(first.listApprovals("expired").map((entry) => entry.id)).toEqual(["overdue"]);
    expect(first.expirePendingApprovals(laterDate)).toBe(0);
  });

  it("persists watermarks, deduplicates events, and tracks outbound self-loops", async () => {
    const path = join(await temporaryDirectory(), "db.sqlite");
    const store = await sqlite(path);
    expect(store.getWatermark("inbox")).toBeNull();
    expect(store.markEventSeen("event-1", "test", "inbox")).toBe(true);
    expect(store.markEventSeen("event-1", "test", "inbox")).toBe(false);
    store.setWatermark("inbox", "cursor-1");
    store.setWatermark("inbox", "cursor-2");
    store.recordSentMessage("test", "msg-1", "inbox");
    store.recordSentMessage("test", "msg-1", "inbox");
    store.recordSentMessage("other", "msg-1", "inbox");
    expect(store.isOwnSentMessage("test", "msg-1")).toBe(true);
    expect(store.isOwnSentMessage("test", "msg-2")).toBe(false);
    expect(store.countOutboundSince("test", oldDate)).toBe(1);
    expect(store.countOutboundSince("test", "2099-01-01T00:00:00.000Z")).toBe(0);
    const issue = store.createIssue({ title: "Before reopen" });
    await store.close();
    const reopened = await sqlite(path);
    expect(reopened.getWatermark("inbox")).toBe("cursor-2");
    expect(reopened.hasSeenEvent("event-1")).toBe(true);
    expect(reopened.isOwnSentMessage("other", "msg-1")).toBe(true);
    expect(reopened.createIssue({ title: "After reopen" }).number).toBe(issue.number + 1);
  });

  it("tracks run lifecycle, audit, KV and notifications", async () => {
    const store = await sqlite();
    const issue = store.createIssue({ title: "Run the checks" });
    store.createRun({
      id: "run-1", issueNumber: issue.number, driver: "cli", target: "test", status: "queued",
      startedAt: oldDate, promptSummary: "Run checks", artifacts: [], meta: {},
    });
    store.updateRun("run-1", { externalRunId: "external-run", status: "needs_input", questionText: "Proceed?" });
    expect(store.findRunByExternalId("cli", "external-run")?.questionText).toBe("Proceed?");
    expect(store.listRuns({ issueNumber: issue.number, status: "active" })).toHaveLength(1);
    store.updateRun("run-1", { status: "completed", questionText: null, completedAt: laterDate });
    expect(store.getRun("run-1")).toMatchObject({ status: "completed", completedAt: laterDate });
    expect(store.getRun("run-1")?.questionText).toBeUndefined();
    expect(store.listRuns({ status: "active" })).toEqual([]);

    const entry = store.addAudit({ category: "issue", action: "create", actor: "system", ok: true, summary: "Created", meta: {} });
    expect(store.listAudit(1)).toEqual([entry]);
    expect(store.getKv("mode")).toBeNull();
    store.setKv("mode", "test");
    expect(store.getKv("mode")).toBe("test");
    const notification = { id: "notification-1", severity: "info", kind: "custom", title: "Title", body: "Body", createdAt: oldDate } as const;
    store.addNotification(notification);
    store.addNotification({ ...notification, body: "Updated" });
    expect(store.listNotifications()).toEqual([{ ...notification, body: "Updated" }]);
  });

  it("round-trips issue bundles via JSONL and remaps conflicting numbers on idempotent import", async () => {
    const source = await sqlite();
    const parent = source.createIssue({ title: "Parent" });
    const child = source.createIssue({ title: "Child", parentIssueNumber: parent.number, blockedBy: [parent.number] });
    const comment = source.addComment({ issueNumber: child.number, body: "Child comment" });
    const link = source.addLink({ issueNumber: parent.number, kind: "url", externalId: "parent-ref" });
    const { issues, ...header } = source.exportIssues();
    const file = join(await temporaryDirectory(), "export.jsonl");
    await writeFile(file, [header, ...issues].map((line) => JSON.stringify(line)).join("\n") + "\n");
    const [rawHeader, ...rawIssues] = (await readFile(file, "utf8")).trimEnd().split("\n");
    const bundle: IssueExportBundle = { ...JSON.parse(rawHeader), issues: rawIssues.map((line) => JSON.parse(line)) };

    const mutations: StoreMutation[] = [];
    const target = await sqlite(":memory:", (mutation) => mutations.push(mutation));
    target.createIssue({ title: "Already here" });
    expect(target.importIssues(bundle)).toEqual({ imported: 2, skipped: 0 });
    expect(target.importIssues(bundle)).toEqual({ imported: 0, skipped: 2 });
    const importedParent = target.findIssueByLink("url", "parent-ref")!;
    expect(importedParent).toMatchObject({ id: parent.id, number: 3 });
    expect(target.listLinks(3)).toEqual([{ ...link, issueNumber: 3 }]);
    expect(target.getIssue(2)).toMatchObject({ id: child.id, parentIssueNumber: 3, blockedBy: [3] });
    expect(target.listComments(2)).toEqual([comment]);
    expect(target.createIssue({ title: "Next" }).number).toBe(4);
    expect(mutations.map((mutation) => mutation.type)).toEqual([
      "issue.create", "issue.create", "link.add", "issue.create", "comment.add", "issue.create",
    ]);
  });

  it("commits initial links with their issue and rolls back invalid bundles without emitting mutations", async () => {
    const source = await sqlite();
    const issue = source.createIssue({
      title: "Linked source", links: [{ kind: "url", externalId: "source-link" }],
    });
    expect(source.findIssueByLink("url", "source-link")?.id).toBe(issue.id);
    const bundle = source.exportIssues();
    const meta: Record<string, unknown> = {};
    meta.circular = meta;
    bundle.issues[0].links[0].meta = meta;

    const mutations: StoreMutation[] = [];
    const target = await sqlite(":memory:", (mutation) => mutations.push(mutation));
    expect(() => target.importIssues(bundle)).toThrow(/circular/i);
    expect(target.listIssues()).toEqual([]);
    expect(target.listIssues({ search: "linked" })).toEqual([]);
    expect(mutations).toEqual([]);
    expect(target.createIssue({ title: "After rollback" }).number).toBe(1);
  });

  it("clears and hydrates a snapshot without publishing new mutations", async () => {
    const mutations: StoreMutation[] = [];
    const store = await sqlite(":memory:", (mutation) => mutations.push(mutation));
    const original = store.createIssue({ title: "Previous local data" });
    const hydrated: IssueRecord = { ...original, number: 12, title: "Durable data" };
    store.hydrateSnapshot({
      issues: [hydrated], issue_comments: [], issue_links: [], agent_runs: [], approvals: [],
      seen_events: [], watermarks: [{ key: "inbox", value: "restored" }], sent_messages: [],
      audit_log: [], kv_state: [], notifications: [],
    });
    expect(store.getIssue(original.number)).toBeNull();
    expect(store.getIssue(12)).toEqual(hydrated);
    expect(store.listIssues({ search: "durable" })[0]?.number).toBe(12);
    expect(store.getWatermark("inbox")).toBe("restored");
    expect(mutations).toHaveLength(1);
  });
});

describe("IssueService", () => {
  it("validates titles and records creation and changes in the timeline", async () => {
    const service = new IssueService(await sqlite());
    expect(() => service.create({ title: "  " })).toThrow(/title/);
    const issue = service.create({
      title: "  Review changes  ", labels: ["old"], assignees: ["previous"],
      links: [{ kind: "url", externalId: "reference" }],
    });
    expect(issue.title).toBe("Review changes");
    expect(service.list({ label: "old" }).map(({ number }) => number)).toEqual([issue.number]);
    expect(service.findByLink("url", "reference")?.id).toBe(issue.id);
    const closed = service.update(issue.number, {
      state: "closed", priority: "urgent", addLabels: ["ready", "ready"], removeLabels: ["old"],
      assignees: ["reviewer"], workspaceId: "demo", parentIssueNumber: 99, blockedBy: [100],
      actor: "reviewer",
    });
    expect(closed).toMatchObject({
      state: "closed", priority: "urgent", labels: ["ready"], assignees: ["reviewer"],
      workspaceId: "demo", parentIssueNumber: 99, blockedBy: [100], closedAt: expect.any(String),
    });
    const reopened = service.update(issue.number, { state: "open", workspaceId: null, parentIssueNumber: null });
    expect(reopened?.closedAt).toBeUndefined();
    expect(reopened?.workspaceId).toBeUndefined();
    expect(reopened?.parentIssueNumber).toBeUndefined();
    service.update(issue.number, { labels: ["ready"], assignees: ["reviewer"] });
    const detail = service.getDetail(issue.number)!;
    expect(detail.links).toHaveLength(1);
    expect(detail.runs).toEqual([]);
    expect(detail.comments).toHaveLength(3);
    expect(detail.comments[0]).toMatchObject({ body: "Issue created", authorType: "system", kind: "event" });
    expect(detail.comments[1]).toMatchObject({
      body: expect.stringMatching(/State.*open.*closed.*Labels.*old.*ready.*Assignees.*previous.*reviewer/),
      authorType: "system",
      kind: "event",
      meta: { actor: "reviewer" },
    });
    expect(detail.comments[2].body).toMatch(/closed to open/);
    expect(service.getDetail(999)).toBeNull();
  });

  it("exports usable Markdown with YAML metadata, links and the timeline", async () => {
    const service = new IssueService(await sqlite());
    const issue = service.create({
      title: "Café: notes / paths", body: "A **description**.", labels: ["one"],
      links: [{ kind: "url", externalId: "guide", url: "https://example.test/guide", title: "The guide" }],
    });
    service.addComment({ issueNumber: issue.number, authorName: "Reviewer", body: "Looks good." });
    const paths = await service.exportMarkdownDir(join(await temporaryDirectory(), "export"));
    expect(paths.map((path) => basename(path))).toEqual(["0001-cafe-notes-paths.md"]);
    const content = await readFile(paths[0], "utf8");
    const [, header] = content.split("---\n");
    expect(parse(header)).toMatchObject({ number: 1, title: issue.title, state: "open", labels: ["one"] });
    expect(content).toContain("A **description**.");
    expect(content).toContain("## External Links");
    expect(content).toContain("[The guide](<https://example.test/guide>)");
    expect(content).toContain("## Comments");
    expect(content.indexOf("Issue created")).toBeLessThan(content.indexOf("Looks good."));
    const destination = new IssueService(await sqlite());
    expect(destination.importBundle(service.exportBundle())).toEqual({ imported: 1, skipped: 0 });
    expect(destination.getDetail(issue.number)?.comments).toHaveLength(2);
  });
});

describe("compileIssueContext", () => {
  it("formats issue metadata, linked context, runs, persona and MCP guidance", async () => {
    const store = await sqlite();
    const service = new IssueService(store);
    const issue = service.create({
      title: "Investigate", body: "Reproduce the issue.", workspaceId: "demo", priority: "high",
      labels: ["a|b"], assignees: ["reviewer"], parentIssueNumber: 4, blockedBy: [5, 6],
      links: [{ kind: "url", externalId: "spec", url: "https://example.test/spec" }],
    });
    store.createRun({
      id: "run-1", issueNumber: issue.number, driver: "cli", target: "test", status: "needs_input",
      questionText: "Which fixture?", promptSummary: "Investigate", artifacts: [], meta: {},
    });
    const context = compileIssueContext(service.getDetail(issue.number)!, {
      mcpEndpoint: "http://127.0.0.1:8799/mcp",
      persona: "Use precise language.",
      extraInstruction: "Keep the report short.",
    });
    for (const fragment of [
      "# Issue #1: Investigate", "| Priority | high |", "| Workspace | demo |", "| Labels | a\\|b |",
      "| Assignees | reviewer |", "| Parent | #4 |", "| Blocked by | #5, #6 |",
      "## Description", "Reproduce the issue.", "## Linked Context", "https://example.test/spec",
      "run-1", "needs_input", "Which fixture?", "## Conversation Timeline", "Issue created",
      "## Reporting Back to Baton", "http://127.0.0.1:8799/mcp", "issue_comment", "issue_link",
      "run_report_progress", "run_request_input", "run_complete", "Use precise language.", "Keep the report short.",
    ]) expect(context).toContain(fragment);
  });

  it("keeps the first and most recent comments in chronological order", async () => {
    const store = await sqlite();
    const issue = store.createIssue({ title: "Discussion" });
    for (const body of ["First remark", "Old middle", "New middle", "Last remark"]) {
      store.addComment({ issueNumber: issue.number, body });
    }
    const detail = new IssueService(store).getDetail(issue.number)!;
    const context = compileIssueContext(detail, { maxComments: 3 });
    expect(context).toContain("1 comment omitted");
    expect(context).not.toContain("Old middle");
    expect(context.indexOf("First remark")).toBeLessThan(context.indexOf("New middle"));
    expect(context.indexOf("New middle")).toBeLessThan(context.indexOf("Last remark"));
    expect(context).not.toContain("Reporting Back");
  });

  it("enforces a character limit while retaining useful portions of long comments", async () => {
    const store = await sqlite();
    const issue = store.createIssue({ title: "Discussion", body: "Long description ".repeat(150) });
    store.addComment({ issueNumber: issue.number, body: `First remark ${"original ".repeat(150)}` });
    store.addComment({ issueNumber: issue.number, body: "Old middle" });
    store.addComment({ issueNumber: issue.number, body: `Latest remark ${"current ".repeat(150)}` });
    const detail = new IssueService(store).getDetail(issue.number)!;
    const context = compileIssueContext(detail, { maxChars: 780 });
    expect(context.length).toBeLessThanOrEqual(780);
    expect(context).toContain("First remark");
    expect(context).toContain("Latest remark");
    expect(context).not.toContain("Old middle");
    expect(context).toContain("…");
    expect(compileIssueContext(detail, { maxChars: 15 }).length).toBeLessThanOrEqual(15);
    expect(compileIssueContext(detail, { maxComments: 0 })).toContain("3 comments omitted");
  });
});

class FakePostgres {
  readonly tables = new Map<string, Map<string, Record<string, unknown>>>();
  readonly statements: string[] = [];
  readonly written: { table: string; data: Record<string, unknown> }[] = [];
  failNextWrite?: Error;
  healthError?: Error;
  activeWrites = 0;
  maxConcurrentWrites = 0;
  closedPools = 0;
  releasedClients = 0;

  pool() {
    const query = (sql: string, values: unknown[] = []) => this.query(sql, values);
    return {
      query,
      connect: async () => ({ query, release: () => this.releasedClients++ }),
      end: async () => { this.closedPools++; },
    };
  }

  private async query(sql: string, values: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount?: number }> {
    this.statements.push(sql);
    if (sql === "SELECT 1" && this.healthError) throw this.healthError;
    const create = sql.match(/^CREATE TABLE IF NOT EXISTS "([^"]+)"\.(\w+)/);
    if (create) {
      const table = `${create[1]}.${create[2]}`;
      if (!this.tables.has(table)) this.tables.set(table, new Map());
    }
    const select = sql.match(/^SELECT data FROM "([^"]+)"\.(\w+) ORDER BY ordinal$/);
    if (select) {
      const table = this.tables.get(`${select[1]}.${select[2]}`)!;
      return { rows: [...table.values()].map((data) => ({ data: structuredClone(data) })) };
    }
    const insert = sql.match(/^INSERT INTO "([^"]+)"\.(\w+) AS stored \(([^)]+)\)/);
    if (insert) {
      this.activeWrites++;
      this.maxConcurrentWrites = Math.max(this.maxConcurrentWrites, this.activeWrites);
      try {
        await Promise.resolve();
        if (this.failNextWrite) {
          const error = this.failNextWrite;
          this.failNextWrite = undefined;
          throw error;
        }
        const table = `${insert[1]}.${insert[2]}`;
        const data = JSON.parse(String(values[values.length - 1])) as Record<string, unknown>;
        const keys = sql.match(/ON CONFLICT \(([^)]+)\)/)![1].split(", ");
        const columns = insert[3].split(", ");
        const key = JSON.stringify(keys.map((name) => values[columns.indexOf(name)]));
        this.tables.get(table)!.set(key, data);
        this.written.push({ table: insert[2], data });
        return { rows: [], rowCount: 1 };
      } finally {
        this.activeWrites--;
      }
    }
    return { rows: [] };
  }
}

const pgConfig: StorageConfig = {
  ...BatonConfigSchema.parse({}).storage,
  driver: "postgres",
  postgresSchema: "baton_test",
};

async function postgres(database: FakePostgres, connectionString?: string): Promise<PostgresStore> {
  const store = new PostgresStore(pgConfig, { pool: database.pool(), connectionString });
  await store.init();
  stores.push(store);
  return store;
}

describe("PostgresStore", () => {
  it("creates quoted, idempotent migrations, validates the schema, and checks health", async () => {
    const database = new FakePostgres();
    const store = await postgres(database);
    expect(database.statements).toContain('CREATE SCHEMA IF NOT EXISTS "baton_test"');
    expect([...database.tables.keys()]).toEqual([
      "issues", "issue_comments", "issue_links", "agent_runs", "approvals", "seen_events",
      "watermarks", "sent_messages", "audit_log", "kv_state", "notifications",
    ].map((table) => `baton_test.${table}`));
    expect(database.statements).toContain("BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY");
    expect(database.statements).toContain("COMMIT");
    expect(database.releasedClients).toBe(1);
    expect(await store.health()).toEqual({
      healthy: true,
      details: { schema: "baton_test", sslMode: "prefer", pendingWrites: 0, lastReplicationError: null },
    });
    await store.close();
    await postgres(database);
    expect(database.tables.size).toBe(11);
    expect(database.statements.filter((sql) => sql.startsWith("CREATE SCHEMA IF NOT EXISTS"))).toHaveLength(2);
    expect(() => new PostgresStore({ ...pgConfig, postgresSchema: "bad;schema" }, { pool: database.pool() }))
      .toThrow(/schema identifier/);
  });

  it("replicates every mutation sequentially and hydrates durable data on restart", async () => {
    const database = new FakePostgres();
    const store = await postgres(database);
    const service = new IssueService(store);
    const issue = service.create({ title: "Persistent record", links: [{ kind: "url", externalId: "reference" }] });
    service.update(issue.number, { state: "in_progress", addLabels: ["durable"] });
    store.createRun({ id: "run", issueNumber: issue.number, driver: "cli", target: "test", status: "queued", promptSummary: "", artifacts: [], meta: {} });
    store.updateRun("run", { status: "completed" });
    store.createApproval({ ...approval, issueNumber: issue.number });
    store.transitionApprovalCas(approval.id, "pending", "approved");
    store.markEventSeen("event", "test", "source");
    store.setWatermark("inbox", "1");
    store.setWatermark("inbox", "2");
    store.recordSentMessage("test", "message", "source");
    store.addAudit({ id: "audit", category: "system", action: "start", actor: "system", ok: true, summary: "Started", meta: {} });
    store.setKv("test", "value");
    store.addNotification({ id: "note", severity: "info", kind: "custom", title: "Notice", body: "Content", createdAt: oldDate });
    await store.flush();
    expect(database.maxConcurrentWrites).toBe(1);
    expect(database.written.map(({ table }) => table)).toEqual([
      "issues", "issue_links", "issue_comments", "issues", "issue_comments",
      "agent_runs", "agent_runs", "approvals", "approvals", "seen_events", "watermarks",
      "watermarks", "sent_messages", "audit_log", "kv_state", "notifications",
    ]);
    expect(database.written.filter(({ table }) => table === "watermarks").map(({ data }) => data.value)).toEqual(["1", "2"]);
    expect((await store.health()).details.pendingWrites).toBe(0);
    await store.close();
    expect(database.closedPools).toBe(1);

    const durable = await postgres(database);
    expect(new IssueService(durable).getDetail(issue.number)).toMatchObject({
      issue: { id: issue.id, state: "in_progress", labels: ["durable"] },
      comments: [{ body: "Issue created" }, { body: expect.stringContaining("State changed") }],
      links: [{ externalId: "reference" }],
      runs: [{ id: "run", status: "completed" }],
    });
    expect(durable.listIssues({ search: "persistent" })[0]?.id).toBe(issue.id);
    expect(durable.getApproval(approval.id)?.status).toBe("approved");
    expect(durable.hasSeenEvent("event")).toBe(true);
    expect(durable.getWatermark("inbox")).toBe("2");
    expect(durable.isOwnSentMessage("test", "message")).toBe(true);
    expect(durable.listAudit()[0]?.id).toBe("audit");
    expect(durable.getKv("test")).toBe("value");
    expect(durable.listNotifications()[0]?.id).toBe("note");
    expect(database.written).toHaveLength(16);
    expect(durable.createIssue({ title: "Next durable record" }).number).toBe(issue.number + 1);
    await durable.close();
    expect(database.written).toHaveLength(17);
    expect(database.closedPools).toBe(2);
  });

  it("redacts credentials, retains failed writes, and retries them in order", async () => {
    const database = new FakePostgres();
    const connection = "postgres://demo:fixture%2Dpassword@db.example.test/baton";
    const store = await postgres(database, connection);
    database.failNextWrite = new Error(`Write failed for ${connection}, credential fixture-password`);
    store.setKv("mode", "first");
    store.setKv("mode", "second");
    await expect(store.flush()).rejects.toThrow(/connection URL redacted/);
    const unhealthy = await store.health();
    expect(unhealthy).toMatchObject({ healthy: false, details: { pendingWrites: 2 } });
    expect(JSON.stringify(unhealthy)).not.toMatch(/fixture(?:-|%2D)password/);
    expect(database.written).toEqual([]);
    await store.flush();
    expect(database.written.map(({ data }) => data.value)).toEqual(["first", "second"]);
    expect((await store.health()).details.lastReplicationError).toBeNull();
    database.healthError = new Error(`Connection unavailable: ${connection}`);
    const disconnected = await store.health();
    expect(disconnected.healthy).toBe(false);
    expect(JSON.stringify(disconnected)).not.toMatch(/fixture(?:-|%2D)password/);
  });

  it("automatically schedules retry after transient replication failure without manual flush", async () => {
    const database = new FakePostgres();
    const store = await postgres(database);
    database.failNextWrite = new Error("transient network glitch");
    store.setKv("auto-retry", "recovered");
    // Wait for initial failure + automatic 1s backoff timer retry
    await new Promise((resolve) => setTimeout(resolve, 1250));
    expect(database.written.some(({ table, data }) => table === "kv_state" && data.value === "recovered")).toBe(true);
    expect((await store.health()).details).toMatchObject({ pendingWrites: 0, lastReplicationError: null });
  });
});
