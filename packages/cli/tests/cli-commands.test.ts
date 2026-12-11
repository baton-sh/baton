import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { BatonController, IssueRecord } from "@baton-sh/core";
import { buildProgram } from "../src/program.js";
import type { CliContext } from "../src/cli-context.js";
import { DaemonHttpClient } from "../src/daemon-client.js";

function makeMockController(): BatonController {
  const sampleIssue: IssueRecord = {
    id: "iss_1",
    number: 1,
    title: "Add ACP streaming support",
    body: "Implement session/update parsing",
    state: "open",
    priority: "high",
    labels: ["feature"],
    assignees: [],
    workspaceId: "backend-api",
    blockedBy: [],
    createdBy: "cli",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };

  return {
    getState: vi.fn(() => ({
      running: false,
      paused: false,
      policyMode: "draft_confirm" as const,
      activeRuns: 0,
      pendingApprovals: 0,
      openIssues: 1,
      storageDriver: "sqlite" as const,
    })),
    getSnapshot: vi.fn(),
    doctor: vi.fn(async () => ({
      ok: true,
      timestamp: "2026-01-01T00:00:00Z",
      storage: { driver: "sqlite" as const, healthy: true, details: {} },
      drivers: [],
      channels: [],
      triage: { configuredProvider: "auto", resolvedProvider: "rules", hasApiKey: false },
      warnings: [],
    })),
    createIssue: vi.fn(async () => sampleIssue),
    getIssue: vi.fn(async () => ({ issue: sampleIssue, comments: [], links: [], runs: [] })),
    listIssues: vi.fn(async () => [sampleIssue]),
    updateIssue: vi.fn(async () => ({ ...sampleIssue, state: "closed" as const })),
    addComment: vi.fn(async (input) => ({
      id: "cm_1",
      issueNumber: input.issueNumber,
      authorType: "human" as const,
      authorId: "cli",
      authorName: "owner",
      kind: "comment" as const,
      body: input.body,
      meta: {},
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    })),
    addLink: vi.fn(async (input) => ({
      id: "lnk_1",
      issueNumber: input.issueNumber,
      kind: input.kind,
      externalId: input.externalId,
      url: input.url,
      title: input.title,
      meta: {},
      createdAt: "2026-01-01T00:00:00Z",
    })),
    exportIssues: vi.fn(async () => ({
      version: 1 as const,
      exportedAt: "2026-01-01T00:00:00Z",
      issues: [{ issue: sampleIssue, comments: [], links: [] }],
    })),
    importIssues: vi.fn(async () => ({ imported: 1, skipped: 0 })),
    listWorkspaces: vi.fn(async () => []),
    dispatchIssue: vi.fn(async (issueNumber, opts) => ({
      id: "run_1",
      issueNumber,
      driver: opts?.driver ?? "t3",
      target: opts?.target ?? "backend-api",
      status: "running" as const,
      promptSummary: "Add ACP streaming support",
      artifacts: [],
      startedAt: "2026-01-01T00:00:00Z",
      lastHeartbeatAt: "2026-01-01T00:00:00Z",
      meta: {},
    })),
    listRuns: vi.fn(async () => []),
    getRun: vi.fn(async () => null),
    answerRun: vi.fn(async (runId) => ({
      id: runId,
      driver: "acp" as const,
      target: "codex",
      status: "running" as const,
      promptSummary: "test",
      artifacts: [],
      startedAt: "2026-01-01T00:00:00Z",
      lastHeartbeatAt: "2026-01-01T00:00:00Z",
      meta: {},
    })),
    cancelRun: vi.fn(async () => true),
    reportRunProgress: vi.fn(),
    reportRunNeedsInput: vi.fn(),
    reportRunComplete: vi.fn(),
    ingestHookEvent: vi.fn(),
    notify: vi.fn(async (ev) => ({ ...ev, id: "n_1", createdAt: "2026-01-01T00:00:00Z" })),
    ingestChannelEvent: vi.fn(),
    scanChannel: vi.fn(async (channel) => ({
      channel,
      scannedDomains: ["im"],
      eventsFound: 0,
      events: [],
      warnings: [],
    })),
    proposeAction: vi.fn(),
    listApprovals: vi.fn(async () => []),
    approveAction: vi.fn(async () => null),
    rejectAction: vi.fn(async () => null),
    setPaused: vi.fn(async (paused) => ({
      running: false,
      paused,
      policyMode: "draft_confirm" as const,
      activeRuns: 0,
      pendingApprovals: 0,
      openIssues: 1,
      storageDriver: "sqlite" as const,
    })),
    setPolicyMode: vi.fn(async (policyMode) => ({
      running: false,
      paused: false,
      policyMode,
      activeRuns: 0,
      pendingApprovals: 0,
      openIssues: 1,
      storageDriver: "sqlite" as const,
    })),
    listAudit: vi.fn(async () => []),
    subscribe: vi.fn(() => () => {}),
  };
}

function makeTestContext(ctrl: BatonController, json = true): CliContext {
  // Unreachable port so daemon client triggers clean offline fallback
  const client = new DaemonHttpClient({ baseUrl: "http://127.0.0.1:59991" });
  return {
    configDir: "/tmp/baton-test-cfg",
    dataDir: "/tmp/baton-test-data",
    templateDir: "/tmp/baton-test-tpl",
    packageRoot: "/tmp/baton-test-root",
    cliEntrypoint: "/tmp/baton-test-root/packages/cli/dist/bin.js",
    json,
    getDaemonClient: () => client,
    withController: async (fn) => fn(ctrl),
    startDaemon: vi.fn(async () => {}),
    serveMcp: vi.fn(async () => {}),
    installHook: vi.fn((target) => ({
      target,
      configPath: "/tmp/settings.json",
      changed: true,
      dryRun: true,
      snippet: "{}",
      preview: "preview",
    })),
    normalizeHook: vi.fn(() => ({
      source: "claude" as const,
      sessionId: "sess_1",
      eventType: "completed" as const,
      message: "done",
      timestamp: "2026-01-01T00:00:00Z",
    })),
    exportIssueMarkdownDir: vi.fn(async () => []),
  };
}

describe("baton CLI command routing", () => {
  it("routes issue create, dispatch --to acp:codex, runs answer, hook install, and channel scan", async () => {
    const ctrl = makeMockController();
    const ctx = makeTestContext(ctrl, true);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      const p1 = buildProgram(() => ctx);
      await p1.parseAsync(["node", "baton", "--json", "issue", "create", "Fix bug", "-p", "high", "-l", "bug"]);
      expect(ctrl.createIssue).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Fix bug", priority: "high", labels: ["bug"] }),
      );

      const p2 = buildProgram(() => ctx);
      await p2.parseAsync(["node", "baton", "--json", "dispatch", "#1", "--to", "acp:codex", "--prompt", "Be thorough"]);
      expect(ctrl.dispatchIssue).toHaveBeenCalledWith(
        1,
        expect.objectContaining({ driver: "acp", target: "codex", prompt: "Be thorough" }),
      );

      const p3 = buildProgram(() => ctx);
      await p3.parseAsync(["node", "baton", "--json", "runs", "answer", "run_1", "yes", "proceed"]);
      expect(ctrl.answerRun).toHaveBeenCalledWith("run_1", "yes proceed", "cli");

      const p4 = buildProgram(() => ctx);
      await p4.parseAsync(["node", "baton", "--json", "hook", "install", "claude", "--dry-run"]);
      expect(ctx.installHook).toHaveBeenCalledWith("claude", expect.objectContaining({ dryRun: true }));

      const p5 = buildProgram(() => ctx);
      await p5.parseAsync(["node", "baton", "--json", "channel", "scan", "lark"]);
      expect(ctrl.scanChannel).toHaveBeenCalledWith(
        "lark",
        expect.objectContaining({ dryRun: true, dispatch: false }),
      );
    } finally {
      logSpy.mockRestore();
    }
  });

  it("sets exitCode 10 on pending high-risk confirmation and parses JSONL containing the word issues", async () => {
    const ctrl = makeMockController();
    (ctrl.approveAction as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      id: "apr_confirm",
      channel: "lark",
      actionType: "task.delete",
      targetRef: "t_1",
      targetSummary: "Task #1",
      payload: {},
      previewText: "Delete task",
      requiresConfirm: true,
      highRisk: true,
      status: "pending",
      expiresAt: "2099-01-01T00:00:00Z",
      createdAt: "2026-01-01T00:00:00Z",
      errorMessage: "CLI requested explicit confirmation (exit 10).",
    });
    const ctx = makeTestContext(ctrl, true);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const prevExitCode = process.exitCode;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-import-test-"));
    const jsonlFile = path.join(tmpDir, "export.jsonl");
    fs.writeFileSync(
      jsonlFile,
      [
        JSON.stringify({ version: 1, exportedAt: "2026-01-01T00:00:00Z" }),
        JSON.stringify({
          issue: {
            id: "iss_99",
            number: 1,
            title: 'Discuss "issues" tracking format',
            body: 'Contains "issues": [] text',
            state: "open",
            priority: "medium",
            labels: [],
            assignees: [],
            blockedBy: [],
            createdBy: "cli",
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
          },
          comments: [],
          links: [],
        }),
      ].join("\n") + "\n",
    );

    try {
      process.exitCode = undefined;
      const p1 = buildProgram(() => ctx);
      await p1.parseAsync(["node", "baton", "--json", "approvals", "approve", "apr_confirm"]);
      expect(process.exitCode).toBe(10);

      process.exitCode = undefined;
      const p2 = buildProgram(() => ctx);
      await p2.parseAsync(["node", "baton", "--json", "issue", "import", jsonlFile]);
      expect(ctrl.importIssues).toHaveBeenCalledWith(
        expect.objectContaining({
          version: 1,
          issues: [expect.objectContaining({ issue: expect.objectContaining({ title: 'Discuss "issues" tracking format' }) })],
        }),
      );

      const p3 = buildProgram(() => ctx);
      await expect(p3.parseAsync(["node", "baton", "issue", "view", "1abc"])).rejects.toThrow(/Invalid issue number/i);
    } finally {
      process.exitCode = prevExitCode;
      logSpy.mockRestore();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
