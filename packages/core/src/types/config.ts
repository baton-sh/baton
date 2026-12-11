import type { ChannelKind, PolicyMode } from "./channels.js";
import type { DriverKind } from "./agents.js";
import type { IssuePriority } from "./issues.js";

export interface StorageConfig {
  driver: "sqlite" | "postgres";
  sqlitePath: string;
  postgresUrlEnv: string;
  postgresSchema: string;
  postgresSslMode: "disable" | "prefer" | "require";
}

export interface WebConfig {
  enabled: boolean;
  host: string;
  port: number;
  authTokenEnv?: string;
}

export interface McpConfig {
  enabled: boolean;
  httpPath: string;
  authTokenEnv?: string;
}

export interface PolicyConfig {
  mode: PolicyMode;
  coldStartStrategy: "mark_latest" | "backfill_recent";
  approvalTtlMinutes: number;
  maxOutboundPerHour: number;
  signatureSuffix?: string;
  highRiskActions: string[];
}

export interface TriageConfig {
  provider: "auto" | "openai" | "anthropic" | "gemini" | "local-cli" | "rules";
  model?: string;
  baseUrl?: string;
  apiKeyEnv?: string;
  timeoutMs: number;
  autoCreateIssue: boolean;
  autoDispatch: boolean;
  localCliCommand?: string[];
  personaPath?: string;
}

export interface AcpAgentConfig {
  id: string;
  name: string;
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  sshHost?: string;
  autoApprovePermissions: boolean;
}

export interface A2aAgentConfig {
  id: string;
  name: string;
  baseUrl: string;
  authTokenEnv?: string;
  timeoutMs: number;
}

export interface CliAgentConfig {
  id: string;
  name: string;
  command: string;
  args: string[];
  cwd?: string;
  sshHost?: string;
  timeoutMs: number;
}

export interface DriversConfig {
  defaultDriver: DriverKind;
  maxConcurrentRuns: number;
  maxConcurrentPerWorkspace: number;
  t3: {
    enabled: boolean;
    binary: string;
    homeDir: string;
    autoDiscover: boolean;
    pollIntervalSeconds: number;
  };
  acp: {
    enabled: boolean;
    agents: AcpAgentConfig[];
  };
  a2a: {
    enabled: boolean;
    agents: A2aAgentConfig[];
  };
  cli: {
    enabled: boolean;
    agents: CliAgentConfig[];
  };
  hooks: {
    enabled: boolean;
    autoCreateIssueOnOrphanHook: boolean;
  };
}

export interface NotifyConfig {
  enabled: boolean;
  remindNeedsInputAfterSeconds: number;
  remindStaleRunningAfterSeconds: number;
  channels: ChannelKind[];
  desktop: boolean;
  ntfy?: {
    enabled: boolean;
    url: string;
    topic: string;
    tokenEnv?: string;
  };
  bark?: {
    enabled: boolean;
    serverUrl: string;
    deviceKeyEnv: string;
  };
  webhooks: Array<{
    id: string;
    url: string;
    secretEnv?: string;
    events: string[];
  }>;
}

export interface LarkWatchedChatConfig {
  chatId: string;
  name?: string;
  workspaceId?: string;
  engageMode: "mention_only" | "all" | "disabled";
}

export interface LarkWatchedDocConfig {
  token: string;
  fileType: "docx" | "doc" | "sheet" | "bitable" | "wiki" | "file";
  title?: string;
  workspaceId?: string;
}

export interface LarkWatchedBaseConfig {
  baseToken: string;
  tableId: string;
  title?: string;
  workspaceId?: string;
}

export interface LarkChannelConfig {
  enabled: boolean;
  binary: string;
  identity: "user" | "bot";
  allowBotFallbackOnMissingUserSendScope: boolean;
  noProxy: boolean;
  ownerOpenId?: string;
  eventBusEnabled: boolean;
  pollIntervals: {
    imSeconds: number;
    calendarSeconds: number;
    taskSeconds: number;
    baseSeconds: number;
    docsSeconds: number;
  };
  watchedChats: LarkWatchedChatConfig[];
  watchedDocs: LarkWatchedDocConfig[];
  watchedBases: LarkWatchedBaseConfig[];
  watchedTasklists: string[];
  calendarId: string;
}

export interface ChannelsConfig {
  lark: LarkChannelConfig;
}

export interface WorkspaceConfig {
  id: string;
  name: string;
  path: string;
  aliases: string[];
  keywords: string[];
  defaultDriver: DriverKind;
  defaultTarget?: string;
  workflows: string[];
  environmentId?: string;
  enabled: boolean;
}

export interface RoutineConfig {
  id: string;
  name: string;
  cron: string;
  enabled: boolean;
  action: "issue_digest" | "stuck_runs_check" | "channel_scan" | "create_issue_and_dispatch";
  workspaceId?: string;
  driver?: DriverKind;
  target?: string;
  prompt?: string;
  notifyChannels?: ChannelKind[];
}

export interface BatonConfig {
  appName: string;
  configDir: string;
  dataDir: string;
  logLevel: "debug" | "info" | "warn" | "error";
  storage: StorageConfig;
  web: WebConfig;
  mcp: McpConfig;
  policy: PolicyConfig;
  triage: TriageConfig;
  drivers: DriversConfig;
  notify: NotifyConfig;
  channels: ChannelsConfig;
  workspaces: WorkspaceConfig[];
  routines: RoutineConfig[];
}

export interface TriageResult {
  action: "create_issue" | "comment_issue" | "ignore";
  existingIssueNumber?: number;
  title?: string;
  body?: string;
  labels: string[];
  priority: IssuePriority;
  workspaceId?: string;
  suggestedDriver?: DriverKind;
  suggestedTarget?: string;
  suggestedReply?: string;
  shouldAutoDispatch: boolean;
  confidence: number;
  providerUsed: string;
  reason: string;
}

export type NotificationSeverity = "info" | "action_required" | "success" | "error";

export type NotificationKind =
  | "run_started"
  | "run_needs_input"
  | "run_completed"
  | "run_failed"
  | "run_reminder"
  | "approval_pending"
  | "issue_created"
  | "custom";

export interface NotificationEvent {
  id: string;
  severity: NotificationSeverity;
  kind: NotificationKind;
  title: string;
  body: string;
  issueNumber?: number;
  runId?: string;
  approvalId?: string;
  meta?: Record<string, unknown>;
  createdAt: string;
}
