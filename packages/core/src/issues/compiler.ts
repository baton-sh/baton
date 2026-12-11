import type { IssueDetail } from "../types/controller.js";
import type { IssueComment } from "../types/issues.js";

interface ContextOptions {
  maxComments?: number;
  maxChars?: number;
  mcpEndpoint?: string;
  extraInstruction?: string;
  persona?: string;
}

interface Section {
  heading: string;
  body: string;
  compact?: boolean;
}

function compactLine(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function tableValue(value: string): string {
  return compactLine(value).replace(/[\\|]/g, "\\$&") || "—";
}

function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  if (limit <= 0) return "";
  // Drop a dangling high surrogate when the limit falls inside a Unicode character.
  return text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "").trimEnd() + "…";
}

function commentText(comment: IssueComment): string {
  return `### ${compactLine(comment.authorName)} · ${comment.kind} · ${comment.createdAt}\n\n${comment.body}`;
}

function omittedText(count: number): string {
  return count === 1 ? "*1 comment omitted.*" : `*${count} comments omitted.*`;
}

function timeline(comments: IssueComment[], maxComments: number, limit: number): string {
  if (!comments.length) return clip("No comments yet.", limit);
  if (maxComments <= 0) return clip(omittedText(comments.length), limit);
  const oldest = commentText(comments[0]);
  if (comments.length === 1) return clip(oldest, limit);
  if (maxComments === 1) {
    const omitted = omittedText(comments.length - 1);
    return limit > omitted.length + 2
      ? [clip(oldest, limit - omitted.length - 2), omitted].join("\n\n")
      : clip(oldest, limit);
  }

  const newest = commentText(comments[comments.length - 1]);
  let kept = [oldest, newest];
  const render = (entries: string[]): string => {
    const omitted = comments.length - entries.length;
    const parts = omitted > 0 ? [entries[0], omittedText(omitted), ...entries.slice(1)] : entries;
    return parts.join("\n\n");
  };
  if (render(kept).length > limit) {
    const available = limit - render(["", ""]).length;
    if (available < 2) return clip(oldest, limit);
    const firstBudget = Math.min(oldest.length,
      Math.max(Math.floor(available * 0.4), available - newest.length));
    return render([clip(oldest, firstBudget), clip(newest, available - firstBudget)]);
  }

  for (let index = comments.length - 2; index > 0 && kept.length < maxComments; index--) {
    const candidate = [oldest, commentText(comments[index]), ...kept.slice(1)];
    if (render(candidate).length > limit) break;
    kept = candidate;
  }
  return render(kept);
}

function linkedContext({ links, runs }: IssueDetail): string {
  const external = links.map((link) => {
    const title = link.title ? `${compactLine(link.title)} (${link.externalId})` : link.externalId;
    return `- ${link.kind}: ${title}${link.url ? ` — ${link.url}` : ""}`;
  });
  const activeStatuses = new Set(["queued", "running", "needs_input"]);
  const ordered = [...runs].sort((left, right) => right.startedAt.localeCompare(left.startedAt));
  const active = ordered.filter((run) => activeStatuses.has(run.status));
  const recent = ordered.filter((run) => !activeStatuses.has(run.status)).slice(0, 5);
  const execution = [...active, ...recent].map((run) => {
    const summary = run.questionText ?? run.resultSummary ?? run.errorMessage ?? run.promptSummary;
    return `- ${run.id} · ${run.driver} / ${run.target} · ${run.status}${summary ? ` — ${compactLine(summary)}` : ""}`;
  });
  return [...external, ...execution].join("\n") || "No links or runs yet.";
}

export function compileIssueContext(detail: IssueDetail, options: ContextOptions = {}): string {
  const { issue } = detail;
  const maxComments = Math.max(0, Math.trunc(options.maxComments ?? 20));
  const maxChars = Math.max(0, Math.trunc(options.maxChars ?? 24_000));
  const comments = [...detail.comments].sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  const metadata = [
    ["State", issue.state],
    ["Priority", issue.priority],
    ["Workspace", issue.workspaceId ?? ""],
    ["Labels", issue.labels.join(", ")],
    ["Assignees", issue.assignees.join(", ")],
    ["Parent", issue.parentIssueNumber === undefined ? "" : `#${issue.parentIssueNumber}`],
    ["Blocked by", issue.blockedBy.map((number) => `#${number}`).join(", ")],
  ].map(([label, value]) => `| ${label} | ${tableValue(value)} |`).join("\n");

  const conversation: Section = {
    heading: "## Conversation Timeline",
    body: timeline(comments, maxComments, Infinity),
  };
  const sections: Section[] = [
    {
      heading: `# Issue #${issue.number}: ${compactLine(issue.title)}`,
      body: `| Field | Value |\n| --- | --- |\n${metadata}`,
    },
    { heading: "## Description", body: issue.body.trim() || "No description.", compact: true },
    { heading: "## Linked Context", body: linkedContext(detail), compact: true },
    conversation,
  ];
  if (options.mcpEndpoint) {
    sections.push({
      heading: "## Reporting Back to Baton",
      body: `Use the Baton MCP endpoint at ${compactLine(options.mcpEndpoint)} to report back.\n\n` +
        "- Use `issue_comment` for findings and decisions, and `issue_link` to attach artifacts.\n" +
        "- Use `run_report_progress` for milestones and `run_request_input` when a decision is needed.\n" +
        "- Use `run_complete` with the outcome when work finishes.",
    });
  }
  if (options.persona?.trim()) {
    sections.push({ heading: "## Persona", body: options.persona.trim(), compact: true });
  }
  if (options.extraInstruction?.trim()) {
    sections.push({ heading: "## Additional Instruction", body: options.extraInstruction.trim(), compact: true });
  }
  const render = () => sections.map(({ heading, body }) => `${heading}\n\n${body}`).join("\n\n");
  const full = render();
  if (full.length <= maxChars) return full;

  const compactable = sections.filter((section) => section.compact);
  const optionalChars = compactable.reduce((sum, section) => sum + section.body.length, 0);
  const fixedChars = full.length - optionalChars - conversation.body.length;
  const available = maxChars - fixedChars;
  if (available <= 0) {
    for (const section of [...compactable, conversation]) section.body = "";
    return clip(render(), maxChars);
  }
  const timelineBudget = Math.min(conversation.body.length,
    Math.max(Math.ceil(available / 2), available - optionalChars));
  conversation.body = timeline(comments, maxComments, timelineBudget);
  let remaining = available - conversation.body.length;
  for (const [index, section] of compactable.entries()) {
    const budget = Math.floor(remaining / (compactable.length - index));
    section.body = clip(section.body, budget);
    remaining -= section.body.length;
  }
  return render();
}
