import { type BatonMcpServer, type JsonRpcResponse, parseError } from "./protocol.js";

const MAX_FRAME_BYTES = 4 * 1024 * 1024;

export function serveMcpStdio(
  server: BatonMcpServer,
  { input = process.stdin, output = process.stdout }: {
    input?: NodeJS.ReadableStream;
    output?: NodeJS.WritableStream;
  } = {},
): { close(): void; drain(): Promise<void> } {
  let buffered: Buffer = Buffer.alloc(0);
  let headers: string[] | undefined;
  let contentLength: number | undefined;
  let pending = Promise.resolve();
  let closed = false;

  async function respond(payload?: Buffer): Promise<JsonRpcResponse | null> {
    if (!payload) return parseError();
    let message: unknown;
    try {
      message = JSON.parse(payload.toString("utf8"));
    } catch {
      return parseError();
    }
    return server.handleJsonRpc(message);
  }

  function enqueue(payload?: Buffer) {
    pending = pending.then(async () => {
      if (closed) return;
      try {
        const response = await respond(payload);
        if (!closed && response !== null) output.write(`${JSON.stringify(response)}\n`);
      } catch {
        // Prevent a write/serialization error from wedging subsequent queued requests.
      }
    });
  }

  function readLine(line: Buffer) {
    const text = line.toString("utf8").trim();
    if (!headers && /^content-(length|type)\s*:/i.test(text)) headers = [];
    if (!headers) {
      if (text) enqueue(line);
      return;
    }
    if (text) {
      headers.push(text);
      return;
    }

    const lengths = headers.filter((header) => /^content-length\s*:/i.test(header));
    headers = undefined;
    const match = lengths.length === 1 && /^content-length\s*:\s*([0-9]+)$/i.exec(lengths[0]);
    const parsedLen = match ? Number(match[1]) : NaN;
    if (Number.isSafeInteger(parsedLen) && parsedLen <= MAX_FRAME_BYTES) {
      contentLength = parsedLen;
    } else {
      enqueue();
    }
  }

  function onData(chunk: Buffer | string) {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    buffered = buffered.length ? Buffer.concat([buffered, bytes]) : bytes;
    if (buffered.length > MAX_FRAME_BYTES && contentLength === undefined) {
      buffered = Buffer.alloc(0);
      headers = undefined;
      enqueue();
      return;
    }
    while (buffered.length || contentLength === 0) {
      if (contentLength !== undefined) {
        if (buffered.length < contentLength) return;
        enqueue(buffered.subarray(0, contentLength));
        buffered = buffered.subarray(contentLength);
        contentLength = undefined;
        continue;
      }
      const newline = buffered.indexOf(0x0a);
      if (newline === -1) return;
      const line = buffered.subarray(0, newline);
      buffered = buffered.subarray(newline + 1);
      readLine(line);
    }
  }

  function onEnd() {
    if (headers || contentLength !== undefined) {
      enqueue();
    } else if (buffered.length) {
      readLine(buffered);
      if (headers) enqueue();
    }
    buffered = Buffer.alloc(0);
  }

  input.on("data", onData);
  input.once("end", onEnd);
  return {
    drain() {
      return pending;
    },
    close() {
      if (closed) return;
      closed = true;
      input.removeListener("data", onData);
      input.removeListener("end", onEnd);
      if (input.listenerCount("data") === 0) input.pause();
      buffered = Buffer.alloc(0);
      headers = undefined;
    },
  };
}
