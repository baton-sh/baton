import type { BatonController, IssueDetail } from "@baton-sh/core";
import { z } from "zod";
import { BATON_MCP_TOOLS, toolHandlers } from "./tools.js";

export const MCP_PROTOCOL_VERSION = "2025-03-26";
export const MCP_SERVER_INFO = { name: "baton-mcp", version: "0.1.0" };

type JsonRpcId = string | number | null;
type JsonRpcError = {
  jsonrpc: "2.0";
  id: JsonRpcId;
  error: { code: number; message: string; data?: unknown };
};
type JsonRpcReply = { jsonrpc: "2.0"; id: JsonRpcId; result: unknown } | JsonRpcError;
export type JsonRpcResponse = JsonRpcReply | JsonRpcReply[];

function errorResponse(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcError {
  return { jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

export function parseError(): JsonRpcError {
  return errorResponse(null, -32700, "Parse error");
}

class RequestError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message);
  }
}

const OPEN_ISSUES = {
  uri: "baton://issues/open",
  name: "Open issues",
  description: "Summary of issues that are still active.",
  mimeType: "application/json",
};
const ACTIVE_RUNS = {
  uri: "baton://runs/active",
  name: "Active runs",
  description: "Summary of queued, running, and waiting runs.",
  mimeType: "application/json",
};
const ISSUE_TEMPLATE = {
  uriTemplate: "baton://issues/{number}",
  name: "Issue details",
  description: "Issue context with comments, external links, and agent runs.",
  mimeType: "text/markdown",
};

const toolCallParams = z.object({ name: z.string(), arguments: z.unknown().optional() });
const resourceReadParams = z.object({ uri: z.string() });

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is JsonRpcId {
  return value === null || typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

function isClientReply(message: Record<string, unknown>, id: unknown): boolean {
  if (Object.hasOwn(message, "method") || !isId(id)) return false;
  const hasResult = Object.hasOwn(message, "result");
  const hasError = Object.hasOwn(message, "error");
  if (hasResult) return !hasError;
  const error = message.error;
  return hasError && isObject(error) && Number.isInteger(error.code) && typeof error.message === "string";
}

function toolError(message: string) {
  return { content: [{ type: "text", text: message }], isError: true };
}

function issueMarkdown({ issue, comments, links, runs }: IssueDetail): string {
  const lines = [
    `# #${issue.number} ${issue.title}`,
    "",
    `- State: ${issue.state}`,
    `- Priority: ${issue.priority}`,
    `- Labels: ${issue.labels.join(", ") || "None"}`,
    `- Assignees: ${issue.assignees.join(", ") || "None"}`,
    `- Created: ${issue.createdAt} by ${issue.createdBy}`,
    `- Updated: ${issue.updatedAt}`,
  ];
  if (issue.workspaceId) lines.push(`- Workspace: ${issue.workspaceId}`);
  if (issue.parentIssueNumber !== undefined) lines.push(`- Parent issue: #${issue.parentIssueNumber}`);
  if (issue.blockedBy.length) lines.push(`- Blocked by: ${issue.blockedBy.map((number) => `#${number}`).join(", ")}`);
  if (issue.closedAt) lines.push(`- Closed: ${issue.closedAt}`);
  if (issue.body) lines.push("", issue.body);

  if (comments.length) {
    lines.push("", "## Comments");
    for (const comment of comments) {
      lines.push("", `### ${comment.authorName} · ${comment.kind} · ${comment.createdAt}`, "", comment.body);
    }
  }
  if (links.length) {
    lines.push("", "## External links", "");
    for (const link of links) {
      const title = link.title ? `${link.title} (${link.externalId})` : link.externalId;
      lines.push(`- ${link.kind}: ${title}${link.url ? ` · ${link.url}` : ""}`);
    }
  }
  if (runs.length) {
    lines.push("", "## Agent runs");
    for (const run of runs) {
      lines.push("", `### ${run.id} · ${run.status}`, "", `- Driver: ${run.driver}`, `- Target: ${run.target}`);
      if (run.promptSummary) lines.push("", run.promptSummary);
      if (run.questionText) lines.push("", `Question: ${run.questionText}`);
      if (run.resultSummary) lines.push("", `Summary: ${run.resultSummary}`);
      if (run.errorMessage) lines.push("", `Error: ${run.errorMessage}`);
      for (const artifact of run.artifacts) {
        lines.push(`- ${artifact.kind}: ${artifact.label} · ${artifact.uri}`);
      }
    }
  }
  return lines.join("\n");
}

export class BatonMcpServer {
  constructor(private readonly controller: BatonController) {}

  async handleJsonRpc(message: unknown): Promise<JsonRpcResponse | null> {
    if (!Array.isArray(message)) return this.handleMessage(message);
    if (message.length === 0) return errorResponse(null, -32600, "Invalid Request");
    const replies = await Promise.all(Array.from(message, (entry) => this.handleMessage(entry)));
    const responses = replies.filter((reply) => reply !== null);
    return responses.length ? responses : null;
  }

  private async handleMessage(message: unknown): Promise<JsonRpcReply | null> {
    if (!isObject(message) || message.jsonrpc !== "2.0") {
      return errorResponse(null, -32600, "Invalid Request");
    }
    const hasId = Object.hasOwn(message, "id");
    const id = hasId ? message.id : undefined;
    if (isClientReply(message, id)) return null;

    const { method, params } = message;
    if (typeof method !== "string") {
      return errorResponse(hasId && isId(id) ? id : null, -32600, "Invalid Request");
    }
    if (!hasId) return null;
    if (!isId(id)) return errorResponse(null, -32600, "Invalid Request");
    if (params !== undefined && !isObject(params) && !Array.isArray(params)) {
      return errorResponse(id, -32602, "Invalid params");
    }

    try {
      return { jsonrpc: "2.0", id, result: await this.dispatch(method, params) };
    } catch (error) {
      if (error instanceof RequestError) return errorResponse(id, error.code, error.message, error.data);
      return errorResponse(id, -32603, "Internal error");
    }
  }

  private async dispatch(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case "initialize":
        return {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
          },
          serverInfo: MCP_SERVER_INFO,
        };
      case "ping":
        return {};
      case "tools/list":
        return { tools: BATON_MCP_TOOLS };
      case "tools/call":
        return this.callTool(params);
      case "resources/list":
        return { resources: [OPEN_ISSUES, ACTIVE_RUNS] };
      case "resources/templates/list":
        return { resourceTemplates: [ISSUE_TEMPLATE] };
      case "resources/read":
        return this.readResource(params);
      default:
        throw new RequestError(-32601, "Method not found");
    }
  }

  private async callTool(params: unknown) {
    const parsed = toolCallParams.safeParse(params);
    if (!parsed.success) throw new RequestError(-32602, "tools/call requires a tool name");
    const { name, arguments: args = {} } = parsed.data;
    const tool = toolHandlers.find(({ definition }) => definition.name === name);
    if (!tool) throw new RequestError(-32602, `Unknown tool: ${name}`);

    try {
      const result = await tool.invoke(this.controller, args);
      return { content: [{ type: "text", text: JSON.stringify(result ?? null, null, 2) }] };
    } catch (error) {
      if (error instanceof z.ZodError) {
        const details = error.issues.map(({ path, message }) => `${path.join(".") || "arguments"}: ${message}`);
        return toolError(`Invalid arguments for ${name}: ${details.join("; ")}`);
      }
      return toolError(error instanceof Error ? error.message : `Tool failed: ${name}`);
    }
  }

  private async readResource(params: unknown) {
    const parsed = resourceReadParams.safeParse(params);
    if (!parsed.success) throw new RequestError(-32602, "resources/read requires a URI");
    const { uri } = parsed.data;

    if (uri === OPEN_ISSUES.uri) {
      const issues = await this.controller.listIssues({ state: "all" });
      const summary = issues.filter(({ state }) => state !== "closed").map(
        ({ number, title, state, priority, labels, assignees, workspaceId, updatedAt }) =>
          ({ number, title, state, priority, labels, assignees, workspaceId, updatedAt }),
      );
      return { contents: [{ uri, mimeType: OPEN_ISSUES.mimeType, text: JSON.stringify(summary, null, 2) }] };
    }
    if (uri === ACTIVE_RUNS.uri) {
      const runs = await this.controller.listRuns({ status: "active" });
      const summary = runs.map(
        ({ id, issueNumber, driver, target, status, workspaceId, questionText, startedAt, lastHeartbeatAt }) =>
          ({ id, issueNumber, driver, target, status, workspaceId, questionText, startedAt, lastHeartbeatAt }),
      );
      return { contents: [{ uri, mimeType: ACTIVE_RUNS.mimeType, text: JSON.stringify(summary, null, 2) }] };
    }

    const match = /^baton:\/\/issues\/([1-9][0-9]*)$/.exec(uri);
    if (match && match[0] === uri && Number.isSafeInteger(Number(match[1]))) {
      const detail = await this.controller.getIssue(Number(match[1]));
      if (detail) {
        const { number, state, priority, labels, updatedAt } = detail.issue;
        return {
          contents: [{ uri, mimeType: ISSUE_TEMPLATE.mimeType, text: issueMarkdown(detail) }],
          _meta: { issueNumber: number, state, priority, labels, updatedAt },
        };
      }
    }
    throw new RequestError(-32002, "Resource not found", { uri });
  }
}
