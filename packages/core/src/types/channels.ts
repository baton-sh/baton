import type { ExternalLinkKind } from "./issues.js";

export type ChannelKind = "lark" | "slack" | "discord" | "github" | "webhook" | "cli" | (string & {});

export type PolicyMode = "observe_only" | "draft_confirm" | "semi_auto" | "auto_safe";

export type InboundDomain =
  | "im_dm"
  | "im_group"
  | "doc_comment"
  | "calendar"
  | "task"
  | "board"
  | "webhook";

export interface ChannelEnvelope {
  eventId: string;
  channel: ChannelKind;
  domain: InboundDomain;
  sourceRef: string;
  threadKey: string;
  senderId: string;
  senderName: string;
  isSelf: boolean;
  isMentioned: boolean;
  text: string;
  title?: string;
  timestamp: string;
  externalLinks: Array<{
    kind: ExternalLinkKind;
    externalId: string;
    url?: string;
    title?: string;
  }>;
  meta: Record<string, unknown>;
  raw?: Record<string, unknown>;
}

export interface ChannelAction {
  channel: ChannelKind;
  actionType: string;
  targetRef: string;
  targetSummary: string;
  payload: Record<string, unknown>;
  previewText: string;
  editableText?: string;
  editableField?: string;
  highRisk?: boolean;
  requiresConfirm?: boolean;
}

export type ApprovalStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "expired"
  | "executed"
  | "failed";

export interface ApprovalRecord {
  id: string;
  issueNumber?: number;
  runId?: string;
  channel: ChannelKind;
  actionType: string;
  targetRef: string;
  targetSummary: string;
  payload: Record<string, unknown>;
  previewText: string;
  editableText?: string;
  editableField?: string;
  requiresConfirm: boolean;
  highRisk: boolean;
  status: ApprovalStatus;
  decidedBy?: string;
  decidedAt?: string;
  expiresAt: string;
  result?: Record<string, unknown>;
  errorMessage?: string;
  createdAt: string;
}

export interface ChannelDoctorReport {
  channel: ChannelKind;
  enabled: boolean;
  healthy: boolean;
  identity?: {
    id: string;
    name: string;
    mode: string;
  };
  warnings: string[];
  remediation: string[];
  details?: Record<string, unknown>;
}

export interface ChannelScanOptions {
  domains?: string[];
  dryRun?: boolean;
  dispatch?: boolean;
  onEvent?: (event: ChannelEnvelope) => Promise<void> | void;
}

export interface ChannelScanResult {
  channel: ChannelKind;
  scannedDomains: string[];
  eventsFound: number;
  events: ChannelEnvelope[];
  warnings: string[];
}

export interface ActionExecutionOptions {
  confirmed?: boolean;
  editedText?: string;
  dryRun?: boolean;
}

export interface ActionExecutionResult {
  ok: boolean;
  requiresConfirm?: boolean;
  externalMessageId?: string;
  output?: Record<string, unknown>;
  error?: string;
}

export interface ChannelPlugin {
  readonly kind: ChannelKind;
  readonly displayName: string;
  start(onEvent: (event: ChannelEnvelope) => Promise<void>): Promise<void>;
  stop(): Promise<void>;
  scan(options?: ChannelScanOptions): Promise<ChannelScanResult>;
  executeAction(
    action: ChannelAction,
    options?: ActionExecutionOptions,
  ): Promise<ActionExecutionResult>;
  doctor(): Promise<ChannelDoctorReport>;
  sendNotification?(text: string, meta?: Record<string, unknown>): Promise<boolean>;
}
