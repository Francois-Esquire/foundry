import {
  agent,
  artifact,
  skills as marblesSkills,
  tasks,
} from "@foundry.sh/marbles";
import {
  Artifacts,
  Engine,
  McpClient,
  MemoryArtifactStore,
  MemorySessionStore,
  Models,
  ProviderConfiguration,
  type ProviderPlugin,
} from "@foundry.sh/marbles/lib";
import { claudeCode } from "@foundry.sh/marbles/providers/claude-code";
import { Output } from "ai";
import { file, Glob } from "bun";
import { initLogger } from "evlog";
import { z } from "zod";
import { backlog, serveBacklog } from "@/backlog";
import type { Context, Loadout } from "@/model/context";
import type { Equip, Step, Thread, Todo } from "@/model/thread";
import {
  abandoned,
  amendLastStep,
  amendLatest,
  amendTodo,
  emptyThread,
  isOpen,
  latestEncounter,
  startEncounter,
  todosOf,
} from "@/model/thread";

const LIMIT = 8;
const MODELS = ["sonnet", "opus", "haiku"] as const;
const PROVIDER = "claude-code";
const WINDOW = 200_000;
const SLUG = /[^a-z0-9]+/g;
const root = process.cwd();

initLogger({ enabled: false });

const loadedSkills = await Promise.all(
  [
    ...new Glob(".claude/skills/*/SKILL.md").scanSync({
      cwd: root,
      dot: true,
    }),
  ]
    .sort()
    .map(async (path) =>
      marblesSkills.define({
        manifest: await file(`${root}/${path}`).text(),
      })
    )
);

const skills = loadedSkills.map(({ description, name }) => ({
  description,
  name,
}));

export const context: Context = {
  limit: WINDOW,
  models: MODELS,
  provider: PROVIDER,
  servers: [backlog],
  skills,
};

let thread: Thread = emptyThread;
let show: (thread: Thread) => void = () => undefined;

function publish(next: Thread) {
  thread = next;
  show(thread);
}

async function add(title: string): Promise<string> {
  const encounter = latestEncounter(thread);
  if (!encounter || encounter.todos.length >= LIMIT) {
    return "The list is full. Finish the work inside this task.";
  }
  const previous = todosOf(thread).at(-1);
  const task = await tasks.create({
    dependsOn: previous ? [previous.id] : [],
    title,
  });
  publish(
    amendLatest(thread, (latest) => ({
      ...latest,
      todos: [
        ...latest.todos,
        { added: true, id: task.id, status: "pending", title },
      ],
    }))
  );
  return `Added "${title}" to the end of the list.`;
}

const served = serveBacklog(add);

const planner = agent({
  name: "harness-planner",
  prompt:
    "Break the goal into two to four small tasks, in the order to do them. Give each a short imperative title of at most eight words. Do not start the work.",
  settings: {
    output: Output.object({
      schema: z.object({ tasks: z.array(z.string()).min(1).max(4) }),
    }),
  },
});

const worker = agent({
  mcp: [
    {
      description: backlog.description,
      id: backlog.name,
      name: backlog.name,
      transport: {
        kind: "remote",
        protocol: "http",
        url: served.url,
      },
    },
  ],
  name: "harness-worker",
  prompt: `Do the one task you are given and reply with the finished work in Markdown. The goal comes with it so the work meets what was asked; do not do the goal's other tasks. Do not edit files. Load and follow these skills before you reply: ${skills.map((skill) => skill.name).join(", ") || "none"}. When the task shows necessary work the to-do list does not cover, add it with add_todo, at most once, and do not mention the list otherwise.`,
  skills: marblesSkills.load(),
});

const notes = artifact({ name: "Agent harness notes", type: "text/markdown" });
const artifacts = new Artifacts({ store: new MemoryArtifactStore() });

function environment(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined
    )
  );
}

const { list: _claudeList, ...claudeCodeBase } = claudeCode;

function engineWith({ effort, model }: Loadout): {
  readonly engine: Engine;
  readonly ready: () => Promise<void>;
} {
  const models = new Models();
  const plugin: ProviderPlugin<unknown> = {
    ...claudeCodeBase,
    catalog: () => [{ id: model, kind: "text", modelId: model }],
  };
  const providers = new ProviderConfiguration({
    declared: [
      {
        enabled: true,
        id: PROVIDER,
        plugin: PROVIDER,
        settings: { effort },
      },
    ],
    environment: environment(),
    models,
    plugins: [plugin],
  });
  const ready = opened(async () => {
    await providers.read();
    providers.load();
  });
  const engine = new Engine({
    artifacts,
    askable: false,
    containers: () => Promise.reject(new Error("no sandbox runtime here")),
    createMcpClient: (server) =>
      new McpClient(server, { allowPrivateHosts: true }),
    models,
    providers,
    root,
    sessions: new MemorySessionStore(),
    skills: (set) => Promise.resolve(set ? loadedSkills : []),
    workspaceId: "foundry-agent-harness",
  });
  return { engine, ready };
}

function opened<Session>(open: () => Promise<Session>): () => Promise<Session> {
  let session: Promise<Session> | undefined;
  return () => {
    session ??= open().catch((error: unknown) => {
      session = undefined;
      throw error;
    });
    return session;
  };
}

const WORKER_ALLOWED_TOOLS = new Set<string>([
  "list_skills",
  "load_skill",
  "Read",
  "Glob",
  "Grep",
  ...backlog.tools.map((tool) => `${backlog.name}__${tool.name}`),
]);

function missionWith(loadout: Loadout) {
  const { engine, ready } = engineWith(loadout);
  return {
    engine,
    loadout,
    planning: opened(async () => {
      await ready();
      return await engine.agents.session(planner);
    }),
    working: opened(async () => {
      await ready();
      return await engine.agents.session(worker, {
        authority: {
          approvalHook: ({ capability, toolName }) => {
            const allowedMcp =
              capability.kind === "mcp.tool" &&
              capability.serverId === backlog.name &&
              backlog.tools.some((tool) => tool.name === capability.tool);
            const allowedTool =
              capability.kind !== "mcp.tool" &&
              WORKER_ALLOWED_TOOLS.has(toolName);
            return allowedMcp || allowedTool
              ? { decision: "allow", lifetime: "session" }
              : {
                  decision: "deny",
                  reason: `Tool "${toolName}" is not permitted for the example worker.`,
                };
          },
        },
        profile: {
          allowedTools: [...WORKER_ALLOWED_TOOLS],
          disallowedTools: [],
          maxSteps: 20,
          mode: "attended",
          runtimeMode: "approval-required",
          unresolved: "deny",
        },
      });
    }),
  };
}

type Mission = ReturnType<typeof missionWith>;

function detail(input: unknown): string {
  const values = Object.values(
    typeof input === "object" && input !== null ? input : {}
  );
  const first = values.find((value) => typeof value === "string") ?? "";
  return (String(first).split("\n")[0] ?? "").replaceAll(`${root}/`, "");
}

function failure(output: unknown): string {
  const text = typeof output === "string" ? output : JSON.stringify(output);
  return (text ?? "").trim().split("\n")[0] ?? "";
}

function amendStep(change: (step: Step) => Step) {
  publish(amendLatest(thread, (encounter) => amendLastStep(encounter, change)));
}

function mark(todo: Todo, status: Todo["status"]): Thread {
  return amendTodo(thread, todo.id, (each) => ({ ...each, status }));
}

async function step(
  todo: Todo,
  goal: string,
  { working }: Mission
): Promise<string> {
  publish(
    amendLatest(mark(todo, "running"), (encounter) => ({
      ...encounter,
      steps: [
        ...encounter.steps,
        {
          streaming: true,
          text: "",
          title: todo.title,
          tools: [],
          usage: null,
        },
      ],
    }))
  );
  await tasks.start(todo.id);
  const session = await working();
  const reply = await session.generate(
    `Goal: ${goal}\n\nYour task: ${todo.title}`,
    {
      onText: (delta) => {
        amendStep((worked) => ({ ...worked, text: worked.text + delta }));
      },
      onToolCall: ({ input, name, toolCallId }) => {
        amendStep((worked) => ({
          ...worked,
          tools: [
            ...worked.tools,
            {
              detail: detail(input),
              id: toolCallId,
              name,
              startedAt: Date.now(),
              status: "running",
            },
          ],
        }));
      },
      onToolResult: ({ isError, output, reason, status, toolCallId }) => {
        const failed =
          isError === true || status === "failed" || status === "denied";
        amendStep((worked) => ({
          ...worked,
          tools: worked.tools.map((tool) =>
            tool.id === toolCallId
              ? {
                  ...tool,
                  error: failed ? failure(reason ?? output) : undefined,
                  status: failed ? "error" : "success",
                }
              : tool
          ),
        }));
      },
    }
  );
  await tasks.complete(todo.id);
  thread = mark(todo, "success");
  amendStep((worked) => ({
    ...worked,
    streaming: false,
    text: reply.text,
    usage: {
      input: reply.usage.inputTokens,
      output: reply.usage.outputTokens,
    },
  }));
  return reply.text;
}

async function work(goal: string, mission: Mission): Promise<void> {
  const kept: { path: string; text: string; title: string }[] = [];
  for (;;) {
    const [next] = (await tasks.ready({ limit: 1 })).items;
    const todo = todosOf(thread).find((each) => each.id === next?.id);
    if (!todo) {
      break;
    }
    const slug = todo.title.toLowerCase().replace(SLUG, "-").slice(0, 40);
    kept.push({
      path: `${kept.length + 1}-${slug}.md`,
      text: `# ${todo.title}\n\n${await step(todo, goal, mission)}\n`,
      title: todo.title,
    });
  }
  if (kept.length === 0) {
    return;
  }
  const version = await mission.engine.artifacts.write(
    notes,
    Object.fromEntries(kept.map((note) => [note.path, note.text]))
  );
  thread = {
    ...thread,
    notes: {
      files: kept.map(({ path, title }) => ({ path, title })),
      version: version.id.slice(0, 8),
      versions: (thread.notes?.versions ?? 0) + 1,
    },
  };
}

async function plan(goal: string, { planning }: Mission): Promise<void> {
  const session = await planning();
  const reply = await session.generate(goal);
  thread = amendLatest(thread, (encounter) => ({
    ...encounter,
    plan: {
      input: reply.usage.inputTokens,
      output: reply.usage.outputTokens,
    },
  }));
  for (const title of reply.output.tasks) {
    const previous = todosOf(thread).at(-1);
    const task = await tasks.create({
      dependsOn: previous ? [previous.id] : [],
      title,
    });
    thread = amendLatest(thread, (encounter) => ({
      ...encounter,
      todos: [
        ...encounter.todos,
        { added: false, id: task.id, status: "pending", title },
      ],
    }));
  }
}

async function abandon(error: unknown): Promise<void> {
  const open = todosOf(thread).filter(isOpen);
  thread = amendLatest(abandoned(thread), (encounter) => ({
    ...encounter,
    error: error instanceof Error ? error.message : String(error),
    outcome: "failed",
  }));
  await Promise.allSettled(open.map((todo) => tasks.cancel(todo.id)));
}

let underway: Mission | undefined;

export const equip: Equip = (loadout) => {
  const equipped = missionWith(loadout);
  underway = equipped;
  return async (goal, shown) => {
    show = shown;
    publish({
      ...thread,
      encounters: [
        ...thread.encounters,
        startEncounter({
          goal,
          id: `encounter-${thread.encounters.length + 1}`,
          loadout,
          startedAt: Date.now(),
        }),
      ],
      phase: "planning",
    });
    try {
      await plan(goal, equipped);
      publish({ ...thread, phase: "working" });
      await work(goal, equipped);
      thread = amendLatest(thread, (encounter) => ({
        ...encounter,
        outcome: "finished",
      }));
    } catch (error) {
      await abandon(error);
    } finally {
      publish(
        amendLatest({ ...thread, phase: "idle" }, (encounter) => ({
          ...encounter,
          endedAt: Date.now(),
        }))
      );
    }
  };
};

export async function close(): Promise<void> {
  await served.stop();
  await underway?.engine.dispose();
}
