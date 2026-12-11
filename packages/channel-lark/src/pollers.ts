import {
  makeEventId, type BatonStore, type ChannelEnvelope, type LarkChannelConfig,
  type LarkWatchedChatConfig, type PolicyConfig,
} from "@baton-sh/core";
import type { BaseRecordRow } from "./adapters/base.js";
import type { LarkChat, LarkMessage } from "./adapters/im.js";
import { commentText, type LarkCommentReply } from "./adapters/docs.js";
import { errorText, larkObject, larkString, parseJson } from "./cli-runner.js";
import type { LarkEventKey } from "./event-bus.js";
import type { LarkAdapters } from "./writeback.js";

export const LARK_POLL_DOMAINS = ["im", "calendar", "task", "base", "docs"] as const;
export type LarkPollDomain = typeof LARK_POLL_DOMAINS[number];
type WatermarkStore = Pick<BatonStore, "getWatermark" | "setWatermark">;

interface Scan {
  dryRun: boolean;
  now: number;
  events: Map<string, ChannelEnvelope>;
  warnings: string[];
  accept: (event: ChannelEnvelope) => Promise<boolean>;
}

interface Cursor {
  latest: number;
  ids: string[];
}

interface SnapshotEntry {
  id: string;
  revision: string;
  envelope: ChannelEnvelope;
}

interface Snapshot {
  sequence: number;
  revisions: Record<string, string>;
}

interface Source {
  id: string;
  title?: string;
  url?: string;
  workspaceId?: string;
}

interface CommentContext extends Source {
  fileType?: string;
  commentId: string;
}

const HOUR = 3_600_000;

function timestamp(value: unknown): number | undefined {
  const input = larkObject(value);
  value = input ? input.timestamp ?? input.datetime ?? input.date : value;
  const numeric = typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value))
    ? Number(value) : undefined;
  const ms = numeric !== undefined
    ? numeric >= 1e14 ? numeric / 1_000 : numeric >= 1e11 ? numeric : numeric * 1_000
    : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? ms : undefined;
}

function identifier(value: unknown): string | undefined {
  return larkString(value) ?? larkString(larkObject(value)?.open_id ?? larkObject(value)?.id);
}

function typedUrl(value: unknown): string | undefined {
  return typeof value === "string" && /^https?:\/\//i.test(value) ? value : undefined;
}

function revision(fields: unknown): string {
  return makeEventId(JSON.stringify(fields, (_key, value: unknown) => {
    const record = larkObject(value);
    return record ? Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]])) : value;
  }));
}

function flattenMessages(messages: LarkMessage[]): LarkMessage[] {
  return messages.flatMap((message) => [message, ...flattenMessages(message.thread_replies ?? [])]);
}

export class LarkPollers {
  private readonly running = new Map<LarkPollDomain, Promise<Scan>>();

  constructor(
    private readonly config: LarkChannelConfig,
    private readonly store: WatermarkStore,
    private readonly adapters: LarkAdapters,
    private readonly selfId: () => string | undefined,
    private readonly coldStart: PolicyConfig["coldStartStrategy"] = "mark_latest",
  ) {}

  async scan(domains: LarkPollDomain[], dryRun: boolean, accept: Scan["accept"]): Promise<{
    events: ChannelEnvelope[]; warnings: string[];
  }> {
    const results = await Promise.all(domains.map((domain) => this.scanDomain(domain, dryRun, accept)));
    const events = new Map(results.flatMap((result) => [...result.events]));
    return {
      events: [...events.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp)),
      warnings: results.flatMap((result) => result.warnings),
    };
  }

  private scanDomain(domain: LarkPollDomain, dryRun: boolean, accept: Scan["accept"]): Promise<Scan> {
    const previous = this.running.get(domain) ?? Promise.resolve();
    const run = previous.then(async () => {
      const scan: Scan = { dryRun, accept, now: Date.now(), events: new Map(), warnings: [] };
      await this.source(scan, domain, () => this[domain](scan));
      return scan;
    });
    this.running.set(domain, run);
    void run.then(() => {
      if (this.running.get(domain) === run) this.running.delete(domain);
    });
    return run;
  }

  private async source(scan: Scan, label: string, poll: () => Promise<void>): Promise<void> {
    try {
      await poll();
    } catch (error) {
      scan.warnings.push(`${label}: ${errorText(error)}`);
    }
  }

  private read<T>(key: string): T | undefined {
    const value = this.store.getWatermark(`lark:${key}`);
    return value === null ? undefined : parseJson(value) as T | undefined;
  }

  private write(scan: Scan, key: string, value: unknown): void {
    if (!scan.dryRun) this.store.setWatermark(`lark:${key}`, JSON.stringify(value));
  }

  private async emit(scan: Scan, event: ChannelEnvelope): Promise<void> {
    if (!scan.events.has(event.eventId) && await scan.accept(event)) scan.events.set(event.eventId, event);
  }

  private async im(scan: Scan): Promise<void> {
    const chats = new Map(this.config.watchedChats.map((chat) => [chat.chatId, {
      chat_id: chat.chatId, name: chat.name, chat_mode: "group",
    } as LarkChat]));
    if (this.config.identity !== "bot") {
      await this.source(scan, "IM chat discovery", async () => {
        for (const chat of await this.adapters.im.listChats(["p2p"], { maxPages: 1, limit: 15 })) {
          if (chat.chat_id) chats.set(chat.chat_id, { ...chat, chat_mode: chat.chat_mode ?? "p2p" });
        }
      });
    }
    const watched = new Map(this.config.watchedChats.map((chat) => [chat.chatId, chat]));
    for (const chat of chats.values()) {
      const config = watched.get(chat.chat_id);
      if (config?.engageMode === "disabled") continue;
      await this.source(scan, "IM message history", () => this.chatMessages(scan, chat, config));
    }
  }

  private async chatMessages(scan: Scan, chat: LarkChat, watched?: LarkWatchedChatConfig): Promise<void> {
    const key = `im:${chat.chat_id}`;
    const previous = this.read<Cursor>(key);
    const cold = previous === undefined && this.coldStart === "mark_latest" && !scan.dryRun;
    const start = (previous?.latest ?? scan.now - HOUR) - 1_000;
    const tokens = new Set<string>();
    const messages = new Map<string, LarkMessage>();
    let pageToken: string | undefined;

    do {
      const page = await this.adapters.im.listMessages({
        chatId: chat.chat_id, pageSize: 50, pageToken,
        order: cold ? "desc" : "asc",
        startIso: cold ? undefined : new Date(start).toISOString(),
      });
      for (const message of flattenMessages(page.messages)) {
        if (message.message_id) messages.set(message.message_id, message);
      }
      pageToken = !cold && page.hasMore ? page.pageToken : undefined;
      if (!cold && page.hasMore && (!pageToken || tokens.has(pageToken))) throw new Error("Invalid Lark IM message cursor");
      if (pageToken) tokens.add(pageToken);
    } while (pageToken);

    let latest = previous?.latest ?? (cold && messages.size === 0 ? scan.now : start);
    const ids = new Set(previous?.ids);
    const ordered = [...messages.values()].map((message) => ({
      message, time: timestamp(message.create_time) ?? previous?.latest ?? start,
    })).sort((a, b) => a.time - b.time);
    for (const { message, time } of ordered) {
      if (time < latest) continue;
      if (time > latest) {
        latest = time;
        ids.clear();
      }
      if (ids.has(message.message_id)) continue;
      ids.add(message.message_id);
      if (cold) continue;
      const event = this.messageEnvelope(message, chat, watched, time);
      if (event) await this.emit(scan, event);
    }
    this.write(scan, key, { latest, ids: [...ids] });
  }

  private messageEnvelope(message: Record<string, unknown>, chat: LarkChat, watched: LarkWatchedChatConfig | undefined,
    time: number, raw = message): ChannelEnvelope | undefined {
    const id = larkString(message.message_id);
    if (!id || message.deleted === true) return undefined;
    const sender = larkObject(message.sender);
    const actor = identifier(sender?.id ?? sender?.sender_id ?? message.sender_id);
    const dm = (message.chat_type ?? chat.chat_mode) === "p2p";
    const self = this.selfId();
    const mentions: unknown[] = Array.isArray(message.mentions) ? message.mentions : [];
    const mentioned = message.is_at_me === true || message.is_mentioned === true ||
      Boolean(self && mentions.some((mention) => {
        const item = larkObject(mention);
        return identifier(item?.id ?? item?.open_id) === self;
      }));
    const mode = watched?.engageMode ?? (dm ? "all" : "mention_only");
    if (mode === "disabled" || (mode === "mention_only" && !mentioned)) return undefined;
    const thread = larkString(message.thread_id ?? message.root_id);
    const chatId = chat.chat_id;
    const chatRef = `im:chat:${chatId}`;
    const title = larkString(message.chat_name) ?? watched?.name ?? chat.name;
    const text = typeof message.content === "string" ? message.content : commentText(message.content);
    return {
      eventId: makeEventId("lark", "message", id), channel: "lark", domain: dm ? "im_dm" : "im_group",
      sourceRef: `im:message:${id}`, threadKey: thread ? `${chatRef}:${thread}` : chatRef,
      senderId: actor ?? "", senderName: larkString(sender?.name ?? message.sender_name) ?? "",
      isSelf: Boolean(actor && actor === self), isMentioned: mentioned, text, title,
      timestamp: new Date(time).toISOString(),
      externalLinks: [
        { kind: "lark_chat", externalId: chatId, title, url: typedUrl(chat.chat_app_link) },
        { kind: "lark_message", externalId: id, url: typedUrl(message.message_app_link ?? message.app_link) },
      ],
      meta: { chatId, messageId: id, threadId: thread, workspaceId: watched?.workspaceId },
      raw,
    };
  }

  private async calendar(scan: Scan): Promise<void> {
    const calendarId = this.config.calendarId;
    const items = await this.adapters.calendar.getAgenda({
      calendarId,
      startIso: new Date(scan.now - HOUR).toISOString(),
      endIso: new Date(scan.now + 7 * 24 * HOUR).toISOString(),
    });
    const records = items.flatMap((item): SnapshotEntry[] => {
      if (!item.event_id) return [];
      const id = item.event_id;
      const version = revision([item.summary, item.description, item.start_time ?? item.start, item.end_time ?? item.end,
        item.status, item.rsvp_status, item.recurrence, item.attendees, item.updated_at ?? item.update_time]);
      const title = larkString(item.summary);
      const sourceRef = `calendar:${calendarId}:${id}`;
      return [{ id, revision: version, envelope: this.envelope({
        id, title, url: typedUrl(item.app_link ?? item.url),
      }, "calendar", "lark_event", sourceRef, version, item, scan.now, {
        calendarId: larkString(item.calendar_id) ?? calendarId, eventId: id,
      }) }];
    });
    await this.snapshot(scan, `calendar:${calendarId}`, records);
  }

  private async task(scan: Scan): Promise<void> {
    const lists = [
      ...(this.config.identity === "bot" ? [] : [{ id: undefined, read: () => this.adapters.task.getRelatedTasks() }]),
      ...this.config.watchedTasklists.map((id) => ({
        id, read: () => this.adapters.task.listTasklistTasks({ tasklistGuid: id }),
      })),
    ];
    for (const list of lists) {
      await this.source(scan, "Task list", async () => {
        const items = await list.read();
        const records = items.flatMap((item) => item.guid ? [this.taskEntry(item, item.guid, list.id, scan.now)] : []);
        await this.snapshot(scan, `task:${list.id ?? "related"}`, records);
      });
    }
  }

  private taskEntry(item: Record<string, unknown>, id: string, tasklistGuid: string | undefined, now: number,
    raw = item): SnapshotEntry {
    const changed = item.updated_at ?? item.update_time;
    const version = changed === undefined ? revision([item.summary, item.description, item.due ?? item.due_at,
      item.completed_at, item.status ?? item.completed, item.members]) : String(timestamp(changed) ?? changed);
    return { id, revision: version, envelope: this.envelope(
      { id, title: larkString(item.summary), url: typedUrl(item.url) }, "task", "lark_task", `task:${id}`,
      version, item, now, { taskId: id, tasklistGuid }, raw,
    ) };
  }

  private async base(scan: Scan): Promise<void> {
    for (const board of this.config.watchedBases) {
      await this.source(scan, "Base table", async () => {
        const { baseToken, tableId, title, workspaceId } = board;
        const key = `base:${baseToken}:${tableId}`;
        const rows = await this.adapters.base.listRecords({ baseToken, tableId });
        const records = rows.map(({ recordId, fields, fieldTypes }: BaseRecordRow): SnapshotEntry => {
          const id = `${baseToken}:${tableId}:${recordId}`;
          const version = revision(fields);
          const row = { text: JSON.stringify(fields) };
          return { id: recordId, revision: version, envelope: this.envelope(
            { id, title, workspaceId }, "board", "lark_base", `${key}:${recordId}`, version, row, scan.now,
            { baseToken, tableId, recordId, fields, fieldTypes }, { recordId, fields, fieldTypes },
          ) };
        });
        await this.snapshot(scan, key, records);
      });
    }
  }

  private async docs(scan: Scan): Promise<void> {
    for (const doc of this.config.watchedDocs) {
      await this.source(scan, "Document comments", async () => {
        const key = `docs:${doc.token}`;
        const records: SnapshotEntry[] = [];
        const target = { token: doc.token, type: doc.fileType };
        await this.pages((pageToken) => this.adapters.docs.listComments({ ...target, pageToken }), async (page) => {
          for (const comment of page.items ?? []) {
            if (!comment.comment_id) continue;
            const source: CommentContext = {
              id: page.file_token ?? doc.token, title: doc.title, url: typedUrl(doc.token),
              workspaceId: doc.workspaceId, fileType: page.file_type ?? doc.fileType, commentId: comment.comment_id,
            };
            let replies = comment.reply_list?.replies ?? [];
            if (comment.has_more) replies = await this.replies(target, comment.comment_id);
            const entries = replies.length > 0 ? replies : [comment];
            for (const reply of entries) {
              const event = this.commentEnvelope(source, { ...reply, user_id: reply.user_id ?? comment.user_id }, scan.now);
              records.push({ id: event.eventId, revision: event.eventId, envelope: event });
            }
          }
        });
        await this.snapshot(scan, key, records);
      });
    }
  }

  private async snapshot(scan: Scan, key: string, records: SnapshotEntry[]): Promise<void> {
    const previous = this.read<Snapshot>(key);
    const revisions = Object.fromEntries(records.map(({ id, revision }) => [id, revision]));
    if (previous?.revisions && Object.keys(previous.revisions).length === Object.keys(revisions).length &&
      records.every(({ id, revision }) => previous.revisions[id] === revision)) return;
    const sequence = (previous?.sequence ?? 0) + 1;
    if (previous !== undefined || this.coldStart !== "mark_latest" || scan.dryRun) {
      for (const item of records) {
        if (previous?.revisions?.[item.id] === item.revision) continue;
        const event = item.envelope;
        // A snapshot can revert to an earlier value without an upstream revision on boards and calendars.
        if (event.domain === "board" || event.domain === "calendar") {
          event.eventId = makeEventId(event.eventId, String(sequence));
        }
        await this.emit(scan, event);
      }
    }
    this.write(scan, key, { sequence, revisions });
  }

  private async pages<T extends { has_more?: boolean; page_token?: string }>(
    read: (token?: string) => Promise<T>, use: (page: T) => void | Promise<void>,
  ): Promise<void> {
    let token: string | undefined;
    const seen = new Set<string>();
    do {
      const page = await read(token);
      if (!page) return;
      await use(page);
      token = page.has_more ? page.page_token : undefined;
      if (page.has_more && (!token || seen.has(token))) throw new Error("Invalid Lark Drive page cursor");
      if (token) seen.add(token);
    } while (token);
  }

  private async replies(target: { token: string; type?: string }, commentId: string): Promise<LarkCommentReply[]> {
    const replies: LarkCommentReply[] = [];
    await this.pages((pageToken) => this.adapters.docs.listCommentReplies({ ...target, commentId, pageToken }), (page) => {
      replies.push(...(page.items ?? []));
    });
    return replies;
  }

  private commentEnvelope(source: CommentContext, reply: Record<string, unknown>, now: number,
    raw = reply): ChannelEnvelope {
    const replyId = larkString(reply.reply_id);
    const ref = `docs:${source.id}:comment:${source.commentId}`;
    return this.envelope(source, "doc_comment", "lark_doc", ref, replyId ?? "root", {
      ...reply, text: commentText(reply.content ?? reply.text),
      updated_by: reply.user_id, update_time: reply.create_time ?? reply.timestamp,
    }, now, { fileToken: source.id, fileType: source.fileType, commentId: source.commentId, replyId }, raw);
  }

  private envelope(source: Source, domain: ChannelEnvelope["domain"], kind: ChannelEnvelope["externalLinks"][number]["kind"],
    ref: string, version: string, item: Record<string, unknown>, now: number, meta: Record<string, unknown>,
    raw = item): ChannelEnvelope {
    const sender = identifier(item.updated_by ?? item.last_modified_by);
    return {
      eventId: makeEventId("lark", ref, version), channel: "lark", domain, sourceRef: ref, threadKey: ref,
      senderId: sender ?? "", senderName: larkString(item.sender_name) ?? "",
      isSelf: Boolean(sender && this.selfId() === sender), isMentioned: item.is_mentioned === true,
      title: source.title, text: larkString(item.text) ?? [source.title, larkString(item.description)].filter(Boolean).join("\n"),
      timestamp: new Date(timestamp(item.updated_at ?? item.update_time ?? item.created_at) ?? now).toISOString(),
      externalLinks: [{ kind, externalId: source.id, url: source.url, title: source.title }],
      meta: { ...meta, workspaceId: source.workspaceId },
      raw,
    };
  }

  async fromRealtime(key: LarkEventKey, raw: Record<string, unknown>): Promise<ChannelEnvelope | undefined> {
    const event = larkObject(raw.event) ?? raw;
    const header = larkObject(raw.header);
    const now = timestamp(header?.create_time ?? event.timestamp) ?? Date.now();
    switch (key) {
      case "im.message.receive_v1": {
        const message = larkObject(event.message) ?? event;
        const chatId = larkString(message.chat_id);
        if (!chatId) return undefined;
        const content = message === event ? message.content :
          larkObject(typeof message.content === "string" ? parseJson(message.content) : message.content) ?? message.content;
        return this.messageEnvelope({
          ...message, content, sender: event.sender ?? message.sender, sender_id: event.sender_id ?? message.sender_id,
        }, { chat_id: chatId }, this.config.watchedChats.find((chat) => chat.chatId === chatId),
        timestamp(message.create_time) ?? now, raw);
      }
      case "drive.notice.comment_add_v1": {
        const id = larkString(event.file_token);
        const commentId = larkString(event.comment_id);
        const sender = identifier(event.from_open_id);
        if (!id || !commentId || (sender && sender === this.selfId())) return undefined;
        const watched = this.config.watchedDocs.find((doc) => doc.token === id || typedUrl(doc.token)?.endsWith(`/${id}`));
        const source: CommentContext = {
          id, commentId, title: watched?.title, workspaceId: watched?.workspaceId,
          url: typedUrl(event.url) ?? typedUrl(watched?.token), fileType: larkString(event.file_type) ?? watched?.fileType ?? "docx",
        };
        const replyId = larkString(event.reply_id);
        let reply: Record<string, unknown> | undefined;
        if (!commentText(event.content ?? event.text)) {
          // Notices carry IDs. Keep the comment reference if Drive cannot return the body.
          try {
            const replies = await this.replies({ token: id, type: source.fileType }, commentId);
            reply = replyId ? replies.find((item) => item.reply_id === replyId) :
              event.notice_type === "add_reply" ? undefined : replies[0];
          } catch {
            reply = undefined;
          }
        }
        return this.commentEnvelope(source, {
          ...event, ...reply, reply_id: replyId ?? reply?.reply_id,
          user_id: event.from_open_id ?? reply?.user_id,
        }, now, raw);
      }
      case "task.task.update_user_access_v2": {
        const guid = larkString(event.task_guid);
        if (!guid) return undefined;
        const tasklistGuid = larkString(event.tasklist_guid);
        try {
          const task = await this.adapters.task.getTask(guid);
          if (task?.guid) return this.taskEntry(task, guid, tasklistGuid, now, raw).envelope;
        } catch {
          // Deletions and lost access do not have a readable task resource.
        }
        const envelope = this.taskEntry(event, guid, tasklistGuid, now, raw).envelope;
        envelope.eventId = makeEventId("lark", "task", guid,
          larkString(header?.event_id ?? event.event_id) ?? revision(event));
        return envelope;
      }
    }
  }
}
