import { redactObject, redactSecrets } from "./redaction.js";

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface Logger {
  debug(msg: string, meta?: Record<string, unknown>): void;
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
}

export function createLogger(
  scope: string,
  level: LogLevel = "info",
  options?: { stderrOnly?: boolean },
): Logger {
  const minRank = LEVEL_RANK[level] ?? LEVEL_RANK.info;
  const stderrOnly = Boolean(options?.stderrOnly);
  const emit = (lvl: LogLevel, msg: string, meta?: Record<string, unknown>) => {
    if (LEVEL_RANK[lvl] < minRank) return;
    const ts = new Date().toISOString();
    const safeMsg = redactSecrets(msg);
    const suffix = meta && Object.keys(meta).length > 0 ? ` ${JSON.stringify(redactObject(meta))}` : "";
    const line = `[${ts}] [${lvl.toUpperCase()}] [${scope}] ${safeMsg}${suffix}`;
    if (stderrOnly || lvl === "error") {
      console.error(line);
    } else if (lvl === "warn") {
      console.warn(line);
    } else {
      console.log(line);
    }
  };
  return {
    debug: (msg, meta) => emit("debug", msg, meta),
    info: (msg, meta) => emit("info", msg, meta),
    warn: (msg, meta) => emit("warn", msg, meta),
    error: (msg, meta) => emit("error", msg, meta),
  };
}
