import type { TagQuery } from "@foundry/tasks";
import {
  createTaskInputSchema,
  depthOptionsSchema,
  readyQuerySchema,
  TaskError,
  taskQuerySchema,
  taskUpdateEntrySchema,
} from "@foundry/tasks";
import { z } from "zod";
import { defineCommand } from "~/cli/command";
import { UsageError } from "~/cli/errors";
import { taskCommandText } from "~/cli/format/tasks";
import type { TaskCommand, TaskCommandResult } from "~/model/tasks";
import { RemoteError } from "~/process/protocol";

const TASK_SWITCHES = new Set(["--clear-tags", "--ready", "--root"]);
const TASK_OPTIONS = new Set([
  "--depth",
  "--description",
  "--limit",
  "--parent",
  "--status",
  "--tag",
  "--title",
  "--workspace",
]);
const INTEGER = /^-?\d+$/;

const TASKS_DETAILS = `Tasks, the workspace backlog (--tag needs every tag given; on update, --tag replaces the tags):
  tasks [list] [--status <status>] [--ready] [--parent <id> | --root] [--tag <tag>]... [--limit n] [--workspace <ws>]
  tasks get <id> [--depth n] [--workspace <ws>]
  tasks create <title> [--description <text>] [--parent <id>] [--tag <tag>]... [--workspace <ws>]
  tasks update <id> [--status <open|active|completed|cancelled>] [--title <text>] [--description <text>] [--parent <id> | --root] [--tag <tag>... | --clear-tags] [--workspace <ws>]`;

class TaskLine {
  readonly action: TaskActionName;
  readonly #words: string[] = [];
  readonly #options = new Map<string, string[]>();

  constructor(action: TaskActionName, argv: readonly string[]) {
    this.action = action;
    const words = argv.values();
    for (const word of words) {
      if (!word.startsWith("--")) {
        this.#words.push(word);
        continue;
      }
      if (TASK_SWITCHES.has(word)) {
        this.#options.set(word, [""]);
        continue;
      }
      if (!TASK_OPTIONS.has(word)) {
        throw new UsageError(`tasks ${action}: unknown option ${word}`);
      }
      const { value } = words.next();
      if (value === undefined) {
        throw new UsageError(`tasks ${action}: ${word} takes a value`);
      }
      this.#options.set(word, [...(this.#options.get(word) ?? []), value]);
    }
  }

  word(what: string): string {
    const word = this.#words.shift();
    if (word === undefined) {
      throw new UsageError(`tasks ${this.action} takes ${what}`);
    }
    return word;
  }

  flag(name: string): boolean {
    return this.#options.delete(name);
  }

  values(name: string): readonly string[] {
    const values = this.#options.get(name) ?? [];
    this.#options.delete(name);
    return values;
  }

  value(name: string): string | undefined {
    return this.values(name).at(-1);
  }

  integer(name: string): number | undefined {
    const value = this.value(name);
    if (value === undefined) {
      return;
    }
    if (!INTEGER.test(value)) {
      throw new UsageError(`tasks ${this.action}: ${name} takes an integer`);
    }
    return Number(value);
  }

  tagQuery(): TagQuery | undefined {
    const all = this.values("--tag");
    return all.length === 0 ? undefined : { all };
  }

  parent(): string | null | undefined {
    const root = this.flag("--root");
    const parent = this.value("--parent");
    if (root && parent !== undefined) {
      throw new UsageError(
        `tasks ${this.action} takes --root or --parent, not both`
      );
    }
    return root ? null : parent;
  }

  done(): void {
    const [word] = this.#words;
    if (word !== undefined) {
      throw new UsageError(`tasks ${this.action}: unexpected "${word}"`);
    }
    const [option] = this.#options.keys();
    if (option !== undefined) {
      throw new UsageError(`tasks ${this.action} does not take ${option}`);
    }
  }
}

function checked<T>(schema: z.ZodType<T>, value: unknown, line: TaskLine): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new UsageError(
      `tasks ${line.action}: ${z.prettifyError(parsed.error)}`
    );
  }
  return parsed.data;
}

function updatedTags(line: TaskLine): readonly string[] | undefined {
  const clear = line.flag("--clear-tags");
  const tags = line.values("--tag");
  if (clear && tags.length > 0) {
    throw new UsageError("tasks update takes --tag or --clear-tags, not both");
  }
  if (clear) {
    return [];
  }
  return tags.length === 0 ? undefined : tags;
}

function listAction(line: TaskLine): TaskCommand {
  const ready = line.flag("--ready");
  if (ready) {
    return {
      kind: "ready",
      query: checked(
        readyQuerySchema,
        {
          limit: line.integer("--limit"),
          tags: line.tagQuery(),
        },
        line
      ),
    };
  }
  return {
    kind: "list",
    query: checked(
      taskQuerySchema,
      {
        depth: line.integer("--depth"),
        limit: line.integer("--limit"),
        parentId: line.parent(),
        status: line.value("--status"),
        tags: line.tagQuery(),
      },
      line
    ),
  };
}

function updateAction(line: TaskLine): TaskCommand {
  const id = line.word("a task id");
  const title = line.value("--title");
  const description = line.value("--description");
  const tags = updatedTags(line);
  const status = line.value("--status");
  const parentId = line.parent();
  if (
    title === undefined &&
    description === undefined &&
    tags === undefined &&
    status === undefined &&
    parentId === undefined
  ) {
    throw new UsageError(
      "tasks update takes --status, --title, --description, --parent, --root, --tag, or --clear-tags"
    );
  }
  const entry = checked(
    taskUpdateEntrySchema,
    {
      id,
      ...(title === undefined ? {} : { title }),
      ...(description === undefined ? {} : { description }),
      ...(tags === undefined ? {} : { tags }),
      ...(status === undefined ? {} : { status }),
      ...(parentId === undefined ? {} : { parentId }),
    },
    line
  );
  return {
    kind: "update",
    updates: [entry],
  };
}

const TASK_ACTIONS = {
  create: (line: TaskLine): TaskCommand => {
    const title = line.word("a title");
    const description = line.value("--description");
    const parentId = line.value("--parent");
    const tags = line.values("--tag");
    const input = checked(
      createTaskInputSchema,
      {
        title,
        ...(description === undefined ? {} : { description }),
        ...(parentId === undefined ? {} : { parentId }),
        ...(tags.length === 0 ? {} : { tags }),
      },
      line
    );
    return {
      kind: "create",
      tasks: [input],
    };
  },
  get: (line: TaskLine): TaskCommand => ({
    id: line.word("a task id"),
    kind: "inspect",
    ...checked(depthOptionsSchema, { depth: line.integer("--depth") }, line),
  }),
  list: listAction,
  update: updateAction,
} satisfies Record<string, (line: TaskLine) => TaskCommand>;

type TaskActionName = keyof typeof TASK_ACTIONS;

function isTaskAction(name: string): name is TaskActionName {
  return Object.hasOwn(TASK_ACTIONS, name);
}

export const tasksCommand = defineCommand({
  details: TASKS_DETAILS,
  flags: {
    options: TASK_OPTIONS,
    switches: TASK_SWITCHES,
  },
  group: "resources",
  name: "tasks",
  needs: "none",
  parse(positionals: readonly string[]): {
    readonly task: TaskCommand;
    readonly workspace?: string;
  } {
    const [first] = positionals;
    let action: TaskActionName;
    let rest: readonly string[];
    if (first === undefined || first.startsWith("--")) {
      action = "list";
      rest = positionals;
    } else if (isTaskAction(first)) {
      action = first;
      rest = positionals.slice(1);
    } else {
      throw new UsageError(
        `tasks takes list, get, create, or update (got "${first}")`
      );
    }
    const line = new TaskLine(action, rest);
    const workspace = line.value("--workspace");
    const task = TASK_ACTIONS[action](line);
    line.done();
    return {
      task,
      ...(workspace === undefined ? {} : { workspace }),
    };
  },
  async run(ctx, args) {
    let result: TaskCommandResult;
    try {
      result = await ctx.runTask(args.task, args.workspace);
    } catch (error) {
      if (error instanceof TaskError) {
        ctx.io.diagnose(`marbles: ${error.message} (${error.code})`);
        process.exitCode = 1;
        return;
      }
      if (error instanceof RemoteError && error.code !== undefined) {
        ctx.io.diagnose(`marbles: ${error.message} (${error.code})`);
        process.exitCode = 1;
        return;
      }
      throw error;
    }
    ctx.output(result, (value) => taskCommandText(args.task, value));
  },
  summary: "workspace tasks: list, get, create, or update",
  usage: "tasks [list | get | create | update] [--workspace <ws>]",
});
