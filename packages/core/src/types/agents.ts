export type DriverKind = "t3" | "acp" | "a2a" | "cli" | "hook";

export type RunStatus =
  | "queued"
  | "running"
  | "needs_input"
  | "completed"
  | "failed"
  | "cancelled";

export interface AgentArtifact {
  kind: "pr" | "commit" | "file" | "url" | "diff" | "log";
  label: string;
  uri: string;
}

export interface AgentRunRecord {
  id: string;
  issueNumber?: number;
  driver: DriverKind;
  target: string;
  workspaceId?: string;
  externalRunId?: string;
  status: RunStatus;
  promptSummary: string;
  questionText?: string;
  resultSummary?: string;
  artifacts: AgentArtifact[];
  errorMessage?: string;
  startedAt: string;
  lastHeartbeatAt: string;
  remindedAt?: string;
  completedAt?: string;
  meta: Record<string, unknown>;
}

export interface DispatchRequest {
  runId: string;
  issueNumber?: number;
  driver: DriverKind;
  target: string;
  workspaceId?: string;
  workspacePath?: string;
  prompt: string;
  externalThreadId?: string;
  workflowName?: string;
  environmentId?: string;
  mcpEndpoint?: string;
  metadata?: Record<string, unknown>;
}

export interface RunEvent {
  runId: string;
  type:
    | "started"
    | "progress"
    | "needs_input"
    | "artifact"
    | "completed"
    | "failed"
    | "cancelled";
  externalRunId?: string;
  message?: string;
  questionText?: string;
  resultSummary?: string;
  artifact?: AgentArtifact;
  errorMessage?: string;
  meta?: Record<string, unknown>;
  timestamp: string;
}

export interface DriverDoctorReport {
  driver: DriverKind;
  available: boolean;
  version?: string;
  targets?: Array<{ id: string; name: string; status: string; meta?: Record<string, unknown> }>;
  warnings: string[];
  details?: Record<string, unknown>;
}

export interface DispatchCallbacks {
  onEvent: (event: RunEvent) => void | Promise<void>;
}

export interface DispatchHandle {
  externalRunId?: string;
  status: RunStatus;
  summary?: string;
  questionText?: string;
  artifacts?: AgentArtifact[];
  meta?: Record<string, unknown>;
  /** True when the run stays active asynchronously and reports via onEvent or poll(). */
  async?: boolean;
}

export interface AgentDriver {
  readonly kind: DriverKind;
  readonly displayName: string;
  doctor(): Promise<DriverDoctorReport>;
  discoverWorkspaces?(): Promise<DiscoveredWorkspace[]>;
  dispatch(request: DispatchRequest, callbacks: DispatchCallbacks): Promise<DispatchHandle>;
  poll?(run: AgentRunRecord): Promise<RunEvent | null>;
  answer?(run: AgentRunRecord, answerText: string): Promise<RunEvent | null>;
  cancel?(run: AgentRunRecord): Promise<boolean>;
  close?(): Promise<void>;
}

export interface DiscoveredWorkspace {
  id: string;
  name: string;
  path: string;
  aliases: string[];
  keywords: string[];
  defaultDriver: DriverKind;
  defaultTarget?: string;
  workflows: string[];
  environmentId?: string;
  source: "config" | "t3" | "discovered";
  enabled: boolean;
}

export interface NormalizedHookEvent {
  source: "claude" | "codex" | "gemini" | "generic";
  sessionId: string;
  eventType: "started" | "progress" | "needs_input" | "completed" | "failed";
  cwd?: string;
  issueNumber?: number;
  runId?: string;
  title?: string;
  message: string;
  artifacts?: AgentArtifact[];
  raw?: Record<string, unknown>;
  timestamp: string;
}

export interface RoutingDecision {
  workspaceId?: string;
  driver: DriverKind;
  target: string;
  tier: "explicit" | "continuity" | "resource" | "keyword" | "fallback";
  confidence: number;
  reason: string;
  existingIssueNumber?: number;
  externalThreadId?: string;
  workflowName?: string;
}
