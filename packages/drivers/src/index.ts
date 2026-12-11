export { T3CodeDriver, type T3CodeDriverOptions, type T3ExecFn } from "./t3.js";
export { AcpDriver, type AcpDriverOptions } from "./acp.js";
export { A2aDriver, type A2aAgentCard, type A2aDriverOptions } from "./a2a.js";
export { CliSshDriver, type CliSshDriverOptions } from "./cli.js";
export {
  HookDriver, normalizeHookPayload, installAgentHook,
  type HookTarget, type InstallAgentHookOptions, type InstallAgentHookResult,
} from "./hooks.js";
export type { NormalizedHookEvent } from "@baton-sh/core";
