import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  renderLaunchdPlist,
  renderSystemdUnit,
  sanitizeServicePath,
} from "../src/service.js";
import { renderCompletions } from "../src/commands/completions.js";
import { isConnectionRefusedError } from "../src/daemon-client.js";
import { formatIssuesTable, formatRunsTable, formatTable } from "../src/format.js";
import { runInit } from "../src/commands/init.js";
import { resolveConfiguredToken } from "../src/runtime.js";

describe("CLI service generators, completions, formatting & init", () => {
  it("strips ephemeral fnm_multishells from PATH and renders valid systemd unit", () => {
    const cleanPath = sanitizeServicePath(
      "/run/user/1000/fnm_multishells/12345_6789/bin:/usr/local/bin:/usr/bin",
      process.execPath,
    );
    expect(cleanPath).not.toContain("fnm_multishells");
    expect(cleanPath).toContain("/usr/local/bin");

    const unit = renderSystemdUnit({
      nodeBin: process.execPath,
      cliEntrypoint: "/opt/baton/packages/cli/dist/bin.js",
      workingDirectory: "/opt/baton",
      configDir: "/home/user/.config/baton",
      dataDir: "/home/user/.local/share/baton",
      envPath: "/run/user/1000/fnm_multishells/abc/bin:/usr/bin",
    });

    expect(unit).toContain("WorkingDirectory=/opt/baton");
    expect(unit).toContain("ExecStart=");
    expect(unit).toContain("daemon start --config-dir /home/user/.config/baton");
    expect(unit).not.toContain("fnm_multishells");
    expect(unit).toContain("NoNewPrivileges=true");
  });

  it("renders valid macOS launchd plist", () => {
    const plist = renderLaunchdPlist({
      cliEntrypoint: "/opt/baton/packages/cli/dist/bin.js",
      workingDirectory: "/opt/baton",
      configDir: "/Users/dev/.config/baton",
      dataDir: "/Users/dev/.local/share/baton",
    });
    expect(plist).toContain("<key>Label</key>");
    expect(plist).toContain("<string>sh.baton.daemon</string>");
    expect(plist).toContain("<key>RunAtLoad</key>");
    expect(plist).toContain("<true/>");
  });

  it("renders bash, zsh, and fish completions", () => {
    expect(renderCompletions("bash")).toContain("complete -F _baton_completions baton");
    expect(renderCompletions("zsh")).toContain("#compdef baton");
    expect(renderCompletions("fish")).toContain("complete -c baton");
  });

  it("detects nested ECONNREFUSED and AggregateError cleanly", () => {
    const agg = Object.assign(new Error("connect failed"), {
      errors: [{ code: "ECONNREFUSED" }],
    });
    expect(isConnectionRefusedError({ cause: agg })).toBe(true);
    expect(isConnectionRefusedError(new Error("some other error"))).toBe(false);
  });

  it("formats tables, issues, and runs cleanly", () => {
    const tbl = formatTable(["A", "B"], [["1", "two"]]);
    expect(tbl).toContain("A");
    expect(tbl).toContain("two");

    const issuesOut = formatIssuesTable([
      {
        id: "iss_1",
        number: 1,
        title: "Fix flaky SSE reconnect",
        body: "details",
        state: "open",
        priority: "high",
        labels: ["bug", "web"],
        assignees: ["@agent:t3"],
        workspaceId: "backend-api",
        blockedBy: [],
        createdBy: "alice",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
    ]);
    expect(issuesOut).toContain("#1");
    expect(issuesOut).toContain("Fix flaky SSE reconnect");

    const runsOut = formatRunsTable([
      {
        id: "run_1",
        issueNumber: 1,
        driver: "acp",
        target: "codex",
        status: "needs_input",
        promptSummary: "Investigate SSE",
        questionText: "Approve running migrations?",
        artifacts: [],
        startedAt: "2026-01-01T00:00:00Z",
        lastHeartbeatAt: "2026-01-01T00:05:00Z",
        meta: {},
      },
    ]);
    expect(runsOut).toContain("run_1");
    expect(runsOut).toContain("Approve running migrations?");
  });

  it("copies config templates idempotently via runInit", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "baton-init-test-"));
    const tplDir = path.join(tmp, "templates");
    const cfgDir = path.join(tmp, "config");
    fs.mkdirSync(tplDir, { recursive: true });
    fs.writeFileSync(path.join(tplDir, "baton.example.yaml"), "appName: baton\nchannels:\n  lark:\n    enabled: false\n");
    fs.writeFileSync(path.join(tplDir, "workspaces.example.yaml"), "workspaces: []\n");
    fs.writeFileSync(path.join(tplDir, "routines.example.yaml"), "routines: []\n");
    fs.writeFileSync(path.join(tplDir, "persona.example.md"), "# Persona\n");

    try {
      const first = runInit({ configDir: cfgDir, templateDir: tplDir, enableLark: true });
      expect(first.created).toHaveLength(4);
      expect(first.skipped).toHaveLength(0);
      expect(fs.readFileSync(path.join(cfgDir, "baton.yaml"), "utf8")).toContain("enabled: true");

      const second = runInit({ configDir: cfgDir, templateDir: tplDir });
      expect(second.created).toHaveLength(0);
      expect(second.skipped).toHaveLength(4);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("escapes systemd % specifiers, quotes spaces, and fails closed on unset auth env vars", () => {
    const unit = renderSystemdUnit({
      nodeBin: "/opt/my node/bin/node",
      cliEntrypoint: "/opt/100%baton/packages/cli/dist/bin.js",
      workingDirectory: "/opt/my app/100%",
      configDir: "/home/dev/my config",
      dataDir: "/home/dev/100%data",
      envPath: "/usr/bin:/run/user/1000/fnm_multishells/999/bin",
    });
    expect(unit).not.toContain("fnm_multishells");
    expect(unit).toContain("100%%baton");
    expect(unit).toContain('"/opt/my node/bin/node"');
    expect(unit).toContain('"/home/dev/my config"');

    const envKey = "BATON_TEST_MISSING_TOKEN_XYZ";
    delete process.env[envKey];
    expect(() => resolveConfiguredToken(envKey, "web")).toThrow(/unset or empty/i);
    process.env[envKey] = "   ";
    expect(() => resolveConfiguredToken(envKey, "web")).toThrow(/unset or empty/i);
    process.env[envKey] = "  valid-token  ";
    try {
      expect(resolveConfiguredToken(envKey, "web")).toBe("valid-token");
      expect(resolveConfiguredToken(undefined, "web")).toBeUndefined();
    } finally {
      delete process.env[envKey];
    }
  });
});
