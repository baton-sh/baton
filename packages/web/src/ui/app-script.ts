export const appScript = String.raw`
"use strict";

const main = document.querySelector("#main");
const dialog = document.querySelector("#new-issue");
const live = document.querySelector("#live-status");
const pause = document.querySelector("#pause");
const policy = document.querySelector("#policy");
const theme = document.querySelector("#theme");
const authRequired = document.body.dataset.authRequired === "true";
const issueStates = { open: "Open", in_progress: "In Progress", blocked: "Blocked", in_review: "In Review", closed: "Closed" };
const priorities = { low: "Low", medium: "Medium", high: "High", urgent: "Urgent" };
const runGroups = { needs_input: "Needs Input", running: "Running", completed: "Completed", failed: "Failed" };
const runStatuses = { ...runGroups, queued: "Queued", cancelled: "Cancelled" };
const drivers = { t3: "T3", acp: "ACP", a2a: "A2A", cli: "CLI" };
const linkKinds = {
  url: "URL", github_pr: "GitHub pull request", github_issue: "GitHub issue", t3_thread: "T3 thread",
  t3_workflow: "T3 workflow", lark_chat: "Lark chat", lark_message: "Lark message",
  lark_doc: "Lark document", lark_task: "Lark task", lark_event: "Lark event", lark_base: "Lark base",
  acp_session: "ACP session", a2a_task: "A2A task", cli_run: "CLI run", hook_session: "Hook session"
};
const eventTypes = new Set([
  "snapshot", "issue.created", "issue.updated", "issue.comment", "issue.linked",
  "run.updated", "approval.updated", "notification", "daemon.state"
]);
const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
})[char]);
const html = escapeHtml;
const key = (value) => encodeURIComponent(String(value));
const label = (labels, value) => Object.hasOwn(labels, value) ? labels[value] : value;
const tone = (value) => /^[a-z_]+$/.test(value ?? "") ? value : "neutral";

let token = "";
let stream;
let retryTimer;
let refreshTimer;
let retryDelay = 1000;
let requestId = 0;
let daemon;
let workspaces = [];
let data;
let problem = "";
let view = route();
let issueState = "open";
let search = "";
let workspaceFilter = "";
let runFilter = "all";
let scanResults = new Map();
const drafts = new Map();
const saving = new Set();
const seen = new Map();

function route() {
  const hash = location.hash.slice(1);
  const issue = /^issues\/([1-9]\d*)$/.exec(hash);
  if (issue) return { name: "issues", number: issue[1] };
  return { name: ["runs", "approvals", "system"].includes(hash) ? hash : "issues" };
}

function issueHref(number) {
  return "#issues/" + key(number);
}

function secureUrl(value) {
  try {
    if (!/^https:\/\//i.test(value)) return "";
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : "";
  } catch {
    return "";
  }
}

function externalLink(text, value) {
  const url = secureUrl(value);
  return url ? '<a href="' + html(url) + '" target="_blank" rel="noopener noreferrer">' + html(text) + "</a>" : html(text);
}

function inlineMarkdown(value, allowLinks = true) {
  const tokens = /\x60([^\x60\n]+)\x60|\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\(([^\s)]+)\)|(https:\/\/[^\s<>"'\x60\]]+)/gi;
  let output = "";
  let position = 0;
  for (const match of value.matchAll(tokens)) {
    output += html(value.slice(position, match.index));
    position = match.index + match[0].length;
    if (match[1]) output += "<code>" + html(match[1]) + "</code>";
    else if (match[2]) output += "<strong>" + inlineMarkdown(match[2], allowLinks) + "</strong>";
    else if (match[3]) output += allowLinks && secureUrl(match[4]) ? externalLink(match[3], match[4]) : html(match[0]);
    else if (allowLinks) {
      const url = match[5].replace(/[.,!?;:)}]+$/, "");
      output += externalLink(url, url) + html(match[5].slice(url.length));
    } else output += html(match[0]);
  }
  return output + html(value.slice(position));
}

function markdown(value) {
  const lines = String(value ?? "").replace(/\r\n?/g, "\n").split("\n");
  const blocks = [];
  let paragraph = [];
  let list = [];
  let code = null;
  function flushParagraph() {
    if (paragraph.length) blocks.push("<p>" + paragraph.map((line) => inlineMarkdown(line)).join("<br>") + "</p>");
    paragraph = [];
  }
  function flushList() {
    if (list.length) blocks.push("<ul>" + list.map((item) => "<li>" + inlineMarkdown(item) + "</li>").join("") + "</ul>");
    list = [];
  }
  function flushCode() {
    blocks.push("<pre><code>" + html(code.join("\n")) + "</code></pre>");
    code = null;
  }
  for (const line of lines) {
    if (code !== null) {
      if (/^\s*\x60{3}\s*$/.test(line)) flushCode();
      else code.push(line);
    } else if (/^\s*\x60{3}[\w-]*\s*$/.test(line)) {
      flushParagraph();
      flushList();
      code = [];
    } else if (/^\s*[-*+]\s+/.test(line)) {
      flushParagraph();
      list.push(line.replace(/^\s*[-*+]\s+/, ""));
    } else if (!line.trim()) {
      flushParagraph();
      flushList();
    } else {
      flushList();
      paragraph.push(line);
    }
  }
  if (code !== null) flushCode();
  flushParagraph();
  flushList();
  return blocks.join("");
}

function pill(text, color = "neutral", mono = false) {
  return '<span class="pill ' + tone(color) + (mono ? " mono" : "") + '">' + html(text) + "</span>";
}

function options(items, current) {
  return items.map(([value, text]) => '<option value="' + html(value) + '"' + (String(value) === String(current) ? " selected" : "") + ">" + html(text) + "</option>").join("");
}

function workspaceName(id) {
  return workspaces.find((workspace) => workspace.id === id)?.name ?? id;
}

function workspaceOptions(current, empty) {
  const items = [["", empty], ...workspaces.filter((workspace) => workspace.enabled || workspace.id === current).map((workspace) => [workspace.id, workspace.name])];
  if (current && !items.some(([id]) => id === current)) items.push([current, current]);
  return options(items, current ?? "");
}

function time(value) {
  if (!value || !Number.isFinite(Date.parse(value))) return "Unknown";
  return new Date(value).toLocaleString();
}

function age(value) {
  if (!value || !Number.isFinite(Date.parse(value))) return "unknown";
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(value)) / 1000));
  if (seconds < 60) return "just now";
  if (seconds < 3600) return Math.floor(seconds / 60) + "m ago";
  if (seconds < 86400) return Math.floor(seconds / 3600) + "h ago";
  if (seconds < 604800) return Math.floor(seconds / 86400) + "d ago";
  return new Date(value).toLocaleDateString();
}

function timeTag(value, relative = false) {
  return '<time datetime="' + html(value) + '" title="' + html(time(value)) + '">' + html(relative ? age(value) : time(value)) + "</time>";
}

function empty(message) {
  return '<p class="empty">' + html(message) + "</p>";
}

function tab(name, caption, active, action) {
  return '<button type="button" class="tab" data-action="' + action + '" data-value="' + html(name) + '" aria-pressed="' + active + '">' + html(caption) + "</button>";
}

function form(name, id, dataId = "", classes = "stack") {
  return '<form class="' + classes + '" data-form="' + name + '" id="' + html(id) + '" data-id="' + html(dataId) + '">';
}

function field(title, control) {
  return '<label class="field"><span>' + html(title) + "</span>" + control + "</label>";
}

function box(title, body, className = "") {
  return '<section class="panel ' + className + '"><div class="panel-head"><h2>' + html(title) + '</h2></div><div class="panel-body stack">' + body + "</div></section>";
}

function issueIcon(state) {
  const mark = state === "closed" ? "M5 8l2 2 4-4" : state === "in_progress" ? "M8 4.5v4l2 1M4 2l-2 2" : "M8 4.5v4m0 2.5v.1";
  return '<span class="issue-icon ' + tone(state) + '"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" aria-hidden="true"><circle cx="8" cy="8" r="6.2"/><path d="' + mark + '"/></svg></span>';
}

function issuesView(issues) {
  const tabs = [...Object.entries(issueStates), ["all", "All"]];
  const rows = issues.map((issue) =>
    '<article class="issue-row" data-issue="' + html(issue.number) + '">' + issueIcon(issue.state) +
    '<div><a class="issue-title" href="' + issueHref(issue.number) + '">' + html(issue.title) + '</a>' +
    '<div class="row issue-meta">' + pill("#" + issue.number, "neutral", true) +
    pill(label(issueStates, issue.state), issue.state) +
    issue.labels.map((item, index) => pill(item, ["blue", "purple", "green", "amber"][index % 4])).join("") +
    pill(label(priorities, issue.priority), issue.priority === "urgent" ? "urgent" : issue.priority === "high" ? "amber" : "neutral") +
    (issue.workspaceId ? pill(workspaceName(issue.workspaceId)) : "") + "</div></div>" +
    '<span class="issue-updated small">Updated ' + timeTag(issue.updatedAt, true) + "</span></article>"
  ).join("");
  return '<div class="row spread section-head"><h1>Issues</h1><div class="row"><button type="button" data-action="export">Export JSON</button>' +
    '<button type="button" class="primary" data-action="new">+ New Issue</button></div></div>' +
    '<section class="panel" aria-label="Issues"><div class="filters panel-head"><div class="tabs" aria-label="Issue state">' +
    tabs.map(([value, text]) => tab(value, text, issueState === value, "issue-state")).join("") +
    '</div><div class="row"><input class="search" id="search" type="search" placeholder="Search issues" aria-label="Search issues" value="' + html(search) + '">' +
    '<select id="workspace-filter" aria-label="Filter by workspace">' + workspaceOptions(workspaceFilter, "All workspaces") + "</select></div></div>" +
    (rows || empty("No issues match these filters.")) + "</section>";
}

function dispatchBar(issue) {
  return box("Dispatch agent", form("dispatch", "dispatch-form", issue.number, "stack") +
    '<div class="dispatch-grid">' +
    field("Driver", '<select name="driver">' + options([["", "Workspace default"], ...Object.entries(drivers)], "") + "</select>") +
    field("Workspace", '<select name="workspaceId">' + workspaceOptions(issue.workspaceId, "Issue default") + "</select>") +
    field("Target", '<input name="target" placeholder="Default target">') + "</div>" +
    field("Extra prompt", '<input name="prompt" placeholder="Optional instructions for this run">') +
    '<div class="actions"><button class="primary">Dispatch</button></div></form>');
}

function detailSidebar(issue, links, runs) {
  const issueFields = form("settings", "issue-settings", issue.number) +
    field("State", '<select name="state">' + options(Object.entries(issueStates), issue.state) + "</select>") +
    field("Priority", '<select name="priority">' + options(Object.entries(priorities), issue.priority) + "</select>") +
    field("Workspace", '<select name="workspaceId">' + workspaceOptions(issue.workspaceId, "Unassigned") + "</select>") +
    field("Labels", '<input name="labels" placeholder="Comma-separated" value="' + html(issue.labels.join(", ")) + '">') +
    field("Assignees", '<input name="assignees" placeholder="Comma-separated" value="' + html(issue.assignees.join(", ")) + '">') +
    '<div><button>Save details</button></div></form>';
  const linkList = links.length ? '<ul class="clean-list">' + links.map((link) =>
    '<li class="wrap">' + externalLink(link.title || link.url || link.externalId, link.url) +
    '<div class="small muted">' + html(label(linkKinds, link.kind)) + "</div></li>"
  ).join("") + "</ul>" : '<p class="muted">No external links.</p>';
  const linkForm = '<details id="add-link"><summary>+ Link</summary>' + form("link", "link-form", issue.number) +
    field("Type", '<select name="kind">' + options(Object.entries(linkKinds), "url") + "</select>") +
    field("URL", '<input name="url" type="url" placeholder="https://…">') +
    field("External ID", '<input name="externalId" placeholder="Defaults to the URL">') +
    field("Title", '<input name="title">') + '<div><button>Add link</button></div></form></details>';
  const linkedRuns = runs.length ? '<ul class="clean-list">' + runs.map((run) => '<li class="row"><a class="mono" href="#runs" title="' + html(run.id) + '">' + html(run.driver.toUpperCase()) + "</a>" +
    pill(label(runStatuses, run.status), run.status) + '<span class="small wrap">' + html(run.target) + "</span></li>").join("") + "</ul>" : '<p class="muted">No agent runs yet.</p>';
  return '<aside class="panel panel-body stack sidebar" aria-label="Issue details"><section class="stack"><h2>Details</h2>' + issueFields +
    '</section><section class="stack"><h2>External links</h2>' + linkList + linkForm +
    '</section><section class="stack"><h2>Linked agent runs</h2>' + linkedRuns + "</section></aside>";
}

function issueDetail({ issue, comments, links, runs }) {
  const timeline = [...comments].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map((comment) =>
    '<article class="panel comment ' + tone(comment.authorType) + " " + tone(comment.kind) + '"><div class="panel-head row spread">' +
    '<div class="row"><strong>' + html(comment.authorName || comment.authorId) + "</strong>" +
    pill(comment.authorType) + (comment.kind !== "comment" ? pill(comment.kind, comment.kind === "question" ? "amber" : "neutral") : "") +
    '</div><span class="small muted">' + timeTag(comment.createdAt) + '</span></div><div class="panel-body markdown">' +
    markdown(comment.body) + "</div></article>"
  ).join("");
  const closeAction = issue.state === "closed" ? "Reopen issue" : "Close issue";
  return '<a href="#issues">← Issues</a><div class="detail-head"><div class="row spread"><h1>' + html(issue.title) +
    ' <span class="issue-number">#' + html(issue.number) + '</span></h1><button class="' + (issue.state === "closed" ? "" : "danger") +
    '" data-action="close-issue">' + closeAction + '</button></div><div class="row">' + pill(label(issueStates, issue.state), issue.state) +
    '<span class="muted">Opened by ' + html(issue.createdBy) + " · " + timeTag(issue.createdAt) + "</span></div></div>" +
    dispatchBar(issue) + '<div class="detail-grid"><div class="stack">' +
    box("Description", '<div class="markdown">' + (markdown(issue.body) || '<p class="muted">No description provided.</p>') + "</div>") +
    "<h2>Activity</h2>" + (timeline ? '<div class="timeline">' + timeline + "</div>" : '<p class="muted">No comments yet.</p>') +
    box("Add a comment", form("comment", "comment-form", issue.number) +
      '<textarea name="body" required aria-label="Comment" placeholder="Write a comment with Markdown…"></textarea>' +
      '<p class="hint"><code>/dispatch @t3:backend</code> <code>/close</code> <code>/answer …</code></p>' +
      '<div><button class="primary">Comment</button></div></form>') +
    "</div>" + detailSidebar(issue, links, runs) + "</div>";
}

function runGroup(status) {
  if (status === "queued") return "running";
  if (status === "cancelled") return "failed";
  return status;
}

function runCard(run) {
  const busy = ["running", "queued", "needs_input"].includes(run.status);
  const artifacts = run.artifacts.map((artifact) => "<li>" + externalLink(artifact.label || artifact.uri, artifact.uri) + "</li>").join("");
  const answer = run.status === "needs_input" ? '<div class="run-question markdown">' +
    (markdown(run.questionText) || "<p>Waiting for an answer.</p>") + "</div>" +
    form("answer", "answer-" + run.id, run.id, "row") +
    '<input name="answer" required placeholder="Your answer" aria-label="Answer for ' + html(run.target) + '"><button class="primary">Answer &amp; Unblock</button></form>' : "";
  return '<article class="panel panel-body stack run-card' + (run.status === "needs_input" ? " waiting" : "") +
    '"><div class="row">' + pill(run.driver.toUpperCase(), "blue", true) + pill(label(runStatuses, run.status), run.status) +
    (run.issueNumber ? '<a class="button mono" href="' + issueHref(run.issueNumber) + '">#' + html(run.issueNumber) + "</a>" : "") +
    "</div><h3>" + html(run.target) + '</h3><p class="small muted">Heartbeat ' + timeTag(run.lastHeartbeatAt, true) + "</p>" +
    (run.resultSummary || run.errorMessage ? '<div class="markdown">' + markdown(run.errorMessage || run.resultSummary) + "</div>" : "") +
    (artifacts ? '<div><h3>Artifacts</h3><ul class="clean-list">' + artifacts + "</ul></div>" : "") + answer +
    (busy ? '<div><button class="danger" data-action="cancel-run" data-id="' + html(run.id) + '">Cancel run</button></div>' : "") + "</article>";
}

function runsView(runs) {
  const groups = Object.entries(runGroups);
  return '<div class="row spread section-head"><h1>Agent Runs</h1><div class="tabs" aria-label="Run group">' +
    [["all", "All"], ...groups].map(([value, text]) => tab(value, text, runFilter === value, "run-filter")).join("") +
    '</div></div><div class="board">' + groups.filter(([value]) => runFilter === "all" || runFilter === value).map(([value, text]) => {
      const cards = runs.filter((run) => runGroup(run.status) === value);
      return '<section class="lane"><div class="row spread lane-heading"><h2>' + text + "</h2>" + pill(cards.length) +
        '</div><div class="stack">' + (cards.map(runCard).join("") || '<p class="muted">No runs.</p>') + "</div></section>";
    }).join("") + "</div>";
}

function approvalCard(approval) {
  const risk = approval.highRisk || approval.requiresConfirm;
  return '<article class="panel approval-card"><div class="panel-head row spread"><div class="row"><h2>' +
    html(approval.actionType) + "</h2>" + pill(approval.channel) + (risk ? pill("Confirm Required", "amber") : "") +
    '</div><span class="small muted">Expires ' + timeTag(approval.expiresAt) + "</span></div>" +
    '<div class="panel-body stack"><div class="row"><strong>' + html(approval.targetSummary) + "</strong>" +
    (approval.issueNumber ? '<a class="mono" href="' + issueHref(approval.issueNumber) + '">#' + html(approval.issueNumber) + "</a>" : "") + "</div>" +
    '<pre class="preview">\n' + html(approval.previewText) + "</pre>" +
    (approval.errorMessage ? '<p class="danger">' + html(approval.errorMessage) + "</p>" : "") +
    form("approval", "approval-" + approval.id, approval.id) +
    (approval.editableText != null ? field("Editable message", '<textarea name="editedText">\n' + html(approval.editableText) + "</textarea>") : "") +
    (risk ? '<label class="checkbox"><input type="checkbox" name="confirmHighRisk"> Confirm High-Risk Action</label>' : "") +
    '<div class="actions"><button class="primary" value="approve"' + (risk ? " disabled" : "") + ">Approve</button>" +
    (approval.editableText != null ? '<button value="edit"' + (risk ? " disabled" : "") + ">Edit &amp; Approve</button>" : "") +
    '<button class="danger" value="reject">Reject</button></div></form></div></article>';
}

function approvalsView(approvals) {
  return '<div class="row spread section-head"><h1>Approvals</h1>' + pill(approvals.length + " pending", approvals.length ? "amber" : "neutral") +
    '</div><div class="stack approvals">' + (approvals.map(approvalCard).join("") || '<div class="panel">' + empty("No actions are awaiting approval.") + "</div>") + "</div>";
}

function noteList(values) {
  return values?.length ? '<ul class="clean-list muted">' + values.map((value) => "<li>" + html(value) + "</li>").join("") + "</ul>" : "";
}

function checkCard(title, status, good, details) {
  return '<article class="panel panel-body stack"><div class="row spread"><h3>' + html(title) + "</h3>" +
    pill(status, good ? "green" : "amber") + "</div>" + details + "</article>";
}

function systemView({ doctor, audit }) {
  const channelChecks = doctor.channels.map((channel) => checkCard(channel.channel, channel.enabled ? channel.healthy ? "Healthy" : "Needs attention" : "Disabled", channel.enabled && channel.healthy,
    noteList(channel.warnings) + channel.remediation.map((text) => copyLine(text, true)).join("")
  )).join("");
  const driverChecks = doctor.drivers.map((driver) => checkCard(driver.driver.toUpperCase(), driver.available ? "Available" : "Unavailable", driver.available,
    (driver.version ? '<p class="muted">Version ' + html(driver.version) + "</p>" : "") + noteList(driver.warnings)
  )).join("");
  const hints = doctor.warnings.length ? box("Remediation", noteList(doctor.warnings)) : "";
  const endpoint = "POST " + location.origin + document.body.dataset.mcpPath;
  const channelOptions = doctor.channels.map((channel) => [channel.channel, channel.channel]);
  const scan = form("scan", "scan-form") + '<div class="row">' +
    (channelOptions.length ? field("Channel", '<select name="channel">' + options(channelOptions, "") + "</select>") : field("Channel", '<input name="channel" required>')) +
    field("Domains", '<input name="domains" placeholder="Optional, comma-separated">') +
    '</div><div><button>Dry-run scan</button></div></form>' +
    [...scanResults].map(([channel, result]) => '<div class="stack wrap"><strong>' + html(channel) + ' · ' + html(result.eventsFound) +
      " events found</strong>" + noteList(result.scannedDomains) + noteList(result.warnings) + "</div>").join("");
  const rows = audit.map((item) => "<tr><td>" + timeTag(item.createdAt) + "</td><td>" + html(item.category) +
    "</td><td>" + html(item.action) + "</td><td>" + html(item.actor) + "</td><td>" + html(item.summary) +
    "</td><td>" + pill(item.ok ? "OK" : "Failed", item.ok ? "green" : "red") + "</td></tr>").join("");
  return '<div class="row spread section-head"><h1>Channels &amp; System</h1>' + pill(doctor.ok ? "Healthy" : "Needs attention", doctor.ok ? "green" : "amber") +
    '</div><div class="stack"><h2>Doctor checks</h2><div class="grid">' +
    checkCard("Storage", doctor.storage.healthy ? "Healthy" : "Needs attention", doctor.storage.healthy, '<p class="muted">' + html(doctor.storage.driver) + "</p>") +
    checkCard("Triage", doctor.triage.resolvedProvider === "rules" ? "Rules" : "LLM", true,
      '<p class="muted">Configured ' + html(doctor.triage.configuredProvider) + " · Using " + html(doctor.triage.resolvedProvider) + "</p>") + "</div>" +
    '<section class="stack"><h2>Drivers</h2><div class="grid">' + (driverChecks || '<p class="muted">No drivers configured.</p>') + "</div></section>" +
    '<section class="stack"><h2>Channels</h2><div class="grid">' + (channelChecks || '<p class="muted">No channels configured.</p>') + "</div></section>" + hints +
    '<div class="grid">' + box("MCP", (document.body.dataset.mcpEnabled === "true" ? "" : '<p class="muted">HTTP endpoint disabled.</p>') +
      copyLine(endpoint) + copyLine("baton mcp serve")) + box("Channel scan", scan) + "</div>" +
    '<section class="panel"><div class="panel-head"><h2>Recent audit log</h2></div>' +
    (rows ? '<div class="table-wrap"><table><thead><tr><th>Time</th><th>Category</th><th>Action</th><th>Actor</th><th>Summary</th><th>Result</th></tr></thead><tbody>' +
      rows + "</tbody></table></div>" : empty("No audit entries.")) + "</section></div>";
}

function copyLine(text, multiline = false) {
  const snippet = multiline ? '<pre class="remediation">\n' + html(text) + "</pre>" : "<code>" + html(text) + "</code>";
  return '<div class="row wrap">' + snippet + '<button type="button" data-action="copy">Copy</button></div>';
}

function authView() {
  return '<section class="auth-card">' + box("Connect to Baton", form("auth", "auth-form") +
    field("API token", '<input name="token" type="password" autocomplete="off" required>') +
    '<div><button class="primary">Connect</button></div></form>') + "</section>";
}

function restoreForm(element) {
  const draft = drafts.get(formKey(element));
  if (draft) {
    for (const [name, value] of draft) {
      const input = element.elements.namedItem(name);
      if (input) {
        if (input.type === "checkbox") input.checked = value;
        else input.value = value;
      }
    }
  }
  updateApprovalButtons(element);
  if (saving.has(formKey(element))) for (const button of element.querySelectorAll("button")) button.disabled = true;
}

function render() {
  for (const item of document.querySelectorAll("[data-nav]")) {
    if (item.dataset.nav === view.name) item.setAttribute("aria-current", "page");
    else item.removeAttribute("aria-current");
  }
  pause.disabled = !daemon;
  pause.textContent = daemon?.paused ? "Resume" : "Pause";
  pause.setAttribute("aria-label", daemon?.paused ? "Resume agent dispatch" : "Pause agent dispatch");
  policy.disabled = !daemon;
  if (daemon) policy.value = daemon.policyMode;

  const active = main.contains(document.activeElement) ? document.activeElement : null;
  const selection = active?.selectionStart == null ? null : [active.selectionStart, active.selectionEnd];
  const focus = active?.form && active.name ? [active.form.id, active.name] : null;
  const selectedIssue = main.dataset.selectedIssue;
  const linkOpen = selectedIssue === view.number && document.querySelector("#add-link")?.open;
  let content;
  if (authRequired && !token) content = authView();
  else if (problem) content = '<section class="panel panel-body stack" role="alert"><p>' + html(problem) +
    '</p><div><button data-action="reload">Retry</button></div></section>';
  else if (!data) content = '<p class="muted" role="status">Loading…</p>';
  else if (view.name === "issues") content = view.number ? issueDetail(data) : issuesView(data);
  else if (view.name === "runs") content = runsView(data);
  else if (view.name === "approvals") content = approvalsView(data);
  else content = systemView(data);
  main.innerHTML = content;
  main.dataset.selectedIssue = view.number ?? "";
  if (linkOpen && document.querySelector("#add-link")) document.querySelector("#add-link").open = true;
  for (const element of main.querySelectorAll("form[data-form]")) restoreForm(element);
  const next = focus ? document.getElementById(focus[0])?.elements.namedItem(focus[1])
    : active?.id ? document.getElementById(active.id) : null;
  if (next && main.contains(next)) {
    next.focus({ preventScroll: true });
    if (selection && next.setSelectionRange) {
      try { next.setSelectionRange(...selection); } catch { /* The control does not support text selection. */ }
    }
  }
}

function toast(message, variant = "") {
  const node = document.createElement("div");
  node.className = "toast " + variant;
  node.textContent = message;
  if (variant === "error") node.setAttribute("role", "alert");
  document.querySelector("#toasts").append(node);
  setTimeout(() => node.remove(), 6000);
}

function liveStatus(status, caption) {
  if (live.dataset.status === status) return;
  live.dataset.status = status;
  live.className = "pill " + status;
  const dot = document.createElement("span");
  dot.className = "dot";
  live.replaceChildren(dot, document.createTextNode(caption));
}

async function request(path, init = {}) {
  const requestToken = token;
  const headers = new Headers(init.headers);
  if (requestToken) headers.set("Authorization", "Bearer " + requestToken);
  if (init.body !== undefined) headers.set("Content-Type", "application/json");
  const response = await fetch("/api" + path, { ...init, headers, cache: "no-store" });
  if (!response.ok) {
    if (response.status === 401 && authRequired && token === requestToken) lock();
    const error = await response.json().catch(() => null);
    throw new Error(error?.error || "Request failed (" + response.status + ").");
  }
  return response;
}

async function api(path, method = "GET", body) {
  const response = await request(path, { method, body: body === undefined ? undefined : JSON.stringify(body) });
  return response.json();
}

function lock() {
  token = "";
  stream?.abort();
  clearTimeout(retryTimer);
  clearTimeout(refreshTimer);
  refreshTimer = undefined;
  requestId++;
  daemon = undefined;
  workspaces = [];
  data = undefined;
  problem = "";
  drafts.clear();
  seen.clear();
  if (dialog.open) dialog.close();
  liveStatus("neutral", "Sign in");
  render();
  document.querySelector("#auth-form input")?.focus();
}

async function refresh() {
  if (authRequired && !token) return;
  const sequence = ++requestId;
  try {
    let result;
    if (view.name === "issues" && view.number) result = await api("/issues/" + view.number);
    else if (view.name === "issues") {
      const query = new URLSearchParams({ state: issueState });
      if (search.trim()) query.set("search", search.trim());
      if (workspaceFilter) query.set("workspaceId", workspaceFilter);
      result = await api("/issues?" + query);
    } else if (view.name === "runs") result = await api("/runs");
    else if (view.name === "approvals") result = await api("/approvals?status=pending");
    else {
      const [doctor, audit] = await Promise.all([api("/doctor"), api("/audit?limit=50")]);
      result = { doctor, audit };
    }
    if (sequence !== requestId) return;
    data = result;
    problem = "";
    render();
  } catch (error) {
    if (sequence !== requestId) return;
    problem = error.message;
    render();
  }
}

function scheduleRefresh(delay = 120, invalidatesQuery = false) {
  if (invalidatesQuery) {
    requestId++;
    clearTimeout(refreshTimer);
  } else if (refreshTimer !== undefined) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = undefined;
    void refresh();
  }, delay);
}

function toastOnce(kind, item, caption, variant) {
  if (item != null) {
    const signature = kind + ":" + item;
    if (seen.has(signature)) return;
    seen.set(signature, true);
    if (seen.size > 350) seen.delete(seen.keys().next().value);
  }
  toast(caption, variant);
}

function handleEvent(type, value) {
  if (type === "snapshot") {
    daemon = value.state;
    workspaces = value.workspaces ?? [];
    for (const run of value.runs ?? []) {
      if (run.status === "needs_input") seen.set("run_needs_input:" + run.id + ":" + run.questionText, true);
      if (run.status === "completed") seen.set("run_completed:" + run.id, true);
    }
    for (const approval of value.approvals ?? []) {
      if (approval.status === "pending") seen.set("approval_pending:" + approval.id, true);
    }
    liveStatus("online", "Live");
    retryDelay = 1000;
  } else if (type === "daemon.state") daemon = value.state ?? value;
  else if (type === "run.updated") {
    const run = value.run ?? value;
    if (run.status === "needs_input") toastOnce("run_needs_input", run.id + ":" + run.questionText, run.target + " needs input.", "attention");
    if (run.status === "completed") toastOnce("run_completed", run.id, run.target + " completed.");
  } else if (type === "approval.updated") {
    const approval = value.approval ?? value;
    if (approval.status === "pending") toastOnce("approval_pending", approval.id, "Approval pending for " + approval.targetSummary + ".", "attention");
  } else if (type === "notification") {
    const notification = value.notification ?? value;
    if (notification.kind === "run_needs_input") {
      const prefix = "run_needs_input:" + notification.runId + ":";
      if (![...seen.keys()].some((signature) => signature.startsWith(prefix))) {
        toastOnce(notification.kind, notification.runId + ":" + notification.body, notification.title, "attention");
      }
    } else if (notification.kind === "run_completed" || notification.kind === "approval_pending") {
      toastOnce(notification.kind, notification.runId && notification.kind === "run_completed"
        ? notification.runId : notification.approvalId, notification.title, notification.kind === "approval_pending" ? "attention" : "");
    }
  }
  if (type === "snapshot" || type === "daemon.state") {
    pause.disabled = !daemon;
    pause.textContent = daemon?.paused ? "Resume" : "Pause";
    policy.disabled = !daemon;
    if (daemon) policy.value = daemon.policyMode;
  }
  const refreshView = type === "snapshot" || view.name === "system"
    || (view.name === "issues" && (type.startsWith("issue.") || (view.number && type === "run.updated")))
    || (view.name === "runs" && type === "run.updated")
    || (view.name === "approvals" && type === "approval.updated");
  if (refreshView) scheduleRefresh();
}

function consumeFrame(frame) {
  let type = "";
  const values = [];
  for (const line of frame.split("\n")) {
    if (line.startsWith("event:")) type = line.slice(6).trim();
    if (line.startsWith("data:")) values.push(line.slice(5).replace(/^ /, ""));
  }
  if (eventTypes.has(type) && values.length) handleEvent(type, JSON.parse(values.join("\n")));
}

async function connect() {
  if (authRequired && !token) return;
  clearTimeout(retryTimer);
  stream?.abort();
  const connection = new AbortController();
  stream = connection;
  liveStatus("connecting", "Connecting");
  try {
    const response = await request("/events", { signal: connection.signal, headers: { Accept: "text/event-stream" } });
    const decoder = new TextDecoder();
    const reader = response.body.getReader();
    let buffer = "";
    try {
      while (!connection.signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary;
        while ((boundary = buffer.indexOf("\n\n")) >= 0) {
          consumeFrame(buffer.slice(0, boundary));
          buffer = buffer.slice(boundary + 2);
        }
      }
    } finally {
      reader.releaseLock();
    }
  } catch (error) {
    if (!connection.signal.aborted && !data) {
      problem = error.message;
      render();
    }
  } finally {
    if (!connection.signal.aborted) {
      connection.abort();
      liveStatus("connecting", "Reconnecting");
      retryTimer = setTimeout(connect, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 15000);
    }
  }
}

async function initialize() {
  render();
  if (authRequired && !token) {
    liveStatus("neutral", "Sign in");
    return;
  }
  void connect();
  const [state, spaces] = await Promise.allSettled([api("/health"), api("/workspaces")]);
  if (state.status === "fulfilled") daemon ??= state.value.state;
  if (spaces.status === "fulfilled" && workspaces.length === 0) workspaces = spaces.value;
  await refresh();
}

function newIssue() {
  dialog.innerHTML = '<div class="panel-head row spread"><h2 id="new-issue-title">New issue</h2><button type="button" data-action="dismiss">Cancel</button></div>' +
    '<div class="panel-body">' + form("new", "create-issue") +
    field("Title", '<input name="title" required autofocus>') +
    field("Description", '<textarea name="body" placeholder="Describe the issue using Markdown"></textarea>') +
    field("Priority", '<select name="priority">' + options(Object.entries(priorities), "medium") + "</select>") +
    field("Workspace", '<select name="workspaceId">' + workspaceOptions("", "Unassigned") + "</select>") +
    '<div><button class="primary">Create issue</button></div></form></div>';
  restoreForm(dialog.querySelector("form"));
  dialog.showModal();
}

function formKey(form) {
  return form.id + ":" + form.dataset.id;
}

function updateApprovalButtons(form) {
  if (form.dataset.form !== "approval") return;
  const confirm = form.elements.namedItem("confirmHighRisk");
  for (const button of form.querySelectorAll('button[value]:not([value="reject"])')) {
    button.disabled = saving.has(formKey(form)) || (confirm !== null && !confirm.checked);
  }
}

const commaList = (value) => String(value || "").split(",").map((item) => item.trim()).filter(Boolean);
const compact = (body) => Object.fromEntries(Object.entries(body).filter(([, value]) => value !== ""));

async function submit(form, submitter) {
  const id = form.dataset.id;
  const values = Object.fromEntries(new FormData(form));
  switch (form.dataset.form) {
    case "auth":
      token = values.token.trim();
      daemon = (await api("/health")).state;
      await initialize();
      break;
    case "new": {
      const issue = await api("/issues", "POST", compact(values));
      dialog.close();
      location.hash = issueHref(issue.number);
      break;
    }
    case "dispatch":
      await api("/issues/" + id + "/dispatch", "POST", compact(values));
      toast("Issue dispatched.");
      break;
    case "settings":
      await api("/issues/" + id, "PATCH", {
        ...values, labels: commaList(values.labels), assignees: commaList(values.assignees), workspaceId: values.workspaceId || null
      });
      toast("Issue details saved.");
      break;
    case "comment":
      await api("/issues/" + id + "/comments", "POST", { body: values.body });
      break;
    case "link":
      if (values.url && !secureUrl(values.url)) throw new Error("Enter an HTTPS URL.");
      if (!values.externalId.trim() && !values.url.trim()) throw new Error("Enter a URL or an external ID.");
      await api("/issues/" + id + "/links", "POST", compact({ ...values, externalId: values.externalId.trim() || values.url.trim() }));
      break;
    case "answer":
      await api("/runs/" + key(id) + "/answer", "POST", values);
      break;
    case "approval":
      if (submitter?.value === "reject") {
        await api("/approvals/" + key(id) + "/reject", "POST", {});
        toast("Action rejected.");
      } else {
        if (form.elements.namedItem("confirmHighRisk") && values.confirmHighRisk !== "on") throw new Error("Confirm the high-risk action before approving.");
      const result = await api("/approvals/" + key(id) + "/approve", "POST", {
          confirmHighRisk: values.confirmHighRisk === "on",
          editedText: submitter?.value === "edit" ? values.editedText : undefined
        });
      if (result.status === "pending") {
        await refresh();
        throw new Error(result.errorMessage || "The action is still awaiting approval.");
      }
      if (result.status === "failed" || result.status === "expired") {
        await refresh();
        throw new Error(result.errorMessage || (result.status === "failed" ? "The action failed." : "The approval expired."));
      }
        toast("Action approved.");
      }
      break;
    case "scan": {
      const result = await api("/channels/" + key(values.channel.trim()) + "/scan", "POST", {
        domains: values.domains.trim() ? commaList(values.domains) : undefined, dryRun: true, dispatch: false
      });
      scanResults.set(values.channel.trim(), result);
      break;
    }
  }
}

document.addEventListener("submit", async (event) => {
  const form = event.target;
  if (!form.matches("form[data-form]")) return;
  event.preventDefault();
  const id = formKey(form);
  if (saving.has(id)) return;
  saving.add(id);
  for (const button of form.querySelectorAll("button")) button.disabled = true;
  try {
    await submit(form, event.submitter);
    drafts.delete(id);
    if (form.dataset.form !== "auth") await refresh();
  } catch (error) {
    toast(error.message, "error");
  } finally {
    saving.delete(id);
    const current = document.getElementById(form.id);
    if (current && formKey(current) === id) {
      for (const button of current.querySelectorAll("button")) button.disabled = false;
      updateApprovalButtons(current);
    }
  }
});

document.addEventListener("input", (event) => {
  const input = event.target;
  if (input.id === "search") {
    search = input.value;
    scheduleRefresh(180, true);
  }
  if (input.form?.dataset.form && input.form.dataset.form !== "auth" && input.name) {
    const id = formKey(input.form);
    if (!drafts.has(id)) drafts.set(id, new Map());
    drafts.get(id).set(input.name, input.type === "checkbox" ? input.checked : input.value);
    updateApprovalButtons(input.form);
  }
});

document.addEventListener("change", async (event) => {
  if (event.target.id === "workspace-filter") {
    workspaceFilter = event.target.value;
    await refresh();
  }
  if (event.target === policy) {
    policy.disabled = true;
    try {
      daemon = await api("/control/mode", "POST", { mode: policy.value });
    } catch (error) {
      toast(error.message, "error");
    } finally {
      render();
    }
  }
});

async function clickAction(button) {
  const action = button.dataset.action;
  const value = button.dataset.value;
  if (action === "issue-state") {
    issueState = value;
    return refresh();
  }
  if (action === "run-filter") {
    runFilter = value;
    return render();
  }
  if (action === "new") return newIssue();
  if (action === "dismiss") return dialog.close();
  if (action === "reload") return refresh();
  if (action === "copy") {
    await navigator.clipboard.writeText(button.previousElementSibling.textContent);
    return toast("Copied.");
  }
  if (action === "export") {
    const content = await api("/issues/export");
    const url = URL.createObjectURL(new Blob([JSON.stringify(content, null, 2)], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "baton-issues.json";
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return;
  }
  button.disabled = true;
  try {
    if (action === "close-issue") await api("/issues/" + view.number, "PATCH", { state: data.issue.state === "closed" ? "open" : "closed" });
    if (action === "cancel-run") {
      const result = await api("/runs/" + key(button.dataset.id) + "/cancel", "POST", {});
      if (!result.cancelled) toast("This run could not be cancelled.", "error");
    }
    await refresh();
  } finally {
    button.disabled = false;
  }
}

document.addEventListener("click", (event) => {
  const button = event.target.closest("[data-action]");
  if (button) {
    void clickAction(button).catch((error) => toast(error.message, "error"));
    return;
  }
  const issue = event.target.closest("[data-issue]");
  if (issue && !event.target.closest("a") && !window.getSelection()?.toString()) location.hash = issueHref(issue.dataset.issue);
});

pause.addEventListener("click", async () => {
  pause.disabled = true;
  try {
    daemon = await api("/control/" + (daemon?.paused ? "resume" : "pause"), "POST", {});
    toast(daemon.paused ? "Baton paused." : "Baton resumed.");
  } catch (error) {
    toast(error.message, "error");
  } finally {
    render();
  }
});

function setTheme(value) {
  document.documentElement.dataset.theme = value;
  theme.setAttribute("aria-pressed", String(value === "dark"));
  theme.textContent = value === "dark" ? "Light theme" : "Dark theme";
}

try {
  setTheme(localStorage.getItem("baton-theme") || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"));
} catch {
  setTheme("light");
}
theme.addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  setTheme(next);
  try { localStorage.setItem("baton-theme", next); } catch { /* Theme still applies to this page. */ }
});

window.addEventListener("hashchange", () => {
  view = route();
  data = undefined;
  problem = "";
  render();
  window.scrollTo(0, 0);
  void refresh();
});
window.addEventListener("pagehide", () => {
  stream?.abort();
  clearTimeout(retryTimer);
});
window.addEventListener("pageshow", (event) => {
  if (event.persisted) void connect();
});
setInterval(() => {
  if (view.name === "runs" && data?.length && !main.contains(document.activeElement)) render();
}, 30000);
void initialize();
`;
