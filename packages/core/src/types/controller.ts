import type {
  AgentArtifact,
  AgentRunRecord,
  DiscoveredWorkspace,
  DriverDoctorReport,
  DriverKind,
  NormalizedHookEvent,
} from "./agents.js";
import type {
  ApprovalRecord,
  ApprovalStatus,
  ChannelAction,
  ChannelDoctorReport,
  ChannelEnvelope,
  ChannelScanOptions,
  ChannelScanResult,
  PolicyMode,
} from "./channels.js";
import type { NotificationEvent, RoutineConfig } from "./config.js";
import type {
  AddCommentInput,
  AddLinkInput,
  CreateIssueInput,
  ExternalLink,
  IssueComment,
  IssueExportBundle,
  IssueRecord,
  ListIssuesFilter,
  UpdateIssueInput,
} from "./issues.js";

export interface IssueDetail {
  issue: IssueRecord;
  comments: IssueComment[];
  links: ExternalLink[];
  runs: AgentRunRecord[];
}

export interface AuditRecord {
  id: string;
  category: "issue" | "dispatch" | "approval" | "channel" | "hook" | "mcp" | "notify" | "system";
  action: string;
  actor: string;
  ok: boolean;
  summary: string;
  meta: Record<string, unknown>;
  createdAt: string;
}

export interface DaemonState {
  running: boolean;
  paused: boolean;
  policyMode: PolicyMode;
  startedAt?: string;
  activeRuns: number;
  pendingApprovals: number;
  openIssues: number;
  storageDriver: "sqlite" | "postgres";
}

export interface DoctorReport {
  ok: boolean;
  timestamp: string;
  storage: {
    driver: "sqlite" | "postgres";
    healthy: boolean;
    details: Record<string, unknown>;
  };
  drivers: DriverDoctorReport[];
  channels: ChannelDoctorReport[];
  triage: {
    configuredProvider: string;
    resolvedProvider: string;
    hasApiKey: boolean;
  };
  warnings: string[];
}

export interface BatonSnapshot {
  state: DaemonState;
  issues: IssueRecord[];
  runs: AgentRunRecord[];
  approvals: ApprovalRecord[];
  workspaces: DiscoveredWorkspace[];
  routines: RoutineConfig[];
  recentAudit: AuditRecord[];
  recentNotifications: NotificationEvent[];
}

export interface BatonSseEvent {
  type:
    | "snapshot"
    | "issue.created"
    | "issue.updated"
    | "issue.comment"
    | "issue.linked"
    | "run.updated"
    | "approval.updated"
    | "notification"
    | "daemon.state"
    | "heartbeat";
  data: unknown;
  timestamp: string;
}

export interface DispatchIssueOptions {
  driver?: DriverKind;
  target?: string;
  workspaceId?: string;
  prompt?: string;
  workflowName?: string;
  environmentId?: string;
  actor?: string;
}

export interface BatonController {
  getState(): DaemonState;
  getSnapshot(): Promise<BatonSnapshot>;
  doctor(): Promise<DoctorReport>;

  // Issues (Pillar 3)
  createIssue(input: CreateIssueInput): Promise<IssueRecord>;
  getIssue(issueNumber: number): Promise<IssueDetail | null>;
  listIssues(filter?: ListIssuesFilter): Promise<IssueRecord[]>;
  updateIssue(issueNumber: number, input: UpdateIssueInput): Promise<IssueRecord | null>;
  addComment(input: AddCommentInput): Promise<IssueComment>;
  addLink(input: AddLinkInput): Promise<ExternalLink>;
  exportIssues(): Promise<IssueExportBundle>;
  importIssues(bundle: IssueExportBundle): Promise<{ imported: number; skipped: number }>;

  // Dispatch & Runs (Pillar 2)
  listWorkspaces(): Promise<DiscoveredWorkspace[]>;
  dispatchIssue(issueNumber: number, options?: DispatchIssueOptions): Promise<AgentRunRecord>;
  listRuns(filter?: { issueNumber?: number; status?: string; limit?: number }): Promise<AgentRunRecord[]>;
  getRun(runId: string): Promise<AgentRunRecord | null>;
  answerRun(runId: string, answerText: string, actor?: string): Promise<AgentRunRecord | null>;
  cancelRun(runId: string, actor?: string): Promise<boolean>;
  reportRunProgress(runId: string, message: string, actor?: string): Promise<AgentRunRecord | null>;
  reportRunNeedsInput(runId: string, question: string, actor?: string): Promise<AgentRunRecord | null>;
  reportRunComplete(
    runId: string,
    summary: string,
    options?: { failed?: boolean; error?: string; artifacts?: AgentArtifact[]; actor?: string },
  ): Promise<AgentRunRecord | null>;

  // Hooks & Notifications (Pillar 2)
  ingestHookEvent(event: NormalizedHookEvent): Promise<{ run: AgentRunRecord; issueNumber?: number }>;
  notify(event: Omit<NotificationEvent, "id" | "createdAt">): Promise<NotificationEvent>;

  // Channels & Approvals (Pillar 1)
  ingestChannelEvent(event: ChannelEnvelope): Promise<{ issueNumber?: number; runId?: string }>;
  scanChannel(channel: string, options?: ChannelScanOptions): Promise<ChannelScanResult>;
  proposeAction(
    action: ChannelAction,
    context?: { issueNumber?: number; runId?: string; actor?: string },
  ): Promise<ApprovalRecord>;
  listApprovals(status?: ApprovalStatus | "all"): Promise<ApprovalRecord[]>;
  approveAction(
    approvalId: string,
    options?: { actor?: string; editedText?: string; confirmHighRisk?: boolean },
  ): Promise<ApprovalRecord | null>;
  rejectAction(approvalId: string, actor?: string): Promise<ApprovalRecord | null>;

  // Control & Audit
  setPaused(paused: boolean, actor?: string): Promise<DaemonState>;
  setPolicyMode(mode: PolicyMode, actor?: string): Promise<DaemonState>;
  listAudit(limit?: number): Promise<AuditRecord[]>;
  subscribe(listener: (event: BatonSseEvent) => void): () => void;
}
