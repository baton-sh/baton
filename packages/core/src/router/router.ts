import type { AgentRunRecord, DiscoveredWorkspace, DriverKind, RoutingDecision } from "../types/agents.js";
import type { ExternalLink, ExternalLinkKind, IssueRecord } from "../types/issues.js";
import { extractDriverMention, extractWorkspaceTags } from "../utils/slash-commands.js";

const continuityDrivers: Partial<Record<ExternalLinkKind, DriverKind>> = {
  t3_thread: "t3",
  acp_session: "acp",
  a2a_task: "a2a",
};

function workspaceTarget(workspace?: DiscoveredWorkspace): string {
  return workspace?.defaultTarget ?? workspace?.id ?? "default";
}

function containsTerm(text: string, term: string): boolean {
  const normalized = term.trim().toLowerCase();
  if (!normalized) return false;
  const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp("(?:^|[^\\p{L}\\p{N}_-])" + escaped + "(?=$|[^\\p{L}\\p{N}_-])", "u").test(text);
}

function workspaceScore(text: string, workspace: DiscoveredWorkspace) {
  const path = workspace.path.toLowerCase().replace(/\\/g, "/").replace(/\/+$/, "");
  const repo = path.split("/").at(-1) ?? "";
  const resource = path.includes("/") && containsTerm(text, path) ? 12 : containsTerm(text, repo) ? 6 : 0;
  const aliases = new Set([workspace.id, workspace.name, ...workspace.aliases].map((term) => term.toLowerCase()));
  const keywords = new Set(workspace.keywords.map((term) => term.toLowerCase()));
  let score = resource;
  for (const alias of aliases) if (containsTerm(text, alias)) score += 3;
  for (const keyword of keywords) if (!aliases.has(keyword) && containsTerm(text, keyword)) score += 1;
  return { workspace, resource, score };
}

export class TaskRouter {
  route(input: {
    text: string;
    directiveText?: string;
    issue?: IssueRecord;
    links?: ExternalLink[];
    workspaces: DiscoveredWorkspace[];
    defaultDriver: DriverKind;
    activeRun?: AgentRunRecord;
  }): RoutingDecision {
    const enabled = input.workspaces.filter((workspace) => workspace.enabled);
    const links = [...(input.links ?? [])].sort((left, right) => right.createdAt.localeCompare(left.createdAt));
    const existingIssueNumber = input.issue?.number ?? input.activeRun?.issueNumber;
    // Parse @driver:target directives only from trusted directiveText when provided;
    // #workspace tags only resolve against configured/discovered enabled workspaces.
    const mention = extractDriverMention(input.directiveText ?? input.text);
    const tags = extractWorkspaceTags(input.text);
    const tagged = tags.map((tag) => enabled.find((workspace) =>
      [workspace.id, ...workspace.aliases].some((alias) => alias.toLowerCase() === tag),
    )).find(Boolean);
    const issueWorkspace = enabled.find((workspace) => workspace.id === input.issue?.workspaceId);
    const mentionedWorkspace = enabled.find((workspace) =>
      mention?.target !== undefined && [workspace.id, workspace.defaultTarget, ...workspace.aliases]
        .some((target) => target?.toLowerCase() === mention.target?.toLowerCase()),
    );
    const explicit = tagged ?? mentionedWorkspace ?? issueWorkspace;

    if (mention?.driver || explicit) {
      const driver = mention?.driver ?? explicit?.defaultDriver ?? input.defaultDriver;
      const target = mention?.target ?? workspaceTarget(explicit);
      const active = input.activeRun;
      const activeExternalId = active?.driver === driver && active.target === target &&
        (!explicit || !active.workspaceId || active.workspaceId === explicit.id) ? active.externalRunId : undefined;
      const linked = links.find((link) => continuityDrivers[link.kind] === driver &&
        (link.meta.target === target || (!mention?.target && !link.meta.target)) &&
        (!explicit || !link.meta.workspaceId || link.meta.workspaceId === explicit.id));
      return {
        driver,
        target,
        tier: "explicit",
        workspaceId: explicit?.id,
        existingIssueNumber,
        externalThreadId: activeExternalId ?? linked?.externalId,
        confidence: 1,
        reason: mention?.driver ? "Driver mention" : tagged ? "Workspace tag" : "Issue workspace",
      };
    }

    const active = input.activeRun;
    if (active && ["queued", "running", "needs_input"].includes(active.status)) {
      return {
        driver: active.driver,
        target: active.target,
        workspaceId: active.workspaceId,
        existingIssueNumber,
        externalThreadId: active.externalRunId,
        tier: "continuity",
        confidence: 0.98,
        reason: "Active issue run",
      };
    }
    for (const link of links) {
      const driver = continuityDrivers[link.kind];
      if (!driver) continue;
      const workspace = enabled.find((entry) => entry.id === link.meta.workspaceId);
      return {
        driver,
        target: typeof link.meta.target === "string" ? link.meta.target : workspaceTarget(workspace),
        workspaceId: workspace?.id,
        existingIssueNumber: existingIssueNumber ?? link.issueNumber,
        externalThreadId: link.externalId,
        workflowName: typeof link.meta.workflowName === "string" ? link.meta.workflowName : undefined,
        tier: "continuity",
        confidence: 0.9,
        reason: "Linked agent session",
      };
    }

    const text = [input.text, ...links.flatMap((link) =>
      link.kind in continuityDrivers ? [] : [link.url ?? "", link.title ?? "", link.externalId],
    )].join("\n").toLowerCase().replace(/\\/g, "/");
    const best = enabled.map((workspace) => workspaceScore(text, workspace))
      .sort((left, right) => Number(right.resource > 0) - Number(left.resource > 0) || right.score - left.score)[0];
    if (best && best.score > 0) {
      return {
        driver: best.workspace.defaultDriver,
        target: workspaceTarget(best.workspace),
        workspaceId: best.workspace.id,
        existingIssueNumber,
        tier: best.resource ? "resource" : "keyword",
        confidence: best.resource ? 0.85 : 0.7,
        reason: best.resource ? "Workspace path or repository" : "Workspace alias or keyword",
      };
    }

    return {
      driver: input.defaultDriver,
      target: workspaceTarget(enabled[0]),
      workspaceId: enabled[0]?.id,
      existingIssueNumber,
      tier: "fallback",
      confidence: 0.3,
      reason: enabled.length ? "First enabled workspace" : "Default driver",
    };
  }
}
