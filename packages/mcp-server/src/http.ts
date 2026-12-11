import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { type BatonMcpServer, MCP_PROTOCOL_VERSION, MCP_SERVER_INFO, parseError } from "./protocol.js";
import { BATON_MCP_TOOLS } from "./tools.js";

const SESSION_HEADER = "Mcp-Session-Id";
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const MAX_SESSIONS = 1024;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 4 * 1024 * 1024;

function tokenDigest(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

function validHostAndOrigin(request: Request, authenticated: boolean): boolean {
  const url = new URL(request.url);
  const hostAllowed = authenticated || url.protocol === "https:" || LOOPBACK_HOSTS.has(url.hostname);
  if (!hostAllowed) return false;
  const origin = request.headers.get("origin");
  if (origin === null) return true;
  return origin === url.origin;
}

function isErrorReply(response: unknown): boolean {
  if (!response || typeof response !== "object") return false;
  if (Array.isArray(response)) return response.every((item) => isErrorReply(item));
  return "error" in response;
}

export function createMcpHttpHandler(
  server: BatonMcpServer,
  { authToken }: { authToken?: string } = {},
): (request: Request) => Promise<Response> {
  const expectedToken = authToken && authToken.length > 0 ? tokenDigest(authToken) : undefined;
  const sessions = new Map<string, number>();

  const pruneSessions = (now: number) => {
    for (const [id, lastSeen] of sessions) {
      if (now - lastSeen > SESSION_TTL_MS) sessions.delete(id);
    }
    while (sessions.size > MAX_SESSIONS) {
      const oldest = sessions.keys().next().value;
      if (oldest === undefined) break;
      sessions.delete(oldest);
    }
  };

  return async (request) => {
    if (expectedToken) {
      const bearer = /^Bearer +(\S+)$/i.exec(request.headers.get("authorization") ?? "");
      if (!bearer || !timingSafeEqual(tokenDigest(bearer[1]), expectedToken)) {
        return new Response(null, { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
      }
    }
    if (!validHostAndOrigin(request, expectedToken !== undefined)) {
      return new Response(null, { status: 403 });
    }

    const now = Date.now();
    pruneSessions(now);
    const sessionId = request.headers.get(SESSION_HEADER);
    if (sessionId !== null) {
      if (!sessions.has(sessionId)) return new Response(null, { status: 404 });
      // Refresh LRU position
      sessions.delete(sessionId);
      sessions.set(sessionId, now);
    }

    switch (request.method) {
      case "POST": {
        const declared = Number(request.headers.get("content-length"));
        if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
          return new Response(null, { status: 413 });
        }
        const rawBody = await request.text();
        if (Buffer.byteLength(rawBody, "utf8") > MAX_BODY_BYTES) {
          return new Response(null, { status: 413 });
        }
        let message: unknown;
        try {
          message = JSON.parse(rawBody);
        } catch {
          return Response.json(parseError(), { status: 400 });
        }
        const response = await server.handleJsonRpc(message);
        if (response === null) return new Response(null, { status: 202 });

        const headers: Record<string, string> = { "Cache-Control": "no-store" };
        if (sessionId !== null) {
          headers[SESSION_HEADER] = sessionId;
        } else if (!isErrorReply(response)) {
          const minted = randomUUID();
          sessions.set(minted, now);
          pruneSessions(now);
          headers[SESSION_HEADER] = minted;
        }
        return Response.json(response, { headers });
      }
      case "GET": {
        const acceptsEvents = request.headers.get("accept")?.split(",").some(
          (type) => type.split(";")[0].trim().toLowerCase() === "text/event-stream",
        );
        if (acceptsEvents) {
          return new Response(null, { status: 405, headers: { Allow: "POST, DELETE" } });
        }
        return Response.json({
          name: MCP_SERVER_INFO.name,
          protocolVersion: MCP_PROTOCOL_VERSION,
          tools: BATON_MCP_TOOLS.length,
        });
      }
      case "DELETE":
        if (sessionId !== null) sessions.delete(sessionId);
        return new Response(null, { status: 204 });
      default:
        return new Response(null, { status: 405, headers: { Allow: "GET, POST, DELETE" } });
    }
  };
}
