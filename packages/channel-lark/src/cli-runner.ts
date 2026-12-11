import { spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { redactObject, redactSecrets } from "@baton-sh/core";

export type LarkIdentity = "user" | "bot";
export const USER_SEND_SCOPE = "im:message.send_as_user";
export const USER_SEND_SCOPE_REMEDIATION = 'lark-cli auth login --scope "im:message.send_as_user" --no-wait --json';

export interface LarkProcess {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  once(event: "error", listener: (error: Error) => void): void;
  once(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  kill(signal: NodeJS.Signals): boolean;
}

export type LarkSpawn = (
  binary: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv },
) => LarkProcess;

export interface LarkCliRunnerOptions {
  binary?: string;
  identity?: LarkIdentity;
  noProxy?: boolean;
  timeoutMs?: number;
  spawn?: LarkSpawn;
}

export interface LarkRunOptions {
  identity?: LarkIdentity;
  stdin?: string;
  dryRun?: boolean;
  confirmed?: boolean;
}

export interface LarkRunner {
  runData<T>(args: readonly string[], options?: LarkRunOptions): Promise<T>;
  version(): Promise<string>;
  spawnEvent(args: readonly string[]): LarkProcess;
}

export class LarkCliError extends Error {
  constructor(
    message: string,
    readonly exitCode: number | null,
    readonly detail?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "LarkCliError";
  }
}

export class LarkConfirmationRequired extends LarkCliError {
  readonly requiresConfirm = true;

  constructor(message = "Lark CLI requires confirmation", detail?: Record<string, unknown>) {
    super(message, 10, detail);
    this.name = "LarkConfirmationRequired";
  }
}

export class LarkMissingScopeError extends LarkCliError {
  constructor(message: string, exitCode: number | null, readonly missingScopes: string[]) {
    super(missingScopes.includes(USER_SEND_SCOPE) ? `${message}. ${USER_SEND_SCOPE_REMEDIATION}` : message, exitCode);
    this.name = "LarkMissingScopeError";
  }
}

export function larkObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function larkString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function parseJson(input: string): unknown {
  try {
    return JSON.parse(input);
  } catch {
    return undefined;
  }
}

export function larkArgs(
  command: readonly string[],
  flags: Record<string, string | number | boolean | undefined>,
): string[] {
  const args = [...command];
  for (const [flag, value] of Object.entries(flags)) {
    if (value === undefined) continue;
    if (value === true) args.push(flag);
    else if (value === false || (typeof value === "string" && value.startsWith("-") && value !== "-")) {
      args.push(`${flag}=${value}`);
    } else args.push(flag, String(value));
  }
  return args;
}

export function stringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  return larkString(value)?.split(/[\s,]+/).filter(Boolean) ?? [];
}

export function errorText(error: unknown): string {
  return redactDiagnostic(error instanceof Error ? error.message : String(error));
}

function redactDiagnostic(value: string): string {
  return redactSecrets(value)
    .replace(/(["'](?:[\w-]*(?:secret|token|password|api[_-]?key|authorization))["']\s*:\s*["'])[^"']+(?=["'])/gi, "$1***")
    .replace(/(--[\w-]*(?:token|secret|password|api-key)(?:=|\s+))\S+/gi, "$1***");
}

function redactDetail(detail?: Record<string, unknown>): Record<string, unknown> | undefined {
  const safe = redactObject(detail);
  if (!safe) return undefined;
  for (const key of ["message", "hint", "remediation_command"]) {
    const value = larkString(safe[key]);
    if (value) safe[key] = redactDiagnostic(value);
  }
  return safe;
}

function cliError(stderr: string): Record<string, unknown> | undefined {
  const start = stderr.search(/(?:^|\n)\s*\{/);
  const output = larkObject(parseJson(stderr)) ??
    (start >= 0 ? larkObject(parseJson(stderr.slice(start))) : undefined);
  return larkObject(output?.error);
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.some((arg) => arg === flag || arg.startsWith(`${flag}=`));
}

const defaultSpawn: LarkSpawn = (binary, args, { env }) =>
  spawn(binary, args, { env, shell: false, stdio: "pipe" });

export class LarkCliRunner implements LarkRunner {
  readonly defaultIdentity: LarkIdentity;

  constructor(private readonly config: LarkCliRunnerOptions = {}) {
    this.defaultIdentity = config.identity ?? "user";
  }

  async version(): Promise<string> {
    const result = await this.execute(["--version"]);
    if (result.exitCode !== 0 || !result.stdout.trim()) {
      throw new LarkCliError("Unable to read the Lark CLI version", result.exitCode);
    }
    return redactDiagnostic(result.stdout.trim());
  }

  async runData<T>(args: readonly string[], options: LarkRunOptions = {}): Promise<T> {
    const argv = [...args];
    const isEvent = argv[0] === "event";
    const isAuthStatus = argv[0] === "auth" && argv[1] === "status";
    if (!isEvent && argv[0] !== "whoami" && !hasFlag(argv, "--json") && !hasFlag(argv, "--format")) {
      argv.push("--json");
    }
    const identityIndex = argv.length;
    const appendIdentity = (!isEvent || argv[1] === "consume") && !hasFlag(argv, "--as");
    if (appendIdentity) argv.push("--as", options.identity ?? this.defaultIdentity);
    if (options.dryRun === true && !hasFlag(argv, "--dry-run")) argv.push("--dry-run");
    if (options.confirmed === true && !hasFlag(argv, "--yes")) argv.push("--yes");

    let result = await this.execute(argv, options.stdin);
    if (isAuthStatus && appendIdentity && result.exitCode !== 0 && result.exitCode !== 10) {
      const detail = cliError(result.stderr) ?? cliError(result.stdout);
      if (detail?.subtype === "invalid_argument" && larkString(detail.message)?.includes('unknown flag "--as"')) {
        // Versions that reject --as return both identity statuses in one read-only response.
        argv.splice(identityIndex, 2);
        result = await this.execute(argv, options.stdin);
      }
    }
    const { stdout, stderr, exitCode } = result;
    const output = parseJson(stdout);
    const envelope = larkObject(output);
    const errors = [cliError(stderr), larkObject(envelope?.error)].filter(
      (detail): detail is Record<string, unknown> => detail !== undefined,
    );
    const confirmation = errors.find(({ type, subtype }) =>
      type === "confirmation" || subtype === "confirmation_required");
    const detail = confirmation ?? errors[0];
    const message = larkString(detail?.message);
    if (exitCode === 10 || confirmation) {
      throw new LarkConfirmationRequired(message && redactDiagnostic(message), redactDetail(detail));
    }

    const missing = errors.find((error) =>
      error.type === "missing_scope" || error.subtype === "missing_scope" || stringList(error.missing_scopes).length > 0);
    if (missing) {
      const scopes = stringList(missing.missing_scopes);
      const diagnostic = larkString(missing.message);
      if (scopes.length === 0 && [diagnostic, missing.hint, missing.remediation_command]
        .some((value) => larkString(value)?.includes(USER_SEND_SCOPE))) scopes.push(USER_SEND_SCOPE);
      throw new LarkMissingScopeError(
        diagnostic ? redactDiagnostic(diagnostic) : "Lark CLI is missing a required scope",
        exitCode,
        scopes,
      );
    }

    if (exitCode !== 0 || envelope?.ok === false || detail || output === undefined || output === null) {
      throw new LarkCliError(
        message ? redactDiagnostic(message) : `Lark CLI failed (exit ${exitCode ?? "unknown"})`,
        exitCode,
        redactDetail(detail),
      );
    }
    return (envelope?.data ?? envelope?.result ?? output) as T;
  }

  spawnEvent(args: readonly string[]): LarkProcess {
    return this.spawn(args);
  }

  private spawn(args: readonly string[]): LarkProcess {
    const env = { ...process.env };
    if (this.config.noProxy !== false) env.LARK_CLI_NO_PROXY = "1";
    else delete env.LARK_CLI_NO_PROXY;
    return (this.config.spawn ?? defaultSpawn)(this.config.binary ?? "lark-cli", args, { env });
  }

  private async execute(args: readonly string[], stdin?: string): Promise<{
    stdout: string;
    stderr: string;
    exitCode: number | null;
  }> {
    try {
      const child = this.spawn(args);
      return await new Promise((resolve, reject) => {
        const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
        let stdout = "";
        let stderr = "";
        let totalBytes = 0;
        let settled = false;
        const finishResolve = (value: { stdout: string; stderr: string; exitCode: number | null }) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        };
        const finishReject = (err: LarkCliError) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        };
        const timeout = this.config.timeoutMs ?? 30_000;
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          finishReject(new LarkCliError(`Lark CLI timed out after ${timeout} ms`, null));
        }, timeout);
        const onChunk = (target: "stdout" | "stderr", chunk: string) => {
          if (settled) return;
          totalBytes += Buffer.byteLength(chunk, "utf8");
          if (totalBytes > MAX_OUTPUT_BYTES) {
            child.kill("SIGKILL");
            finishReject(new LarkCliError("Lark CLI output exceeded size limit", null));
            return;
          }
          if (target === "stdout") stdout += chunk;
          else stderr += chunk;
        };
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => onChunk("stdout", chunk));
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => onChunk("stderr", chunk));
        child.once("close", (exitCode) => {
          finishResolve({ stdout, stderr, exitCode });
        });
        const failed = (error: Error) => {
          finishReject(new LarkCliError(errorText(error), null));
        };
        child.once("error", failed);
        child.stdin.on("error", (error: NodeJS.ErrnoException) => {
          if (error.code === "EPIPE" || error.code === "ERR_STREAM_DESTROYED") return;
          child.kill("SIGKILL");
          failed(error);
        });
        child.stdin.end(stdin);
      });
    } catch (error) {
      if (error instanceof LarkCliError) throw error;
      throw new LarkCliError(errorText(error), null);
    }
  }
}
