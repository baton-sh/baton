import { createInterface } from "node:readline";
import { errorText, larkArgs, larkObject, larkString, parseJson, type LarkIdentity, type LarkRunner } from "./cli-runner.js";

export const LARK_EVENT_KEYS = [
  "im.message.receive_v1",
  "drive.notice.comment_add_v1",
  "task.task.update_user_access_v2",
] as const;
export type LarkEventKey = typeof LARK_EVENT_KEYS[number];

interface EventProbe {
  eventKey: LarkEventKey;
  status: "ready" | "blocked" | "error";
  hint?: string;
}

interface Consumer {
  stopped: boolean;
  retry?: NodeJS.Timeout;
  close?: () => Promise<void>;
}

type EventHandler = (eventKey: LarkEventKey, event: Record<string, unknown>) => Promise<void>;

export class LarkEventBus {
  private readonly consumers = new Map<LarkEventKey, Consumer>();
  private readonly deliveries = new Set<Promise<void>>();

  constructor(
    private readonly runner: LarkRunner,
    private readonly identity: LarkIdentity = "user",
    private readonly onWarning: (warning: string) => void = () => {},
  ) {}

  async probe(eventKey: LarkEventKey): Promise<EventProbe> {
    try {
      const data = await this.runner.runData<Record<string, unknown>>(this.args(eventKey), { dryRun: true });
      const decision = larkObject(data?.decision) ?? data;
      if (decision?.status !== "ready" && decision?.status !== "blocked") {
        return { eventKey, status: "error", hint: "Unrecognized Lark CLI event probe response" };
      }
      const hints = Array.isArray(decision.preconditions)
        ? decision.preconditions.map((item: unknown) => larkString(larkObject(item)?.hint)).filter(Boolean)
        : [];
      const hint = hints.join("\n") || larkString(decision.hint);
      return { eventKey, status: decision.status, ...(hint && { hint: errorText(hint) }) };
    } catch (error) {
      return { eventKey, status: "error", hint: errorText(error) };
    }
  }

  async start(onEvent: EventHandler): Promise<void> {
    await Promise.all(LARK_EVENT_KEYS.map(async (key) => {
      if (this.consumers.has(key)) return;
      const consumer: Consumer = { stopped: false };
      this.consumers.set(key, consumer);
      await this.connect(key, consumer, onEvent);
    }));
  }

  async stop(): Promise<void> {
    const closing = [...this.consumers.values()].map((consumer) => {
      consumer.stopped = true;
      clearTimeout(consumer.retry);
      return consumer.close?.();
    });
    this.consumers.clear();
    await Promise.all([...closing, ...this.deliveries]);
  }

  private args(eventKey: LarkEventKey): string[] {
    // im.message.receive_v1 only supports --as bot in lark-cli; drive/task events use configured identity.
    const asIdentity: LarkIdentity = eventKey === "im.message.receive_v1" ? "bot" : this.identity;
    return larkArgs(["event", "consume", eventKey], { "--as": asIdentity });
  }

  private async connect(key: LarkEventKey, consumer: Consumer, onEvent: EventHandler, delay = 2_000): Promise<void> {
    if (consumer.stopped) return;
    const retry = (hint?: string) => {
      if (consumer.stopped) return;
      if (hint) this.onWarning(`${key}: ${hint}`);
      consumer.retry = setTimeout(() => {
        void this.connect(key, consumer, onEvent, Math.min(60_000, delay * 2));
      }, delay);
      consumer.retry.unref();
    };
    const probe = await this.probe(key);
    if (consumer.stopped) return;
    if (probe.status !== "ready") {
      if (probe.status === "blocked") this.onWarning(`${key}: ${probe.hint ?? "event subscription blocked"}`);
      else retry(probe.hint);
      return;
    }

    try {
      const child = this.runner.spawnEvent(this.args(key));
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
      const diagnostics = createInterface({ input: child.stderr, crlfDelay: Infinity });
      let resolveClosed!: () => void;
      const closed = new Promise<void>((resolve) => { resolveClosed = resolve; });
      let ready = false;
      let finished = false;
      let forceClose: NodeJS.Timeout | undefined;
      const startup = setTimeout(() => {
        this.onWarning(`${key}: Lark event consumer did not become ready`);
        child.kill("SIGKILL");
      }, 30_000);
      startup.unref();

      const markReady = () => {
        ready = true;
        clearTimeout(startup);
      };
      const finish = (reason: string) => {
        if (finished) return;
        finished = true;
        clearTimeout(startup);
        clearTimeout(forceClose);
        lines.close();
        diagnostics.close();
        consumer.close = undefined;
        resolveClosed();
        if (ready) delay = 2_000;
        retry(reason);
      };

      consumer.close = () => {
        if (!finished && !forceClose) {
          clearTimeout(startup);
          forceClose = setTimeout(() => child.kill("SIGKILL"), 3_000);
          child.stdin.end();
        }
        return closed;
      };

      child.once("error", (error) => finish(errorText(error)));
      child.once("close", (code, signal) => finish(`Lark event consumer exited (${signal ?? code})`));
      child.stdin.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EPIPE" && error.code !== "ERR_STREAM_DESTROYED") child.kill("SIGTERM");
      });
      diagnostics.on("line", (line) => {
        if (/\[event\]\s+ready\b/.test(line)) markReady();
      });
      lines.on("line", (line) => {
        if (consumer.stopped || finished) return;
        const event = larkObject(parseJson(line));
        if (!event) return;
        markReady();
        const delivery = Promise.resolve().then(() => {
          if (!consumer.stopped) return onEvent(key, event);
        }).catch((error: unknown) => this.onWarning(`${key}: ${errorText(error)}`));
        this.deliveries.add(delivery);
        void delivery.then(() => this.deliveries.delete(delivery));
      });
    } catch (error) {
      retry(errorText(error));
    }
  }
}
