import { beforeEach, expect, test, vi } from "vitest";
import type { Thread } from "../src/model/thread";

interface Handlers {
  readonly onText?: (delta: string) => void;
}

const seen = vi.hoisted(() => ({
  opened: [] as string[],
  prompts: [] as { agent: string; prompt: string }[],
  queue: [] as string[],
  refuseCreate: "",
}));

const served = vi.hoisted(() => ({
  add: (_title: string): Promise<string> => Promise.resolve(""),
}));

vi.mock("@foundry.sh/marbles", () => ({
  agent: (definition: unknown) => definition,
  artifact: (definition: unknown) => definition,
  skills: {
    define: () => ({ description: "", name: "skill" }),
    load: () => ({ kind: "skills", ops: [{ kind: "load" }] }),
  },
  tasks: {
    cancel: (id: string) => {
      seen.queue.splice(seen.queue.indexOf(id), 1);
      return Promise.resolve();
    },
    complete: () => {
      seen.queue.shift();
      return Promise.resolve();
    },
    create: ({ title }: { title: string }) => {
      if (title === seen.refuseCreate) {
        return Promise.reject(new Error("the list is locked"));
      }
      const id = `task-${title}`;
      seen.queue.push(id);
      return Promise.resolve({ id });
    },
    ready: () =>
      Promise.resolve({ items: seen.queue.slice(0, 1).map((id) => ({ id })) }),
    start: () => Promise.resolve(),
  },
}));

vi.mock("@foundry.sh/marbles/providers/claude-code", () => ({
  claudeCode: {
    catalog: () => [],
    create: () => ({}),
    id: "claude-code",
    label: "Claude Code",
    settings: {},
  },
}));

vi.mock("@foundry.sh/marbles/lib", () => {
  const usage = { inputTokens: 100, outputTokens: 10 };
  const generate =
    (agent: string) =>
    (prompt: string, handlers: Handlers = {}) => {
      seen.prompts.push({ agent, prompt });
      if (agent === "harness-planner") {
        const tasks = [`${prompt} one`, `${prompt} two`];
        return Promise.resolve({ output: { tasks }, usage });
      }
      if (prompt.includes("break")) {
        return Promise.reject(new Error("the model gave up"));
      }
      handlers.onText?.("Hel");
      handlers.onText?.("lo");
      return Promise.resolve({ text: "Hello", usage });
    };
  class Engine {
    agents = {
      session: ({ name }: { name: string }) => {
        seen.opened.push(name);
        return Promise.resolve({ generate: generate(name) });
      },
    };
    artifacts = { write: () => Promise.resolve({ id: "version-12345" }) };
    dispose = () => Promise.resolve();
  }
  const Empty = class {};
  class ProviderConfiguration {
    load = () => undefined;
    read = () => Promise.resolve();
  }
  return {
    Artifacts: Empty,
    Engine,
    McpClient: Empty,
    MemoryArtifactStore: Empty,
    MemorySessionStore: Empty,
    Models: Empty,
    ProviderConfiguration,
  };
});

vi.mock("../src/backlog", () => ({
  backlog: { description: "", name: "backlog", tools: [] },
  serveBacklog: (add: (title: string) => Promise<string>) => {
    served.add = add;
    return { stop: () => Promise.resolve(), url: "http://local" };
  },
}));

async function mission() {
  const { equip } = await import("../src/harness");
  const run = equip({ effort: "medium", model: "sonnet" });
  const shown: Thread[] = [];
  return {
    ask: (goal: string) => run(goal, (thread) => shown.push(thread)),
    shown,
  };
}

beforeEach(() => {
  vi.resetModules();
  seen.opened.length = 0;
  seen.prompts.length = 0;
  seen.queue.length = 0;
  seen.refuseCreate = "";
});

test("two goals share one planner and one worker conversation", async () => {
  const { ask, shown } = await mission();

  await ask("draft");
  await ask("polish");

  expect(seen.opened).toEqual(["harness-planner", "harness-worker"]);
  const last = shown.at(-1);
  expect(last?.phase).toBe("idle");
  expect(last?.encounters.map((encounter) => encounter.outcome)).toEqual([
    "finished",
    "finished",
  ]);
  expect(
    last?.encounters.flatMap((encounter) =>
      encounter.todos.map((todo) => todo.status)
    )
  ).toEqual(["success", "success", "success", "success"]);
});

test("the worker is told the goal along with its task", async () => {
  const { ask } = await mission();

  await ask("draft in French");

  const worked = seen.prompts
    .filter(({ agent }) => agent === "harness-worker")
    .map(({ prompt }) => prompt);
  expect(worked).toEqual([
    "Goal: draft in French\n\nYour task: draft in French one",
    "Goal: draft in French\n\nYour task: draft in French two",
  ]);
});

test("streamed text arrives delta by delta and settles on the reply", async () => {
  const { ask, shown } = await mission();

  await ask("draft");

  const texts = shown.map((thread) => thread.encounters[0]?.steps[0]?.text);
  expect(texts).toContain("Hel");
  expect(texts).toContain("Hello");
  expect(shown.at(-1)?.encounters[0]?.steps[0]).toMatchObject({
    streaming: false,
    text: "Hello",
    usage: { input: 100, output: 10 },
  });
});

test("every publish is a new thread and a finished step keeps its identity", async () => {
  const { ask, shown } = await mission();

  await ask("draft");
  await ask("polish");

  expect(new Set(shown).size).toBe(shown.length);
  const first = shown.find(
    (thread) => thread.encounters[0]?.steps[0]?.streaming === false
  )?.encounters[0]?.steps[0];
  expect(first).toBeDefined();
  expect(shown.at(-1)?.encounters[0]?.steps[0]).toBe(first);
  expect(shown.at(-1)?.encounters[0]).toBe(
    shown.find((thread) => thread.encounters.length === 2)?.encounters[0]
  );
});

test("a failing goal closes its open work and the next goal still runs", async () => {
  const { ask, shown } = await mission();

  await ask("break");
  const failed = shown.at(-1);
  expect(failed?.phase).toBe("idle");
  expect(failed?.encounters[0]).toMatchObject({
    error: "the model gave up",
    outcome: "failed",
  });
  expect(failed?.encounters[0]?.endedAt).not.toBeNull();
  expect(failed?.encounters[0]?.todos.map((todo) => todo.status)).toEqual([
    "error",
    "error",
  ]);
  expect(failed?.encounters[0]?.steps[0]?.streaming).toBe(false);

  await ask("draft");
  expect(shown.at(-1)?.encounters[1]?.outcome).toBe("finished");
});

test("a plan that fails midway cancels the to-dos it already made", async () => {
  const { ask, shown } = await mission();
  seen.refuseCreate = "draft two";

  await ask("draft");

  expect(shown.at(-1)?.encounters[0]).toMatchObject({
    error: "the list is locked",
    outcome: "failed",
  });
  expect(shown.at(-1)?.encounters[0]?.todos).toMatchObject([
    { status: "error", title: "draft one" },
  ]);
  expect(seen.queue).toEqual([]);
});

test("the worker can add a to-do however long the thread's list already is", async () => {
  const { ask, shown } = await mission();
  for (const goal of ["one", "two", "three", "four"]) {
    await ask(goal);
  }

  expect(await served.add("follow up")).toBe(
    'Added "follow up" to the end of the list.'
  );
  expect(shown.at(-1)?.encounters.at(-1)?.todos.at(-1)).toMatchObject({
    added: true,
    title: "follow up",
  });
});
