import type {
  AgentRunRecord,
  ApprovalRecord,
  DoctorReport,
  IssueDetail,
  IssueRecord,
  DiscoveredWorkspace,
} from "@baton-sh/core";

const USE_COLOR = Boolean(process.stdout.isTTY && !process.env.NO_COLOR);

function ansi(code: string, text: string): string {
  return USE_COLOR ? `\x1b[${code}m${text}\x1b[0m` : text;
}

export const c = {
  bold: (s: string) => ansi("1", s),
  dim: (s: string) => ansi("2", s),
  green: (s: string) => ansi("32", s),
  yellow: (s: string) => ansi("33", s),
  red: (s: string) => ansi("31", s),
  cyan: (s: string) => ansi("36", s),
  magenta: (s: string) => ansi("35", s),
  blue: (s: string) => ansi("34", s),
};

export function padRight(text: string, width: number): string {
  const plain = text.replace(/\x1b\[[0-9;]*m/g, "");
  const diff = width - plain.length;
  return diff > 0 ? text + " ".repeat(diff) : text;
}

export function truncate(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  return clean.slice(0, Math.max(1, max - 1)) + "…";
}

export function formatTable(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, i) => {
    let max = h.length;
    for (const row of rows) {
      const plain = (row[i] ?? "").replace(/\x1b\[[0-9;]*m/g, "");
      if (plain.length > max) max = plain.length;
    }
    return max;
  });

  const headerLine = headers
    .map((h, i) => c.bold(padRight(h, widths[i]!)))
    .join("  ");
  const sepLine = widths.map((w) => c.dim("─".repeat(w))).join("  ");
  const bodyLines = rows.map((row) =>
    row.map((cell, i) => padRight(cell ?? "", widths[i]!)).join("  "),
  );
  return [headerLine, sepLine, ...bodyLines].join("\n");
}

export function formatIssueState(state: string): string {
  switch (state) {
    case "open":
      return c.green("● open");
    case "in_progress":
      return c.cyan("◐ in_progress");
    case "blocked":
      return c.yellow("▲ blocked");
    case "in_review":
      return c.magenta("◎ in_review");
    case "closed":
      return c.dim("✔ closed");
    default:
      return state;
  }
}

export function formatRunStatus(status: string): string {
  switch (status) {
    case "queued":
      return c.dim("○ queued");
    case "running":
      return c.cyan("● running");
    case "needs_input":
      return c.yellow("◆ needs_input");
    case "completed":
      return c.green("✔ completed");
    case "failed":
      return c.red("✖ failed");
    case "cancelled":
      return c.dim("⊘ cancelled");
    default:
      return status;
  }
}

export function formatIssuesTable(issues: IssueRecord[]): string {
  if (issues.length === 0) return c.dim("No issues found.");
  return formatTable(
    ["#", "STATE", "PRI", "WORKSPACE", "TITLE", "LABELS"],
    issues.map((issue) => [
      c.bold(`#${issue.number}`),
      formatIssueState(issue.state),
      issue.priority,
      issue.workspaceId ?? c.dim("—"),
      truncate(issue.title, 54),
      issue.labels.length > 0 ? c.dim(issue.labels.join(", ")) : c.dim("—"),
    ]),
  );
}

export function formatIssueDetail(detail: IssueDetail): string {
  const { issue, comments, links, runs } = detail;
  const lines: string[] = [];
  lines.push(`${c.bold(`#${issue.number}`)} ${c.bold(issue.title)}`);
  lines.push(
    `${formatIssueState(issue.state)}  ${c.dim("priority:")} ${issue.priority}  ${c.dim("workspace:")} ${issue.workspaceId ?? "—"}  ${c.dim("by:")} ${issue.createdBy}`,
  );
  if (issue.labels.length > 0) {
    lines.push(`${c.dim("labels:")} ${issue.labels.map((l) => `[${l}]`).join(" ")}`);
  }
  if (issue.assignees.length > 0) {
    lines.push(`${c.dim("assignees:")} ${issue.assignees.join(", ")}`);
  }
  lines.push("");
  lines.push(issue.body.trim() || c.dim("(no description)"));

  if (links.length > 0) {
    lines.push("");
    lines.push(c.bold("External Links"));
    for (const link of links) {
      const target = link.url ?? link.externalId;
      lines.push(`  • ${c.cyan(link.kind)}  ${link.title ? `${link.title} — ` : ""}${target}`);
    }
  }

  if (runs.length > 0) {
    lines.push("");
    lines.push(c.bold("Agent Runs"));
    for (const run of runs) {
      lines.push(
        `  • ${c.bold(run.id)}  ${formatRunStatus(run.status)}  ${c.dim(`[${run.driver}:${run.target}]`)} ${run.resultSummary ? truncate(run.resultSummary, 60) : ""}`,
      );
      if (run.questionText) {
        lines.push(`    ${c.yellow("Question:")} ${run.questionText}`);
      }
    }
  }

  if (comments.length > 0) {
    lines.push("");
    lines.push(c.bold(`Timeline & Comments (${comments.length})`));
    for (const cm of comments) {
      const badge = cm.kind === "event" ? c.dim(`[${cm.kind}]`) : c.cyan(`[${cm.authorType}/${cm.kind}]`);
      lines.push(`  ${badge} ${c.bold(cm.authorName)} ${c.dim(cm.createdAt)}`);
      for (const bodyLine of cm.body.split("\n")) {
        lines.push(`    ${bodyLine}`);
      }
    }
  }

  return lines.join("\n");
}

export function formatRunsTable(runs: AgentRunRecord[]): string {
  if (runs.length === 0) return c.dim("No agent runs found.");
  return formatTable(
    ["RUN ID", "ISSUE", "DRIVER", "TARGET", "STATUS", "SUMMARY / QUESTION"],
    runs.map((r) => [
      c.bold(r.id),
      r.issueNumber ? `#${r.issueNumber}` : c.dim("—"),
      r.driver,
      truncate(r.target, 24),
      formatRunStatus(r.status),
      truncate(r.questionText ?? r.resultSummary ?? r.errorMessage ?? r.promptSummary, 48),
    ]),
  );
}

export function formatApprovalsTable(approvals: ApprovalRecord[]): string {
  if (approvals.length === 0) return c.dim("No approvals found.");
  return formatTable(
    ["ID", "STATUS", "CHANNEL", "ACTION", "TARGET", "RISK"],
    approvals.map((a) => [
      c.bold(a.id),
      a.status === "pending" ? c.yellow(a.status) : a.status === "executed" ? c.green(a.status) : c.dim(a.status),
      a.channel,
      a.actionType,
      truncate(a.targetSummary, 32),
      a.highRisk || a.requiresConfirm ? c.red("CONFIRM") : c.dim("normal"),
    ]),
  );
}

export function formatWorkspacesTable(workspaces: DiscoveredWorkspace[]): string {
  if (workspaces.length === 0) return c.dim("No workspaces configured or discovered.");
  return formatTable(
    ["ID", "DRIVER", "SOURCE", "PATH", "WORKFLOWS"],
    workspaces.map((w) => [
      c.bold(w.id),
      w.defaultDriver,
      c.dim(w.source),
      truncate(w.path, 42),
      w.workflows.length > 0 ? truncate(w.workflows.join(", "), 28) : c.dim("—"),
    ]),
  );
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [];
  lines.push(
    `${c.bold("Baton Doctor")}  ${report.ok ? c.green("HEALTHY") : c.yellow("ATTENTION NEEDED")}  ${c.dim(report.timestamp)}`,
  );
  lines.push("");
  lines.push(
    `${c.bold("Storage:")} ${report.storage.driver} — ${report.storage.healthy ? c.green("ok") : c.red("error")}`,
  );
  lines.push(
    `${c.bold("Triage:")} configured=${report.triage.configuredProvider}, resolved=${c.cyan(report.triage.resolvedProvider)}, apiKey=${report.triage.hasApiKey ? c.green("present") : c.dim("none (rules/cli fallback)")}`,
  );

  lines.push("");
  lines.push(c.bold("Agent Drivers"));
  for (const d of report.drivers) {
    lines.push(
      `  ${d.available ? c.green("✔") : c.yellow("○")} ${c.bold(d.driver)} ${d.version ? c.dim(`v${d.version}`) : ""} ${d.warnings.length > 0 ? c.yellow(`(${d.warnings.join("; ")})`) : ""}`,
    );
  }

  lines.push("");
  lines.push(c.bold("Channels"));
  for (const ch of report.channels) {
    const status = !ch.enabled ? c.dim("disabled") : ch.healthy ? c.green("healthy") : c.yellow("degraded");
    const ident = ch.identity ? ` [${ch.identity.name} / ${ch.identity.mode}]` : "";
    lines.push(`  • ${c.bold(ch.channel)}: ${status}${ident}`);
    for (const w of ch.warnings) lines.push(`    ${c.yellow("!")} ${w}`);
    for (const r of ch.remediation) lines.push(`    ${c.cyan("→")} ${r}`);
  }

  if (report.warnings.length > 0) {
    lines.push("");
    lines.push(c.bold("Warnings"));
    for (const w of report.warnings) lines.push(`  ${c.yellow("!")} ${w}`);
  }

  return lines.join("\n");
}
