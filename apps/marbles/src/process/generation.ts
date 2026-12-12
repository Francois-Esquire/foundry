import { connect as connectSocket, type Socket } from "node:net";
import { thisProcess } from "@foundry/lib/node/process-identity";
import { TaskError } from "@foundry/tasks";
import { WorkspaceRegistry } from "~/database/workspaces";
import { layout } from "~/layout";
import type { Engine } from "~/lib/engine";
import type { WorkspaceSummary } from "~/model/connection";
import { RunNotFoundError } from "~/model/errors";
import { Channel, socketTransport } from "~/process/channel";
import {
  type CommandHandlers,
  type CommandMethod,
  DaemonCommandError,
  dispatchCommand,
  isCommandMethod,
} from "~/process/contract";
import {
  type SetupDraftParams,
  workspaceIdSchema,
} from "~/process/contract-schemas";
import type {
  GenerationCommandContext,
  LoadResult,
  WorkspaceLoadResult,
} from "~/process/protocol";
import {
  DAEMON_METHODS,
  GENERATION_METHODS,
  GENERATION_NOTIFICATIONS,
  generationCommandEnvelopeSchema,
  hostParamsSchema,
  MAX_LINE_BYTES,
  retireParamsSchema,
  startParamsSchema,
} from "~/process/protocol";
import { resourceCommands } from "~/process/routes/resources";
import { workspaceReadCommands } from "~/process/routes/workspaces";
import { envFilesLoaded } from "~/process/runtime";
import { insideState } from "~/state/workspace";
import type { GenerationHost, WorkspaceHost } from "~/workspace/host";
import type { StagedWorkspaces, WorkspaceLoad } from "~/workspace/hosted";
import { HostedWorkspaces } from "~/workspace/hosted";
import { liveActivities, liveRuns } from "~/workspace/live-work";
import {
  registerSetupStep,
  SETUP_STEP,
  type SetupInput,
} from "~/workspace/setup-step";

interface GenerationArgs {
  readonly artifacts: string;
  readonly socket: string;
  readonly spawned: string;
  readonly state: string;
  readonly token: string;
}

type GenerationCommandMethod = Exclude<
  CommandMethod,
  "workspaces.attach" | "workspaces.detach" | "workspaces.reload"
>;

const DAEMON_ONLY_COMMANDS: ReadonlySet<CommandMethod> = new Set([
  "workspaces.attach",
  "workspaces.detach",
  "workspaces.reload",
]);

function isGenerationCommand(
  method: string
): method is GenerationCommandMethod {
  return isCommandMethod(method) && !DAEMON_ONLY_COMMANDS.has(method);
}

function parseArgs(argv: readonly string[]): GenerationArgs {
  const values = new Map<string, string>();
  const words = argv.values();
  for (const word of words) {
    if (word.startsWith("--")) {
      const { value } = words.next();
      if (value !== undefined) {
        values.set(word.slice(2), value);
      }
    }
  }
  const required = (name: string): string => {
    const value = values.get(name);
    if (value === undefined) {
      throw new Error(`a generation needs --${name}`);
    }
    return value;
  };
  const { artifacts, spawned, state } = layout();
  return {
    artifacts,
    socket: required("socket"),
    spawned,
    state,
    token: required("token"),
  };
}

function dial(path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connectSocket(path);
    socket.once("connect", () => {
      socket.off("error", reject);
      resolve(socket);
    });
    socket.once("error", reject);
  });
}

function loadResult(load: WorkspaceLoad): WorkspaceLoadResult {
  return load.loaded
    ? { id: load.id, root: load.root }
    : { error: load.error.message, root: load.root };
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function commandError(
  code: ConstructorParameters<typeof DaemonCommandError>[0],
  message: string,
  cause: unknown
): DaemonCommandError {
  return new DaemonCommandError(code, message, { cause });
}

async function mapTaskError<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof TaskError) {
      throw commandError(error.code, error.message, error);
    }
    throw error;
  }
}

async function mapRunNotFound<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof RunNotFoundError) {
      throw commandError("not_found", error.message, error);
    }
    throw error;
  }
}

const CANCEL_STOP_GRACE_MS = 5000;
const ORPHAN_RECOVERY_MS = 2000;

interface Ticking {
  readonly cancel: AbortController;
  readonly done: Promise<void>;
  readonly stop: AbortController;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  let hosted: HostedWorkspaces | undefined;
  let opening: Promise<HostedWorkspaces> | undefined;
  let staged: StagedWorkspaces | undefined;
  const ticking = new Map<string, Ticking>();
  const loops = new Set<Ticking>();
  let retiring: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  let orphaning = false;
  const finished = Promise.withResolvers<void>();

  const workspaces = (): HostedWorkspaces => {
    if (hosted === undefined) {
      throw new Error("this generation has not loaded its workspaces yet");
    }
    return hosted;
  };

  const notify = (method: string, payload?: unknown): void => {
    if (channel.open) {
      channel.notify(method, payload);
    }
  };

  const recoverLoop = async (
    host: WorkspaceHost,
    signal: AbortSignal
  ): Promise<void> => {
    while (!signal.aborted) {
      await waitAbortable(ORPHAN_RECOVERY_MS, signal);
      if (signal.aborted || retiring !== undefined || stopping !== undefined) {
        return;
      }
      try {
        await host.engine.recoverRuns();
      } catch (error) {
        notify(GENERATION_NOTIFICATIONS.line, {
          line: `[recovery] ${error instanceof Error ? error.message : String(error)}`,
          root: host.root,
        });
      }
    }
  };

  const tick = (host: WorkspaceHost): void => {
    const stop = new AbortController();
    const cancel = new AbortController();
    const done = (async () => {
      host.setStatus(
        (await host.engine.schedules()).length === 0
          ? "Ready · no triggers configured"
          : "Watching triggers"
      );
      await Promise.all([
        host.run(stop.signal, cancel.signal),
        recoverLoop(host, stop.signal),
      ]);
    })().catch((error: unknown) =>
      notify(GENERATION_NOTIFICATIONS.line, {
        line: `[schedule] ${String(error)}`,
        root: host.root,
      })
    );
    const loop = { cancel, done, stop };
    ticking.set(host.id, loop);
    loops.add(loop);
    done.finally(() => loops.delete(loop)).catch(() => undefined);
  };

  const untick = async (id: string, cancel: boolean): Promise<void> => {
    const loop = ticking.get(id);
    if (loop === undefined) {
      return;
    }
    ticking.delete(id);
    loop.stop.abort();
    if (cancel) {
      loop.cancel.abort();
    }
    await loop.done;
  };

  const postSetup = (host: WorkspaceHost, draft: SetupDraftParams): void => {
    const input: SetupInput = {
      configPath: host.configPath,
      draft,
      root: host.root,
    };
    host.engine
      .run(SETUP_STEP, input)
      .catch((error: unknown) => host.setStatus(`[feed] ${String(error)}`));
  };

  const open = (): Promise<HostedWorkspaces> => {
    if (hosted !== undefined) {
      return Promise.resolve(hosted);
    }
    opening ??= HostedWorkspaces.open({
      artifacts: args.artifacts,
      askable: true,
      prepare(engine: Engine) {
        registerSetupStep(engine);
      },
      print(root, line) {
        notify(GENERATION_NOTIFICATIONS.line, { line, root });
      },
      read(root, file) {
        notify(GENERATION_NOTIFICATIONS.read, {
          file,
          readAt: Date.now(),
          root,
        });
      },
      spawned: args.spawned,
      state: args.state,
    }).then(
      (opened) => {
        hosted = opened;
        return opened;
      },
      (error: unknown) => {
        opening = undefined;
        throw error;
      }
    );
    return opening;
  };

  const hostOf = (
    all: HostedWorkspaces,
    id: string
  ): GenerationHost | undefined => all.list().find((each) => each.id === id);

  const requireHost = async (
    all: HostedWorkspaces,
    registry: WorkspaceRegistry,
    id: string
  ): Promise<GenerationHost> => {
    const host = hostOf(all, id);
    if (host !== undefined) {
      return host;
    }
    const recorded = await registry.read(id);
    if (recorded === undefined) {
      throw new DaemonCommandError(
        "not_found",
        `no workspace "${id}" is known`
      );
    }
    throw new DaemonCommandError(
      "not_hosted",
      `no workspace "${id}" is hosted`,
      {
        hint: `Run \`marbles start\` in ${recorded.root}.`,
      }
    );
  };

  const hostedMapOf = (
    all: HostedWorkspaces,
    context?: GenerationCommandContext
  ): Map<string, WorkspaceSummary> => {
    if (context?.hosted !== undefined) {
      return new Map(
        context.hosted.map((summary) => [summary.id, summary] as const)
      );
    }
    return new Map(
      all.list().map((host) => [
        host.id,
        {
          config: host.config,
          id: host.id,
          pid: process.pid,
          root: host.root,
          state: "ready" as const,
        },
      ])
    );
  };

  const dispatchGenerationCommand = async (
    method: GenerationCommandMethod,
    raw: unknown
  ): Promise<unknown> => {
    const { context, params } = generationCommandEnvelopeSchema.parse(
      raw ?? {}
    );
    const all = await open();
    const acceptWorkspace = (workspaceId: string) =>
      insideState(args.state, workspaceId);
    const registry = new WorkspaceRegistry({
      acceptWorkspace,
      database: all.database,
    });
    const hostedMap = hostedMapOf(all, context);
    const hostFor = (id: string) => requireHost(all, registry, id);
    const handlers: Pick<CommandHandlers, GenerationCommandMethod> = {
      ...resourceCommands({
        acceptWorkspace,
        database: all.database,
        getHost: (id) => hostOf(all, id),
        hosted: hostedMap,
        registry,
      }),
      ...workspaceReadCommands({
        hosted: hostedMap,
        registry,
        stateRoot: args.state,
      }),
      async "activities.stop"({ activityId, sessionId, workspace }) {
        await (await hostFor(workspace)).actions.runs.stopActivity(
          sessionId,
          activityId
        );
        return null;
      },
      async "dashboard.snapshot"({ workspace }) {
        return await (await hostFor(workspace)).snapshot(
          context?.live ?? [],
          context?.activities ?? []
        );
      },
      async "feed.answer"({ answer, entryId, workspace }) {
        await (await hostFor(workspace)).actions.answer(entryId, answer);
        return null;
      },
      async "provider.usage"({ force, workspace }) {
        return await (await hostFor(workspace)).providerUsage({
          force: force === true,
        });
      },
      async "runs.abort"({ runId, workspace }) {
        await (await hostFor(workspace)).actions.runs.cancel(runId);
        return null;
      },
      async "runs.cancel"({ runId, workspace }) {
        return await mapRunNotFound(
          (await hostFor(workspace)).cancelRun(runId)
        );
      },
      async "runs.dispatchAgent"({ workspace, ...options }) {
        return await (await hostFor(workspace)).dispatchAgent(options);
      },
      async "runs.dispatchWorkflow"({ input, key, name, workspace }) {
        return await (await hostFor(workspace)).dispatchWorkflow(
          name,
          input,
          key === undefined ? {} : { key }
        );
      },
      async "runs.launch"({ input, name, workspace }) {
        const runId = await (await hostFor(workspace)).actions.launch(
          name,
          input
        );
        return { runId };
      },
      async "runs.pause"({ runId, stepId, workspace }) {
        await (await hostFor(workspace)).actions.runs.pause(runId, stepId);
        return null;
      },
      async "runs.resume"({ prompt, runId, stepId, workspace }) {
        await (await hostFor(workspace)).actions.runs.resume(
          runId,
          stepId,
          prompt
        );
        return null;
      },
      async "runs.roll"({ input, name, workspace }) {
        return await (await hostFor(workspace)).roll(name, input);
      },
      async "runs.send"({ runId, stepId, target, text, workspace }) {
        await (await hostFor(workspace)).actions.runs.send(runId, stepId, {
          target,
          text,
        });
        return null;
      },
      async "runs.steer"({ prompt, runId, stepId, workspace }) {
        await (await hostFor(workspace)).actions.runs.steer(
          runId,
          stepId,
          prompt
        );
        return null;
      },
      async "tasks.create"({ tasks, workspace }) {
        const created = await mapTaskError(
          (await hostFor(workspace)).tasks({ kind: "create", tasks })
        );
        return { tasks: [...created] };
      },
      async "tasks.remove"({ expectedRevision, id, workspace }) {
        return await mapTaskError(
          (await hostFor(workspace)).tasks({
            ...(expectedRevision === undefined ? {} : { expectedRevision }),
            id,
            kind: "remove",
          })
        );
      },
      async "tasks.update"({ updates, workspace }) {
        const updated = await mapTaskError(
          (await hostFor(workspace)).tasks({ kind: "update", updates })
        );
        return { tasks: [...updated] };
      },
      async "triggers.delete"({ triggerId, workspace }) {
        await (await hostFor(workspace)).actions.runs.deleteTrigger(triggerId);
        return null;
      },
      async "triggers.setEnabled"({ enabled, triggerId, workspace }) {
        await (await hostFor(workspace)).actions.runs.setTriggerEnabled(
          triggerId,
          enabled
        );
        return null;
      },
      async "workspaces.describe"({ id }) {
        return await (await hostFor(id)).describe();
      },
    };
    return await dispatchCommand(method, params, handlers);
  };

  const load = async (): Promise<LoadResult> => {
    if (staged !== undefined) {
      throw new Error("this generation has loaded its workspaces already");
    }
    staged = await (await open()).stageRegistered();
    const { pid, started } = thisProcess();
    return { identity: { pid, started }, loads: staged.loads.map(loadResult) };
  };

  const start = async (raw: unknown) => {
    const { setups = {} } = startParamsSchema.parse(raw ?? {});
    if (staged === undefined) {
      throw new Error("this generation has nothing loaded to start");
    }
    const loads = await staged.start();
    if (stopping !== undefined || retiring !== undefined) {
      throw new Error("this generation stopped while it started");
    }
    for (const host of workspaces().list()) {
      tick(host);
      const draft = setups[host.id];
      if (draft !== undefined) {
        postSetup(host, draft);
      }
    }
    return { loads: loads.map(loadResult) };
  };

  const addWorkspace = async (raw: unknown) => {
    const { config, root, setup } = hostParamsSchema.parse(raw);
    const away = () => stopping !== undefined || retiring !== undefined;
    if (away()) {
      throw new Error("this generation is retiring or stopping");
    }
    const all = await open();
    const added = await all.register({ config, root });
    if (away()) {
      throw new Error("this generation began to retire or stop as it loaded");
    }
    if (!ticking.has(added.id)) {
      tick(added);
    }
    if (setup !== undefined) {
      postSetup(added, setup);
    }
    return { config: added.config, id: added.id, root: added.root };
  };

  const unhosting = new Map<string, Promise<void>>();

  const unhost = (raw: unknown): Promise<void> => {
    const { id } = workspaceIdSchema.parse(raw);
    const under = unhosting.get(id);
    if (under !== undefined) {
      return under;
    }
    const draining = (async () => {
      await untick(id, false);
      const all = workspaces();
      const found = all.list().find((each) => each.id === id);
      await found?.engine.stop();
      await all.unregister(id);
    })();
    unhosting.set(id, draining);
    const forget = () => {
      unhosting.delete(id);
    };
    draining.then(forget, forget);
    return draining;
  };

  const leave = async (cancel: boolean): Promise<void> => {
    await Promise.all([...ticking.keys()].map((id) => untick(id, cancel)));
    await Promise.allSettled(
      (hosted?.list() ?? []).map((each) => each.engine.stop())
    );
    await Promise.allSettled(unhosting.values());
    await staged?.abandon().catch(() => undefined);
    await hosted?.close();
  };

  const retire = async (raw: unknown): Promise<void> => {
    const { successor } = retireParamsSchema.parse(raw);
    if (retiring !== undefined || stopping !== undefined) {
      throw new Error("this generation is already retiring or stopping");
    }
    const hosts = (hosted?.list() ?? []).filter(
      (each) => !unhosting.has(each.id)
    );
    for (const each of hosts) {
      const loop = ticking.get(each.id);
      loop?.stop.abort();
    }
    const handing = hosts.map((each) => each.engine.retire(successor));
    retiring = (async () => {
      const retired = await Promise.allSettled(handing);
      await Promise.all(
        retired.map((each) =>
          each.status === "fulfilled" ? each.value.ended : undefined
        )
      );
      await leave(false);
    })();
    retiring.then(finished.resolve, finished.reject);
    await Promise.all(handing);
  };

  const recoverNow = async (): Promise<void> => {
    if (
      retiring !== undefined ||
      stopping !== undefined ||
      hosted === undefined
    ) {
      return;
    }
    for (const host of hosted.list()) {
      if (unhosting.has(host.id)) {
        continue;
      }
      try {
        await host.engine.recoverRuns();
      } catch (error) {
        notify(GENERATION_NOTIFICATIONS.line, {
          line: `[recovery] ${error instanceof Error ? error.message : String(error)}`,
          root: host.root,
        });
      }
    }
  };

  const liveWork = async (raw: unknown): Promise<unknown> => {
    const { id } = workspaceIdSchema.parse(raw);
    const { engine } = workspaces().get(id);
    const runs = liveRuns(await engine.runs(), engine.scopes);
    const envelopeBytes = Buffer.byteLength(
      JSON.stringify({
        id: Number.MAX_SAFE_INTEGER,
        result: { activities: [], runs },
      })
    );
    const activityBudget = Math.max(0, MAX_LINE_BYTES - envelopeBytes - 4096);
    return {
      activities: liveActivities(
        engine.activities.list(),
        runs,
        activityBudget
      ),
      runs,
    };
  };

  const stop = (): Promise<void> => {
    if (orphaning) {
      for (const loop of loops) {
        loop.cancel.abort();
      }
      for (const each of hosted?.list() ?? []) {
        each.engine
          .stop({ cancel: true, graceMs: CANCEL_STOP_GRACE_MS })
          .catch(() => undefined);
      }
    }
    stopping ??= retiring ?? leave(true);
    stopping.then(finished.resolve, finished.reject);
    return stopping;
  };

  const orphaned = async (): Promise<void> => {
    for (const loop of loops) {
      loop.stop.abort();
    }
    await Promise.allSettled(
      (hosted?.list() ?? []).map((each) => each.engine.stop())
    );
    await leave(false);
  };

  const orphan = (): Promise<void> => {
    orphaning ||= retiring === undefined && stopping === undefined;
    stopping ??= retiring ?? orphaned();
    stopping.then(finished.resolve, finished.reject);
    return stopping;
  };

  const socket = await dial(args.socket);
  const channel: Channel = new Channel(socketTransport(socket), {
    request(method, raw) {
      switch (method) {
        case GENERATION_METHODS.stop:
          return stop();
        case GENERATION_METHODS.load:
          return load();
        case GENERATION_METHODS.start:
          return start(raw);
        case GENERATION_METHODS.host:
          return addWorkspace(raw);
        case GENERATION_METHODS.unhost:
          return unhost(raw);
        case GENERATION_METHODS.retire:
          return retire(raw);
        case GENERATION_METHODS.recover:
          return recoverNow();
        case GENERATION_METHODS.liveWork:
          return liveWork(raw);
        default:
          break;
      }
      if (isGenerationCommand(method)) {
        return dispatchGenerationCommand(method, raw);
      }
      return Promise.reject(
        new DaemonCommandError(
          "unknown_command",
          `no generation method "${method}"`
        )
      );
    },
  });
  await channel.request(DAEMON_METHODS.register, { token: args.token });
  channel.closed.then(() => orphan()).catch(() => undefined);
  process.once("SIGTERM", () => {
    stop().catch(() => undefined);
  });
  process.once("SIGINT", () => {
    stop().catch(() => undefined);
  });
  try {
    await finished.promise;
  } finally {
    await new Promise((resolve) => setImmediate(resolve));
    socket.end();
  }
}

try {
  const refusal = envFilesLoaded();
  if (refusal !== undefined) {
    throw new Error(refusal);
  }
  await main();
} catch (error) {
  process.stderr.write(
    `${error instanceof Error ? error.message : String(error)}\n`
  );
  process.exit(1);
}
process.exit(0);
