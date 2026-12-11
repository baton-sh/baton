export interface DaemonClientOptions {
  baseUrl: string;
  authToken?: string;
  timeoutMs?: number;
}

export function isConnectionRefusedError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const anyErr = err as { code?: string; cause?: unknown; errors?: unknown[]; message?: string };
  if (anyErr.code === "ECONNREFUSED" || anyErr.code === "ENOENT") return true;
  if (typeof anyErr.message === "string" && /ECONNREFUSED|fetch failed/i.test(anyErr.message)) {
    if (anyErr.cause) return isConnectionRefusedError(anyErr.cause);
    return true;
  }
  if (anyErr.cause && isConnectionRefusedError(anyErr.cause)) return true;
  if (Array.isArray(anyErr.errors) && anyErr.errors.some((e) => isConnectionRefusedError(e))) {
    return true;
  }
  return false;
}

export class DaemonHttpClient {
  private readonly baseUrl: string;
  private readonly authToken?: string;
  private readonly timeoutMs: number;

  constructor(options: DaemonClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.authToken = options.authToken;
    this.timeoutMs = options.timeoutMs ?? 8000;
  }

  async request<T>(method: string, pathname: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (this.authToken) headers.Authorization = `Bearer ${this.authToken}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";

    const res = await fetch(`${this.baseUrl}${pathname}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    const text = await res.text();
    let parsed: unknown = undefined;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      parsed = { raw: text };
    }
    if (!res.ok) {
      const msg =
        parsed && typeof parsed === "object" && "error" in parsed
          ? String((parsed as { error: unknown }).error)
          : `HTTP ${res.status}`;
      throw new Error(`Daemon API ${method} ${pathname} failed: ${msg}`);
    }
    return parsed as T;
  }

  get url(): string {
    return this.baseUrl;
  }

  async openEventStream(signal?: AbortSignal): Promise<Response> {
    const headers: Record<string, string> = { Accept: "text/event-stream" };
    if (this.authToken) headers.Authorization = `Bearer ${this.authToken}`;
    const res = await fetch(`${this.baseUrl}/api/events`, { headers, signal });
    if (!res.ok || !res.body) {
      throw new Error(`Failed to connect to SSE stream at ${this.baseUrl}/api/events (HTTP ${res.status})`);
    }
    return res;
  }

  async isReachable(): Promise<boolean> {
    try {
      await this.request("GET", "/api/health");
      return true;
    } catch {
      return false;
    }
  }
}
