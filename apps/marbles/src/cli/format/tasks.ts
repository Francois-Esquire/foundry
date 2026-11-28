import type { Page } from "@foundry/core/pagination";
import { toIsoString } from "@foundry/lib/time";
import type { Task, TaskNode, TaskRelations } from "@foundry/tasks";
import type {
  TaskCommand,
  TaskCommandKind,
  TaskCommandResult,
} from "~/model/tasks";

const INDENT = "  ";

function taskLine(task: Task, depth = 0): string {
  const tags = task.tags.length === 0 ? "" : `  [${task.tags.join(", ")}]`;
  return `${INDENT.repeat(depth)}${task.id}  ${task.status}  ${task.title}${tags}`;
}

function treeLines(nodes: readonly TaskNode[], depth: number): string[] {
  return nodes.flatMap((node) => [
    taskLine(node, depth),
    ...treeLines(node.subtasks ?? [], depth + 1),
  ]);
}

function pageLines(page: Page<TaskNode, number>): string[] {
  if (page.items.length === 0) {
    return [
      page.total === undefined
        ? "no tasks"
        : `no tasks (${page.total} matching)`,
    ];
  }
  const summary =
    page.total === undefined
      ? `${page.items.length} shown`
      : `${page.items.length} shown of ${page.total}`;
  return [...treeLines(page.items, 0), summary];
}

function detailLines(task: TaskNode): string[] {
  const lines = [
    taskLine(task),
    `parent: ${task.parentId ?? "none"}`,
    `created: ${toIsoString(task.createdAt)}`,
    `updated: ${toIsoString(task.updatedAt)}`,
  ];
  if (task.settledAt !== null) {
    lines.push(`settled: ${toIsoString(task.settledAt)}`);
  }
  if (task.description !== null) {
    lines.push(`description: ${task.description}`);
  }
  if (Object.keys(task.metadata).length > 0) {
    lines.push(`metadata: ${JSON.stringify(task.metadata)}`);
  }
  if (task.subtasks !== undefined) {
    lines.push(
      task.subtasks.length === 0 ? "subtasks: none" : "subtasks:",
      ...treeLines(task.subtasks, 1)
    );
  }
  return lines;
}

function relationLines({ dependents, dependsOn }: TaskRelations): string[] {
  return [
    dependsOn.length === 0 ? "depends on: nothing" : "depends on:",
    ...dependsOn.map((task) => taskLine(task, 1)),
    dependents.length === 0 ? "dependents: none" : "dependents:",
    ...dependents.map((task) => taskLine(task, 1)),
  ];
}

function taskListLines(tasks: readonly Task[]): string[] {
  return tasks.map((task) => taskLine(task));
}

const TEXT: {
  readonly [K in TaskCommandKind]: (result: TaskCommandResult<K>) => string[];
} = {
  create: taskListLines,
  dependencies: relationLines,
  get: detailLines,
  inspect: (result) => [...detailLines(result), ...relationLines(result)],
  list: pageLines,
  ready: pageLines,
  remove: ({ id }) => [id],
  update: taskListLines,
};

export function taskCommandText<K extends TaskCommandKind>(
  command: TaskCommand<K>,
  result: TaskCommandResult<K>
): string {
  const text: (result: TaskCommandResult<K>) => string[] = TEXT[command.kind];
  return text(result).join("\n");
}
