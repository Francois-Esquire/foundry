import { realpathSync } from "node:fs";
import { connect as connectSocket, type Socket } from "node:net";
import { isAbsolute, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import {
  isGone,
  sameProcess,
  thisProcess,
} from "@foundry/lib/node/process-identity";
import { TaskError } from "@foundry/tasks";
import { z } from "zod";
import { busyError } from "~/database/busy";
import { readExecution } from "~/database/executions";
import { onResourceChange } from "~/database/resource-changes";
import { WorkspaceRegistry } from "~/database/workspaces";
import { type Layout, layout } from "~/layout";
import type { Engine } from "~/lib/engine";
import { RunRecordSchema } from "~/lib/runs/records";
import type { LiveWork } from "~/lib/runs/step-work";
import {
  type ActivityRecord,
  activityRecordSchema,
} from "~/lib/sandbox/activities";
import type { WorkspaceSummary } from "~/model/connection";
import type { LiveRun } from "~/model/dashboard";
import { RunNotFoundError } from "~/model/errors";
import { Channel, socketTransport } from "~/process/channel";
import {
  type CommandHandlers,
  type CommandMethod,
  commandStartsWork,
  DaemonCommandError,
  dispatchCommand,
  isCommandMethod,
} from "~/process/contract";
import {
  type SetupDraftParams,
  setupDraftSchema,
  workspaceIdSchema,
} from "~/process/contract-schemas";
import {
  FileDigests,
  type Fingerprint,
  fingerprintOf,
  installationDigest,
  printNow,
  type WorkspacePrint,
  watching,
  withRead,
} from "~/process/fingerprint";
import {
  CLIENT_NOTIFICATIONS,
  clientClosedParamsSchema,
  clientRequestParamsSchema,
  DAEMON_METHODS,
  GENERATION_METHODS,
  type LoadResult,
  loadParamsSchema,
  MAX_LINE_BYTES,
  PEER_GONE_CODE,
  peerRequestParamsSchema,
  peersNotificationSchema,
  RemoteError,
  retireParamsSchema,
  STEWARD_METHODS,
  STEWARD_NOTIFICATIONS,
  STEWARD_RETRY_RETIRING_CODE,
  type StartResult,
  type StewardPeer,
  startParamsSchema,
  stewardReloadResultSchema,
  subscriptionParamsSchema,
  type WireError,
  wireError,
} from "~/process/protocol";
import { canonicalWorkspacePlacement } from "~/process/resolve";
import { resourceCommands } from "~/process/routes/resources";
import {
  recordedSummary,
  requireHostedWorkspace,
  workspaceLifecycleCommands,
  workspaceReadCommands,
} from "~/process/routes/workspaces";
import { envFilesLoaded } from "~/process/runtime";
import {
  insideState,
  type Workspace,
  type WorkspaceRecord,
} from "~/state/workspace";
import type { GenerationHost, WorkspaceHost } from "~/workspace/host";
import type { StagedWorkspaces, WorkspaceLoad } from "~/workspace/hosted";
import { HostedWorkspaces } from "~/workspace/hosted";
import { liveActivities, liveRuns } from "~/workspace/live-work";
import {
  registerSetupStep,
  SETUP_STEP,
  type SetupInput,
} from "~/workspace/setup-step";
import { DEFAULT_SOURCE } from "~/workspace/source";
import { version } from "../../package.json";

interface GenerationArgs {
  readonly layout: Layout;
  readonly socket: string;
  readonly token: string;
}

interface Ticking {
  readonly cancel: AbortController;
  readonly done: Promise<void>;
  readonly stop: AbortController;
}

interface HostedEntry {
  detaching?: Promise<void>;
  readonly source: string;
  summary: WorkspaceSummary;
}

interface WorkspaceLoadEntry {
  readonly error?: string;
  readonly id?: string;
  readonly root: string;
}

const CANCEL_STOP_GRACE_MS = 5000;
const ORPHAN_RECOVERY_MS = 2000;
const SOURCE_POLL_MS = 1000;
const INSTALLATION_POLL_MS = 5000;
const SWITCH_DEBOUNCE_MS = 500;
const CHANGE_DEBOUNCE_MS = 50;
const LIVE_WORK_WAIT_MS = 2000;

const PEER_METHODS = {
  awaitDetach: "peer.awaitDetach",
  liveWork: "peer.liveWork",
  unhost: "peer.unhost",
} as const;

const RUN_METHODS = new Set<CommandMethod>([
  "runs.abort",
  "runs.cancel",
  "runs.pause",
  "runs.resume",
  "runs.send",
  "runs.steer",
]);

const HELD_METHODS = new Set<CommandMethod>(["activities.stop", "feed.answer"]);

const DETACHING_CONTROL_METHODS = new Set<CommandMethod>([
  "activities.stop",
  "feed.answer",
  "runs.abort",
  "runs.cancel",
  "runs.pause",
  "runs.send",
  "runs.steer",
]);

const GATHERING_METHODS = new Set<CommandMethod>(["dashboard.snapshot"]);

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

const liveRunsSchema: z.ZodType<LiveRun[]> = z.array(
  z.object({ record: RunRecordSchema, work: z.array(liveWorkSchema) })
);

const activityRecordsSchema: z.ZodType<ActivityRecord[]> =
  z.array(activityRecordSchema);

const liveWorkSnapshotSchema = z.object({
  activities: activityRecordsSchema,
  runs: liveRunsSchema,
});

const startPayloadSchema = z.object({
  setups: z.record(z.string(), setupDraftSchema).optional(),
});

const workspaceLoadEntrySchema = z.object({
  error: z.string().optional(),
  id: z.string().optional(),
  root: z.string(),
});

const loadRefusalDetailsSchema = z.object({
  loads: z.array(workspaceLoadEntrySchema),
  outside: z.record(z.string(), z.record(z.string(), z.string())).optional(),
});

const registerReplySchema = z.object({
  id: z.string().min(1),
});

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
  return {
    layout: layout(),
    socket: required("socket"),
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

function loadEntryOf(load: WorkspaceLoad): WorkspaceLoadEntry {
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

function codedError(code: string, text: string): Error {
  const error = new Error(text) as Error & { code: string };
  error.code = code;
  return error;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function rawField(params: unknown, key: string): string | undefined {
  if (typeof params !== "object" || params === null) {
    return undefined;
  }
  const value = (params as Record<string, unknown>)[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function formatGenerationError(error: unknown): WireError {
  const busy = busyError(error);
  if (busy !== undefined) {
    return {
      code: "not_ready",
      message: busy.message,
      name: busy.name,
    };
  }
  return wireError(error);
}

function commandError(
  code: ConstructorParameters<typeof DaemonCommandError>[0],
  text: string,
  cause: unknown
): DaemonCommandError {
  return new DaemonCommandError(code, text, { cause });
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

function isPeerGone(error: unknown): boolean {
  return error instanceof RemoteError && error.code === PEER_GONE_CODE;
}

function isEngineRetiring(error: unknown): error is Error {
  return error instanceof Error && error.name === "EngineRetiringError";
}

function withSource(
  fingerprint: Fingerprint,
  id: string,
  part: WorkspacePrint | undefined
): Fingerprint {
  const sources = new Map(fingerprint.sources);
  if (part === undefined) {
    sources.delete(id);
  } else {
    sources.set(id, part);
  }
  return fingerprintOf(fingerprint.installation, sources);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const { layout: machine } = args;
  const selfScript = fileURLToPath(import.meta.url);
  const acceptWorkspace = (workspaceId: string) =>
    insideState(machine.state, workspaceId);

  let myId = "0";
  let hosted: HostedWorkspaces | undefined;
  let registry: WorkspaceRegistry | undefined;
  let opening: Promise<HostedWorkspaces> | undefined;
  let staged: StagedWorkspaces | undefined;
  let stagedRecords = new Map<string, WorkspaceRecord>();
  const pendingPrints = new Map<string, WorkspacePrint>();

  const hostedEntries = new Map<string, HostedEntry>();
  const ticking = new Map<string, Ticking>();
  const loops = new Set<Ticking>();
  const unhosting = new Map<string, Promise<void>>();
  const liveUnread = new Set<string>();
  const subscriptions = new Map<string, Set<string>>();
  const changeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let stopResourceChanges: (() => void) | undefined;

  let peers: readonly StewardPeer[] = [];
  let acceptingWork = true;
  let retiring: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  let orphaning = false;
  const finished = Promise.withResolvers<void>();

  let inFlight = 0;
  const inFlightWaiters: (() => void)[] = [];

  const trackInFlight = async <T>(work: () => Promise<T>): Promise<T> => {
    inFlight += 1;
    try {
      return await work();
    } finally {
      inFlight -= 1;
      if (inFlight === 0 && inFlightWaiters.length > 0) {
        setImmediate(() => {
          if (inFlight === 0) {
            for (const wake of inFlightWaiters.splice(0)) {
              wake();
            }
          }
        });
      }
    }
  };

  const waitInFlight = (): Promise<void> => {
    if (inFlight === 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      inFlightWaiters.push(resolve);
    });
  };

  let workspaceTurn: Promise<unknown> = Promise.resolve();
  const inWorkspaceTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const next = workspaceTurn.then(work);
    workspaceTurn = next.catch(() => undefined);
    return next;
  };

  const digests = new FileDigests();
  const ignored = new Set(
    [machine.home, machine.state, machine.artifacts].flatMap((path) => {
      const resolved = resolvePath(path);
      try {
        return [resolved, realpathSync(resolved)];
      } catch {
        return [resolved];
      }
    })
  );
  let installation = installationDigest(selfScript, version);
  let installationAt = Date.now();
  let currentFingerprint = fingerprintOf(installation, new Map());
  let refusedFingerprint: Fingerprint | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let polling = false;
  let reloadInFlight = false;
  let watcherEpoch = 0;

  const stopWatcher = (): void => {
    watcherEpoch += 1;
    if (pollTimer !== undefined) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
  };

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

  const idForRoot = (root: string): string | undefined => {
    const resolved = resolvePath(root);
    for (const entry of hostedEntries.values()) {
      if (resolvePath(entry.summary.root) === resolved) {
        return entry.summary.id;
      }
    }
    return undefined;
  };

  const notifySteward = (to: string, method: string, params?: unknown) =>
    notify(STEWARD_NOTIFICATIONS.notify, {
      method,
      ...(params === undefined ? {} : { params }),
      to,
    });

  const notifyWorkspaceSubscribers = (
    workspaceId: string,
    method: string,
    params?: unknown
  ): void => {
    for (const [clientId, ids] of subscriptions) {
      if (ids.has(workspaceId)) {
        notifySteward(clientId, method, params);
      }
    }
  };

  const stopChanges = (): void => {
    stopResourceChanges?.();
    stopResourceChanges = undefined;
    for (const timer of changeTimers.values()) {
      clearTimeout(timer);
    }
    changeTimers.clear();
  };

  const scheduleChange = (workspaceId: string): void => {
    if (
      changeTimers.has(workspaceId) ||
      ![...subscriptions.values()].some((ids) => ids.has(workspaceId))
    ) {
      return;
    }
    const timer = setTimeout(() => {
      changeTimers.delete(workspaceId);
      notifyWorkspaceSubscribers(workspaceId, CLIENT_NOTIFICATIONS.changed, {
        workspace: workspaceId,
      });
    }, CHANGE_DEBOUNCE_MS);
    timer.unref();
    changeTimers.set(workspaceId, timer);
  };
  stopResourceChanges = onResourceChange(scheduleChange);

  const handleSubscription = (
    clientId: string,
    method: typeof DAEMON_METHODS.subscribe | typeof DAEMON_METHODS.unsubscribe,
    params: unknown
  ): void => {
    if (retiring !== undefined) {
      throw codedError(
        STEWARD_RETRY_RETIRING_CODE,
        "this generation is retiring"
      );
    }
    const { id } = subscriptionParamsSchema.parse(params);
    if (method === DAEMON_METHODS.subscribe) {
      subscriptions.set(
        clientId,
        (subscriptions.get(clientId) ?? new Set()).add(id)
      );
      return;
    }
    const ids = subscriptions.get(clientId);
    ids?.delete(id);
    if (ids?.size === 0) {
      subscriptions.delete(clientId);
    }
  };

  const forwardLine = (id: string | undefined, line: string): void => {
    notify(STEWARD_NOTIFICATIONS.log, {
      line: `[${id ?? `generation ${myId}`}] ${line}`,
    });
    if (id !== undefined) {
      notifyWorkspaceSubscribers(id, CLIENT_NOTIFICATIONS.line, { id, line });
    }
  };

  const publishWorkspace = (entry: HostedEntry): void => {
    notifySteward("*", CLIENT_NOTIFICATIONS.workspace, entry.summary);
  };

  const setWorkspaceState = (
    entry: HostedEntry,
    state: WorkspaceSummary["state"],
    changes: { readonly error?: string; readonly pid?: number } = {}
  ): void => {
    const { error: _error, pid: _pid, ...rest } = entry.summary;
    const pid = changes.pid ?? entry.summary.pid;
    const next: WorkspaceSummary = {
      ...rest,
      ...(changes.error === undefined ? {} : { error: changes.error }),
      ...(pid === undefined || state === "stopped" ? {} : { pid }),
      state,
    };
    const same =
      entry.summary.state === next.state &&
      entry.summary.error === next.error &&
      entry.summary.pid === next.pid;
    entry.summary = next;
    if (!same) {
      publishWorkspace(entry);
    }
  };

  const summaryOfRecord = (record: WorkspaceRecord): HostedEntry => ({
    source: record.config ?? join(record.root, DEFAULT_SOURCE),
    summary: {
      ...recordedSummary(record),
      pid: process.pid,
      state: "starting",
    },
  });

  const recordOutsideRead = (
    root: string,
    file: string,
    readAt: number
  ): void => {
    const id = idForRoot(root);
    if (id === undefined) {
      return;
    }
    const pending = pendingPrints.get(id);
    if (pending !== undefined) {
      const next = withRead(pending, file, readAt, digests);
      if (next !== pending) {
        pendingPrints.set(id, next);
      }
      return;
    }
    const part = currentFingerprint.sources.get(id);
    if (part === undefined) {
      return;
    }
    const next = withRead(part, file, readAt, digests);
    if (next !== part) {
      currentFingerprint = withSource(currentFingerprint, id, next);
    }
  };

  const fingerprintNow = async (
    against?: Fingerprint
  ): Promise<Fingerprint> => {
    if (Date.now() - installationAt >= INSTALLATION_POLL_MS) {
      installation = installationDigest(selfScript, version);
      installationAt = Date.now();
    }
    const workspaceRegistry = await getRegistry();
    const registered = (await workspaceRegistry.list()).filter(
      (each) => each.hosted
    );
    const sources = new Map<string, WorkspacePrint>();
    for (const record of registered) {
      const outside = against?.sources.get(record.id)?.outside.keys() ?? [];
      sources.set(record.id, printNow(record, outside, digests, ignored));
    }
    return fingerprintOf(installation, sources);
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
        forwardLine(
          host.id,
          `[recovery] ${error instanceof Error ? error.message : String(error)}`
        );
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
      forwardLine(host.id, `[schedule] ${String(error)}`)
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
      artifacts: machine.artifacts,
      askable: true,
      daemonOwned: true,
      prepare(engine: Engine) {
        registerSetupStep(engine);
      },
      print(root, line) {
        forwardLine(idForRoot(root), line);
      },
      read(root, file) {
        recordOutsideRead(root, file, Date.now());
      },
      spawned: machine.spawned,
      state: machine.state,
    }).then(
      (opened) => {
        hosted = opened;
        registry = new WorkspaceRegistry({
          acceptWorkspace,
          database: opened.database,
        });
        return opened;
      },
      (error: unknown) => {
        opening = undefined;
        throw error;
      }
    );
    return opening;
  };

  const getRegistry = async (): Promise<WorkspaceRegistry> => {
    const all = await open();
    registry ??= new WorkspaceRegistry({
      acceptWorkspace,
      database: all.database,
    });
    return registry;
  };

  const liveHostsOf = (all: HostedWorkspaces): Map<string, GenerationHost> =>
    new Map(all.list().map((host) => [host.id, host] as const));

  const hostedSummaryMap = (): Map<string, WorkspaceSummary> =>
    new Map(
      [...hostedEntries.values()].map(
        (entry) => [entry.summary.id, entry.summary] as const
      )
    );

  const peerCall = (
    genId: string,
    method: string,
    params?: unknown,
    timeoutMs?: number
  ): Promise<unknown> =>
    channel.request(STEWARD_METHODS.peerCall, {
      genId,
      method,
      ...(params === undefined ? {} : { params }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });

  const parseRefusalDetails = (
    details: unknown
  ): {
    readonly loads?: readonly WorkspaceLoadEntry[];
    readonly outside?: Readonly<
      Record<string, Readonly<Record<string, string>>>
    >;
  } => {
    const objectParsed = loadRefusalDetailsSchema.safeParse(details);
    if (objectParsed.success) {
      return {
        loads: objectParsed.data.loads,
        ...(objectParsed.data.outside === undefined
          ? {}
          : { outside: objectParsed.data.outside }),
      };
    }
    const arrayParsed = z.array(workspaceLoadEntrySchema).safeParse(details);
    if (arrayParsed.success) {
      return { loads: arrayParsed.data };
    }
    return {};
  };

  const mergeRefusedOutside = (
    watched: Fingerprint,
    outside:
      | Readonly<Record<string, Readonly<Record<string, string>>>>
      | undefined
  ): Fingerprint => {
    if (outside === undefined) {
      return watching(watched, watched);
    }
    const sources = new Map<string, WorkspacePrint>();
    for (const [id, part] of watched.sources) {
      const extra = outside[id];
      if (extra === undefined) {
        sources.set(id, part);
        continue;
      }
      const mergedOutside = new Map(part.outside);
      for (const [file, digest] of Object.entries(extra)) {
        mergedOutside.set(file, digest);
      }
      sources.set(id, { ...part, outside: mergedOutside });
    }
    return fingerprintOf(watched.installation, sources);
  };

  const applyRefusedLoad = (
    why: string,
    loads: readonly WorkspaceLoadEntry[] | undefined
  ): void => {
    const failures =
      loads === undefined
        ? undefined
        : new Map(
            loads
              .filter((entry) => entry.error !== undefined)
              .map((entry) => [
                entry.id ?? idForRoot(entry.root),
                entry.error as string,
              ])
          );
    const liveIds = new Set((hosted?.list() ?? []).map((each) => each.id));
    for (const entry of hostedEntries.values()) {
      const { id } = entry.summary;
      const own = failures === undefined ? why : failures.get(id);
      if (liveIds.has(id)) {
        if (own === undefined) {
          setWorkspaceState(entry, "ready");
        } else {
          const said = `a change did not load, so the previous load still runs: ${own}`;
          setWorkspaceState(entry, "ready", { error: said });
          forwardLine(id, said);
        }
      } else if (
        entry.summary.state === "starting" ||
        entry.summary.state === "reloading"
      ) {
        setWorkspaceState(entry, "failed", { error: own ?? why });
      }
    }
  };

  const requestStewardReload = async (options: {
    readonly fingerprint?: string;
    readonly force?: boolean;
    readonly params?: unknown;
    readonly reason: string;
    readonly watched?: Fingerprint;
  }) => {
    reloadInFlight = true;
    try {
      const raw = await channel.request(STEWARD_METHODS.reload, {
        ...(options.fingerprint === undefined
          ? {}
          : { fingerprint: options.fingerprint }),
        ...(options.force === undefined ? {} : { force: options.force }),
        ...(options.params === undefined ? {} : { params: options.params }),
        reason: options.reason,
      });
      const result = stewardReloadResultSchema.parse(raw);
      if (!(result.ok || result.superseded)) {
        const parsedDetails = parseRefusalDetails(result.details);
        if (options.watched !== undefined) {
          refusedFingerprint = mergeRefusedOutside(
            options.watched,
            parsedDetails.outside
          );
        }
        applyRefusedLoad(
          result.error ?? "the workspace did not load",
          parsedDetails.loads
        );
      }
      return result;
    } finally {
      reloadInFlight = false;
    }
  };

  const isWatcherPaused = (): boolean =>
    !acceptingWork ||
    retiring !== undefined ||
    stopping !== undefined ||
    reloadInFlight ||
    debounceTimer !== undefined;

  const matchesRefused = async (): Promise<boolean> => {
    if (refusedFingerprint === undefined) {
      return false;
    }
    return (
      (await fingerprintNow(refusedFingerprint)).digest ===
      refusedFingerprint.digest
    );
  };

  const announceChangedSources = (now: Fingerprint): void => {
    for (const [id, part] of now.sources) {
      const before = currentFingerprint.sources.get(id);
      if (
        before !== undefined &&
        fingerprintOf("", new Map([[id, before]])).digest !==
          fingerprintOf("", new Map([[id, part]])).digest
      ) {
        forwardLine(id, "source changed · reloading");
        const entry = hostedEntries.get(id);
        if (entry !== undefined && entry.detaching === undefined) {
          setWorkspaceState(entry, "reloading");
        }
      }
    }
  };

  const runDebouncedReload = async (epoch: number): Promise<void> => {
    if (
      epoch !== watcherEpoch ||
      !acceptingWork ||
      retiring !== undefined ||
      stopping !== undefined ||
      reloadInFlight
    ) {
      return;
    }
    try {
      const against =
        refusedFingerprint === undefined
          ? currentFingerprint
          : watching(currentFingerprint, refusedFingerprint);
      const watched = await fingerprintNow(against);
      if (
        epoch !== watcherEpoch ||
        !acceptingWork ||
        retiring !== undefined ||
        stopping !== undefined ||
        watched.digest === currentFingerprint.digest ||
        (await matchesRefused()) ||
        epoch !== watcherEpoch
      ) {
        return;
      }
      announceChangedSources(watched);
      await requestStewardReload({
        fingerprint: watched.digest,
        reason: "a source or the installation changed",
        watched,
      });
    } catch (error) {
      forwardLine(undefined, `reload failed: ${messageOf(error)}`);
    }
  };

  const pollOnce = async (): Promise<void> => {
    const epoch = watcherEpoch;
    if (isWatcherPaused()) {
      return;
    }
    const now = await fingerprintNow(currentFingerprint);
    if (
      epoch !== watcherEpoch ||
      now.digest === currentFingerprint.digest ||
      (await matchesRefused()) ||
      epoch !== watcherEpoch ||
      isWatcherPaused()
    ) {
      return;
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined;
      if (epoch !== watcherEpoch) {
        return;
      }
      runDebouncedReload(epoch).catch(() => undefined);
    }, SWITCH_DEBOUNCE_MS);
  };

  const startWatcher = (): void => {
    if (
      pollTimer !== undefined ||
      retiring !== undefined ||
      stopping !== undefined
    ) {
      return;
    }
    pollTimer = setInterval(() => {
      if (polling) {
        return;
      }
      polling = true;
      pollOnce()
        .catch(() => undefined)
        .finally(() => {
          polling = false;
        });
    }, SOURCE_POLL_MS);
    pollTimer.unref();
  };

  const unhostLocal = (id: string): Promise<void> => {
    const under = unhosting.get(id);
    if (under !== undefined) {
      return under;
    }
    const draining = (async () => {
      await untick(id, false);
      const all = workspaces();
      const found = all.list().find((each) => each.id === id);
      if (found === undefined) {
        return;
      }
      await found.engine.stop();
      await all.unregister(id, { unhost: false });
    })();
    unhosting.set(id, draining);
    const forget = () => {
      unhosting.delete(id);
    };
    draining.then(forget, forget);
    return draining;
  };

  const ensureHostedInRegistry = async (
    workspace: Workspace,
    config: string | null
  ): Promise<void> => {
    const workspaceRegistry = await getRegistry();
    if ((await workspaceRegistry.read(workspace.id))?.hosted !== true) {
      await workspaceRegistry.touch(workspace, config, { hosted: true });
    }
  };

  const awaitPeerDetaches = async (
    id: string,
    targets: readonly StewardPeer[],
    waitedPeers: Set<string>
  ): Promise<void> => {
    await Promise.all(
      targets.map(async (peer) => {
        try {
          await peerCall(peer.id, PEER_METHODS.awaitDetach, { id }, 0);
        } catch (error) {
          if (!isPeerGone(error)) {
            throw error;
          }
        } finally {
          waitedPeers.add(peer.id);
        }
      })
    );
  };

  const attachStep = async (
    workspace: Workspace,
    config: string | null,
    configPath: string,
    setup: SetupDraftParams | undefined,
    waitedPeers: Set<string>
  ): Promise<
    | { readonly summary: WorkspaceSummary }
    | { readonly detaching: Promise<void> }
  > => {
    if (retiring !== undefined) {
      throw codedError(
        STEWARD_RETRY_RETIRING_CODE,
        "this generation is retiring"
      );
    }
    if (!acceptingWork || stopping !== undefined) {
      throw new DaemonCommandError(
        "not_ready",
        "the Marbles process is stopping; retry once it has exited"
      );
    }
    if (!insideState(machine.state, workspace.id)) {
      throw new Error(
        `the state of workspace ${workspace.id} at ${workspace.dir} links out of the state root; it is not hosted`
      );
    }
    const existing = hostedEntries.get(workspace.id);
    if (existing?.detaching !== undefined) {
      return { detaching: existing.detaching };
    }
    if (existing !== undefined && existing.summary.state !== "stopped") {
      await ensureHostedInRegistry(workspace, config);
      const again = await attachAgain(existing, configPath, setup);
      if (again !== undefined) {
        return { summary: again };
      }
    }
    const uncheckedPeers = peers.filter((peer) => !waitedPeers.has(peer.id));
    if (uncheckedPeers.length > 0) {
      return {
        detaching: awaitPeerDetaches(workspace.id, uncheckedPeers, waitedPeers),
      };
    }
    return { summary: await hostNew(workspace, config, configPath, setup) };
  };

  const attachWorkspace = async (
    source: string,
    setup?: SetupDraftParams,
    root?: string
  ): Promise<WorkspaceSummary> => {
    if (!isAbsolute(source)) {
      throw new Error(`the source to attach must be absolute, not "${source}"`);
    }
    const placement = canonicalWorkspacePlacement(source, root, {
      stateRoot: machine.state,
    });
    const workspace = machine.workspace(placement.root);
    const waitedPeers = new Set<string>();
    for (;;) {
      const result = await inWorkspaceTurn(() =>
        attachStep(
          workspace,
          placement.config,
          placement.configPath,
          setup,
          waitedPeers
        )
      );
      if ("summary" in result) {
        return result.summary;
      }
      await result.detaching.catch(() => undefined);
    }
  };

  const attachAgain = async (
    existing: HostedEntry,
    configPath: string,
    setup: SetupDraftParams | undefined
  ): Promise<WorkspaceSummary | undefined> => {
    const { id } = existing.summary;
    if (existing.source !== configPath) {
      throw new Error(
        `workspace ${id} is hosted from ${existing.source}; detach it first`
      );
    }
    if (setup === undefined && existing.summary.state !== "failed") {
      return existing.summary;
    }
    const all = await open();
    const isLive = all.list().some((each) => each.id === id);
    if (!(isLive || setup !== undefined)) {
      return undefined;
    }
    setWorkspaceState(existing, "reloading");
    const outcome = await requestStewardReload({
      force: true,
      params: setup === undefined ? undefined : { setups: { [id]: setup } },
      reason: `workspace ${id} attached again`,
    });
    if (outcome.superseded === true) {
      throw codedError(
        STEWARD_RETRY_RETIRING_CODE,
        "this generation was superseded"
      );
    }
    if (!outcome.ok) {
      throw new Error(outcome.error ?? "the workspace did not load");
    }
    if (outcome.error !== undefined) {
      throw new Error(outcome.error);
    }
    return {
      config: existing.summary.config,
      id,
      ...(outcome.pid === undefined ? {} : { pid: outcome.pid }),
      root: existing.summary.root,
      state: "ready",
    };
  };

  const assertHostActive = (message: string): void => {
    if (stopping !== undefined || retiring !== undefined) {
      throw codedError(STEWARD_RETRY_RETIRING_CODE, message);
    }
  };

  const cleanupUncommittedHost = async (
    all: HostedWorkspaces,
    host: GenerationHost
  ): Promise<void> => {
    try {
      await all.unregister(host.id, { unhost: false });
    } catch (cleanupError) {
      forwardLine(
        host.id,
        `failed to stop workspace after attach failure: ${messageOf(cleanupError)}`
      );
    }
  };

  const hostNew = async (
    workspace: Workspace,
    config: string | null,
    configPath: string,
    setup: SetupDraftParams | undefined
  ): Promise<WorkspaceSummary> => {
    const all = await open();
    const workspaceRegistry = await getRegistry();
    const before = await workspaceRegistry.read(workspace.id);
    const entry: HostedEntry = {
      source: configPath,
      summary: {
        config,
        id: workspace.id,
        pid: process.pid,
        root: workspace.root,
        state: "starting",
      },
    };
    hostedEntries.set(workspace.id, entry);
    publishWorkspace(entry);
    pendingPrints.set(
      workspace.id,
      printNow(
        { config, id: workspace.id, root: workspace.root },
        [],
        digests,
        ignored
      )
    );
    let loadedHost: GenerationHost | undefined;
    let committed = false;
    try {
      const added = await all.register(
        { config, root: workspace.root },
        { markHosted: false }
      );
      loadedHost = added;
      assertHostActive("this generation began to retire or stop as it loaded");
      await workspaceRegistry.touch(workspace, config, { hosted: true });
      assertHostActive(
        "this generation began to retire or stop while committing attachment"
      );
      committed = true;
      const loadedPrint = pendingPrints.get(workspace.id);
      if (loadedPrint !== undefined) {
        currentFingerprint = withSource(
          currentFingerprint,
          workspace.id,
          loadedPrint
        );
      }
      if (!ticking.has(added.id)) {
        tick(added);
      }
      if (setup !== undefined) {
        postSetup(added, setup);
      }
      setWorkspaceState(entry, "ready", { pid: process.pid });
      return entry.summary;
    } catch (error) {
      if (loadedHost !== undefined && !committed) {
        await cleanupUncommittedHost(all, loadedHost);
      }
      setWorkspaceState(entry, "failed", { error: messageOf(error) });
      if (
        before?.hosted !== true &&
        hostedEntries.get(workspace.id) === entry
      ) {
        hostedEntries.delete(workspace.id);
      }
      throw error;
    } finally {
      pendingPrints.delete(workspace.id);
    }
  };

  const detachWorkspace = async (id: string): Promise<void> => {
    const begun = await inWorkspaceTurn(async () => {
      if (retiring !== undefined) {
        throw codedError(
          STEWARD_RETRY_RETIRING_CODE,
          "this generation is retiring"
        );
      }
      const workspaceRegistry = await getRegistry();
      const entry = hostedEntries.get(id);
      if (entry === undefined) {
        await requireHostedWorkspace(id, hostedEntries, workspaceRegistry);
        return;
      }
      if (entry.detaching !== undefined) {
        return { done: entry.detaching };
      }
      await workspaceRegistry.unhost(id);
      const savedPart = currentFingerprint.sources.get(id);
      currentFingerprint = withSource(currentFingerprint, id, undefined);
      const snapshotPeers = [...peers];
      const genIds = [myId, ...snapshotPeers.map((peer) => peer.id)];
      const done = finishDetach(entry, snapshotPeers, savedPart);
      entry.detaching = done;
      setWorkspaceState(entry, "stopped", {
        error: `detaching: waiting for engine generation${genIds.length === 1 ? "" : "s"} ${genIds.join(", ")} to finish its work`,
      });
      return { done };
    });
    await begun?.done;
  };

  const drainAllGenerations = async (
    id: string,
    snapshotPeers: readonly StewardPeer[]
  ): Promise<void> => {
    const all = await open();
    if (all.list().some((each) => each.id === id)) {
      forwardLine(
        id,
        `detaching · waiting for engine generation ${myId} to finish its work`
      );
      try {
        await unhostLocal(id);
      } catch (error) {
        if (stopping === undefined) {
          throw error;
        }
      }
    }
    for (const peer of snapshotPeers) {
      forwardLine(
        id,
        `detaching · waiting for engine generation ${peer.id} to finish its work`
      );
      try {
        await peerCall(peer.id, PEER_METHODS.unhost, { id }, 0);
      } catch (error) {
        if (!isPeerGone(error) && stopping === undefined) {
          throw error;
        }
      }
    }
  };

  const restoreAfterDetachFailure = async (
    entry: HostedEntry,
    savedPart: WorkspacePrint | undefined,
    error: unknown
  ): Promise<void> => {
    const { id } = entry.summary;
    if (savedPart !== undefined) {
      currentFingerprint = withSource(currentFingerprint, id, savedPart);
    }
    const why = `detach failed: ${messageOf(error)}`;
    try {
      const workspaceRegistry = await getRegistry();
      await workspaceRegistry.touch(
        machine.workspace(entry.summary.root),
        entry.summary.config,
        { hosted: true }
      );
      setWorkspaceState(entry, "failed", {
        error: `${why}; attach it again to load it afresh`,
      });
    } catch (restoreError) {
      setWorkspaceState(entry, "failed", {
        error: `${why}; its registration was not put back (${messageOf(restoreError)}); attach it again to repair it`,
      });
    }
  };

  const finishDetach = async (
    entry: HostedEntry,
    snapshotPeers: readonly StewardPeer[],
    savedPart: WorkspacePrint | undefined
  ): Promise<void> => {
    const { id } = entry.summary;
    let failure: { readonly error: unknown } | undefined;
    try {
      await drainAllGenerations(id, snapshotPeers);
    } catch (error) {
      failure = { error };
    }
    await inWorkspaceTurn(async () => {
      entry.detaching = undefined;
      if (failure === undefined) {
        hostedEntries.delete(id);
        setWorkspaceState(entry, "stopped");
        return;
      }
      await restoreAfterDetachFailure(entry, savedPart, failure.error);
    });
    if (failure !== undefined) {
      throw failure.error;
    }
  };

  const reloadWorkspace = async (id: string): Promise<WorkspaceSummary> =>
    await inWorkspaceTurn(async () => {
      if (retiring !== undefined) {
        throw codedError(
          STEWARD_RETRY_RETIRING_CODE,
          "this generation is retiring"
        );
      }
      const workspaceRegistry = await getRegistry();
      const entry =
        hostedEntries.get(id) ??
        (await requireHostedWorkspace(id, hostedEntries, workspaceRegistry));
      setWorkspaceState(entry, "reloading");
      const outcome = await requestStewardReload({
        force: true,
        reason: `workspace ${id} reloaded`,
      });
      if (outcome.superseded === true) {
        throw codedError(
          STEWARD_RETRY_RETIRING_CODE,
          "this generation was superseded"
        );
      }
      if (!outcome.ok) {
        throw new Error(outcome.error ?? "the workspace did not load");
      }
      if (outcome.error !== undefined) {
        throw new Error(outcome.error);
      }
      return {
        config: entry.summary.config,
        id,
        ...(outcome.pid === undefined ? {} : { pid: outcome.pid }),
        root: entry.summary.root,
        state: "ready",
      };
    });

  const gatherPeerLiveWork = async (
    workspaceId: string
  ): Promise<{
    readonly activities: readonly ActivityRecord[];
    readonly runs: readonly LiveRun[];
  }> => {
    const activePeers = [...peers];
    if (activePeers.length === 0) {
      return { activities: [], runs: [] };
    }
    const parts = await Promise.all(
      activePeers.map(async (peer) => {
        const key = `${workspaceId}:${peer.id}`;
        try {
          const raw = await peerCall(
            peer.id,
            PEER_METHODS.liveWork,
            { id: workspaceId },
            LIVE_WORK_WAIT_MS
          );
          const snapshot = liveWorkSnapshotSchema.parse(raw);
          liveUnread.delete(key);
          return snapshot;
        } catch (error) {
          if (!(isPeerGone(error) || liveUnread.has(key))) {
            liveUnread.add(key);
            forwardLine(
              workspaceId,
              `the runs of engine generation ${peer.id} are left out of the dashboard: ${messageOf(error)}`
            );
          }
          return { activities: [] as ActivityRecord[], runs: [] as LiveRun[] };
        }
      })
    );
    const runs = parts.flatMap((part) => part.runs);
    const envelopeBytes = Buffer.byteLength(
      JSON.stringify({
        id: Number.MAX_SAFE_INTEGER,
        result: { activities: [], runs },
      })
    );
    const activityBudget = Math.max(0, MAX_LINE_BYTES - envelopeBytes - 4096);
    return {
      activities: liveActivities(
        parts.flatMap((part) => part.activities),
        runs,
        activityBudget
      ),
      runs,
    };
  };

  const dispatchLocal = async (
    method: CommandMethod,
    params: unknown,
    options: {
      readonly activities?: readonly ActivityRecord[];
      readonly allowStopping?: boolean;
      readonly live?: readonly LiveRun[];
    } = {}
  ): Promise<unknown> => {
    const all = await open();
    const workspaceRegistry = await getRegistry();
    const liveHosts = liveHostsOf(all);
    const summaries = hostedSummaryMap();
    const allowDetaching = DETACHING_CONTROL_METHODS.has(method);
    const hostFor = async (id: string) => {
      const entry = hostedEntries.get(id);
      if (entry?.detaching !== undefined && !allowDetaching) {
        throw new DaemonCommandError(
          "not_ready",
          `workspace ${id} is detaching`
        );
      }
      if (entry?.summary.state === "failed") {
        throw new DaemonCommandError(
          "not_ready",
          `workspace ${id} is failed${entry.summary.error ? `: ${entry.summary.error}` : ""}`
        );
      }
      return await requireHostedWorkspace(id, liveHosts, workspaceRegistry);
    };
    const handlers: CommandHandlers = {
      ...resourceCommands({
        acceptWorkspace,
        database: all.database,
        getHost: (id) => liveHosts.get(id),
        hosted: summaries,
        registry: workspaceRegistry,
      }),
      ...workspaceReadCommands({
        hosted: summaries,
        registry: workspaceRegistry,
        stateRoot: machine.state,
      }),
      ...workspaceLifecycleCommands({
        attach: attachWorkspace,
        detach: detachWorkspace,
        hosted: hostedEntries,
        registry: workspaceRegistry,
        reload: reloadWorkspace,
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
          options.live ?? [],
          options.activities ?? []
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
      async "runs.dispatchAgent"({ workspace, ...dispatchOptions }) {
        return await (await hostFor(workspace)).dispatchAgent(dispatchOptions);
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
    try {
      return await dispatchCommand(method, params, handlers, {
        acceptingWork: options.allowStopping === true ? true : acceptingWork,
      });
    } catch (error) {
      if (isEngineRetiring(error)) {
        throw codedError(STEWARD_RETRY_RETIRING_CODE, error.message);
      }
      throw error;
    }
  };

  const findPeerOwner = async (
    method: CommandMethod,
    runId: string,
    workspaceId: string | undefined
  ): Promise<StewardPeer | undefined> => {
    const all = await open();
    const run = await readExecution(all.database, runId, workspaceId);
    if (run?.owner === undefined) {
      return undefined;
    }
    const owner = { pid: run.owner.pid, started: run.owner.started ?? null };
    if (sameProcess(thisProcess(), owner)) {
      return undefined;
    }
    const peer = peers.find((each) =>
      sameProcess({ pid: each.pid, started: each.started }, owner)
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
  };

  const routeRunCommand = async (
    method: CommandMethod,
    params: unknown,
    workspaceId: string | undefined
  ): Promise<unknown> => {
    const runId =
      method === "runs.get"
        ? rawField(params, "id")
        : rawField(params, "runId");
    const peer =
      runId === undefined
        ? undefined
        : await findPeerOwner(method, runId, workspaceId);
    if (peer !== undefined) {
      try {
        return await peerCall(peer.id, method, params);
      } catch (error) {
        if (!isPeerGone(error)) {
          throw error;
        }
      }
    }
    return await dispatchLocal(method, params);
  };

  const routeHeldCommand = async (
    method: CommandMethod,
    params: unknown
  ): Promise<unknown> => {
    const errors: unknown[] = [];
    try {
      return await dispatchLocal(method, params);
    } catch (error) {
      if (
        error instanceof DaemonCommandError &&
        error.code === "invalid_argument"
      ) {
        throw error;
      }
      errors.push(error);
    }
    for (const peer of [...peers]) {
      try {
        return await peerCall(peer.id, method, params);
      } catch (error) {
        if (!isPeerGone(error)) {
          errors.push(error);
        }
      }
    }
    throw errors[0];
  };

  const routeGatheringCommand = async (
    method: CommandMethod,
    params: unknown,
    workspaceId: string
  ): Promise<unknown> => {
    if (hostedEntries.get(workspaceId)?.detaching !== undefined) {
      throw new DaemonCommandError(
        "not_ready",
        `workspace ${workspaceId} is detaching`
      );
    }
    const gathered = await gatherPeerLiveWork(workspaceId);
    if (retiring !== undefined) {
      throw codedError(
        STEWARD_RETRY_RETIRING_CODE,
        "this generation retired while gathering live work"
      );
    }
    return await dispatchLocal(method, params, {
      activities: gathered.activities,
      live: gathered.runs,
    });
  };

  const assertClientCommandReady = (
    method: CommandMethod,
    workspaceId: string | undefined
  ): void => {
    if (retiring !== undefined) {
      throw codedError(
        STEWARD_RETRY_RETIRING_CODE,
        "this generation is retiring"
      );
    }
    if (commandStartsWork(method) && !acceptingWork) {
      throw new DaemonCommandError(
        "not_ready",
        "the Marbles process is stopping; retry once it has exited"
      );
    }
    if (
      workspaceId !== undefined &&
      hostedEntries.get(workspaceId)?.detaching !== undefined &&
      commandStartsWork(method)
    ) {
      throw new DaemonCommandError(
        "not_ready",
        `workspace ${workspaceId} is detaching; it starts no new work`
      );
    }
  };

  const routeClientCommand = async (
    method: string,
    params: unknown
  ): Promise<unknown> => {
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
    assertClientCommandReady(method, workspaceId);
    if (RUN_METHODS.has(method)) {
      return await routeRunCommand(method, params, workspaceId);
    }
    if (peers.length === 0) {
      return await dispatchLocal(method, params);
    }
    if (method === "runs.get") {
      return await routeRunCommand(method, params, workspaceId);
    }
    if (HELD_METHODS.has(method)) {
      return await routeHeldCommand(method, params);
    }
    if (GATHERING_METHODS.has(method) && workspaceId !== undefined) {
      return await routeGatheringCommand(method, params, workspaceId);
    }
    return await dispatchLocal(method, params);
  };

  const liveWorkLocal = async (raw: unknown): Promise<unknown> => {
    const { id } = workspaceIdSchema.parse(raw);
    const all = workspaces();
    const host = all.list().find((each) => each.id === id);
    if (host === undefined) {
      return { activities: [], runs: [] };
    }
    const { engine } = host;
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

  const handlePeerRequest = async (raw: unknown): Promise<unknown> => {
    const { method, params } = peerRequestParamsSchema.parse(raw);
    if (method === PEER_METHODS.awaitDetach) {
      const { id } = workspaceIdSchema.parse(params);
      await Promise.allSettled([
        hostedEntries.get(id)?.detaching,
        unhosting.get(id),
      ]);
      return null;
    }
    if (method === PEER_METHODS.liveWork) {
      return await liveWorkLocal(params);
    }
    if (method === PEER_METHODS.unhost) {
      const { id } = workspaceIdSchema.parse(params);
      await unhostLocal(id);
      return null;
    }
    if (isCommandMethod(method)) {
      return await dispatchLocal(method, params, { allowStopping: true });
    }
    throw new DaemonCommandError(
      "unknown_command",
      `no peer method "${method}"`
    );
  };

  const pruneUnhostedWorkspaces = async (): Promise<
    ReadonlyMap<string, WorkspaceRecord>
  > => {
    const workspaceRegistry = await getRegistry();
    const hostedById = new Map(
      (await workspaceRegistry.list())
        .filter((record) => record.hosted)
        .map((record) => [record.id, record] as const)
    );
    for (const id of [...hostedEntries.keys()]) {
      if (!hostedById.has(id)) {
        hostedEntries.delete(id);
        currentFingerprint = withSource(currentFingerprint, id, undefined);
      }
    }
    return hostedById;
  };

  const registerAddedWorkspaces = async (
    all: HostedWorkspaces,
    currentHosted: ReadonlyMap<string, WorkspaceRecord>,
    unchangedIds: ReadonlySet<string>
  ): Promise<WorkspaceLoadEntry[]> => {
    const results: WorkspaceLoadEntry[] = [];
    for (const [id, record] of currentHosted) {
      if (unchangedIds.has(id)) {
        continue;
      }
      if (!insideState(machine.state, id)) {
        continue;
      }
      hostedEntries.set(id, summaryOfRecord(record));
      currentFingerprint = withSource(
        currentFingerprint,
        id,
        printNow(record, [], digests, ignored)
      );
      try {
        const added = await all.register(
          {
            config: record.config,
            root: record.root,
          },
          { markHosted: false }
        );
        results.push({ id: added.id, root: added.root });
      } catch (error) {
        results.push({
          error: messageOf(error),
          id,
          root: record.root,
        });
      }
    }
    return results;
  };

  const outsideDigests = (): Record<
    string,
    Readonly<Record<string, string>>
  > => {
    const outside: Record<string, Readonly<Record<string, string>>> = {};
    for (const [id, part] of currentFingerprint.sources) {
      if (part.outside.size > 0) {
        outside[id] = Object.fromEntries(part.outside);
      }
    }
    return outside;
  };

  const load = async (raw: unknown): Promise<LoadResult> => {
    const { replacing = false } = loadParamsSchema.parse(raw ?? {});
    if (staged !== undefined) {
      throw new Error("this generation has loaded its workspaces already");
    }
    const all = await open();
    const workspaceRegistry = await getRegistry();
    installation = installationDigest(selfScript, version);
    installationAt = Date.now();
    const registered = (await workspaceRegistry.list()).filter(
      (each) => each.hosted
    );
    stagedRecords = new Map(
      registered.map((record) => [record.id, record] as const)
    );
    const sources = new Map<string, WorkspacePrint>();
    for (const record of registered) {
      hostedEntries.set(record.id, summaryOfRecord(record));
      sources.set(record.id, printNow(record, [], digests, ignored));
    }
    currentFingerprint = fingerprintOf(installation, sources);
    staged = await all.stageRegistered();
    const rawEntries = staged.loads.map((each) => {
      const entry = loadEntryOf(each);
      const resolvedId = entry.id ?? idForRoot(entry.root);
      return resolvedId === undefined ? entry : { ...entry, id: resolvedId };
    });
    const stillHosted = await pruneUnhostedWorkspaces();
    const identity = thisProcess();
    const entries = rawEntries.filter(
      (entry) => entry.id === undefined || stillHosted.has(entry.id)
    );
    const failed = entries.filter((entry) => entry.error !== undefined);
    if (replacing && failed.length > 0) {
      await staged.abandon().catch(() => undefined);
      staged = undefined;
      return {
        details: { loads: entries, outside: outsideDigests() },
        error: failed
          .map(
            (entry) =>
              entry.error ?? `the workspace at ${entry.root} did not load`
          )
          .join("; "),
        fingerprint: currentFingerprint.digest,
        identity,
        ok: false,
      };
    }
    return {
      details: entries,
      fingerprint: currentFingerprint.digest,
      identity,
      ok: true,
    };
  };

  const publishStartedLoads = (
    loads: readonly WorkspaceLoadEntry[],
    setups: Readonly<Record<string, SetupDraftParams>>
  ): void => {
    for (const loadEntry of loads) {
      const id = loadEntry.id ?? idForRoot(loadEntry.root);
      const entry = id === undefined ? undefined : hostedEntries.get(id);
      if (entry === undefined) {
        continue;
      }
      if (loadEntry.error === undefined) {
        setWorkspaceState(entry, "ready", { pid: process.pid });
      } else {
        setWorkspaceState(entry, "failed", { error: loadEntry.error });
      }
    }
    for (const host of workspaces().list()) {
      tick(host);
      const draft = setups[host.id];
      if (draft !== undefined) {
        postSetup(host, draft);
      }
    }
  };

  const unchangedStagedIds = (
    currentHosted: ReadonlyMap<string, WorkspaceRecord>
  ): ReadonlySet<string> => {
    const unchanged = new Set<string>();
    for (const [id, record] of currentHosted) {
      const prev = stagedRecords.get(id);
      if (
        prev !== undefined &&
        prev.config === record.config &&
        prev.root === record.root
      ) {
        unchanged.add(id);
      }
    }
    return unchanged;
  };

  const formatNotStarted = (entries: readonly WorkspaceLoadEntry[]): string =>
    entries
      .map(
        (entry) =>
          `workspace ${entry.id ?? idForRoot(entry.root) ?? entry.root} did not start: ${entry.error ?? "unknown"}`
      )
      .join("; ");

  const assertStillStarting = (): void => {
    if (stopping !== undefined || retiring !== undefined) {
      throw new Error("this generation stopped while it started");
    }
  };

  const start = async (raw: unknown): Promise<StartResult> => {
    const parsed = startParamsSchema.parse(raw ?? {});
    peers = parsed.peers ?? [];
    const payload = startPayloadSchema.safeParse(parsed.params ?? {});
    const setups = payload.success ? (payload.data.setups ?? {}) : {};
    if (staged === undefined) {
      throw new Error("this generation has nothing loaded to start");
    }
    const currentStaged = staged;
    const all = await open();
    const currentHosted = await pruneUnhostedWorkspaces();
    const unchangedIds = unchangedStagedIds(currentHosted);
    let startedLoads: readonly WorkspaceLoad[];
    try {
      startedLoads = await currentStaged.start(unchangedIds);
    } catch (error) {
      const why = messageOf(error);
      for (const entry of hostedEntries.values()) {
        setWorkspaceState(entry, "failed", { error: why });
      }
      notifySteward("*", CLIENT_NOTIFICATIONS.generation, {});
      startWatcher();
      return { error: why, ok: true, retry: true };
    }
    assertStillStarting();
    const addedEntries = await registerAddedWorkspaces(
      all,
      currentHosted,
      unchangedIds
    );
    assertStillStarting();
    const startedEntries = [...startedLoads.map(loadEntryOf), ...addedEntries];
    const failedStaged = currentStaged.loads
      .filter((each) => {
        if (each.loaded) {
          return false;
        }
        const resolvedId = idForRoot(each.root);
        return resolvedId === undefined || unchangedIds.has(resolvedId);
      })
      .map(loadEntryOf);
    publishStartedLoads([...startedEntries, ...failedStaged], setups);
    notifySteward("*", CLIENT_NOTIFICATIONS.generation, {});
    startWatcher();
    const notStarted = startedEntries.filter(
      (entry) => entry.error !== undefined
    );
    return notStarted.length === 0
      ? { ok: true }
      : { error: formatNotStarted(notStarted), ok: true, retry: true };
  };

  const leave = async (cancel: boolean): Promise<void> => {
    stopWatcher();
    stopChanges();
    subscriptions.clear();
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
    stopWatcher();
    stopChanges();
    const hosts = (hosted?.list() ?? []).filter(
      (each) => !unhosting.has(each.id)
    );
    for (const each of hosts) {
      const loop = ticking.get(each.id);
      loop?.stop.abort();
    }
    const handing = hosts.map((each) =>
      each.engine.retire({ pid: successor.pid, started: successor.started })
    );
    retiring = (async () => {
      const retired = await Promise.allSettled(handing);
      await Promise.all(
        retired.map((each) =>
          each.status === "fulfilled" ? each.value.ended : undefined
        )
      );
      await waitInFlight();
      await leave(false);
    })();
    retiring.then(finished.resolve, finished.reject);
    await Promise.all(handing);
  };

  const stop = (): Promise<void> => {
    acceptingWork = false;
    stopWatcher();
    stopChanges();
    subscriptions.clear();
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
    acceptingWork = false;
    stopWatcher();
    for (const loop of loops) {
      loop.stop.abort();
    }
    await Promise.allSettled(
      (hosted?.list() ?? []).map((each) => each.engine.stop())
    );
    await leave(false);
  };

  const orphan = (): Promise<void> => {
    if (stopping === undefined) {
      if (retiring === undefined) {
        orphaning = true;
        stopping = orphaned();
      } else {
        stopping = retiring;
      }
    }
    stopping.then(finished.resolve, finished.reject);
    return stopping;
  };

  const socket = await dial(args.socket);
  const channel: Channel = new Channel(socketTransport(socket), {
    formatError: formatGenerationError,
    notification(method, params) {
      if (method === STEWARD_NOTIFICATIONS.peers) {
        const parsed = peersNotificationSchema.safeParse(params);
        if (parsed.success) {
          ({ peers } = parsed.data);
        }
        return;
      }
      if (method === STEWARD_NOTIFICATIONS.stopping) {
        acceptingWork = false;
        stopWatcher();
        return;
      }
      if (method === STEWARD_NOTIFICATIONS.clientClosed) {
        const parsed = clientClosedParamsSchema.safeParse(params);
        if (parsed.success) {
          subscriptions.delete(parsed.data.clientId);
        }
      }
    },
    request(method, raw) {
      switch (method) {
        case GENERATION_METHODS.stop:
          return stop();
        case GENERATION_METHODS.load:
          return load(raw);
        case GENERATION_METHODS.start:
          return start(raw);
        case GENERATION_METHODS.retire:
          return retire(raw);
        case GENERATION_METHODS.peerRequest:
          return trackInFlight(() => handlePeerRequest(raw));
        case GENERATION_METHODS.clientRequest: {
          const {
            clientId,
            method: clientMethod,
            params: clientParams,
          } = clientRequestParamsSchema.parse(raw);
          if (
            clientMethod === DAEMON_METHODS.subscribe ||
            clientMethod === DAEMON_METHODS.unsubscribe
          ) {
            return Promise.resolve().then(() =>
              handleSubscription(clientId, clientMethod, clientParams)
            );
          }
          return trackInFlight(() =>
            routeClientCommand(clientMethod, clientParams)
          );
        }
        default:
          return Promise.reject(
            new DaemonCommandError(
              "unknown_command",
              `no generation method "${method}"`
            )
          );
      }
    },
  });
  const registered = registerReplySchema.safeParse(
    await channel.request(DAEMON_METHODS.register, { token: args.token })
  );
  if (registered.success) {
    myId = registered.data.id;
  }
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
