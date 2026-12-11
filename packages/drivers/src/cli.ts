import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  redactSecrets,
  type AgentArtifact, type AgentDriver, type AgentRunRecord, type CliAgentConfig, type DispatchCallbacks,
  type DispatchHandle, type DispatchRequest, type DriverDoctorReport, type DriversConfig, type RunEvent,
} from "@baton-sh/core";

const OUTPUT_LIMIT = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const useProcessGroups = process.platform !== "win32";

export function expandHome(path: string): string {
  if (path === "~") return homedir();
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

export function quoteShellArgument(value: string): string {
  return "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

interface AgentCommand {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  sshHost?: string;
}

export function spawnAgent(command: AgentCommand): ChildProcessWithoutNullStreams {
  const { args, cwd, env, sshHost } = command;
  if (!sshHost) {
    return spawn(command.command, args, {
      cwd: cwd && expandHome(cwd), env: { ...process.env, ...env }, shell: false, detached: useProcessGroups,
    });
  }

  // OpenSSH joins its remote arguments into a command interpreted by the remote shell.
  const remoteArgs = [command.command, ...args];
  if (env && Object.keys(env).length > 0) {
    const assignments = Object.entries(env).map(([key, value]) => {
      if (!ENV_KEY_RE.test(key)) throw new Error(`Invalid environment variable name: ${key}`);
      return `${key}=${value}`;
    });
    remoteArgs.unshift("env", "--", ...assignments);
  }
  const remoteCwd = cwd?.startsWith("~/") ? '"$HOME"/' + quoteShellArgument(cwd.slice(2))
    : cwd === "~" ? '"$HOME"' : cwd && quoteShellArgument(cwd);
  const remoteCommand = `${remoteCwd ? `cd -- ${remoteCwd} && ` : ""}exec ${remoteArgs.map(quoteShellArgument).join(" ")}`;
  return spawn("ssh", ["-o", "BatchMode=yes", "--", sshHost, remoteCommand], {
    shell: false, detached: useProcessGroups,
  });
}

export function terminateProcess(child: ChildProcessWithoutNullStreams): void {
  const pid = child.pid;
  if (!pid) return;
  const signal = (name: NodeJS.Signals) => {
    if (!useProcessGroups) return child.kill(name);
    try {
      process.kill(-pid, name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  };
  signal("SIGTERM");
  const force = setTimeout(() => signal("SIGKILL"), 1000);
  force.unref();
  child.once("close", () => clearTimeout(force));
}

export class CapturedOutput {
  private readonly chunks: Buffer[] = [];
  private length = 0;
  truncated = false;

  constructor(private readonly limit: number) {}

  append(chunk: Buffer): void {
    const remaining = this.limit - this.length;
    if (chunk.length > remaining) this.truncated = true;
    if (remaining <= 0) return;
    const kept = chunk.subarray(0, remaining);
    this.chunks.push(kept);
    this.length += kept.length;
  }

  text(): string {
    return Buffer.concat(this.chunks, this.length).toString("utf8").trim();
  }
}

export interface CommandOptions {
  input?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  maxOutputBytes?: number;
}

export interface CommandResult {
  stdout: string;
  stderr: string;
  truncated: boolean;
}

export async function runCommand(command: AgentCommand, options: CommandOptions = {}): Promise<CommandResult> {
  options.signal?.throwIfAborted();
  const child = spawnAgent(command);
  const stdout = new CapturedOutput(options.maxOutputBytes ?? OUTPUT_LIMIT);
  const stderr = new CapturedOutput(options.maxOutputBytes ?? OUTPUT_LIMIT);
  child.stdout.on("data", (chunk: Buffer) => stdout.append(chunk));
  child.stderr.on("data", (chunk: Buffer) => stderr.append(chunk));

  let failure: Error | undefined;
  const stop = (error: Error) => {
    failure ??= error;
    terminateProcess(child);
  };
  const abort = () => stop(new Error("Command cancelled"));
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timer = setTimeout(() => stop(new Error(`Command timed out after ${timeoutMs} ms`)), timeoutMs);
  options.signal?.addEventListener("abort", abort, { once: true });

  try {
    return await new Promise<CommandResult>((resolve, reject) => {
      child.on("error", (error) => { failure ??= error; });
      child.stdin.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EPIPE") stop(error);
      });
      child.once("close", (code, signal) => {
        if (failure) return reject(failure);
        if (code !== 0) {
          return reject(new Error(stderr.text() || `Command exited with ${signal ?? `code ${code}`}`));
        }
        resolve({ stdout: stdout.text(), stderr: stderr.text(), truncated: stdout.truncated || stderr.truncated });
      });
      child.stdin.end(options.input);
    });
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
  }
}

export async function probeCommand(command: string, sshHost?: string): Promise<void> {
  const lookup = process.platform === "win32" && !sshHost
    ? { command: "where.exe", args: [command] }
    : { command: "sh", args: ["-c", 'command -v -- "$1"', "sh", command], sshHost };
  await runCommand(lookup, { timeoutMs: 5000 });
}

function extractArtifacts(output: string): AgentArtifact[] {
  const artifacts = new Map<string, AgentArtifact>();
  for (const match of output.matchAll(/https?:\/\/[^\s<>"'`]+/g)) {
    const uri = match[0].replace(/[),.!?;:\]}]+$/, "");
    try {
      const isPr = /\/(?:pull|pulls|merge_requests)\/\d+(?:\/|$)/.test(new URL(uri).pathname);
      artifacts.set(uri, { kind: isPr ? "pr" : "url", label: isPr ? "Pull request" : "URL", uri });
    } catch {
      // Ignore fragments that are not valid URLs.
    }
  }
  return [...artifacts.values()];
}

export interface CliSshDriverOptions {
  maxOutputBytes?: number;
}

export class CliSshDriver implements AgentDriver {
  readonly kind = "cli";
  readonly displayName = "CLI / SSH";
  private readonly active = new Map<string, { controller: AbortController; done: Promise<void> }>();

  constructor(
    private readonly config: Pick<DriversConfig["cli"], "agents">,
    private readonly options: CliSshDriverOptions = {},
  ) {}

  async doctor(): Promise<DriverDoctorReport> {
    const warnings: string[] = [];
    const targets = await Promise.all(this.config.agents.map(async ({ id, name, command, sshHost }) => {
      try {
        await probeCommand(command, sshHost);
        return { id, name, status: "available" };
      } catch (error) {
        warnings.push(`${id}: ${redactSecrets(String(error))}`);
        return { id, name, status: "unavailable" };
      }
    }));
    return { driver: this.kind, available: targets.some((target) => target.status === "available"), targets, warnings };
  }

  async dispatch(req: DispatchRequest, callbacks: DispatchCallbacks): Promise<DispatchHandle> {
    const agent = this.config.agents.find(({ id }) => id === req.target);
    if (!agent) throw new Error(`Unknown CLI agent: ${req.target}`);
    if (this.active.has(req.runId)) throw new Error(`CLI run already active: ${req.runId}`);

    const controller = new AbortController();
    const done = Promise.resolve().then(() => this.execute(req, callbacks, agent, controller.signal))
      .finally(() => this.active.delete(req.runId));
    this.active.set(req.runId, { controller, done });
    // Callbacks can fail independently of the child process.
    void done.catch(() => {});
    return { externalRunId: req.runId, status: "running", async: true };
  }

  private async execute(
    req: DispatchRequest, callbacks: DispatchCallbacks, agent: CliAgentConfig, signal: AbortSignal,
  ): Promise<void> {
    const emit = (event: Pick<RunEvent, "type"> & Partial<RunEvent>) =>
      callbacks.onEvent({ runId: req.runId, externalRunId: req.runId, timestamp: new Date().toISOString(), ...event });
    try {
      await emit({ type: "started" });
      const env = { BATON_RUN_ID: req.runId, BATON_ISSUE: req.issueNumber?.toString() ?? "" };
      const result = await runCommand({ ...agent, cwd: req.workspacePath ?? agent.cwd, env }, {
        input: req.prompt, timeoutMs: agent.timeoutMs, signal, maxOutputBytes: this.options.maxOutputBytes,
      });
      signal.throwIfAborted();
      for (const artifact of extractArtifacts(`${result.stdout}\n${result.stderr}`)) {
        await emit({ type: "artifact", artifact });
      }
      signal.throwIfAborted();
      await emit({
        type: "completed",
        resultSummary: result.stdout || result.stderr,
        meta: result.truncated ? { outputTruncated: true } : undefined,
      });
    } catch (error) {
      await emit(signal.aborted
        ? { type: "cancelled" }
        : { type: "failed", errorMessage: error instanceof Error ? error.message : String(error) });
    }
  }

  async cancel(run: AgentRunRecord): Promise<boolean> {
    const active = this.active.get(run.id);
    if (!active || active.controller.signal.aborted) return false;
    active.controller.abort();
    return true;
  }

  async close(): Promise<void> {
    const runs = [...this.active.values()];
    for (const { controller } of runs) controller.abort();
    await Promise.allSettled(runs.map(({ done }) => done));
  }
}
