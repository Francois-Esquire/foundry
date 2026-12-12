import { existsSync } from "node:fs";
import { connect as connectSocket, type Socket } from "node:net";
import { join } from "node:path";
import {
  isGone,
  type ProcessState,
  processState,
} from "@foundry/lib/node/process-identity";
import { asBusy } from "~/database/busy";
import { readObserverStatus } from "~/database/changes";
import { readDatabase } from "~/database/open";
import type { RunResource, Shown, StoredResource } from "~/database/resources";
import { ResourceView } from "~/database/resources";
import { marblesRecoveries, marblesWorkspaces } from "~/database/tables";
import { type ScheduleSnapshot, storedSchedules } from "~/database/triggers";
import { NODE_OWNER_LIVENESS } from "~/host/liveness";
import { SOCKET_FILE, stateDatabase } from "~/layout";
import type { FailedDelivery, ObserverSummary } from "~/lib/events/store";
import type { RecoveryReport } from "~/lib/recovery";
import { recoveryReportSchema } from "~/lib/recovery/report";
import { TERMINAL_RUN_STATUSES } from "~/lib/runs/store";
import { runSteps } from "~/lib/runs/trace";
import type { MonitorFailure } from "~/lib/schedule/store";
import { Channel, socketTransport } from "~/process/channel";
import { MAX_LIST_LIMIT } from "~/process/contract-schemas";
import type { ProcessStatus } from "~/process/instance";
import { readProcess, readProcessGenerations } from "~/process/instance";
import {
  DAEMON_METHODS,
  type StewardGeneration,
  stewardStatusSchema,
} from "~/process/protocol";
import { isRecord } from "~/state/json";
import { insideState } from "~/state/workspace";

type GenerationState = "loading" | "current" | "retiring";

export interface StatusReport {
  readonly generations: readonly GenerationStatus[];
  readonly process: ProcessStatus | null;
  readonly root: string;
  readonly workspaces: readonly WorkspaceStatus[];
}

interface GenerationStatus {
  readonly alive: boolean;
  readonly number: number;
  readonly pid: number;
  readonly state: GenerationState | "cannot tell";
}

export interface WorkspaceStatus {
  readonly alive: boolean;
  readonly artifacts: number;
  readonly config: string | null;
  readonly failedDeliveries: readonly FailedDelivery[];
  readonly host: "generation" | null;
  readonly hosted: boolean;
  readonly id: string;
  readonly lastSeen: string | null;
  readonly observers: readonly ObserverSummary[];
  readonly pid: number | null;
  readonly recovery: RecoveryReport | null;
  readonly root: string;
  readonly runs: RunsStatus;
  readonly schedules: readonly ScheduleStatus[];
  readonly sessions: number;
}

interface ScheduleStatus {
  readonly failure?: MonitorFailure;
  readonly key: string;
  readonly kind: "monitor" | null;
  readonly lastFinish: string | null;
  readonly lastStatus: string | null;
  readonly name: string;
  readonly nextDue: string | null;
  readonly running: number | null;
}

interface RunsStatus {
  readonly recent: readonly RunSummary[];
  readonly total: number;
}

interface RunSummary {
  readonly createdAt: number;
  readonly id: string;
  readonly orphaned: boolean;
  readonly status: string;
  readonly step: string;
  readonly steps: readonly { readonly name: string; readonly status: string }[];
}

interface Shows {
  readonly artifacts: number;
  readonly delivery: Awaited<ReturnType<typeof readObserverStatus>>;
  readonly recovery: RecoveryReport | null;
  readonly runs: readonly Shown<RunResource>[];
  readonly schedules: readonly ScheduleSnapshot[];
  readonly sessions: number;
}

interface LiveStewardInfo {
  readonly generations: readonly StewardGeneration[];
  readonly readyWorkspaces?: ReadonlyMap<string, number>;
}

const NOTHING_SHOWN: Shows = {
  artifacts: 0,
  delivery: { failedDeliveries: [], observers: [] },
  recovery: null,
  runs: [],
  schedules: [],
  sessions: 0,
};

const RECENT = 5;
const STATUS_TIMEOUT_MS = 2000;

function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("status query timed out")), ms);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

function dialSocket(path: string, timeoutMs: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connectSocket(path);
    const cleanup = (): void => {
      clearTimeout(timer);
      socket.off("connect", onConnect);
      socket.off("error", onError);
    };
    const onConnect = (): void => {
      cleanup();
      resolve(socket);
    };
    const onError = (error: Error): void => {
      cleanup();
      socket.destroy();
      reject(error);
    };
    const timer = setTimeout(() => {
      cleanup();
      socket.destroy();
      reject(new Error("status socket connect timed out"));
    }, timeoutMs);
    socket.once("connect", onConnect);
    socket.once("error", onError);
  });
}

function parseReadyWorkspaces(raw: unknown): Map<string, number> | undefined {
  if (!(isRecord(raw) && Array.isArray(raw.items))) {
    return undefined;
  }
  const ready = new Map<string, number>();
  for (const entry of raw.items) {
    if (
      isRecord(entry) &&
      typeof entry.id === "string" &&
      entry.state === "ready" &&
      typeof entry.pid === "number"
    ) {
      ready.set(entry.id, entry.pid);
    }
  }
  return ready;
}

async function fetchReadyWorkspaces(
  channel: Channel
): Promise<Map<string, number> | undefined> {
  const ready = new Map<string, number>();
  let cursor: number | undefined;
  for (;;) {
    const listed = await within(
      channel.request("workspaces.list", {
        ...(cursor === undefined ? {} : { cursor }),
        hostedOnly: true,
        limit: MAX_LIST_LIMIT,
      }),
      STATUS_TIMEOUT_MS
    );
    const page = parseReadyWorkspaces(listed);
    if (page === undefined) {
      return undefined;
    }
    for (const [id, pid] of page) {
      ready.set(id, pid);
    }
    const nextCursor =
      isRecord(listed) && typeof listed.nextCursor === "number"
        ? listed.nextCursor
        : undefined;
    if (
      nextCursor === undefined ||
      (cursor !== undefined && nextCursor <= cursor)
    ) {
      return ready;
    }
    cursor = nextCursor;
  }
}

async function queryLiveSteward(
  stateRoot: string,
  proc: ProcessStatus | undefined
): Promise<LiveStewardInfo | undefined> {
  const socketPath = proc?.socket ?? join(stateRoot, SOCKET_FILE);
  if (!existsSync(socketPath)) {
    return undefined;
  }
  let rawSocket: Socket | undefined;
  let channel: Channel | undefined;
  try {
    rawSocket = await dialSocket(socketPath, STATUS_TIMEOUT_MS);
    channel = new Channel(socketTransport(rawSocket));
    rawSocket = undefined;
    const status = stewardStatusSchema.parse(
      await within(channel.request(DAEMON_METHODS.status), STATUS_TIMEOUT_MS)
    );
    const hasCurrent = status.generations.some(
      (generation) => generation.role === "current"
    );
    let readyWorkspaces: Map<string, number> | undefined;
    if (hasCurrent) {
      try {
        readyWorkspaces = await fetchReadyWorkspaces(channel);
      } catch {
        readyWorkspaces = undefined;
      }
    }
    return {
      generations: status.generations,
      ...(readyWorkspaces === undefined ? {} : { readyWorkspaces }),
    };
  } catch {
    return undefined;
  } finally {
    channel?.close();
    rawSocket?.destroy();
  }
}

export async function readStatus(stateRoot: string): Promise<StatusReport> {
  const proc = readProcess(stateRoot);
  const [durable, liveSteward] = await Promise.all([
    asBusy(() =>
      readDatabase(stateDatabase(stateRoot), async (database) => {
        const rootView = new ResourceView({ database });
        const listed = (await rootView.all("workspace")).filter(({ ref }) =>
          insideState(stateRoot, ref.id)
        );
        const hostedRows = await database
          .select({
            hosted: marblesWorkspaces.hosted,
            id: marblesWorkspaces.id,
          })
          .from(marblesWorkspaces);
        const hostedById = new Map(
          hostedRows.map((row) => [row.id, row.hosted])
        );
        const recoveryRows = await database.select().from(marblesRecoveries);
        const recoveryById = new Map<string, RecoveryReport>();
        for (const row of recoveryRows) {
          const parsed = recoveryReportSchema.safeParse({
            at: row.at,
            steps: row.steps,
          });
          if (parsed.success) {
            recoveryById.set(row.scope, parsed.data);
          }
        }
        const shows = new Map<string, Shows>();
        for (const { ref } of listed) {
          const view = new ResourceView({
            database,
            scope: { workspace: ref.id },
          });
          shows.set(ref.id, {
            artifacts: await view.count("artifact"),
            delivery: await readObserverStatus(database, ref.id),
            recovery: recoveryById.get(ref.id) ?? null,
            runs: await view.runs(),
            schedules: await storedSchedules(
              database,
              ref.id,
              NODE_OWNER_LIVENESS
            ),
            sessions: await view.count("session"),
          });
        }
        return { hostedById, listed, shows };
      })
    ),
    queryLiveSteward(stateRoot, proc),
  ]);
  const records = durable?.listed ?? [];
  const rawGenerations =
    liveSteward?.generations ?? readProcessGenerations(stateRoot);
  const daemonAlive = liveSteward !== undefined || proc?.alive === true;
  const generations = rawGenerations
    .map((entry) => generationStatus(entry, daemonAlive))
    .filter((entry) => entry.alive || entry.state === "cannot tell");
  const currentGen = generations.find(
    (generation) => generation.state === "current" && generation.alive
  );
  const readyWorkspaces =
    currentGen === undefined ? undefined : liveSteward?.readyWorkspaces;
  return {
    generations,
    process: proc ?? null,
    root: stateRoot,
    workspaces: records.map((record) =>
      readWorkspaceStatus(
        readyWorkspaces,
        record,
        durable?.hostedById.get(record.ref.id) ?? false,
        durable?.shows.get(record.ref.id) ?? NOTHING_SHOWN
      )
    ),
  };
}

function parseGenerationNumber(id: string): number {
  const parsed = Number(id);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function generationStateFor(
  role: StewardGeneration["role"],
  daemonAlive: boolean
): GenerationState {
  if (role === "candidate") {
    return "loading";
  }
  if (!daemonAlive && role === "current") {
    return "retiring";
  }
  return role;
}

function generationStatus(
  record: StewardGeneration,
  daemonAlive: boolean
): GenerationStatus {
  const seen = processOf(record);
  return {
    alive: seen === "running",
    number: parseGenerationNumber(record.id),
    pid: record.pid,
    state:
      seen === "unknown"
        ? "cannot tell"
        : generationStateFor(record.role, daemonAlive),
  };
}

function processOf(record: StewardGeneration): ProcessState {
  if (record.pid <= 0) {
    return "gone";
  }
  if (record.started === null) {
    return "unknown";
  }
  return processState({ pid: record.pid, started: record.started });
}

function readyPidFor(
  readyWorkspaces: ReadonlyMap<string, number> | undefined,
  id: string,
  hosted: boolean
): number | undefined {
  if (readyWorkspaces === undefined || !hosted) {
    return undefined;
  }
  return readyWorkspaces.get(id);
}

function readWorkspaceStatus(
  readyWorkspaces: ReadonlyMap<string, number> | undefined,
  { value: record }: StoredResource<"workspace">,
  hosted: boolean,
  shows: Shows
): WorkspaceStatus {
  const readyPid = readyPidFor(readyWorkspaces, record.id, hosted);
  const alive = readyPid !== undefined;
  return {
    alive,
    artifacts: shows.artifacts,
    config: record.config,
    failedDeliveries: shows.delivery.failedDeliveries,
    host: alive ? "generation" : null,
    hosted,
    id: record.id,
    lastSeen: record.lastSeen,
    observers: shows.delivery.observers,
    pid: alive ? readyPid : null,
    recovery: shows.recovery,
    root: record.root,
    runs: runsStatus(shows.runs),
    schedules: shows.schedules.map(scheduleStatus),
    sessions: shows.sessions,
  };
}

function scheduleStatus(stored: ScheduleSnapshot): ScheduleStatus {
  return {
    ...(stored.failure === undefined ? {} : { failure: stored.failure }),
    key: stored.key,
    kind: stored.kind === "monitor" ? "monitor" : null,
    lastFinish: stored.lastSettledAt ?? null,
    lastStatus: stored.lastStatus ?? null,
    name: stored.label,
    nextDue: stored.nextDue ?? null,
    running: stored.running,
  };
}

function runsStatus(shown: readonly Shown<RunResource>[]): RunsStatus {
  const runs = shown.map(
    ({ value: { owner, record } }): RunSummary => ({
      createdAt: record.timestamps.createdAt,
      id: record.id,
      orphaned:
        !TERMINAL_RUN_STATUSES.has(record.status) &&
        (owner === null || isGone(owner)),
      status: record.status,
      step: record.step,
      steps: runSteps(record).map(({ name, status }) => ({ name, status })),
    })
  );
  return { recent: runs.slice(0, RECENT), total: runs.length };
}
