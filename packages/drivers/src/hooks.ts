import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  AgentArtifact, AgentDriver, DispatchCallbacks, DispatchHandle, DispatchRequest,
  DriverDoctorReport, DriversConfig, NormalizedHookEvent,
} from "@baton-sh/core";
import { expandHome, quoteShellArgument } from "./cli.js";

export type HookTarget = Exclude<NormalizedHookEvent["source"], "generic">;
type EventType = NormalizedHookEvent["eventType"];
type JsonObject = Record<string, unknown>;

const hookEvents = {
  claude: {
    SessionStart: "started", Notification: "needs_input", Stop: "completed", SubagentStop: "completed",
    PostToolUseFailure: "failed",
  },
  codex: { "agent-turn-complete": "completed", "approval-requested": "needs_input" },
  gemini: { SessionStart: "started", Notification: "needs_input", AfterAgent: "completed" },
} satisfies Record<HookTarget, Record<string, EventType>>;

function object(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

function string(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === "string" && value.trim() !== "");
}

function issueNumber(value: unknown): number | undefined {
  const number = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return typeof number === "number" && Number.isSafeInteger(number) && number > 0 ? number : undefined;
}

function eventType(value: unknown): EventType | undefined {
  switch (value) {
    case "started": case "progress": case "needs_input": case "completed": case "failed": return value;
    default: return undefined;
  }
}

function artifactList(value: unknown): AgentArtifact[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((entry): AgentArtifact[] => {
    const { kind, label, uri } = object(entry) ?? {};
    if (typeof label !== "string" || typeof uri !== "string") return [];
    switch (kind) {
      case "pr": case "commit": case "file": case "url": case "diff": case "log": return [{ kind, label, uri }];
      default: return [];
    }
  });
}

export function normalizeHookPayload(
  source: NormalizedHookEvent["source"], rawPayload: unknown, env: NodeJS.ProcessEnv = process.env,
): NormalizedHookEvent {
  const raw = object(rawPayload);
  if (!raw) throw new Error("Hook payload must be a JSON object.");
  const runId = string(raw.runId, raw.run_id, env.BATON_RUN_ID);
  const sessionId = string(raw.sessionId, raw.session_id, raw["thread-id"], raw.threadId, runId);
  if (!sessionId) throw new Error("Hook payload must identify a session, thread, or Baton run.");
  const name = source === "generic"
    ? string(raw.eventType, raw.event_type)
    : source === "codex" ? string(raw.type) : string(raw.hook_event_name);
  const known = source === "generic" ? name : (hookEvents[source] as Record<string, EventType>)[name ?? ""];
  const type = eventType(known) ?? "progress";
  const title = string(raw.title, object(raw.tool_input)?.description);
  const message = string(
    raw.message, raw["last-assistant-message"], raw.last_assistant_message, raw.prompt_response,
    raw.error, raw.notification_type, title, name,
  ) ?? "Agent hook received.";
  const timestamp = string(raw.timestamp);
  return {
    source, sessionId, eventType: type, cwd: string(raw.cwd), title, message,
    issueNumber: issueNumber(raw.issueNumber ?? raw.issue_number) ?? issueNumber(env.BATON_ISSUE),
    runId, artifacts: artifactList(raw.artifacts), raw,
    timestamp: timestamp && Number.isFinite(Date.parse(timestamp)) ? timestamp : new Date().toISOString(),
  };
}

export interface InstallAgentHookOptions {
  dryRun?: boolean;
  configPath?: string;
  batonBin?: string;
}

export interface InstallAgentHookResult {
  target: HookTarget;
  configPath: string;
  changed: boolean;
  dryRun: boolean;
  snippet: string;
  preview: string;
}

const configPaths: Record<HookTarget, string> = {
  claude: "~/.claude/settings.json",
  codex: "~/.codex/config.toml",
  gemini: "~/.gemini/settings.json",
};

function jsonHookSettings(before: string, target: Exclude<HookTarget, "codex">, command: string) {
  const config = object(before.trim() ? JSON.parse(before) : {});
  if (!config) throw new Error("Hook settings must contain a JSON object.");
  const hooks = object(config.hooks ?? {});
  if (!hooks) throw new Error("Existing hook settings must contain a hooks object.");
  const snippet: JsonObject = {};
  let changed = false;
  for (const name of Object.keys(hookEvents[target])) {
    const hook = { hooks: [{ type: "command", command: command + " > /dev/null" }] };
    snippet[name] = [hook];
    const groups = hooks[name] ?? [];
    if (!Array.isArray(groups)) throw new Error(`Existing ${name} hooks must be an array.`);
    const installed = groups.some((entry) => {
      const commands = object(entry)?.hooks;
      return Array.isArray(commands) && commands.some((item) => {
        const existing = object(item)?.command;
        return existing === command || existing === hook.hooks[0].command;
      });
    });
    if (!installed) {
      hooks[name] = [...groups, hook];
      changed = true;
    }
  }
  config.hooks = hooks;
  return { snippet: JSON.stringify({ hooks: snippet }, null, 2), preview: changed ? JSON.stringify(config, null, 2) + "\n" : before };
}

function findFirstTomlTableLine(lines: string[]): number {
  let multiQuote: '"""' | "'''" | null = null;
  let bracketDepth = 0;
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (!multiQuote && bracketDepth === 0 && /^\s*\[\[?[^\]]+\]\]?\s*(?:#.*)?$/.test(line)) {
      return idx;
    }
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (multiQuote) {
        if (multiQuote === '"""' && ch === "\\") {
          i++;
          continue;
        }
        if (line.startsWith(multiQuote, i)) {
          multiQuote = null;
          i += 2;
        }
        continue;
      }
      if (inDouble) {
        if (ch === "\\") {
          i++;
        } else if (ch === '"') {
          inDouble = false;
        }
        continue;
      }
      if (inSingle) {
        if (ch === "'") inSingle = false;
        continue;
      }
      if (ch === "#") break;
      if (line.startsWith('"""', i)) {
        multiQuote = '"""';
        i += 2;
      } else if (line.startsWith("'''", i)) {
        multiQuote = "'''";
        i += 2;
      } else if (ch === '"') {
        inDouble = true;
      } else if (ch === "'") {
        inSingle = true;
      } else if (ch === "[" || ch === "{") {
        bracketDepth++;
      } else if (ch === "]" || ch === "}") {
        bracketDepth = Math.max(0, bracketDepth - 1);
      }
    }
  }
  return -1;
}

function codexNotifySettings(before: string, batonBin: string) {
  // Codex passes the payload as an argument; forward it unchanged to the ingest command's stdin.
  const relay = `printf '%s\\n' "$1" | "$0" hook ingest --source codex`;
  const snippet = `notify = ${JSON.stringify(["sh", "-c", relay, batonBin])}`;
  const lines = before.split(/\r?\n/);
  const table = findFirstTomlTableLine(lines);
  const rootLines = table < 0 ? lines : lines.slice(0, table);
  const notifyKey = /^\s*(?:notify|"notify"|'notify')\s*(?:=|\.)/;
  const existing = rootLines.some((line) => notifyKey.test(line))
    || lines.some((line) => /^\s*\[\[?\s*(?:notify|"notify"|'notify')\s*(?:\]|\.)/.test(line));
  if (existing) {
    // Codex allows one notify command. Preserve it and provide the Baton entry for manual chaining.
    return { snippet, preview: before };
  }
  const newline = before.includes("\r\n") ? "\r\n" : "\n";
  return { snippet, preview: snippet + newline + (before ? newline + before : "") };
}

function writeConfig(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.baton-hook-${randomUUID()}.tmp`);
  try {
    let mode = 0o600;
    try {
      mode = statSync(path).mode & 0o777;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    writeFileSync(tmp, content, { flag: "wx", mode });
    renameSync(tmp, path);
  } finally {
    try {
      unlinkSync(tmp);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

export function installAgentHook(target: HookTarget, options: InstallAgentHookOptions = {}): InstallAgentHookResult {
  const configPath = expandHome(options.configPath ?? configPaths[target]);
  const batonBin = options.batonBin ?? "baton";
  const dryRun = options.dryRun ?? false;
  if (!batonBin || /[\r\n\0]/.test(batonBin)) throw new Error("Invalid Baton command path.");
  let before = "";
  let path = configPath;
  try {
    path = realpathSync(configPath);
    before = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (lstatSync(configPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error("The hook settings file is a symbolic link whose destination is missing.");
    }
  }
  const command = `${/^[\w./-]+$/.test(batonBin) ? batonBin : quoteShellArgument(batonBin)} hook ingest --source ${target}`;
  // Preserve the UTF-8 BOM, if present.
  const bom = before.startsWith("\uFEFF") ? "\uFEFF" : "";
  const text = before.slice(bom.length);
  const { snippet, preview: updated } = target === "codex"
    ? codexNotifySettings(text, batonBin) : jsonHookSettings(text, target, command);
  const preview = bom + updated;
  const changed = before !== preview;
  if (changed && !dryRun) writeConfig(path, preview);
  return { target, configPath, changed, dryRun, snippet, preview };
}

export class HookDriver implements AgentDriver {
  readonly kind = "hook";
  readonly displayName = "Agent lifecycle hooks";

  constructor(private readonly config: Pick<DriversConfig["hooks"], "enabled"> = { enabled: true }) {}

  async doctor(): Promise<DriverDoctorReport> {
    return {
      driver: this.kind, available: this.config.enabled, warnings: [],
      targets: [...Object.keys(configPaths), "generic"].map((id) => ({
        id, name: id, status: this.config.enabled ? "available" : "disabled",
      })),
    };
  }

  async dispatch(req: DispatchRequest, callbacks: DispatchCallbacks): Promise<DispatchHandle> {
    if (!this.config.enabled) throw new Error("Hook ingestion is disabled.");
    const externalRunId = req.externalThreadId ?? req.runId;
    await callbacks.onEvent({
      runId: req.runId, externalRunId, type: "started", timestamp: new Date().toISOString(),
    });
    return { externalRunId, status: "running", async: true };
  }
}
