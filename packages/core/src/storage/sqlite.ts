import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { AgentRunRecord } from "../types/agents.js";
import type { ApprovalRecord, ApprovalStatus, ChannelKind } from "../types/channels.js";
import type { NotificationEvent } from "../types/config.js";
import type { AuditRecord } from "../types/controller.js";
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
} from "../types/issues.js";
import type { BatonStore, StoreMutation } from "../types/store.js";
import { newId } from "../utils/idempotency.js";
import { nowIso } from "../utils/time.js";

interface KeyValue {
  key: string;
  value: string;
}

interface SeenEvent {
  eventId: string;
  channel: ChannelKind;
  sourceRef: string;
  createdAt: string;
}

interface SentMessage {
  channel: ChannelKind;
  messageId: string;
  targetRef: string;
  createdAt: string;
}

export interface StoreSnapshot {
  issues: IssueRecord[];
  issue_comments: IssueComment[];
  issue_links: ExternalLink[];
  agent_runs: AgentRunRecord[];
  approvals: ApprovalRecord[];
  seen_events: SeenEvent[];
  watermarks: KeyValue[];
  sent_messages: SentMessage[];
  audit_log: AuditRecord[];
  kv_state: KeyValue[];
  notifications: NotificationEvent[];
}

const migrations = `
  CREATE TABLE IF NOT EXISTS issues (
    number INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL, body TEXT NOT NULL, labels_text TEXT NOT NULL,
    state TEXT NOT NULL, priority TEXT NOT NULL, workspace_id TEXT, parent_issue_number INTEGER,
    updated_at TEXT NOT NULL, data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS issues_updated ON issues(updated_at DESC, number DESC);

  CREATE VIRTUAL TABLE IF NOT EXISTS issues_fts USING fts5(number, title, body, labels_text);
  CREATE TRIGGER IF NOT EXISTS issues_fts_insert AFTER INSERT ON issues BEGIN
    INSERT INTO issues_fts(rowid, number, title, body, labels_text)
      VALUES (NEW.number, NEW.number, NEW.title, NEW.body, NEW.labels_text);
  END;
  CREATE TRIGGER IF NOT EXISTS issues_fts_update AFTER UPDATE OF title, body, labels_text ON issues BEGIN
    DELETE FROM issues_fts WHERE rowid = OLD.number;
    INSERT INTO issues_fts(rowid, number, title, body, labels_text)
      VALUES (NEW.number, NEW.number, NEW.title, NEW.body, NEW.labels_text);
  END;
  CREATE TRIGGER IF NOT EXISTS issues_fts_delete AFTER DELETE ON issues BEGIN
    DELETE FROM issues_fts WHERE rowid = OLD.number;
  END;

  CREATE TABLE IF NOT EXISTS issue_comments (
    id TEXT PRIMARY KEY, issue_number INTEGER NOT NULL REFERENCES issues(number),
    created_at TEXT NOT NULL, data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS comments_by_issue ON issue_comments(issue_number, created_at);

  CREATE TABLE IF NOT EXISTS issue_links (
    id TEXT PRIMARY KEY, issue_number INTEGER NOT NULL REFERENCES issues(number),
    kind TEXT NOT NULL, external_id TEXT NOT NULL, created_at TEXT NOT NULL, data TEXT NOT NULL,
    UNIQUE(issue_number, kind, external_id)
  );
  CREATE INDEX IF NOT EXISTS links_by_external_id ON issue_links(kind, external_id);
  CREATE TABLE IF NOT EXISTS agent_runs (
    id TEXT PRIMARY KEY, issue_number INTEGER, driver TEXT NOT NULL, external_run_id TEXT,
    status TEXT NOT NULL, started_at TEXT NOT NULL, data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS runs_by_issue ON agent_runs(issue_number, started_at);
  CREATE INDEX IF NOT EXISTS runs_by_external_id ON agent_runs(driver, external_run_id);
  CREATE TABLE IF NOT EXISTS approvals (
    id TEXT PRIMARY KEY, status TEXT NOT NULL, expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL, data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS approvals_by_status ON approvals(status, expires_at);
  CREATE TABLE IF NOT EXISTS seen_events (event_id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS watermarks (key TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS sent_messages (
    channel TEXT NOT NULL, message_id TEXT NOT NULL, created_at TEXT NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY (channel, message_id)
  );
  CREATE INDEX IF NOT EXISTS sent_by_channel ON sent_messages(channel, created_at);
  CREATE TABLE IF NOT EXISTS audit_log (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS kv_state (key TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS notifications (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, data TEXT NOT NULL);
`;

function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}

function isFtsSyntaxError(error: unknown): boolean {
  return error instanceof Error && /fts5: syntax error|unterminated string|no such column/i.test(error.message);
}

export class SQLiteStore implements BatonStore {
  readonly driver = "sqlite";
  private connection?: DatabaseSync;
  private readonly onMutation?: (mutation: StoreMutation) => void;

  constructor(private readonly dbPath: string, options?: { onMutation?: (m: StoreMutation) => void }) {
    this.onMutation = options?.onMutation;
  }

  private get db(): DatabaseSync {
    if (!this.connection) throw new Error("SQLite store has not been initialized");
    return this.connection;
  }

  async init(): Promise<void> {
    if (this.connection) return;
    if (this.dbPath !== ":memory:") mkdirSync(dirname(this.dbPath), { recursive: true });
    const db = new DatabaseSync(this.dbPath);
    try {
      db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
      if (this.dbPath !== ":memory:") db.exec("PRAGMA journal_mode = WAL;");
      db.exec(migrations);
      this.connection = db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  async close(): Promise<void> {
    this.connection?.close();
    this.connection = undefined;
  }

  async health(): Promise<{ healthy: boolean; details: Record<string, unknown> }> {
    try {
      this.db.prepare("SELECT 1").get();
      return { healthy: true, details: { path: this.dbPath } };
    } catch (error) {
      return { healthy: false, details: { path: this.dbPath, error: String(error) } };
    }
  }

  private transaction<T>(apply: () => T, mode: "IMMEDIATE" | "DEFERRED" = "IMMEDIATE"): T {
    this.db.exec(`BEGIN ${mode}`);
    try {
      const result = apply();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private emit(type: StoreMutation["type"], record: object): void {
    this.onMutation?.({ type, payload: { ...record } });
  }

  private read<T>(sql: string, ...values: SQLInputValue[]): T | null {
    const row = this.db.prepare(sql).get(...values);
    return row ? JSON.parse(String(row.data)) as T : null;
  }

  private readAll<T>(sql: string, ...values: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...values).map((row) => JSON.parse(String(row.data)) as T);
  }

  // Table names, columns, and conflict clauses are supplied by the store methods.
  private insert(
    table: keyof StoreSnapshot,
    data: object,
    columns: Record<string, SQLInputValue>,
    onConflict = "",
  ): boolean {
    const names = [...Object.keys(columns), "data"];
    const placeholders = names.map(() => "?").join(", ");
    const result = this.db.prepare(
      `INSERT INTO ${table} (${names.join(", ")}) VALUES (${placeholders}) ${onConflict}`,
    ).run(...Object.values(columns), JSON.stringify(data));
    return result.changes === 1;
  }

  private nextIssueNumber(): number {
    const row = this.db.prepare(
      "SELECT COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'issues'), 0) + 1 AS number",
    ).get();
    const number = Number(row?.number);
    if (!Number.isSafeInteger(number)) throw new Error("Issue numbering exhausted");
    return number;
  }

  private writeIssue(issue: IssueRecord): void {
    this.insert("issues", issue, {
      number: issue.number, id: issue.id, title: issue.title, body: issue.body,
      labels_text: issue.labels.join(" "), state: issue.state, priority: issue.priority,
      workspace_id: issue.workspaceId ?? null, parent_issue_number: issue.parentIssueNumber ?? null,
      updated_at: issue.updatedAt,
    }, `ON CONFLICT(number) DO UPDATE SET title = excluded.title, body = excluded.body,
      labels_text = excluded.labels_text, state = excluded.state, priority = excluded.priority,
      workspace_id = excluded.workspace_id, parent_issue_number = excluded.parent_issue_number,
      updated_at = excluded.updated_at, data = excluded.data`);
  }

  createIssue(input: CreateIssueInput): IssueRecord {
    const links: ExternalLink[] = [];
    const issue = this.transaction(() => {
      const now = nowIso();
      const created: IssueRecord = {
        id: newId("issue"),
        number: this.nextIssueNumber(),
        title: input.title,
        body: input.body ?? "",
        state: input.state ?? "open",
        priority: input.priority ?? "medium",
        labels: unique(input.labels ?? []),
        assignees: unique(input.assignees ?? []),
        workspaceId: input.workspaceId,
        parentIssueNumber: input.parentIssueNumber,
        blockedBy: unique(input.blockedBy ?? []),
        sourceChannel: input.sourceChannel,
        sourceRef: input.sourceRef,
        createdBy: input.createdBy ?? "system",
        createdAt: now,
        updatedAt: now,
        closedAt: input.state === "closed" ? now : undefined,
      };
      this.writeIssue(created);
      for (const link of input.links ?? []) links.push(this.upsertLink({ ...link, issueNumber: created.number }));
      return created;
    });
    this.emit("issue.create", issue);
    for (const link of links) this.emit("link.add", link);
    return issue;
  }

  getIssue(issueNumber: number): IssueRecord | null {
    return this.read("SELECT data FROM issues WHERE number = ?", issueNumber);
  }

  listIssues(filter: ListIssuesFilter = {}): IssueRecord[] {
    const conditions: string[] = [];
    const params: SQLInputValue[] = [];
    const add = (sql: string, value: SQLInputValue) => {
      conditions.push(sql);
      params.push(value);
    };
    if (filter.state !== undefined && filter.state !== "all") add("state = ?", filter.state);
    if (filter.priority !== undefined) add("priority = ?", filter.priority);
    if (filter.workspaceId !== undefined) add("workspace_id = ?", filter.workspaceId);
    if (filter.parentIssueNumber !== undefined) add("parent_issue_number = ?", filter.parentIssueNumber);
    if (filter.label !== undefined) {
      add("EXISTS (SELECT 1 FROM json_each(issues.data, '$.labels') WHERE value = ?)", filter.label);
    }
    if (filter.assignee !== undefined) {
      add("EXISTS (SELECT 1 FROM json_each(issues.data, '$.assignees') WHERE value = ?)", filter.assignee);
    }

    const select = (extra?: string, searchParams: string[] = []): IssueRecord[] => {
      const clauses = extra ? [...conditions, extra] : conditions;
      const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
      return this.readAll(
        `SELECT data FROM issues ${where} ORDER BY updated_at DESC, number DESC LIMIT ? OFFSET ?`,
        ...params, ...searchParams, filter.limit ?? -1, filter.offset ?? 0,
      );
    };

    const search = filter.search?.trim();
    if (!search) return select();
    const terms = search.match(/[\p{L}\p{M}\p{N}]+/gu);
    if (terms?.length) {
      const ftsQuery = terms.map((term) => `"${term}"`).join(" AND ");
      try {
        const ftsMatches = select(
          "number IN (SELECT rowid FROM issues_fts WHERE issues_fts MATCH ?)",
          [ftsQuery],
        );
        if (ftsMatches.length > 0 || /^[\x00-\x7F]+$/.test(search)) {
          return ftsMatches;
        }
      } catch (error) {
        if (!isFtsSyntaxError(error)) throw error;
      }
    }
    const pattern = `%${search.replace(/[\\%_]/g, "\\$&")}%`;
    return select(
      "(title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\' OR labels_text LIKE ? ESCAPE '\\')",
      [pattern, pattern, pattern],
    );
  }

  updateIssue(issueNumber: number, input: UpdateIssueInput): IssueRecord | null {
    const issue = this.transaction(() => {
      const current = this.getIssue(issueNumber);
      if (!current) return null;
      const state = input.state ?? current.state;
      const now = nowIso();
      const closedAt = state === "closed"
        ? (current.state === "closed" ? current.closedAt ?? now : now)
        : undefined;
      const labelsToRemove = new Set(input.removeLabels ?? []);
      const labels = [...(input.labels ?? current.labels), ...(input.addLabels ?? [])];
      const updated: IssueRecord = {
        ...current,
        title: input.title ?? current.title,
        body: input.body ?? current.body,
        state,
        priority: input.priority ?? current.priority,
        labels: unique(labels.filter((label) => !labelsToRemove.has(label))),
        assignees: unique(input.assignees ?? current.assignees),
        workspaceId: input.workspaceId === undefined ? current.workspaceId : input.workspaceId ?? undefined,
        parentIssueNumber: input.parentIssueNumber === undefined
          ? current.parentIssueNumber : input.parentIssueNumber ?? undefined,
        blockedBy: unique(input.blockedBy ?? current.blockedBy),
        updatedAt: now,
        closedAt,
      };
      this.writeIssue(updated);
      return updated;
    });
    if (issue) this.emit("issue.update", issue);
    return issue;
  }

  private writeComment(comment: IssueComment, onConflict?: string): boolean {
    return this.insert("issue_comments", comment, {
      id: comment.id, issue_number: comment.issueNumber, created_at: comment.createdAt,
    }, onConflict);
  }

  addComment(input: AddCommentInput): IssueComment {
    const now = nowIso();
    const comment: IssueComment = {
      id: newId("comment"),
      issueNumber: input.issueNumber,
      authorType: input.authorType ?? "human",
      authorId: input.authorId ?? input.authorType ?? "human",
      authorName: input.authorName ?? input.authorId ?? input.authorType ?? "human",
      kind: input.kind ?? "comment",
      body: input.body,
      meta: input.meta ?? {},
      externalRef: input.externalRef,
      createdAt: now,
      updatedAt: now,
    };
    this.writeComment(comment);
    this.emit("comment.add", comment);
    return comment;
  }

  listComments(issueNumber: number, limit = -1): IssueComment[] {
    return this.readAll<IssueComment>(
      "SELECT data FROM issue_comments WHERE issue_number = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
      issueNumber, limit,
    ).reverse();
  }

  private writeLink(link: ExternalLink, onConflict: string): boolean {
    return this.insert("issue_links", link, {
      id: link.id, issue_number: link.issueNumber, kind: link.kind,
      external_id: link.externalId, created_at: link.createdAt,
    }, onConflict);
  }

  private upsertLink(input: AddLinkInput): ExternalLink {
    const current = this.read<ExternalLink>(
      "SELECT data FROM issue_links WHERE issue_number = ? AND kind = ? AND external_id = ?",
      input.issueNumber, input.kind, input.externalId,
    );
    const updated: ExternalLink = {
      id: current?.id ?? newId("link"),
      issueNumber: input.issueNumber,
      kind: input.kind,
      externalId: input.externalId,
      url: input.url ?? current?.url,
      title: input.title ?? current?.title,
      meta: input.meta ?? current?.meta ?? {},
      createdAt: current?.createdAt ?? nowIso(),
    };
    this.writeLink(updated, "ON CONFLICT(issue_number, kind, external_id) DO UPDATE SET data = excluded.data");
    return updated;
  }

  addLink(input: AddLinkInput): ExternalLink {
    const link = this.transaction(() => this.upsertLink(input));
    this.emit("link.add", link);
    return link;
  }

  listLinks(issueNumber: number): ExternalLink[] {
    return this.readAll(
      "SELECT data FROM issue_links WHERE issue_number = ? ORDER BY created_at, rowid",
      issueNumber,
    );
  }

  findIssueByLink(kind: ExternalLinkKind, externalId: string): IssueRecord | null {
    return this.read(
      `SELECT issues.data FROM issue_links JOIN issues ON issues.number = issue_links.issue_number
       WHERE kind = ? AND external_id = ? ORDER BY issues.updated_at DESC, issues.number DESC LIMIT 1`,
      kind, externalId,
    );
  }

  exportIssues(): IssueExportBundle {
    return this.transaction(() => {
      const issues = this.readAll<IssueRecord>("SELECT data FROM issues ORDER BY number");
      return {
        version: 1,
        exportedAt: nowIso(),
        issues: issues.map((issue) => ({
          issue,
          comments: this.listComments(issue.number),
          links: this.listLinks(issue.number),
        })),
      };
    }, "DEFERRED");
  }

  importIssues(bundle: IssueExportBundle): { imported: number; skipped: number } {
    if (bundle.version !== 1) throw new Error("Unsupported issue export version");
    const mutations: StoreMutation[] = [];
    const { imported, skipped } = this.transaction(() => {
      const existing = this.readAll<IssueRecord>("SELECT data FROM issues");
      const byId = new Map(existing.map((issue) => [issue.id, issue.number]));
      const usedNumbers = new Set(existing.map((issue) => issue.number));
      const numberMap = new Map<number, number>();
      const pending: { entry: IssueExportBundle["issues"][number]; number: number }[] = [];
      let next = this.nextIssueNumber();
      for (const { issue } of bundle.issues) {
        if (Number.isSafeInteger(issue.number) && !byId.has(issue.id) && !usedNumbers.has(issue.number)) {
          next = Math.max(next, issue.number + 1);
        }
      }
      for (const entry of bundle.issues) {
        const issue = entry.issue;
        const existingNumber = byId.get(issue.id);
        if (existingNumber !== undefined) {
          numberMap.set(issue.number, existingNumber);
          continue;
        }
        const canKeepNumber = Number.isSafeInteger(issue.number) && issue.number > 0 && !usedNumbers.has(issue.number);
        const number = canKeepNumber ? issue.number : next++;
        if (!Number.isSafeInteger(number)) throw new Error("Issue numbering exhausted");
        numberMap.set(issue.number, number);
        usedNumbers.add(number);
        byId.set(issue.id, number);
        pending.push({ entry, number });
      }

      for (const { entry, number } of pending) {
        const remap = (source: number) => numberMap.get(source) ?? source;
        const parent = entry.issue.parentIssueNumber;
        const issue: IssueRecord = {
          ...entry.issue,
          number,
          parentIssueNumber: parent === undefined ? undefined : remap(parent),
          blockedBy: entry.issue.blockedBy.map(remap),
        };
        this.writeIssue(issue);
        mutations.push({ type: "issue.create", payload: { ...issue } });
        for (const item of entry.comments) {
          const comment = { ...item, issueNumber: number };
          if (this.writeComment(comment, "ON CONFLICT(id) DO NOTHING")) {
            mutations.push({ type: "comment.add", payload: comment });
          }
        }
        for (const item of entry.links) {
          const link = { ...item, issueNumber: number };
          if (this.writeLink(link, "ON CONFLICT DO NOTHING")) {
            mutations.push({ type: "link.add", payload: link });
          }
        }
      }
      return { imported: pending.length, skipped: bundle.issues.length - pending.length };
    });
    for (const mutation of mutations) this.onMutation?.(mutation);
    return { imported, skipped };
  }

  private writeRun(run: AgentRunRecord, onConflict?: string): void {
    this.insert("agent_runs", run, {
      id: run.id, issue_number: run.issueNumber ?? null, driver: run.driver,
      external_run_id: run.externalRunId ?? null, status: run.status, started_at: run.startedAt,
    }, onConflict);
  }

  createRun(input: Parameters<BatonStore["createRun"]>[0]): AgentRunRecord {
    const startedAt = input.startedAt ?? nowIso();
    const run = { ...input, startedAt, lastHeartbeatAt: input.lastHeartbeatAt ?? startedAt };
    this.writeRun(run);
    this.emit("run.create", run);
    return run;
  }

  getRun(runId: string): AgentRunRecord | null {
    return this.read("SELECT data FROM agent_runs WHERE id = ?", runId);
  }

  findRunByExternalId(driver: string, externalRunId: string): AgentRunRecord | null {
    return this.read(
      "SELECT data FROM agent_runs WHERE driver = ? AND external_run_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1",
      driver, externalRunId,
    );
  }

  listRuns(filter: NonNullable<Parameters<BatonStore["listRuns"]>[0]> = {}): AgentRunRecord[] {
    const conditions: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter.issueNumber !== undefined) {
      conditions.push("issue_number = ?");
      params.push(filter.issueNumber);
    }
    if (filter.status === "active") {
      conditions.push("status IN ('queued', 'running', 'needs_input')");
    } else if (filter.status && filter.status !== "all") {
      conditions.push("status = ?");
      params.push(filter.status);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    return this.readAll(`SELECT data FROM agent_runs ${where} ORDER BY started_at DESC, rowid DESC LIMIT ?`,
      ...params, filter.limit ?? -1);
  }

  updateRun(runId: string, patch: Parameters<BatonStore["updateRun"]>[1]): AgentRunRecord | null {
    const run = this.transaction(() => {
      const current = this.getRun(runId);
      if (!current) return null;
      const updated: AgentRunRecord = {
        ...current,
        issueNumber: patch.issueNumber ?? current.issueNumber,
        externalRunId: patch.externalRunId ?? current.externalRunId,
        status: patch.status ?? current.status,
        questionText: patch.questionText === undefined ? current.questionText : patch.questionText ?? undefined,
        resultSummary: patch.resultSummary ?? current.resultSummary,
        artifacts: patch.artifacts ?? current.artifacts,
        errorMessage: patch.errorMessage === undefined ? current.errorMessage : patch.errorMessage ?? undefined,
        lastHeartbeatAt: patch.lastHeartbeatAt ?? current.lastHeartbeatAt,
        remindedAt: patch.remindedAt ?? current.remindedAt,
        completedAt: patch.completedAt ?? current.completedAt,
        meta: patch.meta ?? current.meta,
      };
      this.writeRun(updated, `ON CONFLICT(id) DO UPDATE SET
        issue_number = excluded.issue_number, external_run_id = excluded.external_run_id, status = excluded.status, data = excluded.data`);
      return updated;
    });
    if (run) this.emit("run.update", run);
    return run;
  }

  private writeApproval(approval: ApprovalRecord): void {
    this.insert("approvals", approval, {
      id: approval.id, status: approval.status, expires_at: approval.expiresAt, created_at: approval.createdAt,
    });
  }

  createApproval(input: Parameters<BatonStore["createApproval"]>[0]): ApprovalRecord {
    const approval = { ...input, createdAt: input.createdAt ?? nowIso() };
    this.writeApproval(approval);
    this.emit("approval.create", approval);
    return approval;
  }

  getApproval(approvalId: string): ApprovalRecord | null {
    return this.read("SELECT data FROM approvals WHERE id = ?", approvalId);
  }

  listApprovals(status: ApprovalStatus | "all" = "all", limit = -1): ApprovalRecord[] {
    const order = "ORDER BY created_at DESC, rowid DESC LIMIT ?";
    return status === "all"
      ? this.readAll(`SELECT data FROM approvals ${order}`, limit)
      : this.readAll(`SELECT data FROM approvals WHERE status = ? ${order}`, status, limit);
  }

  transitionApprovalCas(
    approvalId: string, expectedStatus: ApprovalStatus, nextStatus: ApprovalStatus,
    patch: Parameters<BatonStore["transitionApprovalCas"]>[3] = {},
  ): ApprovalRecord | null {
    const approval = this.transaction(() => {
      const current = this.getApproval(approvalId);
      if (!current) return null;
      const updated: ApprovalRecord = {
        ...current,
        status: nextStatus,
        decidedBy: patch.decidedBy ?? current.decidedBy,
        decidedAt: patch.decidedAt ?? current.decidedAt,
        editableText: patch.editableText ?? current.editableText,
        payload: patch.payload ?? current.payload,
        result: patch.result ?? current.result,
        errorMessage: patch.errorMessage ?? current.errorMessage,
      };
      const result = this.db.prepare("UPDATE approvals SET status = ?, data = ? WHERE id = ? AND status = ?")
        .run(nextStatus, JSON.stringify(updated), approvalId, expectedStatus);
      return result.changes === 1 ? updated : null;
    });
    if (approval) this.emit("approval.update", approval);
    return approval;
  }

  expirePendingApprovals(now: string): number {
    const expired = this.readAll<ApprovalRecord>(`
      UPDATE approvals SET status = 'expired', data = json_set(data, '$.status', 'expired')
      WHERE status = 'pending' AND expires_at <= ? RETURNING data
    `, now);
    for (const approval of expired) this.emit("approval.update", approval);
    return expired.length;
  }

  hasSeenEvent(eventId: string): boolean {
    return this.db.prepare("SELECT 1 FROM seen_events WHERE event_id = ?").get(eventId) !== undefined;
  }

  private writeSeenEvent(event: SeenEvent): boolean {
    return this.insert("seen_events", event, { event_id: event.eventId }, "ON CONFLICT DO NOTHING");
  }

  markEventSeen(eventId: string, channel: ChannelKind, sourceRef: string): boolean {
    const event = { eventId, channel, sourceRef, createdAt: nowIso() };
    const inserted = this.writeSeenEvent(event);
    if (inserted) this.emit("event.seen", event);
    return inserted;
  }

  getWatermark(key: string): string | null {
    return this.read<KeyValue>("SELECT data FROM watermarks WHERE key = ?", key)?.value ?? null;
  }

  setWatermark(key: string, value: string): void {
    const record = { key, value };
    this.writeKeyValue("watermarks", record);
    this.emit("watermark.set", record);
  }

  private writeSentMessage(message: SentMessage): boolean {
    return this.insert("sent_messages", message, {
      channel: message.channel, message_id: message.messageId, created_at: message.createdAt,
    }, "ON CONFLICT DO NOTHING");
  }

  recordSentMessage(channel: ChannelKind, messageId: string, targetRef: string): void {
    const message = { channel, messageId, targetRef, createdAt: nowIso() };
    if (this.writeSentMessage(message)) this.emit("sent.record", message);
  }

  isOwnSentMessage(channel: ChannelKind, messageId: string): boolean {
    return this.db.prepare("SELECT 1 FROM sent_messages WHERE channel = ? AND message_id = ?")
      .get(channel, messageId) !== undefined;
  }

  countOutboundSince(channel: ChannelKind, sinceIso: string): number {
    const row = this.db.prepare("SELECT count(*) AS count FROM sent_messages WHERE channel = ? AND created_at >= ?")
      .get(channel, sinceIso);
    return Number(row?.count);
  }

  private writeAudit(entry: AuditRecord): void {
    this.insert("audit_log", entry, { id: entry.id, created_at: entry.createdAt });
  }

  addAudit(input: Parameters<BatonStore["addAudit"]>[0]): AuditRecord {
    const entry = { ...input, id: input.id ?? newId("audit"), createdAt: input.createdAt ?? nowIso() };
    this.writeAudit(entry);
    this.emit("audit.add", entry);
    return entry;
  }

  listAudit(limit = -1): AuditRecord[] {
    return this.readAll("SELECT data FROM audit_log ORDER BY created_at DESC, rowid DESC LIMIT ?", limit);
  }

  private writeKeyValue(table: "watermarks" | "kv_state", entry: KeyValue): void {
    this.insert(table, entry, { key: entry.key }, "ON CONFLICT(key) DO UPDATE SET data = excluded.data");
  }

  getKv(key: string): string | null {
    return this.read<KeyValue>("SELECT data FROM kv_state WHERE key = ?", key)?.value ?? null;
  }

  setKv(key: string, value: string): void {
    const record = { key, value };
    this.writeKeyValue("kv_state", record);
    this.emit("kv.set", record);
  }

  private writeNotification(event: NotificationEvent): void {
    this.insert("notifications", event, { id: event.id, created_at: event.createdAt },
      "ON CONFLICT(id) DO UPDATE SET created_at = excluded.created_at, data = excluded.data");
  }

  addNotification(event: NotificationEvent): void {
    this.writeNotification(event);
    this.emit("notification.add", event);
  }

  listNotifications(limit = -1): NotificationEvent[] {
    return this.readAll("SELECT data FROM notifications ORDER BY created_at DESC, rowid DESC LIMIT ?", limit);
  }

  hydrateSnapshot(snapshot: StoreSnapshot): void {
    this.transaction(() => {
      this.db.exec(`
        DELETE FROM issue_comments; DELETE FROM issue_links; DELETE FROM issues;
        DELETE FROM sqlite_sequence WHERE name = 'issues';
        DELETE FROM agent_runs; DELETE FROM approvals; DELETE FROM seen_events;
        DELETE FROM watermarks; DELETE FROM sent_messages; DELETE FROM audit_log;
        DELETE FROM kv_state; DELETE FROM notifications;
      `);
      for (const issue of snapshot.issues) this.writeIssue(issue);
      for (const comment of snapshot.issue_comments) this.writeComment(comment);
      for (const link of snapshot.issue_links) this.writeLink(link, "");
      for (const run of snapshot.agent_runs) this.writeRun(run);
      for (const approval of snapshot.approvals) this.writeApproval(approval);
      for (const event of snapshot.seen_events) this.writeSeenEvent(event);
      for (const entry of snapshot.watermarks) this.writeKeyValue("watermarks", entry);
      for (const message of snapshot.sent_messages) this.writeSentMessage(message);
      for (const entry of snapshot.audit_log) this.writeAudit(entry);
      for (const entry of snapshot.kv_state) this.writeKeyValue("kv_state", entry);
      for (const notification of snapshot.notifications) this.writeNotification(notification);
    });
  }
}
