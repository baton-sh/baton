import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import type { AgentRunRecord } from "../types/agents.js";
import type { ChannelKind, ChannelPlugin } from "../types/channels.js";
import type { NotificationEvent, NotifyConfig } from "../types/config.js";
import type { BatonStore } from "../types/store.js";
import { newId } from "../utils/idempotency.js";
import { createLogger, type Logger } from "../utils/logger.js";
import { nowIso, secondsSince } from "../utils/time.js";

interface NotificationOptions {
  fetchFn?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  logger?: Logger;
  onEvent?: (event: NotificationEvent) => void | Promise<void>;
  desktopNotifier?: (title: string, body: string) => void | Promise<void>;
}

const ntfyPriority: Record<NotificationEvent["severity"], string> = {
  info: "3",
  success: "3",
  action_required: "4",
  error: "5",
};

function desktopNotify(title: string, body: string): void {
  const appleScript = [
    "on run argv",
    "display notification (item 2 of argv) with title (item 1 of argv)",
    "end run",
  ].join("\n");
  const command = process.platform === "linux" ? ["notify-send", "--", title, body]
    : process.platform === "darwin" ? ["osascript", "-e", appleScript, "--", title, body]
    : undefined;
  if (!command) return;
  const child = spawn(command[0], command.slice(1), { stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
}

function endpoint(base: string, path: string): string {
  return base.replace(/\/+$/, "") + "/" + encodeURIComponent(path);
}

export class NotificationHub {
  private readonly channels: Map<ChannelKind, ChannelPlugin>;
  private readonly fetchFn: typeof fetch;
  private readonly env: NodeJS.ProcessEnv;
  private readonly logger: Logger;
  private readonly reminders = new Set<string>();
  private readonly listeners = new Set<(event: NotificationEvent) => void | Promise<void>>();

  constructor(
    private readonly config: NotifyConfig,
    private readonly store: BatonStore,
    channels: Iterable<ChannelPlugin>,
    private readonly options: NotificationOptions = {},
  ) {
    this.channels = new Map(Array.from(channels, (channel) => [channel.kind, channel]));
    this.fetchFn = options.fetchFn ?? fetch;
    this.env = options.env ?? process.env;
    this.logger = options.logger ?? createLogger("notify");
    if (options.onEvent) this.listeners.add(options.onEvent);
  }

  subscribe(listener: (event: NotificationEvent) => void | Promise<void>): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async notify(
    input: Omit<NotificationEvent, "id" | "createdAt">,
    channels?: ChannelKind[],
  ): Promise<NotificationEvent> {
    const event = { ...input, id: newId("notification"), createdAt: nowIso() };
    await this.deliver(event, channels);
    return event;
  }

  async deliver(event: NotificationEvent, channels = this.config.channels): Promise<void> {
    const effects: Array<{ sink: string; send: () => unknown }> = [
      { sink: "storage", send: () => this.store.addNotification(event) },
      ...Array.from(this.listeners, (listener) => ({ sink: "subscriber", send: () => listener(event) })),
    ];
    if (this.config.enabled) {
      for (const kind of new Set(channels)) {
        const channel = this.channels.get(kind);
        if (channel?.sendNotification) {
          effects.push({ sink: "channel", send: async () => {
            const sent = await channel.sendNotification?.(event.title + "\n\n" + event.body, {
              ...event.meta,
              kind: event.kind,
              severity: event.severity,
              issueNumber: event.issueNumber,
              runId: event.runId,
              approvalId: event.approvalId,
            });
            if (sent === false) {
              this.logger.debug("Channel notification skipped.", { channel: kind });
            }
          } });
        }
      }

      const ntfy = this.config.ntfy;
      if (ntfy?.enabled) {
        effects.push({ sink: "ntfy", send: () => {
          const token = ntfy.tokenEnv ? this.env[ntfy.tokenEnv] : undefined;
          return this.post(endpoint(ntfy.url, ntfy.topic), event.body, {
            Title: /^[\x20-\x7E]*$/.test(event.title)
              ? event.title
              : "=?UTF-8?B?" + Buffer.from(event.title).toString("base64") + "?=",
            Priority: ntfyPriority[event.severity],
            ...(token ? { Authorization: "Bearer " + token } : {}),
          });
        } });
      }

      const bark = this.config.bark;
      if (bark?.enabled) {
        const key = this.env[bark.deviceKeyEnv];
        if (key) effects.push({ sink: "bark", send: () => this.post(
          endpoint(bark.serverUrl, key),
          JSON.stringify({ title: event.title, body: event.body, group: "baton" }),
          { "Content-Type": "application/json" },
        ) });
      }

      for (const webhook of this.config.webhooks) {
        if (webhook.events.length && !webhook.events.includes(event.kind) && !webhook.events.includes("*")) continue;
        effects.push({ sink: "webhook", send: () => {
          const body = JSON.stringify(event);
          const secret = webhook.secretEnv ? this.env[webhook.secretEnv] : undefined;
          const headers: Record<string, string> = { "Content-Type": "application/json" };
          if (secret) headers["X-Baton-Signature"] = createHmac("sha256", secret).update(body).digest("hex");
          return this.post(webhook.url, body, headers);
        } });
      }

      if (this.config.desktop) {
        effects.push({ sink: "desktop", send: () => (this.options.desktopNotifier ?? desktopNotify)(event.title, event.body) });
      }
    }

    const results = await Promise.allSettled(effects.map(({ send }) => Promise.resolve().then(send)));
    results.forEach((result, index) => {
      if (result.status === "rejected") this.logger.warn("Notification delivery failed.", { sink: effects[index].sink });
    });
  }

  async checkStuckRuns(store = this.store): Promise<void> {
    if (!this.config.enabled) return;
    const runs = store.listRuns({ status: "active" });
    await Promise.all(runs.filter((run) => run.status === "needs_input" || run.status === "running")
      .map((run) => this.remind(store, run)));
  }

  private async remind(store: BatonStore, run: AgentRunRecord): Promise<void> {
    const needsInput = run.status === "needs_input";
    const interval = needsInput ? this.config.remindNeedsInputAfterSeconds : this.config.remindStaleRunningAfterSeconds;
    if (interval <= 0 || secondsSince(run.lastHeartbeatAt) < interval || this.reminders.has(run.id)) return;
    if (run.remindedAt && run.remindedAt >= run.lastHeartbeatAt && secondsSince(run.remindedAt) < interval) return;
    this.reminders.add(run.id);
    try {
      const remindedAt = nowIso();
      await this.notify({
        kind: "run_reminder",
        severity: "action_required",
        title: needsInput ? "Agent is waiting for input" : "Agent run has gone quiet",
        body: needsInput ? (run.questionText ?? "The agent is waiting for an answer.") : "There has been no recent heartbeat.",
        issueNumber: run.issueNumber,
        runId: run.id,
        meta: { status: run.status },
      });
      const current = store.getRun(run.id);
      if (current?.status === run.status && current.lastHeartbeatAt === run.lastHeartbeatAt) {
        store.updateRun(run.id, { remindedAt });
      }
    } finally {
      this.reminders.delete(run.id);
    }
  }

  private async post(url: string, body: string, headers: Record<string, string>): Promise<void> {
    const response = await this.fetchFn(url, {
      method: "POST",
      headers,
      body,
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    try {
      if (!response.ok) throw new Error("Notification endpoint returned an error");
    } finally {
      await response.body?.cancel();
    }
  }
}
