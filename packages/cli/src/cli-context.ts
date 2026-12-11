import type { BatonController, NormalizedHookEvent } from "@baton-sh/core";
import type { DaemonHttpClient } from "./daemon-client.js";

export interface HookInstallOutput {
  target: string;
  configPath: string;
  changed: boolean;
  dryRun: boolean;
  snippet: string;
  preview: string;
}

export interface CliContext {
  configDir: string;
  dataDir: string;
  templateDir: string;
  packageRoot: string;
  cliEntrypoint: string;
  json: boolean;
  getDaemonClient(): DaemonHttpClient;
  withController<T>(fn: (controller: BatonController) => Promise<T>): Promise<T>;
  startDaemon(options?: { host?: string; port?: number; noWeb?: boolean }): Promise<void>;
  serveMcp(options: { transport: "stdio" | "http"; host?: string; port?: number }): Promise<void>;
  installHook(
    target: "claude" | "codex" | "gemini",
    options?: { dryRun?: boolean; configPath?: string; batonBin?: string },
  ): HookInstallOutput;
  normalizeHook(
    source: "claude" | "codex" | "gemini" | "generic",
    payload: unknown,
  ): NormalizedHookEvent;
  exportIssueMarkdownDir(dirPath: string): Promise<string[]>;
}
