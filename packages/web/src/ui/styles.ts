export const styles = `
:root {
  color-scheme: light;
  --canvas: #f6f8fa; --surface: #fff; --inset: #f6f8fa; --hover: #eef2f6; --text: #1f2328;
  --muted: #535e6b; --border: #d0d7de; --line: #d8dee4; --accent: #0969da; --accent-bg: #ddf4ff;
  --green: #116329; --green-bg: #dafbe1; --amber: #7d4e00; --amber-bg: #fff4ce;
  --red: #a40e26; --red-bg: #ffebe9; --purple: #6639ba; --purple-bg: #f0e7ff;
  --primary: #1a7f37; --primary-hover: #116329; --shadow: 0 12px 35px #1f23281f;
  --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
  --mono: ui-monospace, SFMono-Regular, Consolas, monospace;
}
:root[data-theme="dark"] {
  color-scheme: dark;
  --canvas: #010409; --surface: #0d1117; --inset: #151b23; --hover: #1c232c; --text: #e6edf3;
  --muted: #a2adba; --border: #30363d; --line: #252d38; --accent: #79b8ff; --accent-bg: #142944;
  --green: #7ee2a0; --green-bg: #122e21; --amber: #f0c66a; --amber-bg: #362a13;
  --red: #ff9b95; --red-bg: #391c23; --purple: #d2a8ff; --purple-bg: #2b2045;
  --primary: #238636; --primary-hover: #2b9348; --shadow: 0 12px 35px #0008;
}
*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
body { margin: 0; background: var(--canvas); color: var(--text); font: 14px/1.5 var(--sans); }
button, input, textarea, select { color: inherit; font: inherit; }
button, input, select, textarea {
  min-width: 0; border: 1px solid var(--border); border-radius: 6px; background: var(--surface);
}
input, select, textarea { padding: 7px 10px; }
button, .button {
  min-height: 34px; padding: 5px 12px; border: 1px solid var(--border); border-radius: 6px;
  background: var(--inset); color: var(--text); font-weight: 600; text-decoration: none; cursor: pointer;
  display: inline-flex; align-items: center; justify-content: center; gap: 7px;
}
button:hover, .button:hover { background: var(--hover); text-decoration: none; }
button:disabled { cursor: default; opacity: .58; }
a { color: var(--accent); text-underline-offset: 3px; }
a:focus-visible, button:focus-visible, input:focus-visible, select:focus-visible, textarea:focus-visible {
  outline: 2px solid var(--accent); outline-offset: 2px;
}
textarea { display: block; width: 100%; min-height: 90px; resize: vertical; }
summary { color: var(--muted); cursor: pointer; font-weight: 600; }
h1, h2, h3, p { margin: 0; }
h1 { font-size: clamp(24px, 4vw, 33px); line-height: 1.2; letter-spacing: -.025em; overflow-wrap: anywhere; }
h2 { font-size: 18px; line-height: 1.35; }
h3 { font-size: 15px; line-height: 1.35; }
pre, code, .mono { font-family: var(--mono); }
pre { margin: 0; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; }
code { border-radius: 4px; background: var(--inset); padding: 2px 5px; font-size: .91em; }
pre code { padding: 0; background: transparent; }
.primary { background: var(--primary); border-color: var(--primary); color: #fff; }
.primary:hover { background: var(--primary-hover); }
.danger { color: var(--red); }
.muted, .hint { color: var(--muted); }
.hint, .small { font-size: 12px; }
.wrap { overflow-wrap: anywhere; }
.eyebrow { color: var(--muted); font-size: 12px; font-weight: 650; }
.row, .actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.spread { justify-content: space-between; }
.stack { display: grid; gap: 12px; }
.stack > *, .grid > * { min-width: 0; }
.brand, .nav a { color: var(--text); text-decoration: none; }
.shell { width: min(1328px, calc(100% - 48px)); margin: 0 auto; }
.header { background: var(--surface); border-bottom: 1px solid var(--border); }
.header-main { display: flex; justify-content: space-between; align-items: center; gap: 12px; min-height: 65px; padding: 12px 0; }
.brand { display: inline-flex; align-items: center; gap: 10px; font-size: 19px; font-weight: 730; letter-spacing: -.03em; }
.brand svg { width: 31px; height: 31px; color: var(--text); }
.header-actions { justify-content: flex-end; }
.header-actions select { background: var(--inset); }
.nav { display: flex; gap: 5px; overflow-x: auto; }
.nav a { display: inline-flex; gap: 7px; align-items: center; position: relative; white-space: nowrap; padding: 11px 13px 13px; font-weight: 550; }
.nav a::after { content: ""; position: absolute; bottom: 0; left: 8px; right: 8px; height: 2px; border-radius: 2px; }
.nav a[aria-current] { font-weight: 700; }
.nav a[aria-current]::after { background: #f78166; }
.nav a:hover { background: var(--hover); border-radius: 6px 6px 0 0; }
.nav svg, .button svg, button svg, .issue-icon svg { width: 16px; height: 16px; flex: none; }
main { padding: 32px 0 60px; }
.section-head { margin-bottom: 20px; gap: 14px; }
.panel { border: 1px solid var(--border); border-radius: 8px; background: var(--surface); }
.panel-head { padding: 12px 16px; background: var(--inset); border-bottom: 1px solid var(--line); border-radius: 7px 7px 0 0; }
.panel-body { padding: 16px; }
.empty { padding: 34px 16px; color: var(--muted); text-align: center; }
.filters { padding: 12px; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px; }
.tabs { display: flex; flex-wrap: wrap; gap: 4px; }
.tab { border-color: transparent; background: transparent; color: var(--muted); font-weight: 550; }
.tab[aria-pressed="true"] { background: var(--surface); border-color: var(--border); color: var(--text); font-weight: 700; }
.search { min-width: 156px; }
.issue-row { display: grid; grid-template-columns: 22px minmax(0,1fr) auto; gap: 9px; padding: 13px 16px; border-top: 1px solid var(--line); }
.issue-row:hover { background: var(--hover); }
.issue-row:last-child { border-radius: 0 0 7px 7px; }
.issue-icon { color: var(--green); padding-top: 3px; }
.issue-icon.closed, .issue-icon.in_review { color: var(--purple); }
.issue-icon.blocked { color: var(--amber); }
.issue-icon.in_progress { color: var(--accent); }
.issue-title { color: var(--text); font-weight: 700; font-size: 16px; text-decoration: none; overflow-wrap: anywhere; }
.issue-title:hover { color: var(--accent); text-decoration: underline; }
.issue-meta { margin-top: 5px; }
.issue-updated { color: var(--muted); white-space: nowrap; align-self: center; }
.pill {
  display: inline-flex; gap: 5px; align-items: center; padding: 1px 8px; border: 1px solid transparent;
  border-radius: 99px; font-size: 12px; font-weight: 650; line-height: 20px; max-width: 100%; overflow-wrap: anywhere;
}
.neutral { color: var(--muted); background: var(--inset); border-color: var(--border); }
.green, .open, .completed, .online { color: var(--green); background: var(--green-bg); }
.amber, .blocked, .needs_input, .pending, .connecting { color: var(--amber); background: var(--amber-bg); }
.red, .failed, .urgent { color: var(--red); background: var(--red-bg); }
.purple, .closed, .in_review { color: var(--purple); background: var(--purple-bg); }
.blue, .running, .in_progress { color: var(--accent); background: var(--accent-bg); }
.dot { border-radius: 100%; background: currentColor; width: 7px; height: 7px; flex: none; }
.detail-head { display: grid; gap: 10px; margin: 15px 0 20px; }
.issue-number { color: var(--muted); font: 500 .75em/1 var(--mono); }
.detail-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(230px, 290px); gap: 22px; align-items: start; margin-top: 20px; }
.dispatch-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; }
.field { display: grid; gap: 5px; font-weight: 600; }
.field > :is(input, select, textarea) { width: 100%; font-weight: 400; }
.checkbox { display: flex; align-items: center; gap: 7px; }
.comment { position: relative; }
.timeline { position: relative; display: grid; gap: 15px; padding-left: 23px; }
.timeline::before { content: ""; background: var(--border); width: 2px; position: absolute; left: 7px; top: 5px; bottom: 6px; }
.comment::before {
  content: ""; position: absolute; border-radius: 50%; background: var(--muted);
  border: 3px solid var(--canvas); width: 13px; height: 13px; left: -22px; top: 15px;
}
.comment.agent::before { background: var(--accent); }
.comment.channel::before { background: var(--purple); }
.comment.question::before { background: var(--amber); }
.comment.resolution::before { background: var(--green); }
.comment.agent .panel-head { background: var(--accent-bg); }
.comment.channel .panel-head { background: var(--purple-bg); }
.comment.system .panel-head { border-bottom-style: dashed; }
.comment.question .panel-head { background: var(--amber-bg); }
.comment.resolution .panel-head { background: var(--green-bg); }
.markdown { overflow-wrap: anywhere; }
.markdown > * + * { margin-top: 12px; }
.markdown ul, .clean-list { margin-bottom: 0; }
.markdown pre, .preview { padding: 12px; background: var(--inset); border: 1px solid var(--line); border-radius: 6px; }
.clean-list { list-style: none; padding: 0; margin-top: 0; }
.clean-list li + li { margin-top: 8px; }
.sidebar section + section { border-top: 1px solid var(--line); padding-top: 15px; }
.board { display: grid; grid-template-columns: repeat(auto-fit,minmax(min(235px,100%),1fr)); gap: 14px; align-items: start; }
.lane { border: 1px solid var(--line); background: var(--inset); border-radius: 8px; padding: 12px; }
.lane-heading { margin-bottom: 10px; }
.run-card, .approval-card { overflow-wrap: anywhere; }
.run-card.waiting { border-color: var(--amber); }
.run-question { background: var(--amber-bg); border-radius: 6px; padding: 8px 10px; }
.run-card input { flex: 1 1 130px; }
.run-card .button { min-height: 26px; font-size: 12px; padding-block: 1px; }
.approvals { max-width: 920px; }
.grid { display: grid; grid-template-columns: repeat(auto-fit,minmax(min(260px,100%),1fr)); gap: 12px; }
.table-wrap { overflow: auto; }
table { border-collapse: collapse; width: 100%; text-align: left; }
th, td { padding: 9px 13px; border-bottom: 1px solid var(--line); overflow-wrap: anywhere; }
th { white-space: nowrap; background: var(--inset); }
tr:last-child td { border-bottom: none; }
pre.remediation { background: var(--inset); border: 1px solid var(--line); padding: 8px; border-radius: 6px; }
dialog { width: min(540px,calc(100% - 28px)); border: 1px solid var(--border); border-radius: 10px; padding: 0; background: var(--surface); color: var(--text); box-shadow: var(--shadow); }
dialog::backdrop { background: #01040999; }
.toasts { position: fixed; z-index: 2; bottom: 18px; right: 18px; display: grid; gap: 8px; width: min(360px,calc(100% - 36px)); pointer-events: none; }
.toast { background: var(--surface); border: 1px solid var(--border); border-left: 4px solid var(--accent); box-shadow: var(--shadow); border-radius: 8px; padding: 10px 13px; overflow-wrap: anywhere; }
.toast.error { border-left-color: var(--red); }
.toast.attention { border-left-color: var(--amber); }
.auth-card { max-width: 450px; margin-inline: auto; }
@media (max-width: 800px) {
  .detail-grid { grid-template-columns: 1fr; }
  .issue-row { grid-template-columns: 20px minmax(0,1fr); }
  .issue-updated { grid-column: 2; }
}
@media (max-width: 560px) {
  .shell { width: calc(100% - 24px); }
  .header-main { align-items: flex-start; }
  .header-actions { gap: 5px; }
  .header-actions :is(button,select) { min-height: 30px; font-size: 12px; padding: 4px 6px; }
  .nav a { padding-inline: 8px; font-size: 13px; }
  .nav svg { display: none; }
  main { padding-top: 22px; }
  .dispatch-grid { grid-template-columns: 1fr; }
  .filters .row { width: 100%; }
  .filters :is(input,select) { flex: 1 1 130px; }
}
`;
