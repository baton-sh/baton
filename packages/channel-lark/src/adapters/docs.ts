import { larkArgs, larkObject, larkString, type LarkRunner, type LarkRunOptions } from "../cli-runner.js";

export interface LarkComment extends Record<string, unknown> {
  comment_id: string;
  user_id?: string;
  has_more?: boolean;
  reply_list?: { replies?: LarkCommentReply[] };
}

export interface LarkCommentReply extends Record<string, unknown> {
  reply_id?: string;
  user_id?: string;
}

interface CommentTarget {
  url?: string;
  token?: string;
  type?: string;
}

interface CommentPage<T> {
  items?: T[];
  has_more?: boolean;
  page_token?: string;
  file_token?: string;
  file_type?: string;
}

function targetFlags({ url, token, type }: CommentTarget) {
  const targetUrl = url || (token && /^https?:\/\//i.test(token) ? token : undefined);
  if (!targetUrl && !token) throw new TypeError("Supply a document URL or token");
  return {
    "--url": targetUrl,
    "--token": targetUrl ? undefined : token,
    "--type": targetUrl ? undefined : type ?? "docx",
  };
}

export function commentText(value: unknown): string {
  if (typeof value === "string") return value;
  const content = larkObject(value);
  if (!Array.isArray(content?.elements)) return larkString(content?.text) ?? "";
  return content.elements.map((item: unknown) => {
    const element = larkObject(item);
    return larkString(larkObject(element?.text_run)?.text ?? element?.text) ?? "";
  }).join("");
}

export class LarkDocsAdapter {
  constructor(private readonly runner: Pick<LarkRunner, "runData">) {}

  listComments(options: CommentTarget & { solvedStatus?: boolean | "true" | "false" | "all"; pageToken?: string }):
    Promise<CommentPage<LarkComment>> {
    return this.runner.runData(larkArgs(["drive", "+list-comments"], {
      ...targetFlags(options),
      "--solved-status": options.solvedStatus === undefined ? undefined : String(options.solvedStatus),
      "--page-token": options.pageToken,
    }));
  }

  listCommentReplies(options: CommentTarget & { commentId: string; pageToken?: string }):
    Promise<CommentPage<LarkCommentReply>> {
    return this.runner.runData(larkArgs(["drive", "+list-replies"], {
      ...targetFlags(options),
      "--comment-id": options.commentId,
      "--page-token": options.pageToken,
    }));
  }

  replyToComment(options: { fileToken: string; fileType: string; commentId: string; text: string },
    run?: LarkRunOptions): Promise<Record<string, unknown>> {
    if (options.fileType === "wiki" || /^https?:\/\//i.test(options.fileToken)) {
      return this.runner.runData(larkArgs(["drive", "+add-reply"], {
        ...targetFlags({ token: options.fileToken, type: options.fileType }),
        "--comment-id": options.commentId,
        "--content": "-",
      }), { ...run, stdin: JSON.stringify([{ type: "text", text: options.text }]) });
    }

    return this.runner.runData(larkArgs(["drive", "file.comment.replys", "create"], {
      "--file-token": options.fileToken,
      "--file-type": options.fileType,
      "--comment-id": options.commentId,
      "--data": "-",
    }), {
      ...run,
      stdin: JSON.stringify({ content: { elements: [{ type: "text_run", text_run: { text: options.text } }] } }),
    });
  }

  createDoc(options: {
    title: string;
    content: string;
    docFormat?: "xml" | "markdown";
    parentToken?: string;
    parentPosition?: string;
  }, run?: LarkRunOptions): Promise<Record<string, unknown>> {
    return this.runner.runData(larkArgs(["docs", "+create"], {
      "--title": options.title,
      "--content": "-",
      "--doc-format": options.docFormat,
      "--parent-token": options.parentToken,
      "--parent-position": options.parentPosition,
    }), { ...run, stdin: options.content });
  }

  updateDoc(options: {
    doc: string;
    command: string;
    content?: string;
    pattern?: string;
    blockId?: string;
    startBlockId?: string;
    endBlockId?: string;
    srcBlockIds?: string[];
    docFormat?: "xml" | "markdown";
  }, run?: LarkRunOptions): Promise<Record<string, unknown>> {
    return this.runner.runData(larkArgs(["docs", "+update"], {
      "--doc": options.doc,
      "--command": options.command,
      "--content": options.content === undefined ? undefined : "-",
      "--pattern": options.pattern,
      "--block-id": options.blockId,
      "--start-block-id": options.startBlockId,
      "--end-block-id": options.endBlockId,
      "--src-block-ids": options.srcBlockIds?.join(","),
      "--doc-format": options.docFormat,
    }), { ...run, stdin: options.content });
  }
}
