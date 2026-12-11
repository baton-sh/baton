import type { BatonController } from "@baton-sh/core";
import { z } from "zod";

type ObjectSchema = {
  type: "object";
  properties: Record<string, JsonSchema>;
  additionalProperties: false;
  required?: string[];
};

type JsonSchema =
  | ObjectSchema
  | { type: "array"; items: JsonSchema }
  | { type: "string"; minLength?: number; enum?: string[] }
  | { type: "integer"; minimum?: number; maximum?: number }
  | { type: "boolean" | "null" }
  | { anyOf: JsonSchema[] };

function objectSchema(shape: z.ZodRawShape): ObjectSchema {
  const properties = Object.fromEntries(Object.entries(shape).map(([name, field]) => [name, jsonSchema(field)]));
  const required = Object.keys(shape).filter((name) => !(shape[name] instanceof z.ZodOptional));
  return { type: "object", properties, additionalProperties: false, ...(required.length && { required }) };
}

function jsonSchema(field: z.ZodTypeAny): JsonSchema {
  if (field instanceof z.ZodOptional) return jsonSchema(field.unwrap());
  if (field instanceof z.ZodNullable) return { anyOf: [jsonSchema(field.unwrap()), { type: "null" }] };
  if (field instanceof z.ZodObject) return objectSchema(field.shape);
  if (field instanceof z.ZodArray) return { type: "array", items: jsonSchema(field.element) };
  if (field instanceof z.ZodEnum) return { type: "string", enum: [...field.options] };
  if (field instanceof z.ZodString) {
    const minLength = field.minLength;
    return minLength === null ? { type: "string" } : { type: "string", minLength };
  }
  if (field instanceof z.ZodNumber && field.isInt) {
    const { minValue, maxValue } = field;
    return {
      type: "integer",
      ...(minValue === null ? {} : { minimum: minValue }),
      ...(maxValue === null ? {} : { maximum: maxValue }),
    };
  }
  if (field instanceof z.ZodBoolean) return { type: "boolean" };
  throw new Error("Unsupported MCP tool schema");
}

function defineTool<Shape extends z.ZodRawShape>(
  name: string,
  description: string,
  shape: Shape,
  handler: (controller: BatonController, args: z.output<z.ZodObject<Shape, "strict">>) => Promise<unknown>,
) {
  const validator = z.object(shape).strict();
  return {
    definition: { name, description, inputSchema: objectSchema(shape) },
    invoke: (controller: BatonController, args: unknown) => handler(controller, validator.parse(args)),
  };
}

const text = z.string();
const nonEmptyText = text.min(1);
const positiveInteger = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const issueState = z.enum(["open", "in_progress", "blocked", "in_review", "closed"]);
const priority = z.enum(["low", "medium", "high", "urgent"]);
const labels = z.array(text);
const linkKind = z.enum([
  "lark_chat", "lark_message", "lark_doc", "lark_task", "lark_event", "lark_base",
  "t3_thread", "t3_workflow", "acp_session", "a2a_task", "cli_run", "hook_session",
  "github_issue", "github_pr", "url",
]);
const artifact = z.object({
  kind: z.enum(["pr", "commit", "file", "url", "diff", "log"]),
  label: text,
  uri: nonEmptyText,
}).strict();

export const toolHandlers = [
  defineTool("issue_list", "List or search Baton issues.", {
    state: z.enum([...issueState.options, "all"]).optional(),
    label: text.optional(),
    workspaceId: text.optional(),
    priority: priority.optional(),
    search: text.optional(),
    limit: positiveInteger.optional(),
  }, (controller, args) => controller.listIssues(args)),

  defineTool("issue_get", "Read an issue, including its comments, external links, and runs.", {
    issueNumber: positiveInteger,
  }, (controller, { issueNumber }) => controller.getIssue(issueNumber)),

  defineTool("issue_create", "Create a Baton issue or sub-issue.", {
    title: text.trim().min(1),
    body: text.optional(),
    labels: labels.optional(),
    priority: priority.optional(),
    workspaceId: text.optional(),
    parentIssueNumber: positiveInteger.optional(),
  }, (controller, args) => controller.createIssue(args)),

  defineTool("issue_comment", "Post a Markdown comment on a Baton issue.", {
    issueNumber: positiveInteger,
    body: nonEmptyText,
    kind: z.enum(["comment", "progress", "question", "resolution"]).optional(),
    authorName: text.optional(),
  }, (controller, args) => controller.addComment({ ...args, authorType: "agent" })),

  defineTool("issue_update", "Update an issue's state, priority, labels, assignees, or workspace.", {
    issueNumber: positiveInteger,
    state: issueState.optional(),
    priority: priority.optional(),
    addLabels: labels.optional(),
    removeLabels: labels.optional(),
    assignees: z.array(text).optional(),
    workspaceId: text.nullable().optional(),
  }, (controller, { issueNumber, ...updates }) => controller.updateIssue(issueNumber, updates)),

  defineTool("issue_link", "Attach an external reference to a Baton issue.", {
    issueNumber: positiveInteger,
    kind: linkKind,
    externalId: nonEmptyText,
    url: text.optional(),
    title: text.optional(),
  }, (controller, args) => controller.addLink(args)),

  defineTool("run_report_progress", "Record progress and update the heartbeat for a run.", {
    runId: nonEmptyText,
    message: nonEmptyText,
    actor: text.optional(),
  }, (controller, { runId, message, actor }) => controller.reportRunProgress(runId, message, actor)),

  defineTool("run_request_input", "Ask the user a question and mark a run as requiring input.", {
    runId: nonEmptyText,
    question: nonEmptyText,
    actor: text.optional(),
  }, (controller, { runId, question, actor }) => controller.reportRunNeedsInput(runId, question, actor)),

  defineTool("run_complete", "Record the outcome and artifacts of a run.", {
    runId: nonEmptyText,
    summary: nonEmptyText,
    failed: z.boolean().optional(),
    error: text.optional(),
    artifacts: z.array(artifact).optional(),
    actor: text.optional(),
  }, (controller, { runId, summary, ...options }) => controller.reportRunComplete(runId, summary, options)),

  defineTool("hub_notify", "Send a notification through the configured Baton notification sinks.", {
    title: nonEmptyText,
    body: nonEmptyText,
    severity: z.enum(["info", "action_required", "success", "error"]).optional(),
    issueNumber: positiveInteger.optional(),
    runId: nonEmptyText.optional(),
  }, (controller, { severity = "info", ...event }) => controller.notify({
    ...event,
    kind: "custom",
    severity,
  })),
];

export const BATON_MCP_TOOLS = toolHandlers.map(({ definition }) => definition);
