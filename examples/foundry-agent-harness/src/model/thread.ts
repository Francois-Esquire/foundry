import type { Loadout } from "@/model/context";

export type Status = "pending" | "running" | "success" | "error";

export interface Todo {
  readonly added: boolean;
  readonly id: string;
  readonly status: Status;
  readonly title: string;
}

export interface ToolUse {
  readonly detail: string;
  readonly error?: string;
  readonly id: string;
  readonly name: string;
  readonly startedAt: number;
  readonly status: Status;
}

export interface Tokens {
  readonly input: number;
  readonly output: number;
}

export interface Step {
  readonly streaming: boolean;
  readonly text: string;
  readonly title: string;
  readonly tools: readonly ToolUse[];
  readonly usage: Tokens | null;
}

export type Outcome = "running" | "finished" | "failed";

export interface Encounter {
  readonly endedAt: number | null;
  readonly error?: string;
  readonly goal: string;
  readonly id: string;
  readonly loadout: Loadout;
  readonly outcome: Outcome;
  readonly plan: Tokens;
  readonly startedAt: number;
  readonly steps: readonly Step[];
  readonly todos: readonly Todo[];
}

export interface Notes {
  readonly files: readonly { readonly path: string; readonly title: string }[];
  readonly version: string;
  readonly versions: number;
}

export interface Thread {
  readonly encounters: readonly Encounter[];
  readonly id: string;
  readonly notes?: Notes;
  readonly phase: "idle" | "planning" | "working";
}

export type Run = (
  goal: string,
  show: (thread: Thread) => void
) => Promise<void>;

export type Equip = (loadout: Loadout) => Run;

const NO_TOKENS: Tokens = { input: 0, output: 0 };

const SERVER_TOOL = /^mcp__(.+?)__(.+)$/;

export function toolLabel(name: string): string {
  return name.replace(SERVER_TOOL, "$1 · $2");
}

export const emptyThread: Thread = {
  encounters: [],
  id: "thread-1",
  phase: "idle",
};

export function startEncounter({
  goal,
  id,
  startedAt,
  loadout,
}: {
  readonly goal: string;
  readonly id: string;
  readonly startedAt: number;
  readonly loadout: Loadout;
}): Encounter {
  return {
    endedAt: null,
    goal,
    id,
    loadout,
    outcome: "running",
    plan: NO_TOKENS,
    startedAt,
    steps: [],
    todos: [],
  };
}

function changed<Item>(
  items: readonly Item[],
  change: (item: Item) => Item
): readonly Item[] {
  const next = items.map(change);
  return next.some((item, at) => item !== items[at]) ? next : items;
}

export function amendLatest(
  thread: Thread,
  change: (encounter: Encounter) => Encounter
): Thread {
  const last = thread.encounters.length - 1;
  return {
    ...thread,
    encounters: changed(thread.encounters, (encounter) =>
      encounter === thread.encounters[last] ? change(encounter) : encounter
    ),
  };
}

export function amendLastStep(
  encounter: Encounter,
  change: (step: Step) => Step
): Encounter {
  const last = encounter.steps.length - 1;
  return {
    ...encounter,
    steps: changed(encounter.steps, (step) =>
      step === encounter.steps[last] ? change(step) : step
    ),
  };
}

export function amendTodo(
  thread: Thread,
  id: string,
  change: (todo: Todo) => Todo
): Thread {
  return {
    ...thread,
    encounters: changed(thread.encounters, (encounter) => {
      const todos = changed(encounter.todos, (todo) =>
        todo.id === id ? change(todo) : todo
      );
      return todos === encounter.todos ? encounter : { ...encounter, todos };
    }),
  };
}

function settled(step: Step): Step {
  const live =
    step.streaming || step.tools.some((tool) => tool.status === "running");
  return live
    ? {
        ...step,
        streaming: false,
        tools: step.tools.map((tool) =>
          tool.status === "running" ? { ...tool, status: "error" } : tool
        ),
      }
    : step;
}

export function abandoned(thread: Thread): Thread {
  return {
    ...thread,
    encounters: changed(thread.encounters, (encounter) => {
      const steps = changed(encounter.steps, settled);
      const todos = changed(
        encounter.todos,
        (todo): Todo => (isOpen(todo) ? { ...todo, status: "error" } : todo)
      );
      return steps === encounter.steps && todos === encounter.todos
        ? encounter
        : { ...encounter, steps, todos };
    }),
  };
}

export function isOpen(todo: Todo): boolean {
  return todo.status === "pending" || todo.status === "running";
}

export function latestEncounter(thread: Thread): Encounter | undefined {
  return thread.encounters.at(-1);
}

export function isEnded(encounter: Encounter | undefined): boolean {
  return encounter !== undefined && encounter.outcome !== "running";
}

export function titleOf(thread: Thread): string {
  return thread.encounters[0]?.goal ?? "New thread";
}

export function todosOf(thread: Thread): readonly Todo[] {
  return thread.encounters.flatMap((encounter) => encounter.todos);
}

export function stepsOf(thread: Thread): readonly Step[] {
  return thread.encounters.flatMap((encounter) => encounter.steps);
}

function added(a: Tokens, b: Tokens): Tokens {
  return { input: a.input + b.input, output: a.output + b.output };
}

export function tokensOf(encounter: Encounter): Tokens {
  return encounter.steps.reduce(
    (sum, step) => added(sum, step.usage ?? NO_TOKENS),
    encounter.plan
  );
}

export function threadTokens(thread: Thread): Tokens {
  return thread.encounters.map(tokensOf).reduce(added, NO_TOKENS);
}

export function isBusy(thread: Thread): boolean {
  return thread.phase !== "idle";
}

export function finishedTodos(todos: readonly Todo[]): number {
  return todos.filter((todo) => todo.status === "success").length;
}

export function isAnimating(thread: Thread): boolean {
  return (
    isBusy(thread) ||
    todosOf(thread).some((todo) => todo.status === "running") ||
    stepsOf(thread).some((step) =>
      step.tools.some((tool) => tool.status === "running")
    )
  );
}

export interface Tally {
  readonly count: number;
  readonly failed: number;
  readonly name: string;
  readonly running: boolean;
}

export function toolTallies(steps: readonly Step[]): Tally[] {
  const tallies = new Map<string, Tally>();
  for (const step of steps) {
    for (const tool of step.tools) {
      const kept = tallies.get(tool.name);
      tallies.set(tool.name, {
        count: (kept?.count ?? 0) + 1,
        failed: (kept?.failed ?? 0) + (tool.status === "error" ? 1 : 0),
        name: tool.name,
        running: (kept?.running ?? false) || tool.status === "running",
      });
    }
  }
  return [...tallies.values()].sort((a, b) => b.count - a.count);
}

export function hasFailed(thread: Thread): boolean {
  return latestEncounter(thread)?.outcome === "failed";
}

export function compactCount(count: number): string {
  return count < 1000
    ? String(count)
    : `${(count / 1000).toFixed(1).replace(".0", "")}k`;
}
