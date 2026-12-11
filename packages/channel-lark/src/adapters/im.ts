import {
  larkArgs, LarkMissingScopeError, USER_SEND_SCOPE,
  type LarkRunOptions, type LarkRunner,
} from "../cli-runner.js";

export interface LarkChat extends Record<string, unknown> {
  chat_id: string;
  chat_mode?: "p2p" | "group" | "topic";
  name?: string;
  chat_app_link?: string;
}

export interface LarkMessage extends Record<string, unknown> {
  message_id: string;
  thread_replies?: LarkMessage[];
}

interface RawMessagePage {
  messages?: LarkMessage[];
  items?: LarkMessage[];
  has_more?: boolean;
  page_token?: string;
}

interface MessageQuery {
  chatId: string;
  startIso?: string;
  order?: "asc" | "desc";
  pageSize?: number;
  pageToken?: string;
}

interface MessageBody {
  markdown?: string;
  text?: string;
  idempotencyKey?: string;
  allowBotFallback?: boolean;
}

export interface LarkSentMessage extends Record<string, unknown> {
  message_id?: string;
  chat_id?: string;
}

const SEARCH_CURSOR = "search:";

export class LarkImAdapter {
  constructor(private readonly runner: Pick<LarkRunner, "runData">) {}

  async listChats(types: ("p2p" | "group")[], options: { maxPages?: number; limit?: number } = {}): Promise<LarkChat[]> {
    const chats: LarkChat[] = [];
    const tokens = new Set<string>();
    const maxPages = options.maxPages ?? 1;
    const limit = options.limit;
    let token: string | undefined;
    let pages = 0;
    do {
      const page = await this.runner.runData<{
        chats?: LarkChat[]; items?: LarkChat[]; has_more?: boolean; page_token?: string;
      } | LarkChat[]>(larkArgs(["im", "+chat-list"], {
        "--types": types.join(","),
        "--sort": "active_time",
        "--page-size": limit ? Math.min(100, Math.max(1, limit)) : 100,
        "--page-token": token,
      }));
      if (Array.isArray(page)) return limit ? [...chats, ...page].slice(0, limit) : [...chats, ...page];
      chats.push(...(page?.chats ?? page?.items ?? []));
      pages++;
      if (limit && chats.length >= limit) return chats.slice(0, limit);
      if (pages >= maxPages) break;
      token = page?.has_more ? page.page_token : undefined;
      if (page?.has_more && (!token || tokens.has(token))) throw new Error("Invalid Lark chat list cursor");
      if (token) tokens.add(token);
    } while (token);
    return chats;
  }

  async listMessages(options: MessageQuery): Promise<{
    messages: LarkMessage[]; hasMore: boolean; pageToken?: string;
  }> {
    const { chatId, startIso, order, pageToken } = options;
    const pageSize = Number.isFinite(options.pageSize)
      ? Math.min(50, Math.max(1, Math.trunc(options.pageSize!)))
      : 50;
    const searchToken = pageToken?.startsWith(SEARCH_CURSOR) ? pageToken.slice(SEARCH_CURSOR.length) : undefined;
    const read = (search: boolean, token?: string) => this.runner.runData<RawMessagePage | LarkMessage[]>(
      larkArgs(["im", search ? "+messages-search" : "+chat-messages-list"], {
        "--chat-id": chatId,
        "--start": startIso,
        "--order": search ? undefined : order,
        "--page-size": pageSize,
        "--page-token": token,
      }),
    );
    const unpack = (page: RawMessagePage | LarkMessage[], search: boolean) => ({
      messages: Array.isArray(page) ? page : page?.messages ?? page?.items ?? [],
      hasMore: !Array.isArray(page) && page?.has_more === true,
      pageToken: !Array.isArray(page) && page?.page_token
        ? (search ? SEARCH_CURSOR : "") + page.page_token : undefined,
    });
    if (searchToken === undefined) {
      const history = unpack(await read(false, pageToken), false);
      if (history.messages.length || !history.hasMore) return history;
    }
    // Some large groups have empty history pages with has_more=true.
    return unpack(await read(true, searchToken), true);
  }

  sendMessage(options: MessageBody & { chatId?: string; userId?: string }, run?: LarkRunOptions): Promise<LarkSentMessage> {
    if (Boolean(options.chatId) === Boolean(options.userId)) {
      throw new TypeError("Supply exactly one chatId or userId for im.send");
    }
    return this.writeMessage(larkArgs(["im", "+messages-send"], {
      "--chat-id": options.chatId,
      "--user-id": options.userId,
    }), options, run);
  }

  replyMessage(options: MessageBody & { messageId: string; replyInThread?: boolean }, run?: LarkRunOptions): Promise<LarkSentMessage> {
    return this.writeMessage(larkArgs(["im", "+messages-reply"], {
      "--message-id": options.messageId,
      "--reply-in-thread": options.replyInThread || undefined,
    }), options, run);
  }

  react(options: { messageId: string; emojiType: string }, run?: LarkRunOptions): Promise<Record<string, unknown>> {
    return this.runner.runData(larkArgs(["im", "reactions", "create"], {
      "--params": JSON.stringify({ message_id: options.messageId }),
      "--data": JSON.stringify({ reaction_type: { emoji_type: options.emojiType } }),
    }), run);
  }

  private async writeMessage(command: string[], body: MessageBody, run: LarkRunOptions = {}): Promise<LarkSentMessage> {
    const stdin = body.markdown ?? body.text;
    if (stdin === undefined) throw new TypeError("Supply markdown or text for the message");
    const argv = larkArgs(command, {
      [body.markdown === undefined ? "--text" : "--markdown"]: "-",
      "--idempotency-key": body.idempotencyKey,
    });
    const identity = run.identity ?? "user";
    try {
      return await this.runner.runData(argv, { ...run, stdin, identity });
    } catch (error) {
      if (identity !== "user" || body.allowBotFallback !== true ||
        !(error instanceof LarkMissingScopeError) || !error.missingScopes.includes(USER_SEND_SCOPE)) throw error;
      return this.runner.runData(argv, { ...run, stdin, identity: "bot" });
    }
  }
}
