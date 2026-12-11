export type IssueState = "open" | "in_progress" | "blocked" | "in_review" | "closed";

export type IssuePriority = "low" | "medium" | "high" | "urgent";

export type CommentAuthorType = "human" | "agent" | "channel" | "system";

export type CommentKind =
  | "comment"
  | "event"
  | "progress"
  | "question"
  | "resolution"
  | "approval";

export type ExternalLinkKind =
  | "lark_chat"
  | "lark_message"
  | "lark_doc"
  | "lark_task"
  | "lark_event"
  | "lark_base"
  | "t3_thread"
  | "t3_workflow"
  | "acp_session"
  | "a2a_task"
  | "cli_run"
  | "hook_session"
  | "github_issue"
  | "github_pr"
  | "url";

export interface IssueRecord {
  id: string;
  number: number;
  title: string;
  body: string;
  state: IssueState;
  priority: IssuePriority;
  labels: string[];
  assignees: string[];
  workspaceId?: string;
  parentIssueNumber?: number;
  blockedBy: number[];
  sourceChannel?: string;
  sourceRef?: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  closedAt?: string;
}

export interface IssueComment {
  id: string;
  issueNumber: number;
  authorType: CommentAuthorType;
  authorId: string;
  authorName: string;
  kind: CommentKind;
  body: string;
  meta: Record<string, unknown>;
  externalRef?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ExternalLink {
  id: string;
  issueNumber: number;
  kind: ExternalLinkKind;
  externalId: string;
  url?: string;
  title?: string;
  meta: Record<string, unknown>;
  createdAt: string;
}

export interface CreateIssueInput {
  title: string;
  body?: string;
  state?: IssueState;
  priority?: IssuePriority;
  labels?: string[];
  assignees?: string[];
  workspaceId?: string;
  parentIssueNumber?: number;
  blockedBy?: number[];
  sourceChannel?: string;
  sourceRef?: string;
  createdBy?: string;
  links?: Omit<AddLinkInput, "issueNumber">[];
}

export interface UpdateIssueInput {
  title?: string;
  body?: string;
  state?: IssueState;
  priority?: IssuePriority;
  labels?: string[];
  addLabels?: string[];
  removeLabels?: string[];
  assignees?: string[];
  workspaceId?: string | null;
  parentIssueNumber?: number | null;
  blockedBy?: number[];
  actor?: string;
}

export interface AddCommentInput {
  issueNumber: number;
  authorType?: CommentAuthorType;
  authorId?: string;
  authorName?: string;
  kind?: CommentKind;
  body: string;
  meta?: Record<string, unknown>;
  externalRef?: string;
}

export interface AddLinkInput {
  issueNumber: number;
  kind: ExternalLinkKind;
  externalId: string;
  url?: string;
  title?: string;
  meta?: Record<string, unknown>;
}

export interface ListIssuesFilter {
  state?: IssueState | "all";
  label?: string;
  assignee?: string;
  workspaceId?: string;
  priority?: IssuePriority;
  search?: string;
  parentIssueNumber?: number;
  limit?: number;
  offset?: number;
}

export interface IssueExportBundle {
  version: 1;
  exportedAt: string;
  issues: Array<{
    issue: IssueRecord;
    comments: IssueComment[];
    links: ExternalLink[];
  }>;
}
