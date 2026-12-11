import { larkArgs, type LarkRunner, type LarkRunOptions } from "../cli-runner.js";

export interface LarkTask extends Record<string, unknown> {
  guid: string;
  summary?: string;
  description?: string;
  url?: string;
}

type TaskPage = LarkTask[] | { items?: LarkTask[] | null; tasks?: LarkTask[]; has_more?: boolean; page_token?: string };

export class LarkTaskAdapter {
  constructor(private readonly runner: Pick<LarkRunner, "runData">) {}

  getMyTasks(complete?: boolean): Promise<LarkTask[]> {
    return this.list(["task", "+get-my-tasks"], { "--complete": complete, "--page-all": true });
  }

  getRelatedTasks(): Promise<LarkTask[]> {
    return this.list(["task", "+get-related-tasks"], { "--include-complete": true, "--page-all": true });
  }

  listTasklistTasks(options: { tasklistGuid: string; completed?: boolean }): Promise<LarkTask[]> {
    return this.list(["task", "tasklists", "tasks"], {
      "--tasklist-guid": options.tasklistGuid,
      "--completed": options.completed || undefined,
      "--params": options.completed === false ? '{"completed":false}' : undefined,
    });
  }

  private async list(command: string[], flags: Record<string, string | boolean | undefined>): Promise<LarkTask[]> {
    const results: LarkTask[] = [];
    const tokens = new Set<string>();
    let token: string | undefined;
    do {
      const page = await this.runner.runData<TaskPage>(larkArgs(command, { ...flags, "--page-token": token }));
      if (Array.isArray(page)) return [...results, ...page];
      results.push(...(page?.items ?? page?.tasks ?? []));
      token = page?.has_more ? page.page_token : undefined;
      if (page?.has_more && (!token || tokens.has(token))) throw new Error("Invalid Lark task list cursor");
      if (token) tokens.add(token);
    } while (token);
    return results;
  }

  async getTask(taskGuid: string): Promise<LarkTask> {
    const data = await this.runner.runData<LarkTask | { task: LarkTask }>(
      larkArgs(["task", "tasks", "get"], { "--task-guid": taskGuid }),
    );
    return (data as { task?: LarkTask })?.task ?? data as LarkTask;
  }

  createTask(options: {
    summary: string;
    description?: string;
    due?: string;
    assignees?: string[];
    followers?: string[];
    tasklistId?: string;
    idempotencyKey?: string;
  }, run?: LarkRunOptions): Promise<Record<string, unknown>> {
    const { assignees = [], followers = [] } = options;
    const multiple = assignees.length > 1 || followers.length > 1;
    const member = (id: string, role: string) => ({ id, role, type: id.startsWith("cli_") ? "app" : "user" });
    const members = multiple
      ? [...assignees.map((id) => member(id, "assignee")), ...followers.map((id) => member(id, "follower"))]
      : undefined;
    return this.runner.runData(larkArgs(["task", "+create"], {
      "--summary": options.summary,
      "--description": options.description,
      "--due": options.due,
      "--assignee": multiple ? undefined : assignees[0],
      "--follower": multiple ? undefined : followers[0],
      "--data": members && JSON.stringify({ members }),
      "--tasklist-id": options.tasklistId,
      "--idempotency-key": options.idempotencyKey,
    }), run);
  }

  updateTask(options: {
    taskId: string;
    summary?: string;
    description?: string;
    due?: string;
    data?: string | Record<string, unknown>;
  }, run?: LarkRunOptions): Promise<Record<string, unknown>> {
    return this.runner.runData(larkArgs(["task", "+update"], {
      "--task-id": options.taskId,
      "--summary": options.summary,
      "--description": options.description,
      "--due": options.due,
      "--data": typeof options.data === "string" ? options.data : JSON.stringify(options.data),
    }), run);
  }

  commentTask(options: { taskId: string; content: string }, run?: LarkRunOptions): Promise<Record<string, unknown>> {
    return this.runner.runData(larkArgs(["task", "+comment"], {
      "--task-id": options.taskId,
      "--content": options.content,
    }), run);
  }
}
