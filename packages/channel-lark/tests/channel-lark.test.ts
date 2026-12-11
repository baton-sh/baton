import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { ChannelAction, ChannelEnvelope, LarkChannelConfig } from "@baton-sh/core";
import {
  LarkBaseAdapter, LarkCalendarAdapter, LarkChannel, LarkCliRunner, LarkConfirmationRequired,
  LarkDocsAdapter, LarkImAdapter, LarkMissingScopeError, LarkTaskAdapter, USER_SEND_SCOPE,
  USER_SEND_SCOPE_REMEDIATION, type LarkProcess,
} from "../src/index.js";

interface Invocation {
  args: string[];
  env: NodeJS.ProcessEnv;
  stdin: string;
}

interface ProcessResult {
  exit?: number;
  stdout?: string;
  stderr?: string;
}

class MockProcess extends EventEmitter implements LarkProcess {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin: Writable;
  readonly signals: NodeJS.Signals[] = [];
  private closed = false;

  constructor(run: (stdin: string) => ProcessResult) {
    super();
    let stdin = "";
    this.stdin = new Writable({
      write(chunk: Buffer, _encoding, done) {
        stdin += chunk.toString();
        done();
      },
    });
    this.stdin.once("finish", () => {
      const result = run(stdin);
      this.close(result);
    });
  }

  close(result: ProcessResult = {}, signal: NodeJS.Signals | null = null): void {
    if (this.closed) return;
    this.closed = true;
    this.stdout.end(result.stdout);
    this.stderr.end(result.stderr);
    queueMicrotask(() => this.emit("close", result.exit ?? 0, signal));
  }

  kill(signal: NodeJS.Signals): boolean {
    this.signals.push(signal);
    this.close({}, signal);
    return true;
  }
}

function ok(data: unknown = {}): ProcessResult {
  return { stdout: JSON.stringify({ ok: true, data }) };
}

function fail(exit: number, error: Record<string, unknown>): ProcessResult {
  return { exit, stderr: `CLI diagnostic\n${JSON.stringify({ ok: false, error })}` };
}

function mockCli(respond: (call: Invocation) => ProcessResult = () => ok(), runnerOptions = {}) {
  const calls: Invocation[] = [];
  const consumers = new Map<string, MockProcess>();
  const spawn = vi.fn((_bin: string, argv: readonly string[], { env }: { env: NodeJS.ProcessEnv }) => {
    const args = [...argv];
    const process = new MockProcess((stdin) => {
      const invocation = { args, env, stdin };
      if (args[0] === "event" && args[1] === "consume" && !args.includes("--dry-run")) return {};
      calls.push(invocation);
      return respond(invocation);
    });
    if (args[0] === "event" && args[1] === "consume" && !args.includes("--dry-run")) consumers.set(args[2], process);
    return process;
  });
  const runner = new LarkCliRunner({ spawn, ...runnerOptions });
  return { calls, consumers, spawn, runner };
}

const identity = { onBehalfOf: { openId: "ou_example_self", userName: "Example owner" }, identity: "user" };
const gate = fail(10, { type: "confirmation", hint: "Pass --yes", message: "Confirm this change" });
const missingScope = fail(1, { subtype: "missing_scope", missing_scopes: [USER_SEND_SCOPE], message: "Missing scope" });

function setting(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
}

function config(overrides: Partial<LarkChannelConfig> = {}): LarkChannelConfig {
  return {
    enabled: true, binary: "lark-cli", identity: "user", noProxy: true,
    allowBotFallbackOnMissingUserSendScope: false, eventBusEnabled: false,
    pollIntervals: { imSeconds: 60, calendarSeconds: 60, docsSeconds: 60, taskSeconds: 60, baseSeconds: 60 },
    watchedChats: [], watchedDocs: [], watchedBases: [], watchedTasklists: [], calendarId: "primary",
    ...overrides,
  };
}

function stateStore() {
  const watermarks = new Map<string, string>();
  const seen = new Set<string>();
  const sent = new Set<string>();
  return {
    watermarks,
    getWatermark: (key: string) => watermarks.get(key) ?? null,
    setWatermark: vi.fn((key: string, value: string) => { watermarks.set(key, value); }),
    hasSeenEvent: (id: string) => seen.has(id),
    markEventSeen: vi.fn((id: string) => {
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    }),
    isOwnSentMessage: (_channel: string, id: string) => sent.has(id),
    recordSentMessage: vi.fn((_channel: string, id: string, _target: string) => { sent.add(id); }),
  };
}

function action(actionType: string, payload: Record<string, unknown>, extra: Partial<ChannelAction> = {}): ChannelAction {
  return { channel: "lark", actionType, targetRef: "example", targetSummary: "Example", payload, previewText: "", ...extra };
}

describe("LarkCliRunner", () => {
  it("surfaces the exit-10 confirmation gate without retrying or supplying --yes", async () => {
    const { runner, calls } = mockCli(() => gate);
    await expect(runner.runData(["docs", "+update"])).rejects.toBeInstanceOf(LarkConfirmationRequired);
    expect(calls).toHaveLength(1);
    expect(calls[0].args).not.toContain("--yes");
  });

  it("sets the no-proxy environment and uses user identity by default", async () => {
    const { runner, calls } = mockCli();
    await runner.runData(["im", "+chat-list"]);
    expect(calls[0].env.LARK_CLI_NO_PROXY).toBe("1");
    expect(setting(calls[0].args, "--as")).toBe("user");
    const direct = mockCli(() => ok(), { noProxy: false });
    await direct.runner.runData(["whoami"]);
    expect(direct.calls[0].env.LARK_CLI_NO_PROXY).toBeUndefined();
  });

  it("identifies the missing user scope and includes the exact remediation", async () => {
    const { runner } = mockCli(() => missingScope);
    const result = runner.runData(["im", "+messages-send"]);
    await expect(result).rejects.toBeInstanceOf(LarkMissingScopeError);
    await expect(result).rejects.toMatchObject({ missingScopes: [USER_SEND_SCOPE] });
    await expect(result).rejects.toThrow('lark-cli auth login --scope "im:message.send_as_user" --no-wait --json');
  });

  it("redacts CLI diagnostic secrets and structured error details", async () => {
    const secret = "synthetic-secret-0000";
    const { runner } = mockCli(() => fail(1, {
      message: `CLI request for --base-token ${secret} exposed Bearer ${secret}`,
      access_token: secret,
    }));
    const result = runner.runData(["base", "+record-list"]);
    await expect(result).rejects.toMatchObject({ detail: {
      access_token: "***", message: "CLI request for --base-token *** exposed Bearer ***",
    } });
    await expect(result).rejects.not.toThrow(secret);
  });

  it("omits --json for event probes and other event subcommands", async () => {
    const { runner, calls } = mockCli();
    await runner.runData(["event", "consume", "im.message.receive_v1"], { dryRun: true });
    await runner.runData(["event", "list"]);
    expect(calls.map(({ args }) => args.includes("--json"))).toEqual([false, false]);
    expect(calls[0].args).toContain("--dry-run");
  });

  it("unwraps auth and identity data and handles older identity-flag validation", async () => {
    const { runner, calls } = mockCli(({ args }) => {
      if (args[0] === "whoami") return { stdout: JSON.stringify({ ok: true, result: identity }) };
      if (args.includes("--as")) return fail(2, { subtype: "invalid_argument", message: 'unknown flag "--as" for "lark-cli auth status"' });
      return { stdout: JSON.stringify({ identities: { user: { scopes: USER_SEND_SCOPE } } }) };
    });
    expect(await runner.runData(["whoami"], { identity: "user" })).toEqual(identity);
    expect(await runner.runData(["auth", "status"], { identity: "user" })).toEqual({
      identities: { user: { scopes: USER_SEND_SCOPE } },
    });
    expect(calls.map(({ args }) => setting(args, "--as"))).toEqual(["user", "user", undefined]);
  });
});

describe("Lark adapters", () => {
  it.each([[100, "50"], [0, "1"]])("clamps IM history page size %s to %s", async (pageSize, expected) => {
    const { runner, calls } = mockCli(() => ok({ messages: [{ message_id: "om_example" }], has_more: true, page_token: "next" }));
    const im = new LarkImAdapter(runner);
    expect(await im.listMessages({ chatId: "oc_example", pageSize })).toEqual({
      messages: [{ message_id: "om_example" }], hasMore: true, pageToken: "next",
    });
    expect(calls[0].args.slice(0, 2)).toEqual(["im", "+chat-messages-list"]);
    expect(setting(calls[0].args, "--page-size")).toBe(expected);
  });

  it("continues large-group empty history results with a search cursor", async () => {
    const { runner, calls } = mockCli(({ args }) => args[1] === "+chat-messages-list"
      ? ok({ messages: [], has_more: true })
      : ok({ messages: [{ message_id: "om_example" }], has_more: true, page_token: "next" }));
    const im = new LarkImAdapter(runner);
    const first = await im.listMessages({ chatId: "oc_example" });
    await im.listMessages({ chatId: "oc_example", pageToken: first.pageToken });
    expect(calls.map(({ args }) => args[1])).toEqual(["+chat-messages-list", "+messages-search", "+messages-search"]);
    expect(setting(calls[2].args, "--page-token")).toBe("next");
  });

  it("lists the requested calendar, creates an event and RSVPs", async () => {
    const { runner, calls } = mockCli(({ args }) => args[1] === "+agenda"
      ? ok({ events: [{ event_id: "event_example" }] }) : ok());
    const calendar = new LarkCalendarAdapter(runner);
    const startIso = "2026-01-02T10:00:00Z";
    const endIso = "2026-01-02T11:00:00Z";
    const reference = { eventId: "event_example", calendarId: "calendar_example" };
    expect(await calendar.getAgenda({ calendarId: reference.calendarId, startIso, endIso }))
      .toEqual([{ event_id: "event_example" }]);
    await calendar.createEvent({ summary: "Weekly review", startIso, endIso, description: "Meeting notes" });
    await calendar.rsvpEvent({ ...reference, rsvpStatus: "accept" });
    expect(calls.map(({ args }) => args[1])).toEqual(["+agenda", "+create", "+rsvp"]);
    expect(setting(calls[0].args, "--calendar-id")).toBe(reference.calendarId);
    expect(setting(calls[1].args, "--start")).toBe(startIso);
    expect(setting(calls[1].args, "--description")).toBe("-");
    expect(calls[1].stdin).toBe("Meeting notes");
    expect(setting(calls[2].args, "--rsvp-status")).toBe("accept");
  });

  it("uses a document type with tokens and safely supplies Wiki reply content via stdin", async () => {
    const { runner, calls } = mockCli(() => ok({ items: [] }));
    const docs = new LarkDocsAdapter(runner);
    await docs.listComments({ token: "wiki_example", type: "wiki" });
    await docs.listComments({ url: "https://example.com/wiki/example", type: "wiki" });
    await docs.replyToComment({ fileToken: "wiki_example", fileType: "wiki", commentId: "comment_example", text: "--yes" });
    expect(calls.map(({ args }) => args[1])).toEqual(["+list-comments", "+list-comments", "+add-reply"]);
    expect(setting(calls[0].args, "--type")).toBe("wiki");
    expect(calls[1].args).not.toContain("--type");
    expect(setting(calls[2].args, "--content")).toBe("-");
    expect(calls[2].args).not.toContain("--yes");
    expect(JSON.parse(calls[2].stdin)).toEqual([{ type: "text", text: "--yes" }]);
  });

  it("lists tasks and supplies the parameters for create, update and comment", async () => {
    const { runner, calls } = mockCli(({ args }) => args[2] === "tasks" ? ok({
      items: [{ guid: "task_example", summary: "Review" }],
    }) : ok());
    const task = new LarkTaskAdapter(runner);
    expect(await task.listTasklistTasks({ tasklistGuid: "list_example", completed: false }))
      .toEqual([{ guid: "task_example", summary: "Review" }]);
    await task.createTask({ summary: "Review", assignees: ["ou_example_peer"], tasklistId: "list_example" });
    await task.updateTask({ taskId: "task_example", summary: "Updated review" });
    await task.commentTask({ taskId: "task_example", content: "Checked" });
    expect(setting(calls[0].args, "--params")).toBe('{"completed":false}');
    expect(setting(calls[1].args, "--assignee")).toBe("ou_example_peer");
    expect(setting(calls[2].args, "--task-id")).toBe("task_example");
    expect(setting(calls[3].args, "--content")).toBe("Checked");
  });

  it("keeps square Base pages row-major, decodes both other orientations and follows offsets", async () => {
    const data = [
      { fields: ["Name", "State"], field_type_list: ["Text", "Select"], record_id_list: ["rec_a", "rec_b"],
        data: [["A", "Open"], ["B", "Done"]], has_more: true, next_offset: 200 },
      { fields: ["Name", "State"], record_id_list: ["rec_c"], data: [["C"], ["Open"]], has_more: true, next_offset: "400" },
      { fields: ["Name", "State"], items: [{ record_id: "rec_d", fields: { Name: "D", State: "Done" } }],
        has_more: true, next_offset: 600 },
      { fields: ["Name", "State"], record_id_list: ["rec_e"], data: [["E", "Done"]], has_more: false },
    ];
    let page = 0;
    const { runner, calls } = mockCli(() => ok(data[page++]));
    const rows = await new LarkBaseAdapter(runner).listRecords({ baseToken: "base_example", tableId: "tbl_example" });
    expect(rows).toEqual([
      { recordId: "rec_a", fields: { Name: "A", State: "Open" }, fieldTypes: { Name: "Text", State: "Select" } },
      { recordId: "rec_b", fields: { Name: "B", State: "Done" }, fieldTypes: { Name: "Text", State: "Select" } },
      { recordId: "rec_c", fields: { Name: "C", State: "Open" }, fieldTypes: {} },
      { recordId: "rec_d", fields: { Name: "D", State: "Done" }, fieldTypes: {} },
      { recordId: "rec_e", fields: { Name: "E", State: "Done" }, fieldTypes: {} },
    ]);
    expect(calls.map(({ args }) => setting(args, "--offset"))).toEqual([undefined, "200", "400", "600"]);
    expect(calls.map(({ args }) => setting(args, "--limit"))).toEqual(["200", "200", "200", "200"]);
  });
});

const actions: Array<[string, Record<string, unknown>, string[]]> = [
  ["im.reply", { messageId: "om_example", text: "Reply" }, ["im", "+messages-reply"]],
  ["im.send", { chatId: "oc_example", text: "Hello" }, ["im", "+messages-send"]],
  ["im.react", { messageId: "om_example", emojiType: "SMILE" }, ["im", "reactions", "create"]],
  ["calendar.create", { summary: "Review", start: "2026-01-02T10:00:00Z", end: "2026-01-02T11:00:00Z" }, ["calendar", "+create"]],
  ["calendar.update", { eventId: "event_example", summary: "Updated review" }, ["calendar", "+update"]],
  ["calendar.rsvp", { eventId: "event_example", status: "tentative" }, ["calendar", "+rsvp"]],
  ["docs.comment_reply", { fileToken: "wiki_example", fileType: "wiki", commentId: "comment_example", text: "Thanks" }, ["drive", "+add-reply"]],
  ["docs.update", { doc: "doc_example", command: "append", content: "Update" }, ["docs", "+update"]],
  ["docs.create", { title: "Notes", content: "Meeting notes" }, ["docs", "+create"]],
  ["task.create", { summary: "Review" }, ["task", "+create"]],
  ["task.update", { taskId: "task_example", summary: "Updated review" }, ["task", "+update"]],
  ["task.comment", { taskId: "task_example", content: "Checked" }, ["task", "+comment"]],
  ["base.record_upsert", { baseToken: "base_example", tableId: "tbl_example", recordId: "rec_example", fields: { Name: "Review" } }, ["base", "+record-upsert"]],
  ["base.record_create", { baseToken: "base_example", tableId: "tbl_example", fields: { Name: "Review" } }, ["base", "+record-upsert"]],
];

describe("Lark writeback", () => {
  it.each(actions)("dispatches %s using personal identity", async (type, payload, command) => {
    const { runner, calls } = mockCli();
    const channel = new LarkChannel(config(), stateStore(), { runner });
    expect(await channel.executeAction(action(type, payload))).toMatchObject({ ok: true });
    expect(calls).toHaveLength(1);
    const { args } = calls[0];
    expect(args.slice(0, command.length)).toEqual(command);
    expect(setting(args, "--as")).toBe("user");
    expect(args).not.toContain("--yes");
    if (type === "im.react") {
      expect(JSON.parse(setting(args, "--params")!)).toEqual({ message_id: "om_example" });
      expect(JSON.parse(setting(args, "--data")!)).toEqual({ reaction_type: { emoji_type: "SMILE" } });
    }
    if (type.startsWith("base.")) {
      expect(JSON.parse(setting(args, "--json")!)).toEqual({ Name: "Review" });
      expect(setting(args, "--record-id")).toBe(payload.recordId);
    }
  });

  it("overrides aliased content and keeps explicit field edits in that field", async () => {
    const { runner, calls } = mockCli();
    const channel = new LarkChannel(config(), stateStore(), { runner });
    await channel.executeAction(action("im.reply", { message_id: "om_example", markdown: "Old" }), { editedText: "New" });
    await channel.executeAction(action("docs.create", { title: "Old title", content: "Keep this" }, { editableField: "title" }),
      { editedText: "New title" });
    expect(calls[0].stdin).toBe("New");
    expect(setting(calls[0].args, "--markdown")).toBe("-");
    expect(setting(calls[1].args, "--title")).toBe("New title");
    expect(calls[1].stdin).toBe("Keep this");
  });

  it("uses --yes only with an explicit confirmation and never records dry-run messages", async () => {
    const { runner, calls } = mockCli(() => ok({ message_id: "om_sent_example" }));
    const store = stateStore();
    const channel = new LarkChannel(config(), store, { runner });
    const send = action("im.send", { userId: "ou_example_receiver", text: "Example" }, { highRisk: true });
    expect(await channel.executeAction(send)).toMatchObject({ ok: false, requiresConfirm: true });
    expect(await channel.executeAction(send, { dryRun: true })).toMatchObject({ ok: true });
    expect(store.recordSentMessage).not.toHaveBeenCalled();
    expect(calls[0].args).toContain("--dry-run");
    expect(calls[0].args).not.toContain("--yes");
    expect(await channel.executeAction(send, { confirmed: true })).toMatchObject({ ok: true, externalMessageId: "om_sent_example" });
    expect(calls[1].args).toContain("--yes");
    expect(store.recordSentMessage).toHaveBeenCalledWith("lark", "om_sent_example", "example");
  });

  it("only falls back to bot when the user-send scope is missing and fallback is enabled", async () => {
    const { runner, calls } = mockCli(({ args }) => setting(args, "--as") === "user" ? missingScope : ok());
    const send = action("im.send", { userId: "ou_example_receiver", text: "Example" });
    const channel = new LarkChannel(config(), stateStore(), { runner });
    expect(await channel.executeAction(send)).toMatchObject({ ok: false });
    expect(calls.map(({ args }) => setting(args, "--as"))).toEqual(["user"]);
    const configured = new LarkChannel(config({ allowBotFallbackOnMissingUserSendScope: true }), stateStore(), { runner });
    expect(await configured.executeAction(send)).toMatchObject({ ok: true });
    expect(calls.map(({ args }) => setting(args, "--as"))).toEqual(["user", "user", "bot"]);
  });
});

describe("LarkChannel", () => {
  const receive = vi.fn<(envelope: ChannelEnvelope) => Promise<void>>(async () => {});

  function message(id: string, time: number, sender = "ou_example_peer") {
    return { message_id: id, chat_type: "p2p", chat_id: "oc_example", content: "Example request",
      sender: { id: sender }, create_time: time };
  }

  it("marks all five sources at cold start, then previews new events without advancing watermarks", async () => {
    const now = Date.now();
    let updated = false;
    const { runner } = mockCli(({ args }) => {
      switch (args[1]) {
        case "+chat-list": return ok({ chats: [{ chat_id: "oc_example", chat_mode: "p2p" }] });
        case "+chat-messages-list": return ok({ messages: [message("om_old", now - 1_000),
          ...(updated ? [message("om_new", now)] : [])] });
        case "+agenda": return ok({ events: [{ event_id: "event_example", summary: updated ? "New plan" : "Plan" }] });
        case "+get-related-tasks": return ok({ items: [{ guid: "task_example", summary: updated ? "New task" : "Task" }] });
        case "+record-list": return ok({ items: [{ record_id: "rec_example", fields: { Title: updated ? "New row" : "Row" } }] });
        case "+list-comments": return ok({ items: [{ comment_id: "comment_example", text: "Old comment" },
          ...(updated ? [{ comment_id: "new_comment_example", text: "New comment" }] : [])] });
        default: return ok(identity);
      }
    });
    const store = stateStore();
    const channel = new LarkChannel(config({
      watchedDocs: [{ token: "doc_example", fileType: "docx" }],
      watchedBases: [{ baseToken: "base_example", tableId: "tbl_example" }],
    }), store, { runner });
    receive.mockClear();
    try {
      await channel.start(receive);
      expect(receive).not.toHaveBeenCalled();
      expect(store.watermarks.size).toBe(5);
      const baseline = new Map(store.watermarks);
      updated = true;
      const preview = await channel.scan({ domains: ["all"], dryRun: true, dispatch: true });
      expect(preview.scannedDomains).toEqual(["im", "calendar", "task", "base", "docs"]);
      expect(preview.eventsFound).toBe(5);
      expect(preview.warnings).toEqual([]);
      expect(preview.events.flatMap(({ externalLinks }) => externalLinks.map(({ kind }) => kind)).sort())
        .toEqual(["lark_base", "lark_chat", "lark_doc", "lark_event", "lark_message", "lark_task"]);
      expect(store.watermarks).toEqual(baseline);
      expect(store.markEventSeen).not.toHaveBeenCalled();
      expect(receive).not.toHaveBeenCalled();
      expect((await channel.scan()).eventsFound).toBe(5);
      expect(store.watermarks).not.toEqual(baseline);
      expect((await channel.scan()).eventsFound).toBe(0);
    } finally {
      await channel.stop();
    }
  });

  it("filters self and previously sent IM messages while retaining unrelated inbound messages", async () => {
    const now = Date.now();
    const { runner } = mockCli(({ args }) => args[1] === "+chat-list"
      ? ok({ chats: [{ chat_id: "oc_example", chat_mode: "p2p" }] })
      : args[1] === "+chat-messages-list" ? ok({ messages: [
        message("om_example_self", now, "ou_example_self"),
        message("om_sent_example", now, "ou_example_bot"),
        message("om_incoming_example", now),
      ] }) : ok(identity));
    const store = stateStore();
    store.recordSentMessage("lark", "om_sent_example", "oc_example");
    const channel = new LarkChannel(config(), store, { runner });
    const found = await channel.scan({ domains: ["im"], dryRun: true });
    expect(found.events.map(({ meta }) => meta.messageId)).toEqual(["om_incoming_example"]);
  });

  it("delivers a Base record that reverts to an earlier value and stops recurring polls", async () => {
    vi.useFakeTimers();
    let title = "First value";
    const { runner, calls } = mockCli(({ args }) => {
      if (args[0] === "whoami") return ok(identity);
      if (args[1] === "+record-list") return ok({
        items: [{ record_id: "rec_example", fields: { Title: title } }],
      });
      return ok();
    });
    const settings = config({ watchedBases: [{ baseToken: "base_example", tableId: "tbl_example" }] });
    settings.pollIntervals.baseSeconds = 1;
    const channel = new LarkChannel(settings, stateStore(), { runner });
    receive.mockClear();
    try {
      await channel.start(receive);
      expect(receive).not.toHaveBeenCalled();
      for (const value of ["Second value", "First value", "Second value"]) {
        title = value;
        await vi.advanceTimersByTimeAsync(1_000);
      }
      expect(receive.mock.calls.map(([event]) => event.meta.fields)).toEqual([
        { Title: "Second value" }, { Title: "First value" }, { Title: "Second value" },
      ]);
      expect(new Set(receive.mock.calls.map(([event]) => event.eventId)).size).toBe(3);
      await channel.stop();
      const callCount = calls.length;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(calls).toHaveLength(callCount);
    } finally {
      await channel.stop();
      vi.useRealTimers();
    }
  });

  it("hydrates and deduplicates Drive notices across realtime and polling, then closes consumers", async () => {
    const reply = { reply_id: "reply_example", user_id: "ou_example_peer", create_time: Date.now(),
      content: { elements: [{ type: "text_run", text_run: { text: "Please review" } }] } };
    const { runner, calls, consumers } = mockCli(({ args }) => {
      if (args[0] === "event") return ok({ decision: { status: "ready" } });
      if (args[0] === "whoami") return ok(identity);
      if (args[1] === "+list-replies") return ok({ items: [reply] });
      if (args[1] === "+list-comments") return ok({
        file_token: "doc_example", items: [{ comment_id: "comment_example", reply_list: { replies: [reply] } }],
      });
      return ok();
    });
    const store = stateStore();
    const channel = new LarkChannel(config({ eventBusEnabled: true,
      watchedDocs: [{ token: "doc_example", fileType: "docx" }] }), store, { runner });
    receive.mockClear();
    try {
      await channel.start(receive);
      expect(consumers.size).toBe(3);
      expect(receive).not.toHaveBeenCalled();
      const consumer = consumers.get("drive.notice.comment_add_v1")!;
      const notice = { file_token: "doc_example", file_type: "docx", from_open_id: "ou_example_peer",
        reply_id: "reply_example", comment_id: "comment_example", is_mentioned: true };
      consumer.stdout.write(JSON.stringify(notice) + "\n");
      consumer.stdout.write(JSON.stringify(notice) + "\n");
      await vi.waitFor(() => expect(receive).toHaveBeenCalledTimes(1));
      expect(receive.mock.calls[0][0]).toMatchObject({
        domain: "doc_comment", text: "Please review", isMentioned: true,
        externalLinks: [{ kind: "lark_doc", externalId: "doc_example" }],
      });
      expect(calls.some(({ args }) => args[1] === "+list-replies" && setting(args, "--type") === "docx")).toBe(true);
      expect((await channel.scan({ domains: ["docs"], dryRun: true })).eventsFound).toBe(0);
    } finally {
      await channel.stop();
    }
    expect([...consumers.values()].every((child) => child.stdin.writableEnded)).toBe(true);
  });

  it("propagates exit 10 to the policy broker and retries only when explicitly confirmed", async () => {
    const { runner, calls } = mockCli(({ args }) => args.includes("--yes") ? ok() : gate);
    const channel = new LarkChannel(config(), stateStore(), { runner });
    const update = action("docs.update", { doc: "doc_example", command: "append", content: "Change" });
    expect(await channel.executeAction(update)).toMatchObject({ ok: false, requiresConfirm: true });
    expect(calls).toHaveLength(1);
    expect(await channel.executeAction(update, { confirmed: true })).toMatchObject({ ok: true });
    expect(calls[1].args).toContain("--yes");
  });

  it("reports missing scope remediation and uses only dry-run event probes in doctor", async () => {
    const { runner, calls, consumers } = mockCli(({ args }) => {
      if (args[0] === "--version") return { stdout: "lark-cli version 1.0.0\n" };
      if (args[0] === "whoami") return { stdout: JSON.stringify(identity) };
      if (args[0] === "auth") return { stdout: JSON.stringify({ ok: true, result: { user: { scopes: ["im:chat:read"] } } }) };
      return ok({ decision: { status: "ready" } });
    });
    const channel = new LarkChannel(config({ eventBusEnabled: true }), stateStore(), { runner });
    const report = await channel.doctor();
    expect(report).toMatchObject({
      channel: "lark", enabled: true, healthy: false,
      identity: { id: "ou_example_self", mode: "user", name: "Example owner" },
      remediation: [USER_SEND_SCOPE_REMEDIATION],
      details: { hasUserSendScope: false, version: "lark-cli version 1.0.0" },
    });
    expect(report.warnings).toContain(`Missing Lark scope ${USER_SEND_SCOPE}`);
    expect(calls.filter(({ args }) => args[0] === "event")).toHaveLength(3);
    expect(calls.filter(({ args }) => args[0] === "event").every(({ args }) =>
      args.includes("--dry-run") && !args.includes("--json"))).toBe(true);
    expect(consumers.size).toBe(0);
    expect(calls.filter(({ args }) => ["whoami", "auth"].includes(args[0]))
      .map(({ args }) => setting(args, "--as"))).toEqual(["user", "user"]);
  });

  it("sends notifications to the configured owner as user only when the scope is present", async () => {
    let allowed = false;
    const { runner, calls } = mockCli(({ args }) => args[0] === "auth"
      ? ok({ identities: { user: { scopes: allowed ? USER_SEND_SCOPE : "" } } })
      : ok({ message_id: "om_notice_example" }));
    const store = stateStore();
    const channel = new LarkChannel(config({
      ownerOpenId: "ou_example_owner", allowBotFallbackOnMissingUserSendScope: true,
    }), store, { runner });
    expect(await channel.sendNotification("Example")).toBe(false);
    expect(calls).toHaveLength(1);
    allowed = true;
    expect(await channel.sendNotification("Example")).toBe(true);
    expect(setting(calls[2].args, "--user-id")).toBe("ou_example_owner");
    expect(setting(calls[2].args, "--as")).toBe("user");
    expect(calls[2].stdin).toBe("Example");
    expect(store.isOwnSentMessage("lark", "om_notice_example")).toBe(true);
  });
});
