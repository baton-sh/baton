import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { IssueTriageEngine } from "../issues/triage.js";
import { NotificationHub } from "../notify/hub.js";
import { PolicyBroker } from "../policy/broker.js";
import { TaskRouter } from "../router/router.js";
import type {
  AgentArtifact, AgentDriver, AgentRunRecord, DispatchHandle, DriverKind, NormalizedHookEvent, RunEvent, RunStatus,
} from "../types/agents.js";
import type {
  ApprovalRecord, ApprovalStatus, ChannelAction, ChannelEnvelope, ChannelPlugin, ChannelScanOptions, PolicyMode,
} from "../types/channels.js";
import type { BatonConfig, NotificationEvent, RoutineConfig } from "../types/config.js";
import type {
  AuditRecord, BatonController, BatonSseEvent, BatonSnapshot, DaemonState, DispatchIssueOptions, DoctorReport, IssueDetail,
} from "../types/controller.js";
import type {
  AddCommentInput, AddLinkInput, CreateIssueInput, ExternalLinkKind, IssueExportBundle, IssueRecord, ListIssuesFilter, UpdateIssueInput,
} from "../types/issues.js";
import type { BatonStore } from "../types/store.js";
import { makeEventId, newId } from "../utils/idempotency.js";
import { createLogger, type Logger } from "../utils/logger.js";
import { redactSecrets } from "../utils/redaction.js";
import { extractIssueNumbers, parseSlashCommands, type ParsedSlashCommand } from "../utils/slash-commands.js";
import { nowIso } from "../utils/time.js";
import { DriverRegistry } from "./driver-registry.js";
import { RoutineScheduler } from "./routines.js";

interface ContextOptions {
  mcpEndpoint?: string;
  extraInstruction?: string;
  persona?: string;
}

interface DaemonOptions {
  config: BatonConfig;
  store: BatonStore;
  drivers: DriverRegistry | Iterable<AgentDriver>;
  channels: Iterable<ChannelPlugin>;
  triage?: IssueTriageEngine;
  router?: TaskRouter;
  policy?: PolicyBroker;
  notifier?: NotificationHub;
  compileContext?: (detail: IssueDetail, options?: ContextOptions) => string;
  logger?: Logger;
}

interface ApplyRunOptions {
  artifacts?: AgentArtifact[];
  actor?: string;
  eventType?: RunEvent["type"];
  externalRunId?: string;
  message?: string;
  questionText?: string;
  resultSummary?: string;
  errorMessage?: string;
  meta?: Record<string, unknown>;
  timestamp: string;
}

type ChannelResult = { issueNumber?: number; runId?: string };
type ApprovalContext = { actor?: string; issueNumber?: number; runId?: string };
type ApproveOptions = { actor?: string; editedText?: string; confirmHighRisk?: boolean };

const activeStatuses = new Set<RunStatus>(["queued", "running", "needs_input"]);
const runStatuses = new Set<string>([...activeStatuses, "completed", "failed", "cancelled", "active", "all"]);
const policyModes = new Set<PolicyMode>(["observe_only", "draft_confirm", "semi_auto", "auto_safe"]);
const sessionLink: Record<DriverKind, ExternalLinkKind> = {
  t3: "t3_thread",
  acp: "acp_session",
  a2a: "a2a_task",
  cli: "cli_run",
  hook: "hook_session",
};
const agentStates: Partial<Record<RunEvent["type"], RunStatus>> = {
  started: "running",
  needs_input: "needs_input",
  completed: "completed",
  failed: "failed",
  cancelled: "cancelled",
};
const statusEvents: Partial<Record<RunStatus, RunEvent["type"]>> = {
  running: "started",
  needs_input: "needs_input",
  completed: "completed",
  failed: "failed",
  cancelled: "cancelled",
};

function fallbackContext(detail: IssueDetail, options: ContextOptions): string {
  const { issue, comments, links } = detail;
  return [
    "# Issue #" + issue.number + " · " + issue.title,
    "State: " + issue.state + "  \nPriority: " + issue.priority +
      (issue.labels.length ? "  \nLabels: " + issue.labels.join(", ") : "") +
      (issue.workspaceId ? "  \nWorkspace: " + issue.workspaceId : ""),
    issue.body,
    comments.length ? "## Comments\n\n" + comments.map((comment) =>
      "### " + comment.authorName + " · " + comment.createdAt + "\n\n" + comment.body).join("\n\n") : "",
    links.length ? "## Links\n\n" + links.map((link) =>
      "- " + (link.title ?? link.kind) + ": " + (link.url ?? link.externalId)).join("\n") : "",
    options.persona ? "## Persona\n\n" + options.persona : "",
    options.extraInstruction ? "## Dispatch instructions\n\n" + options.extraInstruction : "",
    options.mcpEndpoint ? "## Baton MCP\n\n" + options.mcpEndpoint : "",
  ].filter(Boolean).join("\n\n");
}

function withIssueNumber(run: AgentRunRecord): AgentRunRecord {
  const linked = run.meta.linkedIssueNumber;
  return run.issueNumber === undefined && typeof linked === "number" ? { ...run, issueNumber: linked } : run;
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error ? redactSecrets(error.message) : fallback;
}

function isSpecificThreadKey(threadKey?: string): threadKey is string {
  if (!threadKey) return false;
  // Bare chat-level keys ("im:chat:<chatId>") represent a whole conversation container, not a single thread.
  return !/^im:chat:[^:]+$/.test(threadKey);
}

function artifactExternalId(uri: string): string {
  if (/^data:/i.test(uri) || Buffer.byteLength(uri, "utf8") > 1024) {
    return "artifact:sha256:" + createHash("sha256").update(uri, "utf8").digest("hex").slice(0, 32);
  }
  return uri;
}

export class BatonDaemon implements BatonController {
  private readonly config: BatonConfig;
  private readonly store: BatonStore;
  private readonly drivers: DriverRegistry;
  private readonly channels: Map<string, ChannelPlugin>;
  private readonly triage: IssueTriageEngine;
  private readonly router: TaskRouter;
  private readonly policy: PolicyBroker;
  private readonly notifier: NotificationHub;
  private readonly logger: Logger;
  private readonly routines: RoutineScheduler;
  private readonly listeners = new Set<(event: BatonSseEvent) => void>();
  private readonly answering = new Set<string>();
  private readonly cancelling = new Set<string>();
  private readonly inFlight = new Set<Promise<unknown>>();
  private readonly needsInputSeq = new Map<string, number>();
  private workspaces?: ReturnType<DriverRegistry["discoverAllWorkspaces"]>;
  private persona?: Promise<string | undefined>;
  private supervisor?: ReturnType<typeof setInterval>;
  private sweep?: Promise<void>;
  private starting?: Promise<void>;
  private stopping?: Promise<void>;
  private running = false;
  private paused = false;
  private policyMode: PolicyMode;
  private startedAt?: string;
  private stoppedState?: DaemonState;

  constructor(private readonly options: DaemonOptions) {
    this.config = options.config;
    this.store = options.store;
    this.drivers = options.drivers instanceof DriverRegistry ? options.drivers : new DriverRegistry(options.drivers);
    this.channels = new Map(Array.from(options.channels, (channel) => [channel.kind, channel]));
    this.logger = options.logger ?? createLogger("daemon", this.config.logLevel);
    this.triage = options.triage ?? new IssueTriageEngine(this.config.triage, { logger: this.logger });
    this.router = options.router ?? new TaskRouter();
    this.policy = options.policy ?? new PolicyBroker(this.config.policy, this.store, this.channels.values());
    this.policyMode = this.config.policy.mode;
    this.notifier = options.notifier ?? new NotificationHub(this.config.notify, this.store, this.channels.values(), {
      logger: this.logger,
    });
    this.notifier.subscribe((event) => this.emit("notification", event));
    this.routines = new RoutineScheduler(this.config.routines, (routine) => this.runRoutine(routine), this.logger);
  }

  async start(): Promise<void> {
    if (this.stopping) await this.stopping;
    if (this.starting) return this.starting;
    if (this.running) return;
    this.starting = this.startServices();
    try {
      await this.starting;
    } finally {
      this.starting = undefined;
    }
  }

  private async startServices(): Promise<void> {
    await this.store.init();
    this.stoppedState = undefined;
    this.refreshControlState();
    await this.listWorkspaces();

    this.startedAt = nowIso();
    this.running = true;
    await Promise.all(Array.from(this.channels.values(), async (channel) => {
      try {
        await channel.start(async (event) => { await this.ingestChannelEvent(event); });
      } catch {
        this.logger.warn("Channel startup failed.", { channel: channel.kind });
      }
    }));
    this.routines.start();
    const interval = Math.max(1, this.config.drivers.t3.pollIntervalSeconds) * 1000;
    this.supervisor = setInterval(() => {
      if (this.sweep) return;
      this.sweep = this.supervise().catch(() => {
        this.logger.warn("Run supervision failed.");
      }).finally(() => { this.sweep = undefined; });
    }, interval);
    this.supervisor.unref();
    this.emit("daemon.state", this.getState());
  }

  async stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopping = this.stopServices();
    try {
      await this.stopping;
    } finally {
      this.stopping = undefined;
    }
  }

  private async stopServices(): Promise<void> {
    if (this.starting) await this.starting.catch(() => {});
    if (!this.running) return;
    this.running = false;
    clearInterval(this.supervisor);
    this.supervisor = undefined;
    this.emit("daemon.state", this.getState());
    await Promise.allSettled([
      this.sweep,
      this.routines.stop(),
      ...Array.from(this.channels.values(), async (channel) => channel.stop()),
    ]);
    await this.drivers.closeAll();
    if (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
    this.stoppedState = this.getState();
    await this.store.close();
    this.workspaces = undefined;
  }

  private track<T>(work: Promise<T>): Promise<T> {
    this.inFlight.add(work);
    const cleanup = () => {
      this.inFlight.delete(work);
    };
    void work.then(cleanup, cleanup);
    return work;
  }

  getState(): DaemonState {
    if (this.stoppedState) return { ...this.stoppedState };
    this.refreshControlState();
    return {
      running: this.running,
      paused: this.paused,
      policyMode: this.policyMode,
      startedAt: this.startedAt,
      activeRuns: this.store.listRuns({ status: "active" }).length,
      pendingApprovals: this.store.listApprovals("pending").length,
      openIssues: this.store.listIssues({ state: "all" }).filter((issue) => issue.state !== "closed").length,
      storageDriver: this.store.driver,
    };
  }

  private refreshControlState(): void {
    this.paused = this.store.getKv("paused") === "true";
    const mode = this.store.getKv("policyMode") as PolicyMode | null;
    this.policyMode = mode && policyModes.has(mode) ? mode : this.config.policy.mode;
    this.policy.setPaused(this.paused);
    this.policy.setMode(this.policyMode);
  }

  async getSnapshot(): Promise<BatonSnapshot> {
    const workspaces = await this.listWorkspaces();
    return {
      state: this.getState(),
      issues: this.store.listIssues({ state: "all" }),
      runs: await this.listRuns(),
      approvals: await this.listApprovals("all"),
      workspaces,
      routines: this.routines.list(),
      recentAudit: this.store.listAudit(50),
      recentNotifications: this.store.listNotifications(50),
    };
  }

  async doctor(): Promise<DoctorReport> {
    const [health, drivers, channels] = await Promise.all([
      this.store.health().catch(() => ({ healthy: false, details: {} })),
      this.drivers.doctorAll(),
      Promise.all(Array.from(this.channels.values(), async (channel) => {
        try {
          return await channel.doctor();
        } catch {
          return {
            channel: channel.kind, enabled: true, healthy: false,
            warnings: ["Channel health check failed."], remediation: [],
          };
        }
      })),
    ]);
    return {
      ok: health.healthy &&
        drivers.some((entry) => entry.available) &&
        drivers.every((entry) => entry.available || (entry.targets?.length ?? 0) === 0) &&
        channels.every((entry) => !entry.enabled || entry.healthy),
      timestamp: nowIso(),
      storage: { driver: this.store.driver, ...health },
      drivers,
      channels,
      triage: this.triage.getDiagnostics(),
      warnings: [
        ...(!health.healthy ? ["Storage health check failed."] : []),
        ...drivers.flatMap((entry) => entry.warnings),
        ...channels.flatMap((entry) => entry.warnings),
      ],
    };
  }

  async createIssue(input: CreateIssueInput): Promise<IssueRecord> {
    return this.recordIssue(input);
  }

  private recordIssue(input: CreateIssueInput): IssueRecord {
    const title = input.title.trim();
    if (!title) throw new Error("Issue title must be non-empty.");
    const { links, ...fields } = input;
    const issue = this.store.createIssue({ ...fields, title });
    for (const link of links ?? []) {
      const added = this.store.addLink({ ...link, issueNumber: issue.number });
      this.emit("issue.linked", added);
    }
    this.audit("issue", "create", input.createdBy ?? "human", "Created issue #" + issue.number, { issueNumber: issue.number });
    this.emit("issue.created", issue);
    return issue;
  }

  async getIssue(issueNumber: number): Promise<IssueDetail | null> {
    const issue = this.store.getIssue(issueNumber);
    if (!issue) return null;
    return {
      issue,
      comments: this.store.listComments(issueNumber),
      links: this.store.listLinks(issueNumber),
      runs: this.findRuns({ issueNumber }),
    };
  }

  async listIssues(filter?: ListIssuesFilter): Promise<IssueRecord[]> {
    return this.store.listIssues(filter);
  }

  async updateIssue(issueNumber: number, input: UpdateIssueInput): Promise<IssueRecord | null> {
    const issue = this.store.updateIssue(issueNumber, input);
    if (issue) {
      this.audit("issue", "update", input.actor ?? "human", "Updated issue #" + issueNumber, { issueNumber });
      this.emit("issue.updated", issue);
    }
    return issue;
  }

  async addComment(input: AddCommentInput) {
    const comment = this.recordComment(input);
    if ((input.authorType ?? comment.authorType) === "human") {
      await this.executeCommands(parseSlashCommands(input.body), input.issueNumber, input.authorId ?? comment.authorId);
    }
    return comment;
  }

  private recordComment(input: AddCommentInput) {
    const comment = this.store.addComment(input);
    this.emit("issue.comment", comment);
    return comment;
  }

  async addLink(input: AddLinkInput) {
    const existing = this.store.listLinks(input.issueNumber).find((link) =>
      link.kind === input.kind && link.externalId === input.externalId);
    if (existing) return existing;
    const link = this.store.addLink(input);
    this.emit("issue.linked", link);
    return link;
  }

  async exportIssues(): Promise<IssueExportBundle> {
    return this.store.exportIssues();
  }

  async importIssues(bundle: IssueExportBundle): Promise<{ imported: number; skipped: number }> {
    const result = this.store.importIssues(bundle);
    this.audit("issue", "import", "human", "Imported issues", result);
    if (result.imported) this.emit("snapshot", await this.getSnapshot());
    return result;
  }

  async listWorkspaces() {
    return this.workspaces ??= this.drivers.discoverAllWorkspaces(this.config.workspaces);
  }

  async dispatchIssue(issueNumber: number, options: DispatchIssueOptions = {}): Promise<AgentRunRecord> {
    return this.track(this.dispatchIssueInner(issueNumber, options));
  }

  private async dispatchIssueInner(issueNumber: number, options: DispatchIssueOptions = {}): Promise<AgentRunRecord> {
    this.requireUnpaused();
    const [detail, workspaces, persona] = await Promise.all([
      this.getIssue(issueNumber), this.listWorkspaces(), this.getPersona(),
    ]);
    if (!detail) throw new Error("Issue #" + issueNumber + " was not found.");
    const active = detail.runs.find((run) => activeStatuses.has(run.status));
    const driverMention = options.driver ? "@" + options.driver + (options.target ? ":" + options.target : "") : undefined;
    const route = this.router.route({
      text: [driverMention, options.prompt, detail.issue.title, detail.issue.body].filter(Boolean).join("\n"),
      directiveText: [driverMention, options.prompt].filter(Boolean).join("\n"),
      issue: options.workspaceId ? { ...detail.issue, workspaceId: options.workspaceId } : detail.issue,
      links: detail.links,
      workspaces,
      defaultDriver: this.config.drivers.defaultDriver,
      activeRun: active,
    });
    const workspaceId = options.workspaceId ?? route.workspaceId;
    const workspace = workspaces.find((entry) => entry.id === workspaceId && entry.enabled);
    if (options.workspaceId && !workspace) throw new Error("Workspace is unavailable.");
    const driverKind = options.driver ?? (options.workspaceId ? workspace?.defaultDriver : undefined) ?? route.driver;
    const target = options.target ??
      (options.workspaceId ? workspace?.defaultTarget ?? workspace?.id : undefined) ??
      (driverKind === route.driver || route.tier === "fallback" ? route.target : undefined) ?? "default";
    const driver = this.drivers.get(driverKind);
    if (!driver) throw new Error("Driver " + driverKind + " is unavailable.");
    const actor = options.actor ?? "human";
    const mcpEndpoint = this.mcpEndpoint();
    const prompt = (this.options.compileContext ?? fallbackContext)(detail, {
      mcpEndpoint, persona, extraInstruction: options.prompt,
    });

    this.requireUnpaused();
    const activeRuns = this.store.listRuns({ status: "active" });
    if (activeRuns.length >= this.config.drivers.maxConcurrentRuns) {
      throw new Error("Maximum concurrent runs reached.");
    }
    if (
      workspaceId !== undefined &&
      activeRuns.filter((run) => run.workspaceId === workspaceId).length >= this.config.drivers.maxConcurrentPerWorkspace
    ) {
      throw new Error("Maximum concurrent runs reached for this workspace.");
    }
    const workflowName = options.workflowName ?? (driverKind === route.driver ? route.workflowName : undefined);
    const run = this.store.createRun({
      id: newId("run"),
      issueNumber,
      driver: driverKind,
      target,
      workspaceId,
      status: "queued",
      promptSummary: (options.prompt ?? detail.issue.title).slice(0, 200),
      artifacts: [],
      meta: workflowName ? { workflowName } : {},
    });

    this.emit("run.updated", run);
    await this.updateIssue(issueNumber, { state: "in_progress", actor });
    this.audit("dispatch", "dispatch", actor, "Dispatched issue #" + issueNumber, { issueNumber, runId: run.id, driver: driverKind });

    let reportedState = false;
    let reportedQuestion = false;
    let handle: DispatchHandle;
    try {
      this.requireUnpaused();
      handle = await driver.dispatch({
        runId: run.id, issueNumber, driver: driverKind, target, workspaceId,
        workspacePath: workspace?.path,
        prompt,
        externalThreadId: driverKind === route.driver && target === route.target && workspaceId === route.workspaceId && !options.workflowName
          ? route.externalThreadId : undefined,
        workflowName,
        environmentId: options.environmentId ?? workspace?.environmentId,
        mcpEndpoint,
      }, {
        onEvent: (event) => {
          reportedState ||= event.type !== "artifact";
          reportedQuestion ||= event.type === "needs_input";
          return this.handleRunEvent({ ...event, runId: run.id }).then(() => undefined).catch(() => {
            this.logger.warn("Run event processing failed.", { runId: run.id });
          });
        },
      });
    } catch (error) {
      return (await this.applyRun(run.id, {
        eventType: "failed", timestamp: nowIso(), errorMessage: errorText(error, "Dispatch failed."), actor,
      })) ?? run;
    }

    const current = this.store.getRun(run.id);
    const olderHandle = reportedState && current && current.status !== "queued" &&
      (handle.status === "queued" || handle.status === "running" || (handle.status === "needs_input" && reportedQuestion));
    return (await this.applyRun(run.id, {
      eventType: olderHandle ? undefined : statusEvents[handle.status],
      externalRunId: handle.externalRunId,
      questionText: handle.questionText,
      resultSummary: handle.summary,
      artifacts: handle.artifacts,
      meta: handle.meta,
      timestamp: nowIso(),
      actor,
    })) ?? run;
  }

  async listRuns(filter?: { issueNumber?: number; status?: string; limit?: number }): Promise<AgentRunRecord[]> {
    return this.findRuns(filter);
  }

  async getRun(runId: string): Promise<AgentRunRecord | null> {
    const run = this.store.getRun(runId);
    return run ? withIssueNumber(run) : null;
  }

  async answerRun(runId: string, answerText: string, actor = "human"): Promise<AgentRunRecord | null> {
    return this.track(this.answerRunInner(runId, answerText, actor));
  }

  private async answerRunInner(runId: string, answerText: string, actor = "human"): Promise<AgentRunRecord | null> {
    const run = this.store.getRun(runId);
    if (!run) return null;
    if (run.status !== "needs_input") throw new Error("Run is not waiting for input.");
    if (!answerText.trim()) throw new Error("An answer is required.");
    if (this.answering.has(runId)) throw new Error("An answer is already being sent.");
    const driver = this.drivers.get(run.driver);
    if (!driver?.answer) throw new Error("This driver does not accept answers through Baton.");

    this.answering.add(runId);
    const seqBefore = this.needsInputSeq.get(runId) ?? 0;
    try {
      const event = await driver.answer(withIssueNumber(run), answerText);
      const { issueNumber } = withIssueNumber(run);
      if (issueNumber !== undefined) {
        this.recordComment({ issueNumber, body: answerText, authorType: "human", authorId: actor, kind: "progress",
          meta: { runId, answer: true } });
      }
      const current = this.store.getRun(runId);
      const newQuestionArrived = (this.needsInputSeq.get(runId) ?? 0) !== seqBefore;
      if ((!event || event.type === "progress" || event.type === "artifact") &&
        current?.status === "needs_input" && !newQuestionArrived) {
        await this.applyRun(runId, { eventType: "started", timestamp: event?.timestamp ?? nowIso(), actor });
      }
      if (event) await this.handleRunEvent({ ...event, runId }, actor);
      this.audit("dispatch", "answer", actor, "Answered run", { runId, issueNumber });
      return this.getRun(runId);
    } finally {
      this.answering.delete(runId);
    }
  }

  async cancelRun(runId: string, actor = "human"): Promise<boolean> {
    const run = this.store.getRun(runId);
    if (!run || !activeStatuses.has(run.status) || this.cancelling.has(runId)) return false;
    const driver = this.drivers.get(run.driver);
    if (!driver?.cancel && run.driver !== "hook") return false;
    this.cancelling.add(runId);
    try {
      if (driver?.cancel && !await driver.cancel(withIssueNumber(run))) return false;
      const updated = await this.applyRun(runId, { eventType: "cancelled", timestamp: nowIso(), actor });
      return updated?.status === "cancelled";
    } finally {
      this.cancelling.delete(runId);
    }
  }

  async reportRunProgress(runId: string, message: string, actor = "agent") {
    return this.applyRun(runId, { eventType: "progress", message, timestamp: nowIso(), actor });
  }

  async reportRunNeedsInput(runId: string, question: string, actor = "agent") {
    return this.applyRun(runId, { eventType: "needs_input", questionText: question, timestamp: nowIso(), actor });
  }

  async reportRunComplete(
    runId: string,
    summary: string,
    options: { failed?: boolean; error?: string; artifacts?: AgentArtifact[]; actor?: string } = {},
  ) {
    return this.applyRun(runId, {
      eventType: options.failed ? "failed" : "completed",
      resultSummary: summary, errorMessage: options.error, artifacts: options.artifacts,
      timestamp: nowIso(), actor: options.actor,
    });
  }

  async ingestHookEvent(event: NormalizedHookEvent): Promise<{ run: AgentRunRecord; issueNumber?: number }> {
    if (!this.config.drivers.hooks.enabled) throw new Error("Hook ingestion is disabled.");
    const sessionKey = "hook-session:" + makeEventId(event.source, event.sessionId);
    const linkedRunId = this.store.getKv(sessionKey);
    let run = (event.runId ? this.store.getRun(event.runId) : null) ??
      this.store.findRunByExternalId("hook", event.sessionId) ??
      (linkedRunId ? this.store.getRun(linkedRunId) : null);
    let issueNumber = (run ? withIssueNumber(run).issueNumber : undefined) ?? event.issueNumber;
    if (issueNumber !== undefined && !this.store.getIssue(issueNumber)) {
      throw new Error("Issue #" + issueNumber + " was not found.");
    }
    if (issueNumber === undefined && this.config.drivers.hooks.autoCreateIssueOnOrphanHook) {
      const issue = this.recordIssue({
        title: (event.title?.trim() || "Agent session " + event.sessionId).slice(0, 100),
        body: event.message,
        labels: ["hook"],
        createdBy: event.source,
      });
      issueNumber = issue.number;
    }
    if (!run) {
      run = this.store.createRun({
        id: event.runId ?? newId("run"),
        issueNumber,
        driver: "hook",
        target: event.source,
        externalRunId: event.sessionId,
        status: "queued",
        promptSummary: (event.title ?? event.message).slice(0, 200),
        artifacts: [],
        startedAt: event.timestamp,
        lastHeartbeatAt: event.timestamp,
        meta: { source: event.source, cwd: event.cwd },
      });
    } else if (issueNumber !== undefined && withIssueNumber(run).issueNumber === undefined) {
      const patch = { issueNumber, meta: { ...run.meta, linkedIssueNumber: issueNumber } };
      run = this.store.updateRun(run.id, patch) ?? run;
    }
    this.store.setKv(sessionKey, run.id);
    if (issueNumber !== undefined) {
      await this.addLink({
        issueNumber, kind: "hook_session", externalId: event.sessionId, title: event.source,
        meta: { source: event.source, runId: run.id },
      });
    }
    const updated = await this.applyRun(run.id, {
      eventType: event.eventType,
      timestamp: event.timestamp,
      message: event.message,
      questionText: event.eventType === "needs_input" ? event.message : undefined,
      resultSummary: event.eventType === "completed" ? event.message : undefined,
      errorMessage: event.eventType === "failed" ? event.message : undefined,
      artifacts: event.artifacts,
      actor: event.source,
    });
    this.audit("hook", event.eventType, event.source, "Received agent hook", { issueNumber, runId: run.id });
    return { run: updated ?? withIssueNumber(run), issueNumber };
  }

  async notify(event: Omit<NotificationEvent, "id" | "createdAt">): Promise<NotificationEvent> {
    return this.notifier.notify(event);
  }

  async ingestChannelEvent(event: ChannelEnvelope): Promise<ChannelResult> {
    return this.track(this.ingest(event));
  }

  private async ingest(event: ChannelEnvelope, dispatch?: boolean): Promise<ChannelResult> {
    if (!this.store.markEventSeen(event.eventId, event.channel, event.sourceRef)) return {};
    const messageIds = this.messageIds(event);
    if (messageIds.some((id) => this.store.isOwnSentMessage(event.channel, id))) return {};

    const owner = event.channel === "lark" ? this.config.channels.lark.ownerOpenId : undefined;
    const isOwner = owner ? event.senderId === owner : event.isSelf;
    const commands = isOwner ? parseSlashCommands(event.text) : [];
    if (event.isSelf && !commands.length) return {};

    if (commands.length) {
      const linked = this.findInboundIssue(event, this.store.listIssues({ state: "all" }));
      if (linked) {
        await this.addComment({
          issueNumber: linked.number, body: event.text, authorType: "channel", authorId: event.senderId,
          authorName: event.senderName, externalRef: event.sourceRef, kind: "event",
        });
      }
      return this.executeCommands(commands, linked?.number, event.senderId, event);
    }

    const beforeTriage = this.openIssues();
    const [workspaces, persona] = await Promise.all([this.listWorkspaces(), this.getPersona()]);
    const triage = await this.triage.triage({
      envelope: event,
      openIssues: beforeTriage,
      workspaces,
      persona,
      issueLinks: event.externalLinks.length
        ? new Map(beforeTriage.map((issue) => [issue.number, this.store.listLinks(issue.number)]))
        : undefined,
    });
    const currentIssues = this.openIssues();
    const matchedIssue = this.findInboundIssue(event, currentIssues);
    let issue = matchedIssue ?? (triage.action === "comment_issue"
      ? currentIssues.find((entry) => entry.number === triage.existingIssueNumber) : undefined);
    const isNew = !issue;
    if (issue) {
      await this.addComment({
        issueNumber: issue.number,
        body: (triage.existingIssueNumber === issue.number ? triage.body : undefined) || event.text || event.title || "Channel event",
        authorType: "channel", authorId: event.senderId, authorName: event.senderName,
        kind: "event", externalRef: event.eventId,
      });
    } else if (triage.action === "create_issue" && this.config.triage.autoCreateIssue) {
      issue = this.recordIssue({
        title: triage.title ?? event.title ?? "Channel event",
        body: triage.body ?? event.text,
        labels: triage.labels,
        priority: triage.priority,
        workspaceId: triage.workspaceId,
        sourceChannel: event.channel,
        sourceRef: event.sourceRef,
        createdBy: event.senderId,
      });
    }
    if (!issue) return {};
    if (isSpecificThreadKey(event.threadKey)) this.store.setKv(this.inboundThreadKey(event), String(issue.number));
    for (const link of event.externalLinks) await this.addLink({ ...link, issueNumber: issue.number });

    let runId: string | undefined;
    this.refreshControlState();
    if (!this.paused && this.config.triage.autoDispatch && dispatch !== false && triage.shouldAutoDispatch &&
      (isNew || triage.action === "comment_issue")) {
      const validated = this.validateAutoDispatchTarget(triage.suggestedDriver, triage.suggestedTarget, workspaces);
      try {
        runId = (await this.dispatchIssue(issue.number, {
          driver: validated.driver, target: validated.target, workspaceId: triage.workspaceId, actor: event.senderId,
        })).id;
      } catch (error) {
        this.audit("dispatch", "auto_dispatch", event.senderId, errorText(error, "Automatic dispatch failed."),
          { issueNumber: issue.number }, false);
      }
    }
    if (triage.suggestedReply) {
      const action = this.replyAction(event, triage.suggestedReply);
      if (action) await this.proposeAction(action, { issueNumber: issue.number, runId, actor: event.senderId });
    }
    this.audit("channel", "ingest", event.senderId, "Processed channel event", { channel: event.channel, issueNumber: issue.number });
    return { issueNumber: issue.number, runId };
  }

  async scanChannel(channel: string, options: ChannelScanOptions = {}) {
    return this.track((async () => {
      const plugin = this.channels.get(channel);
      if (!plugin) throw new Error("Channel " + channel + " is unavailable.");
      const ingested = new Set<string>();
      const scanOptions: ChannelScanOptions = options.dryRun
        ? options
        : {
          ...options,
          onEvent: async (event) => {
            ingested.add(event.eventId);
            await this.ingest(event, options.dispatch);
          },
        };
      const result = await plugin.scan(scanOptions);
      if (!options.dryRun) {
        for (const event of result.events) {
          if (!ingested.has(event.eventId)) await this.ingest(event, options.dispatch);
        }
      }
      return result;
    })());
  }

  async proposeAction(action: ChannelAction, context: ApprovalContext = {}): Promise<ApprovalRecord> {
    this.refreshControlState();
    const approval = await this.policy.propose(action, context);
    this.emit("approval.updated", approval);
    if (approval.status === "pending") {
      await this.notify({
        kind: "approval_pending", severity: "action_required",
        title: "Outbound action awaits approval", body: approval.targetSummary,
        approvalId: approval.id, issueNumber: approval.issueNumber, runId: approval.runId,
      });
    }
    return approval;
  }

  async listApprovals(status?: ApprovalStatus | "all"): Promise<ApprovalRecord[]> {
    return this.policy.list(status);
  }

  async approveAction(approvalId: string, options?: ApproveOptions): Promise<ApprovalRecord | null> {
    this.refreshControlState();
    const result = await this.policy.approve(approvalId, options);
    if (result) this.emit("approval.updated", result);
    return result;
  }

  async rejectAction(approvalId: string, actor?: string): Promise<ApprovalRecord | null> {
    const result = this.policy.reject(approvalId, actor);
    if (result) this.emit("approval.updated", result);
    return result;
  }

  async setPaused(paused: boolean, actor = "human"): Promise<DaemonState> {
    this.store.setKv("paused", String(paused));
    this.paused = paused;
    this.policy.setPaused(paused);
    this.audit("system", paused ? "pause" : "resume", actor, paused ? "Paused outbound actions and dispatch" : "Resumed outbound actions and dispatch");
    const state = this.getState();
    this.emit("daemon.state", state);
    return state;
  }

  async setPolicyMode(mode: PolicyMode, actor = "human"): Promise<DaemonState> {
    if (!policyModes.has(mode)) throw new Error("Unknown policy mode.");
    this.store.setKv("policyMode", mode);
    this.policyMode = mode;
    this.policy.setMode(mode);
    this.audit("system", "set_policy_mode", actor, "Set policy mode to " + mode);
    const state = this.getState();
    this.emit("daemon.state", state);
    return state;
  }

  async listAudit(limit?: number): Promise<AuditRecord[]> {
    return this.store.listAudit(limit);
  }

  subscribe(listener: (event: BatonSseEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(type: BatonSseEvent["type"], data: unknown): void {
    const event = { type, data, timestamp: nowIso() };
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        this.logger.warn("Daemon event subscriber failed.", { eventType: type });
      }
    }
  }

  private audit(
    category: AuditRecord["category"], action: string, actor: string, summary: string,
    meta: Record<string, unknown> = {}, ok = true,
  ): void {
    this.store.addAudit({ category, action, actor, summary, meta, ok });
  }

  private openIssues(): IssueRecord[] {
    return this.store.listIssues({ state: "all" }).filter((issue) => issue.state !== "closed");
  }

  private findRuns(filter: { issueNumber?: number; status?: string; limit?: number } = {}): AgentRunRecord[] {
    if (filter.status !== undefined && !runStatuses.has(filter.status)) return [];
    const status = filter.status as RunStatus | "active" | "all" | undefined;
    if (filter.issueNumber === undefined) return this.store.listRuns({ status, limit: filter.limit }).map(withIssueNumber);
    return this.store.listRuns({ status }).map(withIssueNumber)
      .filter((run) => run.issueNumber === filter.issueNumber).slice(0, filter.limit);
  }

  private getPersona(): Promise<string | undefined> {
    const path = this.config.triage.personaPath;
    if (!path) return Promise.resolve(undefined);
    const resolved = resolve(this.config.configDir, path);
    return this.persona ??= readFile(resolved, "utf8").catch(() => {
      this.logger.warn("Could not read the configured persona.");
      return undefined;
    });
  }

  private mcpEndpoint(): string | undefined {
    if (!this.config.mcp.enabled || !this.config.web.enabled) return undefined;
    const { host, port } = this.config.web;
    const loopback = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
    const address = loopback.includes(":") && !loopback.startsWith("[") ? "[" + loopback + "]" : loopback;
    return "http://" + address + ":" + port + "/" + this.config.mcp.httpPath.replace(/^\/+/, "");
  }

  private requireUnpaused(): void {
    if (this.stopping || this.stoppedState) throw new Error("Daemon is stopped.");
    this.refreshControlState();
    if (this.paused) throw new Error("Dispatch is paused.");
  }

  private async supervise(): Promise<void> {
    await Promise.allSettled([
      this.pollRuns(),
      this.notifier.checkStuckRuns(),
      Promise.resolve().then(() => {
        const pending = this.store.listApprovals("pending");
        if (!this.policy.expireStale()) return;
        for (const wasPending of pending) {
          const approval = this.store.getApproval(wasPending.id);
          if (approval?.status === "expired") this.emit("approval.updated", approval);
        }
      }),
    ]);
    this.emit("heartbeat", this.getState());
  }

  private async pollRuns(): Promise<void> {
    await Promise.all(this.store.listRuns({ status: "active" }).map(async (record) => {
      const run = withIssueNumber(record);
      const driver = this.drivers.get(run.driver);
      if (!driver?.poll) return;
      try {
        const event = await driver.poll(run);
        if (event) await this.handleRunEvent({ ...event, runId: run.id });
      } catch {
        this.logger.warn("Run polling failed.", { runId: run.id, driver: run.driver });
      }
    }));
  }

  private handleRunEvent(event: RunEvent, actor?: string): Promise<AgentRunRecord | null> {
    return this.applyRun(event.runId, {
      ...event, eventType: event.type, actor, artifacts: event.artifact ? [event.artifact] : undefined,
    });
  }

  private async applyRun(runId: string, input: ApplyRunOptions): Promise<AgentRunRecord | null> {
    const stored = this.store.getRun(runId);
    if (!stored) return null;
    const run = withIssueNumber(stored);
    const when = Number.isFinite(Date.parse(input.timestamp)) ? new Date(input.timestamp).toISOString() : nowIso();
    const eventType = input.eventType;
    const desired = eventType ? agentStates[eventType] : undefined;
    const canTransition = activeStatuses.has(run.status);
    // A delayed callback can still supply an artifact or complete the run.
    const terminal = desired && !activeStatuses.has(desired);
    const fresh = when >= run.lastHeartbeatAt;
    const usable = canTransition && (fresh || terminal);
    const status = usable ? desired ?? (eventType === "progress" && run.status === "queued" ? "running" : run.status) : run.status;
    const changed = status !== run.status;
    const question = status === "needs_input" && usable && eventType === "needs_input"
      ? input.questionText?.trim() || input.message?.trim() || run.questionText || "The agent needs your input." : undefined;
    const prevToken = run.meta.t3WaitName ?? run.meta.permissionId;
    const nextToken = input.meta?.t3WaitName ?? input.meta?.permissionId;
    const tokenChanged = nextToken !== undefined && nextToken !== prevToken;
    const newQuestion = status === "needs_input" && question !== undefined && (changed || question !== run.questionText || tokenChanged);
    if (newQuestion) {
      this.needsInputSeq.set(runId, (this.needsInputSeq.get(runId) ?? 0) + 1);
    }
    const safeError = input.errorMessage !== undefined ? redactSecrets(input.errorMessage) : undefined;
    const safeMessage = input.message !== undefined && status === "failed" ? redactSecrets(input.message) : input.message;
    const safeSummary = input.resultSummary !== undefined && status === "failed" ? redactSecrets(input.resultSummary) : input.resultSummary;
    const artifacts = [...run.artifacts];
    for (const artifact of input.artifacts ?? []) {
      if (!artifacts.some((entry) => entry.kind === artifact.kind && entry.uri === artifact.uri)) artifacts.push(artifact);
    }
    const updated = this.store.updateRun(runId, {
      status,
      externalRunId: run.externalRunId ?? input.externalRunId,
      questionText: question ?? (changed && run.status === "needs_input" ? null : undefined),
      resultSummary: (usable || !run.resultSummary) ? safeSummary : undefined,
      errorMessage: usable && status === "failed" ? safeError ?? safeMessage : undefined,
      artifacts,
      meta: input.meta ? { ...run.meta, ...input.meta } : undefined,
      lastHeartbeatAt: eventType && fresh && canTransition && !(eventType === "needs_input" && !newQuestion)
        ? when : undefined,
      completedAt: changed && !activeStatuses.has(status) ? when : undefined,
    });
    if (!updated) return null;

    const actor = input.actor ?? run.driver;
    const issueNumber = run.issueNumber;
    this.emit("run.updated", withIssueNumber(updated));
    if (issueNumber !== undefined) {
      const writes: Promise<unknown>[] = [];
      if (updated.externalRunId) {
        writes.push(this.addLink({
          issueNumber,
          kind: run.driver === "t3" && typeof run.meta.workflowName === "string" ? "t3_workflow" : sessionLink[run.driver],
          externalId: updated.externalRunId,
          title: run.driver + " · " + run.target,
          meta: { runId, target: run.target, workspaceId: run.workspaceId, workflowName: run.meta.workflowName },
        }));
      }
      for (const artifact of input.artifacts ?? []) {
        writes.push(this.addLink({
          issueNumber,
          kind: artifact.kind === "pr" && /^https?:\/\/github\.com\//i.test(artifact.uri) ? "github_pr" : "url",
          externalId: artifactExternalId(artifact.uri),
          url: /^https?:\/\//i.test(artifact.uri) ? artifact.uri : undefined,
          title: artifact.label,
          meta: { runId, artifactKind: artifact.kind },
        }));
      }
      if (changed) writes.push(this.syncIssueState(issueNumber, status, actor));
      const message = newQuestion ? question
        : changed && status === "completed" ? safeSummary ?? safeMessage ?? "Run completed."
        : changed && status === "failed" ? safeError ?? safeSummary ?? safeMessage ?? "Run failed."
        : changed && status === "cancelled" ? "Run cancelled."
        : usable && (eventType === "progress" || (eventType === "started" && changed)) ? safeMessage : undefined;
      if (message?.trim()) {
        writes.push(this.addComment({
          issueNumber, authorType: "agent", authorId: actor, authorName: actor, body: message,
          kind: newQuestion ? "question" : changed && !activeStatuses.has(status) ? "resolution" : "progress",
          meta: { runId, status },
        }));
      }
      await Promise.all(writes);
    }

    if (changed || newQuestion) {
      const meta = { issueNumber, runId };
      this.audit("dispatch", status, actor, "Run " + status, meta, status !== "failed");
      if (newQuestion) {
        await this.notify({ ...meta, kind: "run_needs_input", severity: "action_required", title: "Agent needs input",
          body: question ?? "The agent needs your input." });
      } else if (status === "completed") {
        await this.notify({ ...meta, kind: "run_completed", severity: "success", title: "Agent run completed",
          body: safeSummary ?? safeMessage ?? "Run completed." });
      } else if (status === "failed") {
        await this.notify({ ...meta, kind: "run_failed", severity: "error", title: "Agent run failed",
          body: safeError ?? safeSummary ?? safeMessage ?? "Run failed." });
      } else if (status === "running" && run.status === "queued") {
        await this.notify({ ...meta, kind: "run_started", severity: "info", title: "Agent run started", body: run.promptSummary });
      }
    }
    return this.getRun(runId);
  }

  private async syncIssueState(issueNumber: number, status: RunStatus, actor: string): Promise<void> {
    const issue = this.store.getIssue(issueNumber);
    if (!issue || issue.state === "closed") return;
    const active = this.findRuns({ issueNumber, status: "active" });
    const state = active.some((run) => run.status === "running" || run.status === "queued") ? "in_progress"
      : active.length ? "blocked"
      : status === "completed" ? "in_review"
      : status === "failed" ? "blocked"
      : status === "cancelled" ? "open" : issue.state;
    if (state !== issue.state) await this.updateIssue(issueNumber, { state, actor });
  }

  private messageIds(event: ChannelEnvelope): string[] {
    return [
      event.meta.messageId,
      event.meta.message_id,
      event.meta.externalMessageId,
      event.meta.replyId,
      ...event.externalLinks.filter((link) => link.kind === "lark_message").map((link) => link.externalId),
      event.sourceRef,
      event.eventId,
    ].filter((id): id is string => typeof id === "string" && id.length > 0);
  }

  private inboundThreadKey(event: ChannelEnvelope): string {
    return "channel-thread:" + makeEventId(event.channel, event.threadKey);
  }

  private validateAutoDispatchTarget(
    driver: DriverKind | undefined,
    target: string | undefined,
    workspaces: Awaited<ReturnType<DriverRegistry["discoverAllWorkspaces"]>>,
  ): { driver?: DriverKind; target?: string } {
    if (!driver) return {};
    if (!target) return { driver };
    const enabledWorkspaces = workspaces.filter((w) => w.enabled);
    const known =
      (driver === "acp" && this.config.drivers.acp.agents.some((a) => a.id === target)) ||
      (driver === "a2a" && this.config.drivers.a2a.agents.some((a) => a.id === target)) ||
      (driver === "cli" && this.config.drivers.cli.agents.some((a) => a.id === target)) ||
      (driver === "t3" &&
        enabledWorkspaces.some((w) => w.id === target || w.defaultTarget === target || w.environmentId === target)) ||
      enabledWorkspaces.some((w) => w.defaultDriver === driver && (w.defaultTarget === target || w.id === target));
    return known ? { driver, target } : {};
  }

  private findInboundIssue(event: ChannelEnvelope, issues: IssueRecord[]): IssueRecord | undefined {
    const numbers = extractIssueNumbers([event.title, event.text].filter(Boolean).join("\n"));
    for (const number of numbers) {
      const issue = issues.find((entry) => entry.number === number);
      if (issue) return issue;
    }
    const source = issues.find((issue) => issue.sourceChannel === event.channel &&
      issue.sourceRef && issue.sourceRef === event.sourceRef);
    if (source) return source;
    for (const link of event.externalLinks) {
      if (link.kind === "lark_chat") continue;
      const issue = this.store.findIssueByLink(link.kind, link.externalId);
      if (issue && issues.some((entry) => entry.number === issue.number)) return issue;
    }
    if (!isSpecificThreadKey(event.threadKey)) return undefined;
    const number = Number(this.store.getKv(this.inboundThreadKey(event)));
    return issues.find((entry) => entry.number === number);
  }

  private replyAction(event: ChannelEnvelope, text: string): ChannelAction | undefined {
    const metadata = { ...event.meta };
    let actionType = "im.reply";
    let payload: Record<string, unknown> = { text, messageId: this.messageIds(event)[0], replyInThread: event.domain === "im_group" };
    if (event.channel === "lark" && event.domain === "doc_comment") {
      const fileToken = metadata.fileToken ?? metadata.token ?? event.externalLinks.find((link) => link.kind === "lark_doc")?.externalId;
      const commentId = metadata.commentId ?? metadata.comment_id;
      if (typeof commentId !== "string" || typeof fileToken !== "string") return undefined;
      actionType = "docs.comment_reply";
      payload = { text, fileToken, commentId, fileType: metadata.fileType };
    } else if (event.channel === "lark" && event.domain !== "im_dm" && event.domain !== "im_group") {
      return undefined;
    }
    return {
      channel: event.channel, actionType, targetRef: event.sourceRef, targetSummary: event.title ?? event.senderName,
      payload, previewText: text, editableText: text,
    };
  }

  private async executeCommands(
    commands: ParsedSlashCommand[], issueNumber: number | undefined, actor: string, event?: ChannelEnvelope,
  ): Promise<ChannelResult> {
    let runId: string | undefined;
    for (const command of commands) {
      const [first, ...rest] = command.args;
      const number = extractIssueNumbers(command.rawArgs)[0] ?? issueNumber;
      try {
        switch (command.command) {
          case "pause":
            await this.setPaused(true, actor);
            break;
          case "resume":
            await this.setPaused(false, actor);
            break;
          case "status": {
            const state = this.getState();
            this.emit("daemon.state", state);
            await this.commandReply(event, actor, "Policy " + state.policyMode + " · " +
              (state.paused ? "paused" : "active") + " · " + state.activeRuns +
              " active runs · " + state.pendingApprovals + " pending approvals");
            break;
          }
          case "mode":
            if (!first || !policyModes.has(first as PolicyMode)) throw new Error("A valid policy mode is required.");
            await this.setPolicyMode(first as PolicyMode, actor);
            break;
          case "approve":
            if (!first) throw new Error("An approval ID is required.");
            await this.approveAction(first, { actor, confirmHighRisk: rest.includes("--confirm-high-risk") });
            break;
          case "reject":
            if (!first) throw new Error("An approval ID is required.");
            await this.rejectAction(first, actor);
            break;
          case "close":
          case "reopen":
            if (number === undefined) throw new Error("An issue number is required.");
            await this.updateIssue(number, { state: command.command === "close" ? "closed" : "open", actor });
            break;
          case "dispatch":
          case "handoff": {
            if (number === undefined) throw new Error("An issue number is required.");
            const tag = command.workspaceAlias;
            const workspace = tag ? (await this.listWorkspaces()).find((entry) =>
              entry.enabled && [entry.id, ...entry.aliases].some((alias) => alias.toLowerCase() === tag)) : undefined;
            if (tag && !workspace) throw new Error("Workspace is unavailable.");
            const prompt = command.rawArgs
              .replace(/(?:^|\s)@(?:t3|acp|a2a|cli|hook)(?::[\w.:/-]+)?(?=\s|$)/i, " ")
              .replace(/(?:^|\s)#(?:\d+|[a-z][\w-]*)(?=\s|$)/gi, " ").trim();
            const run = await this.dispatchIssue(number, {
              driver: command.driver, target: command.target, workspaceId: workspace?.id, prompt: prompt || undefined, actor,
            });
            issueNumber = number;
            runId = run.id;
            break;
          }
          case "answer": {
            const waiting = this.findRuns({ issueNumber: number, status: "needs_input" });
            const explicit = first && this.store.getRun(first);
            const id = explicit ? explicit.id : number !== undefined ? waiting[0]?.id : undefined;
            const answer = explicit ? command.rawArgs.slice(first.length).trim() :
              command.rawArgs.replace(/^#\d+(?:\s+|$)/, "").trim();
            if (!id) throw new Error("A run waiting for input is required.");
            const run = await this.answerRun(id, answer, actor);
            issueNumber = run?.issueNumber ?? issueNumber;
            runId = run?.id ?? runId;
            break;
          }
          case "issue": {
            if (!command.rawArgs) throw new Error("An issue title is required.");
            const issue = await this.createIssue({ title: command.rawArgs.slice(0, 100), body: command.rawArgs, createdBy: actor });
            issueNumber = issue.number;
            break;
          }
          case "remind":
            await this.notifier.checkStuckRuns();
            break;
        }
      } catch (error) {
        this.audit("system", "slash_command", actor, errorText(error, "Command failed."),
          { command: command.command, issueNumber: number }, false);
        if (!event) throw error;
      }
    }
    return { issueNumber, runId };
  }

  private async commandReply(event: ChannelEnvelope | undefined, actor: string, text: string): Promise<void> {
    const action = event && this.replyAction(event, text);
    if (action) await this.proposeAction(action, { actor });
  }

  private async runRoutine(routine: RoutineConfig): Promise<void> {
    switch (routine.action) {
      case "stuck_runs_check":
        await this.notifier.checkStuckRuns();
        break;
      case "channel_scan":
        for (const kind of routine.notifyChannels ?? this.channels.keys()) await this.scanChannel(kind);
        break;
      case "issue_digest": {
        const issues = this.openIssues();
        await this.notifier.notify({
          title: routine.name,
          body: issues.map((issue) => "- #" + issue.number + " " + issue.title + " (" + issue.state + ")").join("\n") ||
            "There are no open issues.",
          kind: "custom", severity: "info", meta: { routineId: routine.id },
        }, routine.notifyChannels);
        break;
      }
      case "create_issue_and_dispatch": {
        this.refreshControlState();
        if (this.paused || this.stopping) return;
        const issue = await this.createIssue({
          title: routine.name, body: routine.prompt, workspaceId: routine.workspaceId, createdBy: routine.id,
        });
        await this.dispatchIssue(issue.number, {
          driver: routine.driver, target: routine.target, workspaceId: routine.workspaceId, actor: routine.id,
        });
        break;
      }
    }
  }
}
