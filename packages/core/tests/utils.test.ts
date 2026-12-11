import { describe, expect, it } from "vitest";
import {
  extractDriverMention,
  extractIssueNumbers,
  extractWorkspaceTags,
  hasRoutingDirective,
  parseSlashCommands,
} from "../src/utils/slash-commands.js";
import { redactObject, redactSecrets } from "../src/utils/redaction.js";
import { addMinutesIso, isExpired, secondsSince } from "../src/utils/time.js";
import { makeEventId, newId, sha256Hex } from "../src/utils/idempotency.js";

describe("core utils", () => {
  it("parses slash commands, workspace tags, issue numbers, and driver mentions", () => {
    const cmds = parseSlashCommands("/dispatch @acp:codex #backend-api fix race condition\n/close");
    expect(cmds).toHaveLength(2);
    expect(cmds[0]?.command).toBe("dispatch");
    expect(cmds[0]?.driver).toBe("acp");
    expect(cmds[0]?.target).toBe("codex");
    expect(cmds[0]?.workspaceAlias).toBe("backend-api");
    expect(cmds[1]?.command).toBe("close");

    expect(extractWorkspaceTags("Please check #frontend-web and #infra_ops")).toEqual([
      "frontend-web",
      "infra_ops",
    ]);
    expect(extractIssueNumbers("Relates to #42 and #108")).toEqual([42, 108]);
    expect(extractDriverMention("Send to @a2a:https://agent.example.com")).toEqual({
      driver: "a2a",
      target: "https://agent.example.com",
    });
    expect(hasRoutingDirective("normal chatter")).toBe(false);
    expect(hasRoutingDirective("route this #backend")).toBe(true);
    expect(hasRoutingDirective("ping @t3:api")).toBe(true);
  });

  it("redacts connection strings, bearer tokens, and API keys", () => {
    const raw =
      "postgres://baton:supersecret99@db.example.com:5432/baton Bearer abcdef1234567890 sk-testkey123456789012";
    const redacted = redactSecrets(raw);
    expect(redacted).not.toContain("supersecret99");
    expect(redacted).not.toContain("abcdef1234567890");
    expect(redacted).not.toContain("sk-testkey123456789012");
    expect(redacted).toContain("postgres://baton:***@db.example.com:5432/baton");

    const obj = redactObject({
      host: "127.0.0.1",
      apiKey: "secret-value",
      nested: { password: "pw", note: "token=mysecretvalue" },
    });
    expect(obj.apiKey).toBe("***");
    expect(obj.nested.password).toBe("***");
    expect(obj.nested.note).not.toContain("mysecretvalue");
  });

  it("computes time and deterministic idempotency hashes", () => {
    const base = "2026-01-01T00:00:00.000Z";
    const plus60 = addMinutesIso(base, 60);
    expect(plus60).toBe("2026-01-01T01:00:00.000Z");
    expect(isExpired(base, new Date("2026-01-01T00:01:00.000Z"))).toBe(true);
    expect(secondsSince(base, new Date("2026-01-01T00:02:00.000Z"))).toBe(120);

    expect(sha256Hex("hello")).toHaveLength(64);
    expect(makeEventId("lark", "msg_1")).toBe(makeEventId("lark", "msg_1"));
    expect(newId("run")).toMatch(/^run_[0-9a-f]{16}$/);
  });
});
