import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

export interface ServiceUnitOptions {
  nodeBin?: string;
  cliEntrypoint: string;
  workingDirectory: string;
  configDir: string;
  dataDir: string;
  serviceName?: string;
  envPath?: string;
}

export function resolveCanonicalNodeBin(nodeBin: string = process.execPath): string {
  try {
    return fs.realpathSync(nodeBin);
  } catch {
    return nodeBin;
  }
}

const FNM_MULTISHELL_RE = /(?:^|[/\\])fnm_multishells(?:$|[/\\])/;

function assertSafeUnitValue(name: string, value: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new Error(`Invalid control character in service ${name}.`);
  }
  return value;
}

function escapeSystemdSpecifiers(value: string): string {
  return value.replaceAll("%", "%%");
}

function quoteSystemdArg(value: string): string {
  const safe = escapeSystemdSpecifiers(assertSafeUnitValue("argument", value));
  if (/^[A-Za-z0-9_./:=+-]+$/.test(safe)) return safe;
  return `"${safe.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function quoteSystemdEnv(key: string, value: string): string {
  const safe = escapeSystemdSpecifiers(assertSafeUnitValue(key, value));
  if (/^[A-Za-z0-9_./:=+-]+$/.test(safe)) return `${key}=${safe}`;
  return `"${key}=${safe.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

export function sanitizeServicePath(rawPath: string = process.env.PATH ?? "", nodeBin?: string): string {
  const parts = rawPath
    .split(":")
    .map((p) => p.trim())
    .filter((p) => p.length > 0 && !FNM_MULTISHELL_RE.test(p));

  const stableDefaults = [
    nodeBin ? path.dirname(resolveCanonicalNodeBin(nodeBin)) : "",
    path.join(os.homedir(), ".local", "bin"),
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ].filter((p) => p.length > 0 && !FNM_MULTISHELL_RE.test(p));

  const merged: string[] = [];
  for (const dir of [...stableDefaults, ...parts]) {
    if (!merged.includes(dir)) merged.push(dir);
  }
  return merged.join(":");
}

export function renderSystemdUnit(options: ServiceUnitOptions): string {
  const nodeBin = resolveCanonicalNodeBin(options.nodeBin);
  const servicePath = sanitizeServicePath(options.envPath, nodeBin);
  const cliEntry = path.resolve(options.cliEntrypoint);
  const workDir = path.resolve(options.workingDirectory);
  const cfgDir = path.resolve(options.configDir);
  const dataDir = path.resolve(options.dataDir);
  const execParts = [
    quoteSystemdArg(nodeBin),
    quoteSystemdArg(cliEntry),
    "daemon",
    "start",
    "--config-dir",
    quoteSystemdArg(cfgDir),
    "--data-dir",
    quoteSystemdArg(dataDir),
  ];

  return [
    "[Unit]",
    "Description=Baton — Issue-Centric Digital Twin & Multi-Agent Dispatch Hub",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `WorkingDirectory=${quoteSystemdArg(workDir)}`,
    `ExecStart=${execParts.join(" ")}`,
    `Environment=${quoteSystemdEnv("PATH", servicePath)}`,
    `Environment=${quoteSystemdEnv("BATON_CONFIG_DIR", cfgDir)}`,
    `Environment=${quoteSystemdEnv("BATON_DATA_DIR", dataDir)}`,
    "Environment=NODE_ENV=production",
    "Restart=on-failure",
    "RestartSec=5",
    "NoNewPrivileges=true",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

function xmlEscape(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function renderLaunchdPlist(options: ServiceUnitOptions): string {
  const rawName = options.serviceName ?? "baton";
  const label = rawName.startsWith("sh.") ? rawName : `sh.${rawName}.daemon`;
  const nodeBin = resolveCanonicalNodeBin(options.nodeBin);
  const servicePath = sanitizeServicePath(options.envPath, nodeBin);
  const cliEntry = path.resolve(options.cliEntrypoint);
  const workDir = path.resolve(options.workingDirectory);
  const cfgDir = path.resolve(options.configDir);
  const dataDir = path.resolve(options.dataDir);
  const logDir = path.join(dataDir, "logs");

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${xmlEscape(label)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    `    <string>${xmlEscape(nodeBin)}</string>`,
    `    <string>${xmlEscape(cliEntry)}</string>`,
    "    <string>daemon</string>",
    "    <string>start</string>",
    "    <string>--config-dir</string>",
    `    <string>${xmlEscape(cfgDir)}</string>`,
    "    <string>--data-dir</string>",
    `    <string>${xmlEscape(dataDir)}</string>`,
    "  </array>",
    "  <key>WorkingDirectory</key>",
    `  <string>${xmlEscape(workDir)}</string>`,
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    "    <key>PATH</key>",
    `    <string>${xmlEscape(servicePath)}</string>`,
    "    <key>BATON_CONFIG_DIR</key>",
    `    <string>${xmlEscape(cfgDir)}</string>`,
    "    <key>BATON_DATA_DIR</key>",
    `    <string>${xmlEscape(dataDir)}</string>`,
    "  </dict>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <true/>",
    "  <key>StandardOutPath</key>",
    `  <string>${xmlEscape(path.join(logDir, "baton.out.log"))}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${xmlEscape(path.join(logDir, "baton.err.log"))}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

export function getServiceFilePath(platform: NodeJS.Platform = process.platform, name = "baton"): string {
  if (platform === "darwin") {
    return path.join(os.homedir(), "Library", "LaunchAgents", `sh.${name}.daemon.plist`);
  }
  return path.join(os.homedir(), ".config", "systemd", "user", `${name}.service`);
}

export function installService(
  options: ServiceUnitOptions,
  execFn: typeof execFileSync = execFileSync,
  platform: NodeJS.Platform = process.platform,
): { unitPath: string; platform: string; content: string } {
  const unitName = options.serviceName ?? "baton";
  const unitPath = getServiceFilePath(platform, unitName);
  const content = platform === "darwin" ? renderLaunchdPlist(options) : renderSystemdUnit(options);
  fs.mkdirSync(path.dirname(unitPath), { recursive: true });
  fs.writeFileSync(unitPath, content, "utf8");

  if (platform === "darwin") {
    fs.mkdirSync(path.join(path.resolve(options.dataDir), "logs"), { recursive: true });
    execFn("launchctl", ["load", "-w", unitPath], { stdio: "pipe" });
  } else {
    execFn("systemctl", ["--user", "daemon-reload"], { stdio: "pipe" });
    execFn("systemctl", ["--user", "enable", "--now", `${unitName}.service`], { stdio: "pipe" });
  }

  return { unitPath, platform, content };
}

export function uninstallService(
  serviceName = "baton",
  execFn: typeof execFileSync = execFileSync,
  platform: NodeJS.Platform = process.platform,
): { unitPath: string; removed: boolean } {
  const unitPath = getServiceFilePath(platform, serviceName);
  try {
    if (platform === "darwin") {
      execFn("launchctl", ["unload", "-w", unitPath], { stdio: "pipe" });
    } else {
      execFn("systemctl", ["--user", "disable", "--now", `${serviceName}.service`], { stdio: "pipe" });
    }
  } catch {
    // Ignore if service was not loaded
  }
  const existed = fs.existsSync(unitPath);
  if (existed) fs.unlinkSync(unitPath);
  if (platform !== "darwin") {
    try {
      execFn("systemctl", ["--user", "daemon-reload"], { stdio: "pipe" });
    } catch {
      // Ignore
    }
  }
  return { unitPath, removed: existed };
}

export function getServiceStatus(
  serviceName = "baton",
  execFn: typeof execFileSync = execFileSync,
  platform: NodeJS.Platform = process.platform,
): { unitPath: string; installed: boolean; active: boolean; output: string } {
  const unitPath = getServiceFilePath(platform, serviceName);
  const installed = fs.existsSync(unitPath);
  if (!installed) {
    return { unitPath, installed: false, active: false, output: "Service unit is not installed." };
  }
  try {
    if (platform === "darwin") {
      const out = execFn("launchctl", ["list", `sh.${serviceName}.daemon`], { encoding: "utf8" });
      return { unitPath, installed: true, active: true, output: String(out).trim() };
    }
    const out = execFn("systemctl", ["--user", "is-active", `${serviceName}.service`], {
      encoding: "utf8",
    });
    const text = String(out).trim();
    return { unitPath, installed: true, active: text === "active", output: text };
  } catch (err) {
    return {
      unitPath,
      installed: true,
      active: false,
      output: err instanceof Error ? err.message : String(err),
    };
  }
}
