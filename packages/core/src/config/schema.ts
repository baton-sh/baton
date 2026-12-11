import { z } from "zod";
import type { BatonConfig } from "../types/config.js";

const driver = z.enum(["t3", "acp", "a2a", "cli", "hook"]);
const positiveInt = z.number().int().positive();
const strings = z.array(z.string());
const nonEmpty = z.string().min(1);
const envKey = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Invalid environment variable name");

const workspace = z.object({
  id: nonEmpty,
  name: nonEmpty,
  path: nonEmpty,
  aliases: strings.default([]),
  keywords: strings.default([]),
  defaultDriver: driver.default("t3"),
  defaultTarget: z.string().optional(),
  workflows: strings.default([]),
  environmentId: z.string().optional(),
  enabled: z.boolean().default(true),
});

const routine = z.object({
  id: nonEmpty,
  name: nonEmpty,
  cron: nonEmpty,
  enabled: z.boolean().default(true),
  action: z.enum(["issue_digest", "stuck_runs_check", "channel_scan", "create_issue_and_dispatch"]),
  workspaceId: z.string().optional(),
  driver: driver.optional(),
  target: z.string().optional(),
  prompt: z.string().optional(),
  notifyChannels: strings.optional(),
});

const cliAgent = z.object({
  id: nonEmpty,
  name: nonEmpty,
  command: nonEmpty,
  args: strings.default([]),
  cwd: z.string().optional(),
  sshHost: z.string().optional(),
});

export const BatonConfigSchema = z.object({
  appName: nonEmpty.default("baton"),
  configDir: nonEmpty.default("~/.config/baton"),
  dataDir: nonEmpty.default("./data"),
  logLevel: z.enum(["debug", "info", "warn", "error"]).default("info"),
  storage: z.object({
    driver: z.enum(["sqlite", "postgres"]).default("sqlite"),
    sqlitePath: nonEmpty.default("./data/baton.sqlite"),
    postgresUrlEnv: nonEmpty.default("BATON_PG_URL"),
    postgresSchema: z.string().max(63).regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/).default("baton"),
    postgresSslMode: z.enum(["disable", "prefer", "require"]).default("prefer"),
  }).default({}),
  web: z.object({
    enabled: z.boolean().default(true),
    host: nonEmpty.default("127.0.0.1"),
    port: positiveInt.max(65535).default(8799),
    authTokenEnv: nonEmpty.optional(),
  }).default({}),
  mcp: z.object({
    enabled: z.boolean().default(true),
    httpPath: z.string().startsWith("/").default("/mcp"),
    authTokenEnv: nonEmpty.optional(),
  }).default({}),
  policy: z.object({
    mode: z.enum(["observe_only", "draft_confirm", "semi_auto", "auto_safe"]).default("draft_confirm"),
    coldStartStrategy: z.enum(["mark_latest", "backfill_recent"]).default("mark_latest"),
    approvalTtlMinutes: positiveInt.default(60),
    maxOutboundPerHour: z.number().int().nonnegative().default(30),
    signatureSuffix: z.string().optional(),
    highRiskActions: strings.default([
      "im.send", "calendar.create", "calendar.update", "calendar.delete",
      "docs.overwrite", "task.delete", "base.delete",
    ]),
  }).default({}),
  triage: z.object({
    provider: z.enum(["auto", "openai", "anthropic", "gemini", "local-cli", "rules"]).default("auto"),
    model: z.string().optional(),
    baseUrl: z.string().url().optional(),
    apiKeyEnv: nonEmpty.optional(),
    timeoutMs: positiveInt.default(20_000),
    autoCreateIssue: z.boolean().default(true),
    autoDispatch: z.boolean().default(false),
    localCliCommand: strings.optional(),
    personaPath: nonEmpty.optional(),
  }).default({}),
  drivers: z.object({
    defaultDriver: driver.default("t3"),
    maxConcurrentRuns: positiveInt.default(4),
    maxConcurrentPerWorkspace: positiveInt.default(2),
    t3: z.object({
      enabled: z.boolean().default(true),
      binary: nonEmpty.default("t3"),
      homeDir: nonEmpty.default("~/.t3"),
      autoDiscover: z.boolean().default(true),
      pollIntervalSeconds: positiveInt.default(10),
    }).default({}),
    acp: z.object({
      enabled: z.boolean().default(true),
      agents: z.array(cliAgent.extend({
        env: z.record(envKey, z.string()).optional(),
        autoApprovePermissions: z.boolean().default(false),
      })).default([]),
    }).default({}),
    a2a: z.object({
      enabled: z.boolean().default(true),
      agents: z.array(z.object({
        id: nonEmpty,
        name: nonEmpty,
        baseUrl: z.string().url(),
        authTokenEnv: nonEmpty.optional(),
        timeoutMs: positiveInt.default(60_000),
      })).default([]),
    }).default({}),
    cli: z.object({
      enabled: z.boolean().default(true),
      agents: z.array(cliAgent.extend({
        timeoutMs: positiveInt.default(600_000),
      })).default([]),
    }).default({}),
    hooks: z.object({
      enabled: z.boolean().default(true),
      autoCreateIssueOnOrphanHook: z.boolean().default(false),
    }).default({}),
  }).default({}),
  notify: z.object({
    enabled: z.boolean().default(true),
    remindNeedsInputAfterSeconds: positiveInt.default(300),
    remindStaleRunningAfterSeconds: positiveInt.default(1800),
    channels: strings.default(["lark"]),
    desktop: z.boolean().default(false),
    ntfy: z.object({
      enabled: z.boolean().default(false),
      url: z.string().url(),
      topic: nonEmpty,
      tokenEnv: nonEmpty.optional(),
    }).optional(),
    bark: z.object({
      enabled: z.boolean().default(false),
      serverUrl: z.string().url(),
      deviceKeyEnv: nonEmpty,
    }).optional(),
    webhooks: z.array(z.object({
      id: nonEmpty,
      url: z.string().url(),
      secretEnv: nonEmpty.optional(),
      events: strings.default([]),
    })).default([]),
  }).default({}),
  channels: z.object({
    lark: z.object({
      enabled: z.boolean().default(false),
      binary: nonEmpty.default("lark-cli"),
      identity: z.enum(["user", "bot"]).default("user"),
      allowBotFallbackOnMissingUserSendScope: z.boolean().default(false),
      noProxy: z.boolean().default(true),
      ownerOpenId: nonEmpty.optional(),
      eventBusEnabled: z.boolean().default(true),
      pollIntervals: z.object({
        imSeconds: positiveInt.default(20),
        calendarSeconds: positiveInt.default(120),
        taskSeconds: positiveInt.default(60),
        baseSeconds: positiveInt.default(120),
        docsSeconds: positiveInt.default(90),
      }).default({}),
      watchedChats: z.array(z.object({
        chatId: nonEmpty,
        name: z.string().optional(),
        workspaceId: nonEmpty.optional(),
        engageMode: z.enum(["mention_only", "all", "disabled"]).default("mention_only"),
      })).default([]),
      watchedDocs: z.array(z.object({
        token: nonEmpty,
        fileType: z.enum(["docx", "doc", "sheet", "bitable", "wiki", "file"]),
        title: z.string().optional(),
        workspaceId: nonEmpty.optional(),
      })).default([]),
      watchedBases: z.array(z.object({
        baseToken: nonEmpty,
        tableId: nonEmpty,
        title: z.string().optional(),
        workspaceId: nonEmpty.optional(),
      })).default([]),
      watchedTasklists: strings.default([]),
      calendarId: nonEmpty.default("primary"),
    }).default({}),
  }).default({}),
  workspaces: z.array(workspace).default([]),
  routines: z.array(routine).default([]),
}) satisfies z.ZodType<BatonConfig, z.ZodTypeDef, unknown>;
