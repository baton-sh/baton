import { redactObject, type ActionExecutionOptions, type ActionExecutionResult, type ChannelAction } from "@baton-sh/core";
import type { LarkBaseAdapter } from "./adapters/base.js";
import type { LarkCalendarAdapter } from "./adapters/calendar.js";
import type { LarkDocsAdapter } from "./adapters/docs.js";
import type { LarkImAdapter } from "./adapters/im.js";
import type { LarkTaskAdapter } from "./adapters/task.js";
import { errorText, LarkCliError, larkObject, larkString, parseJson, type LarkIdentity } from "./cli-runner.js";

export interface LarkAdapters {
  im: LarkImAdapter;
  calendar: LarkCalendarAdapter;
  docs: LarkDocsAdapter;
  task: LarkTaskAdapter;
  base: LarkBaseAdapter;
}

export class LarkWriteback {
  constructor(
    private readonly adapters: LarkAdapters,
    private readonly config: { identity?: LarkIdentity; allowBotFallbackOnMissingUserSendScope?: boolean } = {},
  ) {}

  async execute(action: ChannelAction, options: ActionExecutionOptions = {}): Promise<ActionExecutionResult> {
    if (action.channel !== "lark") return { ok: false, error: "Action is not for the Lark channel" };
    const destructiveDocUpdate =
      action.actionType === "docs.update" &&
      typeof action.payload.command === "string" &&
      ["overwrite", "block_delete"].includes(action.payload.command);
    if ((action.highRisk || action.requiresConfirm || destructiveDocUpdate) && options.confirmed !== true && options.dryRun !== true) {
      return { ok: false, requiresConfirm: true, error: "Lark action requires confirmation" };
    }

    try {
      const data = await this.mutate(action, options);
      const record = larkObject(data);
      let externalMessageId: string | undefined;
      if (options.dryRun !== true) {
        if (action.actionType === "im.send" || action.actionType === "im.reply") {
          externalMessageId = larkString((larkObject(record?.message) ?? record)?.message_id);
        } else if (action.actionType === "docs.comment_reply") {
          externalMessageId = larkString((larkObject(record?.reply) ?? record)?.reply_id);
        }
      }
      return {
        ok: true,
        ...(externalMessageId && { externalMessageId }),
        output: redactObject(record ?? (data === undefined ? {} : { data })),
      };
    } catch (error) {
      const requiresConfirm = error instanceof LarkCliError && error.exitCode === 10;
      return { ok: false, ...(requiresConfirm && { requiresConfirm }), error: errorText(error) };
    }
  }

  private async mutate(action: ChannelAction, options: ActionExecutionOptions): Promise<unknown> {
    const { actionType, editableField } = action;
    const edited = options.editedText;
    const snakeCase = (key: string) => key.replace(/[A-Z]/g, (letter) => "_" + letter.toLowerCase());
    const read = (...keys: string[]): unknown => {
      if (edited !== undefined && editableField && keys.some((key) => key === editableField || snakeCase(key) === editableField)) {
        return edited;
      }
      for (const key of keys) {
        const value = action.payload[key] ?? action.payload[snakeCase(key)];
        if (value !== undefined && value !== null) return value;
      }
    };
    const str = (...keys: string[]) => {
      const value = read(...keys);
      return typeof value === "string" ? value : undefined;
    };
    const required = (...keys: string[]) => {
      const value = str(...keys);
      if (!value?.trim()) throw new TypeError(`Missing ${keys[0]} for ${actionType}`);
      return value;
    };
    const body = (...keys: string[]) => edited !== undefined && (!editableField || editableField === "text")
      ? edited : str(...keys);
    const requiredBody = (...keys: string[]) => {
      const content = body(...keys);
      if (!content?.trim()) throw new TypeError(`Missing ${keys[0]} for ${actionType}`);
      return content;
    };
    const list = (key: string): string[] | undefined => {
      const value = read(key);
      if (value === undefined) return undefined;
      if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
        throw new TypeError(`Invalid ${key} for ${actionType}`);
      }
      return value;
    };
    const choice = <T extends string>(key: string, choices: readonly T[], ...aliases: string[]): T | undefined => {
      const value = read(key, ...aliases);
      if (value === undefined) return undefined;
      const selected = choices.find((item) => item === value);
      if (!selected) throw new TypeError(`Invalid ${key} for ${actionType}`);
      return selected;
    };
    const run = { identity: this.config.identity ?? "user", dryRun: options.dryRun, confirmed: options.confirmed };
    const { base, calendar, docs, im, task } = this.adapters;
    const description = () => body("description", "text", "markdown", "content");
    const docFormat = () => choice("docFormat", ["xml", "markdown"] as const) ?? "markdown";

    switch (actionType) {
      case "im.reply":
      case "im.send": {
        const content = requiredBody("markdown", "text", "content");
        const message = {
          ...(str("markdown") !== undefined ? { markdown: content } : { text: content }),
          idempotencyKey: str("idempotencyKey"),
          allowBotFallback: this.config.allowBotFallbackOnMissingUserSendScope === true,
        };
        return actionType === "im.reply"
          ? im.replyMessage({ ...message, messageId: required("messageId"), replyInThread: read("replyInThread") === true }, run)
          : im.sendMessage({ ...message, chatId: str("chatId"), userId: str("userId", "openId") }, run);
      }
      case "im.react":
        return im.react({ messageId: required("messageId"), emojiType: required("emojiType", "emoji") }, run);
      case "calendar.create":
        return calendar.createEvent({
          calendarId: str("calendarId"), summary: required("summary", "title"), description: description(),
          startIso: required("startIso", "start"), endIso: required("endIso", "end"),
          attendeeIds: list("attendeeIds"), rrule: str("rrule"),
        }, run);
      case "calendar.update":
        return calendar.updateEvent({
          calendarId: str("calendarId"), eventId: required("eventId"),
          summary: str("summary", "title"), description: description(),
          startIso: str("startIso", "start"), endIso: str("endIso", "end"),
          addAttendeeIds: list("addAttendeeIds"), removeAttendeeIds: list("removeAttendeeIds"),
          applyTo: choice("applyTo", ["single", "all", "this-and-following"] as const),
        }, run);
      case "calendar.rsvp": {
        const rsvpStatus = choice("rsvpStatus", ["accept", "decline", "tentative"] as const, "status");
        if (!rsvpStatus) throw new TypeError("Missing rsvpStatus for calendar.rsvp");
        return calendar.rsvpEvent({ calendarId: str("calendarId"), eventId: required("eventId"), rsvpStatus }, run);
      }
      case "docs.comment_reply":
        return docs.replyToComment({
          fileToken: required("fileToken", "token", "url"), fileType: str("fileType", "type") ?? "docx",
          commentId: required("commentId"), text: requiredBody("text", "content", "markdown"),
        }, run);
      case "docs.create":
        return docs.createDoc({
          title: required("title"), content: requiredBody("content", "markdown", "text"), docFormat: docFormat(),
          parentToken: str("parentToken"), parentPosition: str("parentPosition"),
        }, run);
      case "docs.update":
        return docs.updateDoc({
          doc: required("doc", "fileToken", "token", "url"), command: required("command"),
          content: body("content", "markdown", "text"), docFormat: docFormat(), pattern: str("pattern"),
          blockId: str("blockId"), startBlockId: str("startBlockId"), endBlockId: str("endBlockId"),
          srcBlockIds: list("srcBlockIds"),
        }, run);
      case "task.create":
        return task.createTask({
          summary: required("summary", "title"), description: description(), due: str("due"),
          assignees: list("assignees"), followers: list("followers"),
          tasklistId: str("tasklistId", "tasklistGuid"), idempotencyKey: str("idempotencyKey"),
        }, run);
      case "task.update": {
        const extra = read("data");
        const data = larkObject(typeof extra === "string" ? parseJson(extra) : extra);
        if (extra !== undefined && data === undefined) throw new TypeError("Invalid data for task.update");
        return task.updateTask({
          taskId: required("taskId", "taskGuid"), summary: str("summary", "title"),
          description: description(), due: str("due"), data,
        }, run);
      }
      case "task.comment":
        return task.commentTask({
          taskId: required("taskId", "taskGuid"), content: requiredBody("content", "text", "markdown"),
        }, run);
      case "base.record_upsert":
      case "base.record_create": {
        const fields = larkObject(read("fields"));
        if (!fields) throw new TypeError(`Missing fields for ${actionType}`);
        return base.upsertRecord({
          baseToken: required("baseToken"), tableId: required("tableId"), fields,
          recordId: actionType === "base.record_upsert" ? str("recordId") : undefined,
        }, run);
      }
      default:
        throw new TypeError("Unsupported Lark action");
    }
  }
}
