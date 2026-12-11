export type ShellKind = "bash" | "zsh" | "fish";

const TOP_COMMANDS = [
  "init",
  "doctor",
  "issue",
  "dispatch",
  "runs",
  "hook",
  "notify",
  "mcp",
  "channel",
  "approvals",
  "workspaces",
  "daemon",
  "service",
  "completions",
];

export function renderCompletions(shell: ShellKind): string {
  const cmds = TOP_COMMANDS.join(" ");
  if (shell === "bash") {
    return `# bash completion for baton
_baton_completions() {
  local cur="\${COMP_WORDS[COMP_CWORD]}"
  local prev="\${COMP_WORDS[COMP_CWORD-1]}"
  if [[ \${COMP_CWORD} -eq 1 ]]; then
    COMPREPLY=( $(compgen -W "${cmds}" -- "\${cur}") )
    return 0
  fi
  case "\${prev}" in
    issue) COMPREPLY=( $(compgen -W "create list view edit comment close reopen link export import" -- "\${cur}") ) ;;
    runs) COMPREPLY=( $(compgen -W "list view watch answer cancel" -- "\${cur}") ) ;;
    hook) COMPREPLY=( $(compgen -W "install ingest" -- "\${cur}") ) ;;
    mcp) COMPREPLY=( $(compgen -W "serve" -- "\${cur}") ) ;;
    channel) COMPREPLY=( $(compgen -W "list doctor scan lark" -- "\${cur}") ) ;;
    approvals) COMPREPLY=( $(compgen -W "list approve reject" -- "\${cur}") ) ;;
    daemon) COMPREPLY=( $(compgen -W "start status pause resume mode" -- "\${cur}") ) ;;
    service) COMPREPLY=( $(compgen -W "print install uninstall status" -- "\${cur}") ) ;;
  esac
}
complete -F _baton_completions baton
`;
  }

  if (shell === "zsh") {
    return `#compdef baton
_baton() {
  local -a commands
  commands=(
    'init:Initialize Baton config and auto-detect local tools'
    'doctor:Check health of storage, drivers, channels, and triage'
    'issue:Manage built-in GitHub-style issues and comments'
    'dispatch:Dispatch an issue to T3 Code, ACP, A2A, or CLI agent'
    'runs:Inspect, watch, answer, or cancel agent runs'
    'hook:Install or ingest Claude/Codex/Gemini lifecycle hooks'
    'notify:Send a test or ad-hoc notification through NotificationHub'
    'mcp:Start the built-in MCP server (stdio or HTTP)'
    'channel:Inspect or scan configured digital twin channels'
    'approvals:Review, edit, approve, or reject draft actions'
    'workspaces:List configured and discovered workspaces'
    'daemon:Start or control the Baton background daemon'
    'service:Print, install, uninstall, or check systemd/launchd service'
    'completions:Print shell completion script'
  )
  _describe 'command' commands
}
compdef _baton baton
`;
  }

  return `# fish completion for baton
complete -c baton -f
${TOP_COMMANDS.map((cmd) => `complete -c baton -n "__fish_use_subcommand" -a "${cmd}"`).join("\n")}
complete -c baton -n "__fish_seen_subcommand_from issue" -a "create list view edit comment close reopen link export import"
complete -c baton -n "__fish_seen_subcommand_from runs" -a "list view watch answer cancel"
complete -c baton -n "__fish_seen_subcommand_from hook" -a "install ingest"
complete -c baton -n "__fish_seen_subcommand_from mcp" -a "serve"
complete -c baton -n "__fish_seen_subcommand_from channel" -a "list doctor scan lark"
complete -c baton -n "__fish_seen_subcommand_from approvals" -a "list approve reject"
complete -c baton -n "__fish_seen_subcommand_from daemon" -a "start status pause resume mode"
complete -c baton -n "__fish_seen_subcommand_from service" -a "print install uninstall status"
`;
}
