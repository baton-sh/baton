const SECRET_PATTERNS: Array<[RegExp, string]> = [
  // postgres://user:pass@host and http(s)://user:pass@host
  [/\b(postgres(?:ql)?:\/\/[^:\s/]+:)([^@\s/]+)(@)/gi, "$1***$3"],
  [/\b(https?:\/\/[^:\s/@]+:)([^@\s/]+)(@)/gi, "$1***$3"],
  // Bearer tokens
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1***"],
  // Common API keys (OpenAI, Anthropic, Google/Gemini, GitHub, Slack, Lark)
  [/\b(sk-[A-Za-z0-9_-]{12,})\b/g, "sk-***"],
  [/\b(AIza[0-9A-Za-z_-]{30,})\b/g, "AIza***"],
  [/\b(gh[pousr]_[A-Za-z0-9]{16,})\b/g, "gh_***"],
  [/\b(xox[baprs]-[A-Za-z0-9-]{12,})\b/g, "xox-***"],
  [/\b(t-[a-z0-9]{16,}|u-[a-z0-9]{16,})\b/gi, "tok-***"],
  // Sensitive URL query params (?key=..., &api_key=..., &token=...)
  [/([?&](?:key|api_key|token|access_token|secret)=)([^&\s"']+)/gi, "$1***"],
  // Key=value secrets
  [/((?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*["']?)([^\s"',;}{]{4,})/gi, "$1***"],
];

const SENSITIVE_KEY_RE = /(password|passwd|secret|token|apikey|api_key|authorization|cookie|private_key)/i;

export function redactSecrets(input: string): string {
  let out = input;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

export function redactObject<T>(input: T, seen: WeakSet<object> = new WeakSet()): T {
  if (input === null || input === undefined) return input;
  if (typeof input === "string") return redactSecrets(input) as unknown as T;
  if (typeof input === "object") {
    if (seen.has(input as object)) return "[Circular]" as unknown as T;
    seen.add(input as object);
    if (Array.isArray(input)) {
      return input.map((item) => redactObject(item, seen)) as unknown as T;
    }
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(key) && typeof value === "string" && value.length > 0) {
        result[key] = "***";
      } else {
        result[key] = redactObject(value, seen);
      }
    }
    return result as T;
  }
  return input;
}
