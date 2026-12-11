import { Pool } from "pg";
import type { StorageConfig } from "../types/config.js";
import type { BatonStore, StoreMutation } from "../types/store.js";
import { redactSecrets } from "../utils/redaction.js";
import { SQLiteStore, type StoreSnapshot } from "./sqlite.js";

interface Queryable {
  query(sql: string, parameters?: unknown[]): Promise<{
    rows: Record<string, unknown>[];
    rowCount?: number | null;
  }>;
}

interface PostgresPool extends Queryable {
  connect?(): Promise<Queryable & { release(): void }>;
  end(): Promise<void>;
}

interface PostgresOptions {
  connectionString?: string;
  pool?: PostgresPool;
}

type Table = keyof StoreSnapshot;

const tableForMutation: Record<StoreMutation["type"], Table> = {
  "issue.create": "issues",
  "issue.update": "issues",
  "comment.add": "issue_comments",
  "link.add": "issue_links",
  "run.create": "agent_runs",
  "run.update": "agent_runs",
  "approval.create": "approvals",
  "approval.update": "approvals",
  "event.seen": "seen_events",
  "watermark.set": "watermarks",
  "sent.record": "sent_messages",
  "audit.add": "audit_log",
  "kv.set": "kv_state",
  "notification.add": "notifications",
};

const idColumn = { id: "TEXT" };
const keyColumn = { key: "TEXT" };
const tables = {
  issues: {
    columns: { number: "BIGINT", id: "TEXT" },
    key: ["number"],
  },
  issue_comments: {
    columns: { ...idColumn, issue_number: "BIGINT" },
    key: ["id"],
  },
  issue_links: {
    columns: { ...idColumn, issue_number: "BIGINT", kind: "TEXT", external_id: "TEXT" },
    key: ["issue_number", "kind", "external_id"],
  },
  agent_runs: { columns: idColumn, key: ["id"] },
  approvals: { columns: idColumn, key: ["id"] },
  seen_events: { columns: { event_id: "TEXT" }, key: ["event_id"] },
  watermarks: { columns: keyColumn, key: ["key"] },
  sent_messages: {
    columns: { channel: "TEXT", message_id: "TEXT" },
    key: ["channel", "message_id"],
  },
  audit_log: { columns: idColumn, key: ["id"] },
  kv_state: { columns: keyColumn, key: ["key"] },
  notifications: { columns: idColumn, key: ["id"] },
} satisfies Record<Table, { columns: Record<string, string>; key: string[] }>;

const tableNames = Object.keys(tables) as Table[];

const recordField: Record<string, string> = {
  issue_number: "issueNumber",
  external_id: "externalId",
  event_id: "eventId",
  message_id: "messageId",
};

/**
 * The synchronous cache belongs to one writer process. Its queued writes become
 * durable in PostgreSQL when replication succeeds.
 */
export class PostgresStore implements BatonStore {
  readonly driver = "postgres";
  private readonly cache = new SQLiteStore(":memory:", { onMutation: (mutation) => this.enqueue(mutation) });
  private readonly pending: StoreMutation[] = [];
  private readonly connectionString?: string;
  private readonly schema: string;
  private readonly sslMode: StorageConfig["postgresSslMode"];
  private pool?: PostgresPool;
  private initialization?: Promise<void>;
  private replication?: Promise<void>;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private retryDelayMs = 1_000;
  private closing?: Promise<void>;
  private lastReplicationError?: string;

  constructor(config: StorageConfig, private readonly options: PostgresOptions = {}) {
    this.schema = config.postgresSchema;
    this.sslMode = config.postgresSslMode;
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(this.schema) || this.schema.length > 63) {
      throw new Error("Invalid PostgreSQL schema identifier");
    }
    this.connectionString = options.connectionString ??
      (process.env[config.postgresUrlEnv] || process.env.DATABASE_URL);
  }

  private name(table: Table): string {
    return `"${this.schema}".${table}`;
  }

  private makePool(ssl: boolean): PostgresPool {
    if (!this.connectionString) throw new Error("PostgreSQL connection URL is missing");
    let url: URL;
    try {
      url = new URL(this.connectionString);
    } catch {
      throw new Error("Invalid PostgreSQL connection URL");
    }
    if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
      throw new Error("Invalid PostgreSQL connection URL protocol");
    }
    for (const key of ["ssl", "sslmode", "uselibpqcompat"]) url.searchParams.delete(key);
    if (!ssl) {
      for (const key of ["sslcert", "sslkey", "sslrootcert"]) url.searchParams.delete(key);
    }
    const pool = new Pool({ connectionString: url.toString(), ssl });
    // Idle clients may emit error events after a disconnect. Pool replaces them on the next query.
    pool.on("error", () => {});
    return pool;
  }

  private safeError(error: unknown): string {
    let message = error instanceof Error ? error.message : String(error);
    if (this.connectionString) {
      message = message.split(this.connectionString).join("[connection URL redacted]");
      try {
        const url = new URL(this.connectionString);
        const secrets = [url.password, url.searchParams.get("password")];
        for (const secret of secrets) {
          if (!secret) continue;
          message = message.split(secret).join("***");
          try {
            message = message.split(decodeURIComponent(secret)).join("***");
          } catch {
            // URL passwords can contain a literal percent.
          }
        }
      } catch {
        // The connection URL itself was already removed above.
      }
    }
    return redactSecrets(message) || "PostgreSQL operation failed";
  }

  private async openPool(): Promise<PostgresPool> {
    if (this.options.pool) return this.options.pool;
    const pool = this.makePool(this.sslMode !== "disable");
    try {
      await pool.query("SELECT 1");
      return pool;
    } catch (error) {
      await pool.end();
      if (this.sslMode === "prefer" && error instanceof Error &&
          error.message === "The server does not support SSL connections") {
        return this.makePool(false);
      }
      throw error;
    }
  }

  async init(): Promise<void> {
    if (this.closing) throw new Error("PostgreSQL store is closed");
    this.initialization ??= this.start().catch(async (error) => {
      try {
        await this.cache.close();
        if (this.pool && !this.options.pool) await this.pool.end();
      } finally {
        this.pool = undefined;
        this.initialization = undefined;
        throw new Error(this.safeError(error));
      }
    });
    await this.initialization;
  }

  private async start(): Promise<void> {
    const pool = await this.openPool();
    this.pool = pool;
    await pool.query(`CREATE SCHEMA IF NOT EXISTS "${this.schema}"`);
    for (const table of tableNames) {
      const { columns, key } = tables[table];
      const definitions = Object.entries(columns).map(([name, type]) => `${name} ${type} NOT NULL`);
      definitions.push("ordinal BIGINT GENERATED ALWAYS AS IDENTITY", "data JSONB NOT NULL");
      definitions.push(`PRIMARY KEY (${key.join(", ")})`);
      if (table === "issues" || table === "issue_links") definitions.push("UNIQUE (id)");
      if (table === "issue_comments" || table === "issue_links") {
        definitions.push(`FOREIGN KEY (issue_number) REFERENCES ${this.name("issues")}(number)`);
      }
      await pool.query(`CREATE TABLE IF NOT EXISTS ${this.name(table)} (${definitions.join(", ")})`);
    }
    await pool.query(`CREATE INDEX IF NOT EXISTS links_by_external_id ON ${this.name("issue_links")}(kind, external_id)`);
    const snapshot = await this.readSnapshot(pool);
    await this.cache.init();
    this.cache.hydrateSnapshot(snapshot);
  }

  private async readSnapshot(pool: PostgresPool): Promise<StoreSnapshot> {
    const client = await pool.connect?.();
    const snapshot = {} as StoreSnapshot;
    try {
      if (client) await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY");
      const connection = client ?? pool;
      const readTable = async <T extends Table>(table: T): Promise<void> => {
        const { rows } = await connection.query(`SELECT data FROM ${this.name(table)} ORDER BY ordinal`);
        snapshot[table] = rows.map(({ data }) => typeof data === "string" ? JSON.parse(data) : data) as StoreSnapshot[T];
      };
      for (const table of tableNames) await readTable(table);
      if (client) await client.query("COMMIT");
      return snapshot;
    } catch (error) {
      if (client) await client.query("ROLLBACK");
      throw error;
    } finally {
      client?.release();
    }
  }

  private enqueue(mutation: StoreMutation): void {
    this.pending.push({ type: mutation.type, payload: JSON.parse(JSON.stringify(mutation.payload)) });
    if (!this.lastReplicationError && !this.retryTimer) void this.replicate().catch(() => {});
  }

  private scheduleRetry(): void {
    if (this.closing || this.retryTimer || !this.pending.length) return;
    const delay = this.retryDelayMs;
    this.retryDelayMs = Math.min(30_000, this.retryDelayMs * 2);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (!this.closing && this.pending.length) {
        void this.replicate().catch(() => {});
      }
    }, delay);
    this.retryTimer.unref();
  }

  private async write(mutation: StoreMutation): Promise<void> {
    const pool = this.pool;
    if (!pool) throw new Error("PostgreSQL store has not been initialized");
    const table = tableForMutation[mutation.type];
    const { columns, key } = tables[table];
    const names = Object.keys(columns);
    const values = names.map((name) => mutation.payload[recordField[name] ?? name]);
    const placeholders = [...names.keys(), names.length].map((index) => `$${index + 1}`);
    const name = this.name(table);
    const sameIssue = table === "issues" ? " WHERE stored.id = EXCLUDED.id" : "";
    const result = await pool.query(
      `INSERT INTO ${name} AS stored (${[...names, "data"].join(", ")})
       VALUES (${placeholders.join(", ")})
       ON CONFLICT (${key.join(", ")}) DO UPDATE SET data = EXCLUDED.data${sameIssue}`,
      [...values, JSON.stringify(mutation.payload)],
    );
    if (result.rowCount === 0) throw new Error(`Conflicting PostgreSQL record in ${table}`);
  }

  private replicate(): Promise<void> {
    this.replication ??= (async () => {
      try {
        while (this.pending.length) {
          await this.write(this.pending[0]);
          this.pending.shift();
          this.retryDelayMs = 1_000;
        }
        this.lastReplicationError = undefined;
      } catch (error) {
        this.lastReplicationError = this.safeError(error);
        this.scheduleRetry();
        throw new Error(this.lastReplicationError);
      }
    })().finally(() => {
      this.replication = undefined;
      if (this.pending.length && !this.lastReplicationError) void this.replicate().catch(() => {});
    });
    return this.replication;
  }

  async flush(): Promise<void> {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    while (this.replication || this.pending.length) await this.replicate();
  }

  async health(): Promise<{ healthy: boolean; details: Record<string, unknown> }> {
    let error: string | undefined;
    try {
      if (!this.pool) throw new Error("PostgreSQL store has not been initialized");
      await this.pool.query("SELECT 1");
    } catch (reason) {
      error = this.safeError(reason);
    }
    return {
      healthy: !error && !this.lastReplicationError,
      details: {
        schema: this.schema,
        sslMode: this.sslMode,
        pendingWrites: this.pending.length,
        lastReplicationError: this.lastReplicationError ?? null,
        ...(error ? { error } : {}),
      },
    };
  }

  async close(): Promise<void> {
    this.closing ??= this.shutdown();
    await this.closing;
  }

  private async shutdown(): Promise<void> {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    await this.initialization?.catch(() => {});
    const pool = this.pool ?? this.options.pool;
    try {
      await this.cache.close();
      await this.flush();
    } finally {
      this.pool = undefined;
      try {
        await pool?.end();
      } catch (error) {
        throw new Error(this.safeError(error));
      }
    }
  }

  createIssue = this.cache.createIssue.bind(this.cache);
  getIssue = this.cache.getIssue.bind(this.cache);
  listIssues = this.cache.listIssues.bind(this.cache);
  updateIssue = this.cache.updateIssue.bind(this.cache);
  addComment = this.cache.addComment.bind(this.cache);
  listComments = this.cache.listComments.bind(this.cache);
  addLink = this.cache.addLink.bind(this.cache);
  listLinks = this.cache.listLinks.bind(this.cache);
  findIssueByLink = this.cache.findIssueByLink.bind(this.cache);
  exportIssues = this.cache.exportIssues.bind(this.cache);
  importIssues = this.cache.importIssues.bind(this.cache);

  createRun = this.cache.createRun.bind(this.cache);
  getRun = this.cache.getRun.bind(this.cache);
  findRunByExternalId = this.cache.findRunByExternalId.bind(this.cache);
  listRuns = this.cache.listRuns.bind(this.cache);
  updateRun = this.cache.updateRun.bind(this.cache);

  createApproval = this.cache.createApproval.bind(this.cache);
  getApproval = this.cache.getApproval.bind(this.cache);
  listApprovals = this.cache.listApprovals.bind(this.cache);
  transitionApprovalCas = this.cache.transitionApprovalCas.bind(this.cache);
  expirePendingApprovals = this.cache.expirePendingApprovals.bind(this.cache);

  hasSeenEvent = this.cache.hasSeenEvent.bind(this.cache);
  markEventSeen = this.cache.markEventSeen.bind(this.cache);
  getWatermark = this.cache.getWatermark.bind(this.cache);
  setWatermark = this.cache.setWatermark.bind(this.cache);
  recordSentMessage = this.cache.recordSentMessage.bind(this.cache);
  isOwnSentMessage = this.cache.isOwnSentMessage.bind(this.cache);
  countOutboundSince = this.cache.countOutboundSince.bind(this.cache);

  addAudit = this.cache.addAudit.bind(this.cache);
  listAudit = this.cache.listAudit.bind(this.cache);
  getKv = this.cache.getKv.bind(this.cache);
  setKv = this.cache.setKv.bind(this.cache);
  addNotification = this.cache.addNotification.bind(this.cache);
  listNotifications = this.cache.listNotifications.bind(this.cache);
}
