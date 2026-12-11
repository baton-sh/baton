import { normalize } from "node:path";
import type { AgentDriver, DiscoveredWorkspace, DriverDoctorReport, DriverKind } from "../types/agents.js";
import type { WorkspaceConfig } from "../types/config.js";

function mergeWorkspace(
  primary: DiscoveredWorkspace,
  secondary: DiscoveredWorkspace,
): DiscoveredWorkspace {
  return {
    ...primary,
    aliases: [...new Set([...primary.aliases, ...secondary.aliases])],
    keywords: [...new Set([...primary.keywords, ...secondary.keywords])],
    workflows: [...new Set([...primary.workflows, ...secondary.workflows])],
    defaultTarget: primary.defaultTarget ??
      (primary.defaultDriver === secondary.defaultDriver ? secondary.defaultTarget : undefined),
    environmentId: primary.environmentId ?? secondary.environmentId,
  };
}

function samePath(left: string, right: string): boolean {
  return Boolean(left && right) && normalize(left).replace(/[\\/]+$/, "") === normalize(right).replace(/[\\/]+$/, "");
}

export class DriverRegistry {
  private readonly drivers = new Map<DriverKind, AgentDriver>();

  constructor(drivers: Iterable<AgentDriver> = []) {
    for (const driver of drivers) this.register(driver);
  }

  register(driver: AgentDriver): void {
    this.drivers.set(driver.kind, driver);
  }

  get(kind: DriverKind): AgentDriver | undefined {
    return this.drivers.get(kind);
  }

  list(): AgentDriver[] {
    return [...this.drivers.values()];
  }

  async doctorAll(): Promise<DriverDoctorReport[]> {
    return Promise.all(this.list().map(async (driver) => {
      try {
        return await driver.doctor();
      } catch {
        return { driver: driver.kind, available: false, warnings: ["Driver health check failed."] };
      }
    }));
  }

  async discoverAllWorkspaces(configWorkspaces: WorkspaceConfig[]): Promise<DiscoveredWorkspace[]> {
    const workspaces: DiscoveredWorkspace[] = configWorkspaces.map((workspace) => ({
      ...workspace,
      aliases: [...workspace.aliases],
      keywords: [...workspace.keywords],
      workflows: [...workspace.workflows],
      source: "config",
    }));
    const discovered = await Promise.allSettled(this.list().map(async (driver) =>
      (await driver.discoverWorkspaces?.()) ?? [],
    ));
    for (const result of discovered) {
      if (result.status !== "fulfilled") continue;
      for (const workspace of result.value) {
        let index = workspaces.findIndex((entry) => entry.id === workspace.id);
        if (index < 0) {
          index = workspaces.findIndex((entry) =>
            samePath(entry.path, workspace.path) && (entry.environmentId ?? "") === (workspace.environmentId ?? ""),
          );
        }
        if (index < 0) workspaces.push(workspace);
        else workspaces[index] = mergeWorkspace(workspaces[index], workspace);
      }
    }
    return workspaces;
  }

  async closeAll(): Promise<void> {
    await Promise.allSettled(this.list().map(async (driver) => driver.close?.()));
  }
}
