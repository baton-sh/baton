import { Cron } from "croner";
import type { RoutineConfig } from "../types/config.js";
import { createLogger, type Logger } from "../utils/logger.js";

export class RoutineScheduler {
  private readonly jobs = new Map<string, Cron>();
  private readonly running = new Map<string, Promise<void>>();
  private started = false;

  constructor(
    private readonly routines: RoutineConfig[],
    private readonly onTrigger: (routine: RoutineConfig) => void | Promise<void>,
    private readonly logger: Logger = createLogger("routines"),
  ) {}

  start(): void {
    if (this.started) return;
    this.started = true;
    for (const routine of this.routines) {
      if (!routine.enabled || this.jobs.has(routine.id)) continue;
      try {
        this.jobs.set(routine.id, new Cron(routine.cron, { protect: true, unref: true }, async () => {
          try {
            await this.trigger(routine.id);
          } catch {
            this.logger.warn("Routine failed.", { routineId: routine.id });
          }
        }));
      } catch {
        this.logger.warn("Invalid cron schedule.", { routineId: routine.id });
      }
    }
  }

  async stop(): Promise<void> {
    for (const job of this.jobs.values()) job.stop();
    this.jobs.clear();
    this.started = false;
    await Promise.allSettled(this.running.values());
  }

  list(): RoutineConfig[] {
    return [...this.routines];
  }

  async trigger(id: string): Promise<boolean> {
    const routine = this.routines.find((entry) => entry.id === id && entry.enabled);
    if (!routine) return false;
    const existing = this.running.get(id);
    if (existing) {
      await existing;
      return true;
    }

    const task = Promise.resolve().then(() => this.onTrigger(routine));
    this.running.set(id, task);
    try {
      await task;
      return true;
    } finally {
      this.running.delete(id);
    }
  }
}
