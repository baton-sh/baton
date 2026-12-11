import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@baton-sh/core";
import { createMcpHttpHandler, serveMcpStdio } from "@baton-sh/mcp-server";
import { createWebApp } from "@baton-sh/web";
import { createBatonRuntime } from "../src/runtime.js";

describe("Baton full-stack runtime E2E (Core + Drivers + MCP + Web + CLI)", () => {
  it("runs Issue lifecycle, MCP stdio & HTTP, Hook ingestion, and Web GUI end-to-end", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "baton-e2e-"));
    const configDir = path.join(tmp, "config");
    const dataDir = path.join(tmp, "data");
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    const config = loadConfig({
      configDir,
      dataDir,
      overrides: {
        channels: {
          lark: {
            enabled: false,
            binary: "lark-cli",
            identity: "user",
            allowBotFallbackOnMissingUserSendScope: false,
            noProxy: true,
            eventBusEnabled: false,
            pollIntervals: {
              imSeconds: 20,
              calendarSeconds: 120,
              taskSeconds: 60,
              baseSeconds: 120,
              docsSeconds: 90,
            },
            watchedChats: [],
            watchedDocs: [],
            watchedBases: [],
            watchedTasklists: [],
            calendarId: "primary",
          },
        },
      },
    });

    const rt = await createBatonRuntime(config, { stderrOnlyLogs: true });
    try {
      const mcpHttp = createMcpHttpHandler(rt.mcpServer);
      const app = createWebApp(rt.daemon, { mcpPath: "/mcp", mcpHandler: mcpHttp });

      // 1. GUI HTML serves offline with CSP
      const pageRes = await app.request("/");
      expect(pageRes.status).toBe(200);
      const html = await pageRes.text();
      expect(html).toContain("<title>Baton</title>");
      expect(pageRes.headers.get("content-security-policy")).toContain("default-src 'none'");

      // 2. Create an issue via REST API
      const createRes = await app.request("/api/issues", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Investigate flaky webhook retry",
          body: "Occurs under burst traffic",
          priority: "high",
          labels: ["bug", "notify"],
        }),
      });
      expect(createRes.status).toBe(201);
      const issue = (await createRes.json()) as { number: number; title: string };
      expect(issue.number).toBe(1);

      // 3. Call MCP Streamable HTTP endpoint to comment on Issue #1 & link a PR
      const mcpInit = await app.request("/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      expect(mcpInit.status).toBe(200);
      const sessionId = mcpInit.headers.get("mcp-session-id");
      expect(sessionId).toBeTruthy();

      const mcpComment = await app.request("/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Mcp-Session-Id": sessionId! },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "issue_comment",
            arguments: {
              issueNumber: 1,
              body: "Root cause isolated in NotificationHub retry loop.",
              kind: "progress",
              authorName: "codex-agent",
            },
          },
        }),
      });
      expect(mcpComment.status).toBe(200);

      const mcpLink = await app.request("/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Mcp-Session-Id": sessionId! },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "issue_link",
            arguments: {
              issueNumber: 1,
              kind: "github_pr",
              externalId: "baton-sh/baton#12",
              url: "https://github.com/baton-sh/baton/pull/12",
              title: "Fix webhook retry",
            },
          },
        }),
      });
      expect(mcpLink.status).toBe(200);

      // 4. Ingest a Claude Code Stop hook linked to Issue #1
      const hookRes = await app.request("/api/hooks/ingest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source: "generic",
          payload: {
            sessionId: "sess_e2e_1",
            eventType: "completed",
            issueNumber: 1,
            message: "All retry tests green.",
          },
        }),
      });
      expect(hookRes.status).toBe(200);

      // 5. Verify Issue #1 detail aggregates comment, PR link, and completed hook run
      const detailRes = await app.request("/api/issues/1");
      expect(detailRes.status).toBe(200);
      const detail = (await detailRes.json()) as {
        issue: { number: number };
        comments: Array<{ body: string }>;
        links: Array<{ kind: string; externalId: string }>;
        runs: Array<{ status: string; driver: string }>;
      };
      expect(detail.comments.some((c) => c.body.includes("Root cause isolated"))).toBe(true);
      expect(detail.links.some((l) => l.kind === "github_pr" && l.externalId === "baton-sh/baton#12")).toBe(true);
      expect(detail.runs.some((r) => r.driver === "hook" && r.status === "completed")).toBe(true);

      // 6. Verify MCP stdio transport reads baton://issues/1 resource cleanly
      const input = new PassThrough();
      const output = new PassThrough();
      const chunks: string[] = [];
      output.on("data", (d) => chunks.push(d.toString("utf8")));
      const stdio = serveMcpStdio(rt.mcpServer, { input, output });
      input.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 99,
          method: "resources/read",
          params: { uri: "baton://issues/1" },
        }) + "\n",
      );
      await new Promise((r) => setTimeout(r, 80));
      stdio.close();
      const stdioReply = JSON.parse(chunks.join("").trim()) as {
        id: number;
        result: { contents: Array<{ text: string }> };
      };
      expect(stdioReply.id).toBe(99);
      expect(stdioReply.result.contents[0]?.text).toContain("Investigate flaky webhook retry");
    } finally {
      await rt.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("executes the built baton CLI binary cleanly in an isolated temp directory", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "baton-cli-bin-"));
    const cfgDir = path.join(tmp, "config");
    const dataDir = path.join(tmp, "data");
    const mdDir = path.join(tmp, "exported-md");
    const binPath = path.resolve(import.meta.dirname, "..", "dist", "bin.js");

    try {
      const version = execFileSync(process.execPath, [binPath, "--version"], { encoding: "utf8" }).trim();
      expect(version).toBe("0.1.0");

      const initOut = execFileSync(
        process.execPath,
        [binPath, "--config-dir", cfgDir, "--data-dir", dataDir, "--json", "init"],
        { encoding: "utf8" },
      );
      const initJson = JSON.parse(initOut) as { created: string[] };
      expect(initJson.created.length).toBe(4);

      const createOut = execFileSync(
        process.execPath,
        [
          binPath,
          "--config-dir",
          cfgDir,
          "--data-dir",
          dataDir,
          "--json",
          "issue",
          "create",
          "CLI smoke issue",
          "-b",
          "Testing built binary",
          "-p",
          "high",
          "-l",
          "smoke",
        ],
        { encoding: "utf8" },
      );
      const created = JSON.parse(createOut) as { number: number; title: string };
      expect(created.number).toBe(1);
      expect(created.title).toBe("CLI smoke issue");

      const exportOut = execFileSync(
        process.execPath,
        [
          binPath,
          "--config-dir",
          cfgDir,
          "--data-dir",
          dataDir,
          "--json",
          "issue",
          "export",
          "--format",
          "markdown",
          "--out",
          mdDir,
        ],
        { encoding: "utf8" },
      );
      const exported = JSON.parse(exportOut) as { files: string[] };
      expect(exported.files).toHaveLength(1);
      expect(fs.readFileSync(exported.files[0]!, "utf8")).toContain("CLI smoke issue");

      const unit = execFileSync(
        process.execPath,
        [binPath, "--config-dir", cfgDir, "--data-dir", dataDir, "service", "print", "--platform", "linux"],
        { encoding: "utf8" },
      );
      expect(unit).toContain("[Service]");
      expect(unit).not.toContain("fnm_multishells");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
