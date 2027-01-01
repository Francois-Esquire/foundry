import {
  isGone,
  sameProcess,
  thisProcess,
} from "@foundry/lib/node/process-identity";
import { z } from "zod";
import { readExecution } from "~/database/executions";
import { RunRecordSchema } from "~/lib/runs/records";
import type { LiveWork } from "~/lib/runs/step-work";
import {
  type ActivityRecord,
  activityRecordSchema,
} from "~/lib/sandbox/activities";
import type { LiveRun } from "~/model/dashboard";
import {
  type CommandHandlers,
  type CommandMethod,
  commandStartsWork,
  DaemonCommandError,
  dispatchCommand,
  isCommandMethod,
} from "~/process/contract";
import { workspaceIdSchema } from "~/process/contract-schemas";
import {
  type GenerationRuntime,
  isPeerGone,
} from "~/process/generation/runtime";
import type { WorkspaceCoordinator } from "~/process/generation/workspace-coordinator";
import {
  MAX_LINE_BYTES,
  PEER_METHODS,
  peerRequestParamsSchema,
  type StewardPeer,
} from "~/process/protocol";
import { hostCommands } from "~/process/routes/host";
import { resourceCommands } from "~/process/routes/resources";
import {
  workspaceLifecycleCommands,
  workspaceReadCommands,
} from "~/process/routes/workspaces";
import { errorMessage } from "~/process/transport";
import { liveActivities, liveRuns } from "~/workspace/live-work";

const LIVE_WORK_WAIT_MS = 2000;
const RUN_METHODS = new Set<CommandMethod>([
  "runs.abort",
  "runs.cancel",
  "runs.pause",
  "runs.resume",
  "runs.send",
  "runs.steer",
]);
const HELD_METHODS = new Set<CommandMethod>(["activities.stop", "feed.answer"]);

const liveWorkSchema: z.ZodType<LiveWork> = z.discriminatedUnion("kind", [
  z.object({
    agent: z.string().optional(),
    id: z.string(),
    input: z.literal("steer"),
    kind: z.literal("agent"),
    model: z.string().optional(),
    provider: z.string().optional(),
    sessionId: z.string(),
    stepId: z.string(),
  }),
  z.object({
    command: z.string(),
    id: z.string(),
    input: z.enum(["stdin", "none"]),
    kind: z.literal("command"),
    pid: z.number().int().optional(),
    stepId: z.string(),
  }),
]);

const liveWorkSnapshotSchema = z.object({
  activities: z.array(activityRecordSchema),
  runs: z.array(
    z.object({ record: RunRecordSchema, work: z.array(liveWorkSchema) })
  ),
});

function rawField(params: unknown, key: string): string | undefined {
  if (typeof params !== "object" || params === null) {
    return undefined;
  }
  const value = (params as Record<string, unknown>)[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function boundedActivities(
  activities: readonly ActivityRecord[],
  runs: readonly LiveRun[]
): readonly ActivityRecord[] {
  const bytes = Buffer.byteLength(
    JSON.stringify({
      id: Number.MAX_SAFE_INTEGER,
      result: { activities: [], runs },
    })
  );
  return liveActivities(
    activities,
    runs,
    Math.max(0, MAX_LINE_BYTES - bytes - 4096)
  );
}

export class CommandRouter {
  readonly #coordinator: WorkspaceCoordinator;
  #handlers: Promise<CommandHandlers> | undefined;
  readonly #liveUnread = new Set<string>();
  readonly #runtime: GenerationRuntime;

  constructor(options: {
    readonly coordinator: WorkspaceCoordinator;
    readonly runtime: GenerationRuntime;
  }) {
    this.#coordinator = options.coordinator;
    this.#runtime = options.runtime;
  }

  async routeClientCommand(method: string, params: unknown): Promise<unknown> {
    if (!isCommandMethod(method)) {
      throw new DaemonCommandError(
        "unknown_command",
        `Unknown Marbles command "${method}"`
      );
    }
    const workspaceId =
      method === "workspaces.describe"
        ? rawField(params, "id")
        : rawField(params, "workspace");
    if (
      workspaceId !== undefined &&
      this.#coordinator.isDetaching(workspaceId) &&
      commandStartsWork(method)
    ) {
      throw new DaemonCommandError(
        "not_ready",
        `workspace ${workspaceId} is detaching; it starts no new work`
      );
    }
    if (
      RUN_METHODS.has(method) ||
      (method === "runs.get" && this.#runtime.peers.length > 0)
    ) {
      if (commandStartsWork(method) && !this.#runtime.acceptingWork) {
        throw new DaemonCommandError(
          "not_ready",
          "the Marbles process is stopping; retry once it has exited"
        );
      }
      return await this.#routeRunCommand(method, params, workspaceId);
    }
    if (this.#runtime.peers.length > 0 && HELD_METHODS.has(method)) {
      return await this.#routeHeldCommand(method, params);
    }
    return await this.#dispatchLocal(method, params);
  }

  async handlePeerRequest(raw: unknown): Promise<unknown> {
    const { method, params } = peerRequestParamsSchema.parse(raw);
    if (method === PEER_METHODS.liveWork) {
      const host = this.#coordinator.liveHost(
        workspaceIdSchema.parse(params).id
      );
      if (host === undefined) {
        return { activities: [], runs: [] };
      }
      const runs = liveRuns(await host.engine.runs(), host.engine.scopes);
      return {
        activities: boundedActivities(host.engine.activities.list(), runs),
        runs,
      };
    }
    if (method === PEER_METHODS.unhost) {
      await this.#coordinator.unhostPeer(workspaceIdSchema.parse(params).id);
      return null;
    }
    if (isCommandMethod(method)) {
      return await this.#dispatchLocal(method, params, true);
    }
    throw new DaemonCommandError(
      "unknown_command",
      `no peer method "${method}"`
    );
  }

  #getHandlers(): Promise<CommandHandlers> {
    this.#handlers ??= (async () => {
      const all = await this.#coordinator.open();
      return {
        ...resourceCommands({
          acceptWorkspace: this.#coordinator.acceptWorkspace,
          artifacts: this.#coordinator.artifactsRoot,
          database: all.database,
          getHost: (id) => this.#coordinator.liveHost(id),
          hosted: this.#coordinator.summaries,
          registry: all.registry,
        }),
        ...workspaceReadCommands({
          database: all.database,
          hosted: this.#coordinator.summaries,
          marblesDir: this.#coordinator.marblesDir,
          registry: all.registry,
          workspacesDir: this.#coordinator.workspacesDir,
        }),
        ...workspaceLifecycleCommands({
          attach: this.#coordinator.attach,
          detach: this.#coordinator.detach,
          hosted: this.#coordinator.summaries,
          registry: all.registry,
          reload: this.#coordinator.reload,
        }),
        ...hostCommands({
          hostFor: (id, allowDetaching) =>
            this.#coordinator.hostFor(id, allowDetaching),
          snapshotLiveWork: (id) => this.#gatherSnapshotLiveWork(id),
        }),
      };
    })().catch((error: unknown) => {
      this.#handlers = undefined;
      throw error;
    });
    return this.#handlers;
  }

  async #dispatchLocal(
    method: CommandMethod,
    params: unknown,
    allowStopping = false
  ): Promise<unknown> {
    return await dispatchCommand(method, params, await this.#getHandlers(), {
      acceptingWork: allowStopping ? true : this.#runtime.acceptingWork,
    });
  }

  async #findPeerOwner(
    method: CommandMethod,
    runId: string,
    workspaceId: string | undefined
  ): Promise<StewardPeer | undefined> {
    const run = await readExecution(
      (await this.#coordinator.open()).database,
      runId,
      workspaceId
    );
    if (run?.owner === undefined) {
      return undefined;
    }
    const owner = { pid: run.owner.pid, started: run.owner.started ?? null };
    if (sameProcess(thisProcess(), owner)) {
      return undefined;
    }
    const peer = this.#runtime.peers.find((p) =>
      sameProcess({ pid: p.pid, started: p.started }, owner)
    );
    if (peer !== undefined) {
      return peer;
    }
    if (method !== "runs.get" && !isGone(owner)) {
      throw new Error(
        `run ${runId} is owned by pid ${String(owner.pid)}, which is not an engine generation of this Marbles process`
      );
    }
    return undefined;
  }

  async #routeRunCommand(
    method: CommandMethod,
    params: unknown,
    workspaceId: string | undefined
  ): Promise<unknown> {
    const runId = rawField(params, method === "runs.get" ? "id" : "runId");
    const peer =
      runId === undefined
        ? undefined
        : await this.#findPeerOwner(method, runId, workspaceId);
    if (peer !== undefined) {
      try {
        return await this.#runtime.peerCall(peer.id, method, params);
      } catch (error) {
        if (!isPeerGone(error)) {
          throw error;
        }
      }
    }
    return await this.#dispatchLocal(method, params);
  }

  async #routeHeldCommand(
    method: CommandMethod,
    params: unknown
  ): Promise<unknown> {
    const errors: unknown[] = [];
    try {
      return await this.#dispatchLocal(method, params);
    } catch (error) {
      if (
        error instanceof DaemonCommandError &&
        error.code === "invalid_argument"
      ) {
        throw error;
      }
      errors.push(error);
    }
    for (const peer of [...this.#runtime.peers]) {
      try {
        return await this.#runtime.peerCall(peer.id, method, params);
      } catch (error) {
        if (!isPeerGone(error)) {
          errors.push(error);
        }
      }
    }
    throw errors[0];
  }

  async #gatherSnapshotLiveWork(workspaceId: string): Promise<{
    readonly activities: readonly ActivityRecord[];
    readonly runs: readonly LiveRun[];
  }> {
    const activePeers =
      this.#runtime.phase === "retiring" ? [] : [...this.#runtime.peers];
    if (activePeers.length === 0) {
      return { activities: [], runs: [] };
    }
    const parts = await Promise.all(
      activePeers.map(async (peer) => {
        const key = `${workspaceId}:${peer.id}`;
        try {
          const snapshot = liveWorkSnapshotSchema.parse(
            await this.#runtime.peerCall(
              peer.id,
              PEER_METHODS.liveWork,
              { id: workspaceId },
              LIVE_WORK_WAIT_MS
            )
          );
          this.#liveUnread.delete(key);
          return snapshot;
        } catch (error) {
          if (!(isPeerGone(error) || this.#liveUnread.has(key))) {
            this.#liveUnread.add(key);
            this.#runtime.forwardLine(
              workspaceId,
              `the runs of engine generation ${peer.id} are left out of the dashboard: ${errorMessage(error)}`
            );
          }
          return { activities: [] as ActivityRecord[], runs: [] as LiveRun[] };
        }
      })
    );
    this.#runtime.assertNotRetiring(
      "this generation retired while gathering live work"
    );
    const runs = parts.flatMap((part) => part.runs);
    return {
      activities: boundedActivities(
        parts.flatMap((part) => part.activities),
        runs
      ),
      runs,
    };
  }
}
