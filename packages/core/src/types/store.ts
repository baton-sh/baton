import type { AgentArtifact, AgentRunRecord, RunStatus } from "./agents.js";
import type { ApprovalRecord, ApprovalStatus, ChannelKind } from "./channels.js";
import type { NotificationEvent } from "./config.js";
import type { AuditRecord } from "./controller.js";
import type {
  AddCommentInput,
  AddLinkInput,
  CreateIssueInput,
  ExternalLink,
  ExternalLinkKind,
  IssueComment,
  IssueExportBundle,
  IssueRecord,
  ListIssuesFilter,
  UpdateIssueInput,
} from "./issues.js";

export interface StoreMutation {
  type:
    | "issue.create"
    | "issue.update"
    | "comment.add"
    | "link.add"
    | "run.create"
    | "run.update"
    | "approval.create"
    | "approval.update"
    | "event.seen"
    | "watermark.set"
    | "sent.record"
    | "audit.add"
    | "kv.set"
    | "notification.add";
  payload: Record<string, unknown>;
}

export interface BatonStore {
  readonly driver: "sqlite" | "postgres";
  init(): Promise<void>;
  close(): Promise<void>;
  health(): Promise<{ healthy: boolean; details: Record<string, unknown> }>;

  // Issues & Comments & Links
  createIssue(input: CreateIssueInput): IssueRecord;
  getIssue(issueNumber: number): IssueRecord | null;
  listIssues(filter?: ListIssuesFilter): IssueRecord[];
  updateIssue(issueNumber: number, input: UpdateIssueInput): IssueRecord | null;
  addComment(input: AddCommentInput): IssueComment;
  listComments(issueNumber: number, limit?: number): IssueComment[];
  addLink(input: AddLinkInput): ExternalLink;
  listLinks(issueNumber: number): ExternalLink[];
  findIssueByLink(kind: ExternalLinkKind, externalId: string): IssueRecord | null;
  exportIssues(): IssueExportBundle;
  importIssues(bundle: IssueExportBundle): { imported: number; skipped: number };

  // Agent Runs
  createRun(run: Omit<AgentRunRecord, "startedAt" | "lastHeartbeatAt"> & {
    startedAt?: string;
    lastHeartbeatAt?: string;
  }): AgentRunRecord;
  getRun(runId: string): AgentRunRecord | null;
  findRunByExternalId(driver: string, externalRunId: string): AgentRunRecord | null;
  listRuns(filter?: {
    issueNumber?: number;
    status?: RunStatus | "active" | "all";
    limit?: number;
  }): AgentRunRecord[];
  updateRun(
    runId: string,
    patch: Partial<{
      issueNumber: number;
      externalRunId: string;
      status: RunStatus;
      questionText: string | null;
      resultSummary: string;
      artifacts: AgentArtifact[];
      errorMessage: string | null;
      lastHeartbeatAt: string;
      remindedAt: string;
      completedAt: string;
      meta: Record<string, unknown>;
    }>,
  ): AgentRunRecord | null;

  // Approvals (with atomic CAS transition)
  createApproval(approval: Omit<ApprovalRecord, "createdAt"> & { createdAt?: string }): ApprovalRecord;
  getApproval(approvalId: string): ApprovalRecord | null;
  listApprovals(status?: ApprovalStatus | "all", limit?: number): ApprovalRecord[];
  transitionApprovalCas(
    approvalId: string,
    expectedStatus: ApprovalStatus,
    nextStatus: ApprovalStatus,
    patch?: Partial<{
      decidedBy: string;
      decidedAt: string;
      editableText: string;
      payload: Record<string, unknown>;
      result: Record<string, unknown>;
      errorMessage: string;
    }>,
  ): ApprovalRecord | null;
  expirePendingApprovals(nowIso: string): number;

  // Dedupe, Watermarks, Self-loop, Audit, KV, Notifications
  hasSeenEvent(eventId: string): boolean;
  markEventSeen(eventId: string, channel: ChannelKind, sourceRef: string): boolean;
  getWatermark(key: string): string | null;
  setWatermark(key: string, value: string): void;
  recordSentMessage(channel: ChannelKind, messageId: string, targetRef: string): void;
  isOwnSentMessage(channel: ChannelKind, messageId: string): boolean;
  countOutboundSince(channel: ChannelKind, sinceIso: string): number;

  addAudit(entry: Omit<AuditRecord, "id" | "createdAt"> & { id?: string; createdAt?: string }): AuditRecord;
  listAudit(limit?: number): AuditRecord[];

  getKv(key: string): string | null;
  setKv(key: string, value: string): void;

  addNotification(event: NotificationEvent): void;
  listNotifications(limit?: number): NotificationEvent[];
}
