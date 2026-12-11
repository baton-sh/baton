import { createHash } from "node:crypto";
import { appScript } from "./app-script.js";
import { styles } from "./styles.js";

const icons = {
  issues: '<circle cx="8" cy="8" r="6.3"/><path d="M8 4.8v3.5m0 2.55v.1"/>',
  runs: '<path d="M5 3l8 5-8 5z"/>',
  approvals: '<path d="M8 1.8l5.6 2.5v3.4c0 3.2-2.1 5.3-5.6 6.5-3.5-1.2-5.6-3.3-5.6-6.5V4.3zM5.7 8l1.5 1.5 3.1-3.1"/>',
  system: '<path d="M1.5 8h3L6 3l3 10 1.6-5h3.9"/>',
};
const icon = (name: keyof typeof icons) =>
  `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name]}</svg>`;

const cspHash = (content: string) => `'sha256-${createHash("sha256").update(content).digest("base64")}'`;

export const pageContentSecurityPolicy = [
  "default-src 'none'",
  `script-src ${cspHash(appScript)}`,
  `style-src ${cspHash(styles)}`,
  "connect-src 'self'",
  "img-src 'self' data:",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join("; ");

function escapeAttribute(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function renderPage(options: { authRequired: boolean; mcpPath: string; mcpEnabled: boolean }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Baton</title>
<style>${styles}</style>
</head>
<body data-auth-required="${options.authRequired}" data-mcp-path="${escapeAttribute(options.mcpPath)}" data-mcp-enabled="${options.mcpEnabled}">
<header class="header">
  <div class="shell">
    <div class="header-main">
      <a href="#issues" class="brand">
        <svg viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="8" fill="currentColor"/><path d="M10 22 22 10m-9-1 10 10M9 13l10 10" stroke="#f78166" stroke-width="2.4" stroke-linecap="round"/></svg>
        Baton
      </a>
      <div class="row header-actions">
        <span id="live-status" class="pill connecting" role="status"><span class="dot"></span>Connecting</span>
        <label class="row" for="policy"><span class="small muted">Policy</span>
          <select id="policy" disabled>
            <option value="observe_only">Observe only</option><option value="draft_confirm">Draft &amp; confirm</option>
            <option value="semi_auto">Semi-auto</option><option value="auto_safe">Auto-safe</option>
          </select>
        </label>
        <button id="pause" type="button" disabled>Pause</button>
        <button id="theme" type="button" aria-label="Toggle color theme" title="Toggle color theme">Theme</button>
      </div>
    </div>
    <nav class="nav" aria-label="Baton">
      <a href="#issues" data-nav="issues" aria-current="page">${icon("issues")} Issues</a>
      <a href="#runs" data-nav="runs">${icon("runs")} Agent Runs</a>
      <a href="#approvals" data-nav="approvals">${icon("approvals")} Approvals</a>
      <a href="#system" data-nav="system">${icon("system")} Channels &amp; System</a>
    </nav>
  </div>
</header>
<main class="shell" id="main"><p class="muted">Connecting to Baton…</p></main>
<noscript><p class="shell">Baton requires JavaScript to display issues and live updates.</p></noscript>
<dialog id="new-issue" aria-labelledby="new-issue-title"></dialog>
<div id="toasts" class="toasts" aria-live="polite" aria-atomic="false"></div>
<script>${appScript}</script>
</body>
</html>`;
}
