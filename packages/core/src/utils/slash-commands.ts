import type { DriverKind } from "../types/agents.js";

export type SlashCommandName =
  | "dispatch"
  | "handoff"
  | "approve"
  | "reject"
  | "close"
  | "reopen"
  | "answer"
  | "pause"
  | "resume"
  | "mode"
  | "status"
  | "remind"
  | "issue";

const KNOWN_COMMANDS = new Set<SlashCommandName>([
  "dispatch",
  "handoff",
  "approve",
  "reject",
  "close",
  "reopen",
  "answer",
  "pause",
  "resume",
  "mode",
  "status",
  "remind",
  "issue",
]);

const KNOWN_DRIVERS = new Set<DriverKind>(["t3", "acp", "a2a", "cli", "hook"]);

export interface ParsedSlashCommand {
  command: SlashCommandName;
  args: string[];
  rawArgs: string;
  driver?: DriverKind;
  target?: string;
  workspaceAlias?: string;
}

export function extractWorkspaceTags(text: string): string[] {
  const tags: string[] = [];
  const re = /(?:^|[\s(])#([a-zA-Z][a-zA-Z0-9_-]{1,40})\b/g;
  for (const match of text.matchAll(re)) {
    const tag = match[1]?.toLowerCase();
    if (tag && !tags.includes(tag)) tags.push(tag);
  }
  return tags;
}

export function extractIssueNumbers(text: string): number[] {
  const nums: number[] = [];
  const re = /(?:^|[\s(])#(\d{1,7})\b/g;
  for (const match of text.matchAll(re)) {
    const num = Number.parseInt(match[1] ?? "", 10);
    if (Number.isFinite(num) && num > 0 && !nums.includes(num)) nums.push(num);
  }
  return nums;
}

export function extractDriverMention(text: string): { driver?: DriverKind; target?: string } | null {
  // Matches @t3:backend, @acp:codex, @a2a:remote-gpu, @cli:claude
  const re = /(?:^|[\s(])@(t3|acp|a2a|cli|hook)(?::([a-zA-Z0-9._:/-]+))?/i;
  const match = text.match(re);
  if (!match) return null;
  const driver = match[1]?.toLowerCase() as DriverKind;
  if (!KNOWN_DRIVERS.has(driver)) return null;
  return { driver, target: match[2] || undefined };
}

export function parseSlashCommands(text: string): ParsedSlashCommand[] {
  const commands: ParsedSlashCommand[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("/")) continue;
    const match = line.match(/^\/([a-zA-Z][a-zA-Z0-9_-]*)(?:\s+(.*))?$/);
    if (!match) continue;
    const name = match[1]!.toLowerCase() as SlashCommandName;
    if (!KNOWN_COMMANDS.has(name)) continue;
    const rawArgs = (match[2] ?? "").trim();
    const args = rawArgs ? rawArgs.split(/\s+/) : [];
    const driverMention = extractDriverMention(rawArgs);
    const workspaceTags = extractWorkspaceTags(rawArgs);
    commands.push({
      command: name,
      args,
      rawArgs,
      driver: driverMention?.driver,
      target: driverMention?.target,
      workspaceAlias: workspaceTags[0],
    });
  }
  return commands;
}

export function hasRoutingDirective(text: string): boolean {
  return (
    parseSlashCommands(text).some((c) => c.command === "dispatch" || c.command === "handoff") ||
    extractWorkspaceTags(text).length > 0 ||
    extractDriverMention(text) !== null
  );
}
