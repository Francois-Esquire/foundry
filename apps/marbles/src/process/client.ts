import { type ChildProcess, spawn } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  statSync,
} from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { trySync } from "@foundry/lib/errors";
import {
  TASK_ERROR_CODES,
  TaskError,
  type TaskErrorCode,
} from "@foundry/tasks";
import { z } from "zod";
import { distUrl } from "~/dist-layout";
import type { WorkspaceConnection, WorkspaceSummary } from "~/model/connection";
import type {
  TaskCommand,
  TaskCommandKind,
  TaskCommandResult,
} from "~/model/tasks";
import { type Layout, layoutEnvironment } from "~/paths";
import { Channel, socketTransport } from "~/process/channel";
import {
  type CommandMethod,
  type CommandResult,
  type CommandWireInput,
  DaemonCommandError,
  parseCommandResult,
} from "~/process/contract";
import {
  type SetupDraftParams,
  workspaceSummarySchema,
} from "~/process/contract-schemas";
import { claimPending, readProcess, STORAGE_MODE } from "~/process/instance";
import {
  CLIENT_NOTIFICATIONS,
  changedParamsSchema,
  DAEMON_METHODS,
  GENERATION_STOP_TIMEOUT_MS,
  type HelloResult,
  helloResultSchema,
  lineParamsSchema,
  PROTOCOL,
  RemoteError,
} from "~/process/protocol";
import { RUNTIME_FLAGS, runtime } from "~/process/runtime";
import { recordSpawned } from "~/process/spawned";
import { dialSocket, withTimeout } from "~/process/transport";
import { runOutputStream } from "~/storage/output";
import { version } from "../../package.json";

export interface ConnectOptions {
  readonly daemonEntry?: string;
  readonly layout: Layout;
  readonly replace?: boolean | "idle";
  readonly start?: boolean;
  readonly timeoutMs?: number;
}

export interface AttachOptions {
  readonly exactSource?: boolean;
  readonly root?: string;
  readonly setup?: SetupDraftParams;
  readonly triggers?: boolean;
}

export interface SubscriptionHandlers {
  readonly changed?: () => void;
  readonly generation?: () => void;
  readonly line?: (line: string) => void;
  readonly workspace?: (summary: WorkspaceSummary) => void;
}

export interface MarblesClient {
  attach(source: string, options?: AttachOptions): Promise<WorkspaceSummary>;
  close(): void;
  readonly closed: Promise<Disconnect>;
  command<K extends CommandMethod>(
    method: K,
    input: CommandWireInput<K>
  ): Promise<CommandResult<K>>;
  detach(id: string): Promise<void>;
  readonly hello: HelloResult;
  reload(id: string): Promise<WorkspaceSummary>;
  shutdown(): Promise<void>;
  subscribe(id: string, handlers: SubscriptionHandlers): () => void;
  workspace(
    summary: Pick<WorkspaceSummary, "config" | "id" | "root">
  ): WorkspaceConnection;
  workspaces(): Promise<readonly WorkspaceSummary[]>;
}

export class NoProcessError extends Error {
  override readonly name = "NoProcessError";
  readonly code = "daemon_not_running";
}

export class ProcessMismatchError extends Error {
  readonly code: "daemon_outdated" | "store_mismatch";

  constructor(
    message: string,
    code: "daemon_outdated" | "store_mismatch" = "daemon_outdated"
  ) {
    super(message);
    this.code = code;
  }

  override readonly name = "ProcessMismatchError";
}

export class ProcessTimeoutError extends Error {
  override readonly name = "ProcessTimeoutError";
}

export type Disconnect =
  | { readonly kind: "closed" }
  | { readonly kind: "stopped" }
  | { readonly kind: "died"; readonly log: string; readonly pid: number }
  | { readonly kind: "hung-up"; readonly pid: number }
  | { readonly kind: "failed"; readonly error: Error };

export function describeDisconnect(disconnect: Disconnect): string {
  switch (disconnect.kind) {
    case "closed":
      return "the connection to the Marbles process was closed";
    case "stopped":
      return "the Marbles process stopped";
    case "died":
      return `the Marbles process (pid ${String(disconnect.pid)}) exited without stopping; see ${disconnect.log}`;
    case "hung-up":
      return `the Marbles process (pid ${String(disconnect.pid)}) closed the connection`;
    case "failed":
      return `the connection to the Marbles process failed: ${disconnect.error.message}`;
    default:
      throw new Error(
        `unknown disconnect ${String(disconnect satisfies never)}`
      );
  }
}

const RELEASE_GRACE_MS = 2000;

export async function explainDisconnect(
  layout: Layout,
  hello: HelloResult,
  reason: Error | undefined,
  closedByUs: boolean
): Promise<Disconnect> {
  if (reason !== undefined) {
    return { error: reason, kind: "failed" };
  }
  if (closedByUs) {
    return { kind: "closed" };
  }
  const deadline = Date.now() + RELEASE_GRACE_MS;
  for (;;) {
    const status = readProcess(layout.marblesDir);
    const ours = status?.pid === hello.pid;
    if (!ours) {
      return { kind: "stopped" };
    }
    if (!status.alive) {
      return {
        kind: "died",
        log: layout.daemonLog,
        pid: hello.pid,
      };
    }
    if (Date.now() > deadline) {
      return { kind: "hung-up", pid: hello.pid };
    }
    await sleep(RETRY_MS);
  }
}

const START_TIMEOUT_MS = 15_000;
const ANSWER_TIMEOUT_MS = 8000;
const STOP_PROCESS_TIMEOUT_MS =
  2 * GENERATION_STOP_TIMEOUT_MS + START_TIMEOUT_MS;
const RETRY_MS = 100;

function daemonEntry(): string {
  if (import.meta.url.endsWith(".ts")) {
    return fileURLToPath(new URL("./daemon-entry.ts", import.meta.url));
  }
  return fileURLToPath(distUrl(import.meta.url, "daemon.js"));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  return withTimeout(
    work,
    ms,
    what,
    (message) => new ProcessTimeoutError(message)
  );
}

export function daemonAlive(layout: Layout): boolean {
  const status = readProcess(layout.marblesDir);
  return status?.alive === true && status.host === "daemon";
}

function daemonClaimed(layout: Layout): boolean {
  return claimPending(layout.marblesDir) || daemonAlive(layout);
}

function claimedBy(layout: Layout, pid: number): boolean {
  const status = readProcess(layout.marblesDir);
  return status?.alive === true && status.pid === pid;
}

interface SpawnedDaemon {
  readonly child: ChildProcess;
  readonly logOffset: number;
  readonly logPath: string;
}

function startDetachedDaemon(options: ConnectOptions): SpawnedDaemon {
  const { layout } = options;
  mkdirSync(dirname(layout.marblesDir), {
    mode: STORAGE_MODE,
    recursive: true,
  });
  mkdirSync(layout.marblesDir, { mode: STORAGE_MODE, recursive: true });
  chmodSync(layout.marblesDir, STORAGE_MODE);
  mkdirSync(dirname(layout.workspacesDir), {
    mode: STORAGE_MODE,
    recursive: true,
  });
  mkdirSync(layout.workspacesDir, { mode: STORAGE_MODE, recursive: true });
  chmodSync(layout.workspacesDir, STORAGE_MODE);
  const logPath = layout.daemonLog;
  const logOffset = existsSync(logPath) ? statSync(logPath).size : 0;
  const log = openSync(logPath, "a");
  let child: ChildProcess;
  try {
    child = spawn(
      runtime(),
      [...RUNTIME_FLAGS, options.daemonEntry ?? daemonEntry()],
      {
        detached: true,
        env: { ...process.env, ...layoutEnvironment(layout) },
        stdio: ["ignore", log, log],
      }
    );
  } finally {
    closeSync(log);
  }
  child.unref();
  recordSpawned(child.pid, true, { recovery: false });
  return { child, logOffset, logPath };
}

const STARTUP_LOG_READ_BYTES = 64 * 1024;

function readStartupFailure(spawned: SpawnedDaemon): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(spawned.logPath, "r");
    const buffer = Buffer.allocUnsafe(STARTUP_LOG_READ_BYTES);
    const bytesRead = readSync(
      fd,
      buffer,
      0,
      STARTUP_LOG_READ_BYTES,
      spawned.logOffset
    );
    if (bytesRead <= 0) {
      return undefined;
    }
    const added = buffer.subarray(0, bytesRead).toString("utf8");
    const line = added
      .split("\n")
      .map((entry) => entry.trim())
      .find((entry) => entry.startsWith("marbles: "));
    return line === undefined ? undefined : line.slice("marbles: ".length);
  } catch {
    return undefined;
  } finally {
    const descriptor = fd;
    if (descriptor !== undefined) {
      trySync(() => closeSync(descriptor));
    }
  }
}
interface Opened {
  readonly channel: Channel;
  readonly hello: HelloResult;
  readonly sendSub: (method: string, id: string) => void;
  readonly subscriptions: Map<string, Set<SubscriptionHandlers>>;
}

function deliver(
  sendSub: (method: string, id: string) => void,
  subscriptions: Map<string, Set<SubscriptionHandlers>>,
  method: string,
  params: unknown
): void {
  const emit = (id: string, call: (handler: SubscriptionHandlers) => void) => {
    for (const handler of subscriptions.get(id) ?? []) {
      call(handler);
    }
  };
  if (method === CLIENT_NOTIFICATIONS.line) {
    const parsed = lineParamsSchema.safeParse(params);
    if (parsed.success && parsed.data.id !== undefined) {
      emit(parsed.data.id, (h) => h.line?.(parsed.data.line));
    }
  } else if (method === CLIENT_NOTIFICATIONS.workspace) {
    const parsed = workspaceSummarySchema.safeParse(params);
    if (parsed.success) {
      emit(parsed.data.id, (h) => h.workspace?.(parsed.data));
    }
  } else if (method === CLIENT_NOTIFICATIONS.changed) {
    const parsed = changedParamsSchema.safeParse(params);
    if (parsed.success) {
      emit(parsed.data.workspace, (h) => h.changed?.());
    }
  } else if (method === CLIENT_NOTIFICATIONS.generation) {
    for (const [id, handlers] of [...subscriptions]) {
      sendSub(DAEMON_METHODS.subscribe, id);
      for (const handler of handlers) {
        handler.generation?.();
      }
    }
  }
}

async function open(layout: Layout, timeoutMs: number): Promise<Opened> {
  const socket = await dialSocket(layout.socket);
  const subscriptions = new Map<string, Set<SubscriptionHandlers>>();
  let subTurn: Promise<unknown> = Promise.resolve();
  const sendSub = (method: string, id: string): void => {
    subTurn = subTurn
      .then(() => channel.request(method, { id }))
      .catch(() => undefined);
  };
  const channel: Channel = new Channel(socketTransport(socket), {
    notification: (m, p) => deliver(sendSub, subscriptions, m, p),
  });
  try {
    const hello = helloResultSchema.parse(
      await within(
        channel.request(DAEMON_METHODS.hello),
        Math.min(timeoutMs, ANSWER_TIMEOUT_MS),
        "the Marbles process's hello"
      )
    );
    return { channel, hello, sendSub, subscriptions };
  } catch (error) {
    channel.close();
    throw error;
  }
}

async function shouldUpgradeOpened(
  opened: Opened,
  layout: Layout,
  replace: boolean | "idle",
  timeoutMs: number
): Promise<boolean> {
  const protocolMismatch = opened.hello.protocol !== PROTOCOL;
  const olderDaemon =
    isDaemonOlder(opened.hello) &&
    (protocolMismatch || opened.hello.version !== version);
  if (!olderDaemon || replace === false) {
    return false;
  }
  if (replace === true) {
    return true;
  }
  const active = await activeRunsCount(opened, timeoutMs);
  if (active === 0) {
    return true;
  }
  opened.channel.close();
  throw incompatibleBusy(opened.hello, layout, active);
}

async function replaceOpened(
  opened: Opened,
  options: ConnectOptions,
  timeoutMs: number
): Promise<Opened> {
  try {
    await stopOpened(
      opened,
      options.layout,
      options.timeoutMs ?? STOP_PROCESS_TIMEOUT_MS
    );
  } catch (error) {
    if (!(error instanceof Error && error.name === "ConnectionClosedError")) {
      throw error;
    }
  }
  return sameStore(await dialUntil(options, timeoutMs), options.layout);
}

export async function connect(options: ConnectOptions): Promise<MarblesClient> {
  const {
    layout,
    start = true,
    replace = start,
    timeoutMs = START_TIMEOUT_MS,
  } = options;
  const found = await tryOpen(layout, timeoutMs);
  if (!(found || start)) {
    if (daemonAlive(layout)) {
      throw new ProcessTimeoutError(
        `the Marbles process for ${layout.marblesDir} did not answer on ${layout.socket}`
      );
    }
    throw new NoProcessError(
      `no Marbles process runs for ${layout.marblesDir}; start one with \`marbles start\``
    );
  }
  let opened = sameStore(
    found ?? (await dialUntil(options, timeoutMs)),
    layout
  );
  if (await shouldUpgradeOpened(opened, layout, replace, timeoutMs)) {
    opened = await replaceOpened(opened, options, timeoutMs);
  }
  if (opened.hello.protocol !== PROTOCOL) {
    opened.channel.close();
    throw incompatible(opened.hello, layout);
  }
  return clientOver(opened, layout);
}

const SEMVER_RE =
  /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+.*)?$/;
const DIGITS_RE = /^\d+$/;

interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
}

function parseSemver(raw: string): ParsedSemver | undefined {
  const match = SEMVER_RE.exec(raw);
  if (match === null) {
    return undefined;
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] === undefined ? [] : match[4].split("."),
  };
}

function comparePrerelease(
  left: readonly string[],
  right: readonly string[]
): number {
  if (left.length === 0 && right.length === 0) {
    return 0;
  }
  if (left.length === 0) {
    return 1;
  }
  if (right.length === 0) {
    return -1;
  }
  const count = Math.min(left.length, right.length);
  for (let index = 0; index < count; index += 1) {
    const a = left[index] ?? "";
    const b = right[index] ?? "";
    if (a === b) {
      continue;
    }
    const aNum = DIGITS_RE.test(a);
    const bNum = DIGITS_RE.test(b);
    if (aNum && bNum) {
      return Number(a) - Number(b);
    }
    if (aNum) {
      return -1;
    }
    if (bNum) {
      return 1;
    }
    return a < b ? -1 : 1;
  }
  return left.length - right.length;
}

function compareSemver(leftRaw: string, rightRaw: string): number | undefined {
  const left = parseSemver(leftRaw);
  const right = parseSemver(rightRaw);
  if (left === undefined || right === undefined) {
    return undefined;
  }
  if (left.major !== right.major) {
    return left.major - right.major;
  }
  if (left.minor !== right.minor) {
    return left.minor - right.minor;
  }
  if (left.patch !== right.patch) {
    return left.patch - right.patch;
  }
  return comparePrerelease(left.prerelease, right.prerelease);
}

function isDaemonOlder(hello: HelloResult): boolean {
  if (hello.protocol !== PROTOCOL) {
    return hello.protocol < PROTOCOL;
  }
  const order = compareSemver(hello.version, version);
  return order !== undefined && order < 0;
}

function incompatible(
  hello: HelloResult,
  layout: Layout
): ProcessMismatchError {
  const action = isDaemonOlder(hello)
    ? "upgrade it with `marbles start` (or stop it with `marbles stop`)"
    : "stop it with `marbles stop` first";
  return new ProcessMismatchError(
    `the Marbles process for ${layout.marblesDir} runs version ${hello.version} (protocol ${hello.protocol}); this client (${version}) requires protocol ${PROTOCOL}; ${action}`
  );
}

const activeRunsPageSchema = z.object({
  items: z.array(z.unknown()),
  total: z.int().nonnegative(),
});

async function activeRunsCount(
  opened: Opened,
  timeoutMs: number
): Promise<number | undefined> {
  try {
    const raw = await within(
      opened.channel.request("runs.list", {
        query: {
          limit: 1,
          status: ["running"],
        },
      }),
      Math.min(timeoutMs, ANSWER_TIMEOUT_MS),
      "checking active runs on the Marbles process"
    );
    const parsed = activeRunsPageSchema.safeParse(raw);
    return parsed.success ? parsed.data.total : undefined;
  } catch {
    return undefined;
  }
}

function incompatibleBusy(
  hello: HelloResult,
  layout: Layout,
  activeRuns: number | undefined
): ProcessMismatchError {
  const activity =
    activeRuns === undefined
      ? "could not be verified as idle"
      : `has ${String(activeRuns)} active ${activeRuns === 1 ? "run" : "runs"}`;
  return new ProcessMismatchError(
    `the Marbles process for ${layout.marblesDir} runs older version ${hello.version} (protocol ${hello.protocol}) and ${activity}; this client (${version}, protocol ${PROTOCOL}) did not replace it to avoid interrupting work; wait for active runs to finish or stop it with \`marbles stop\` first`
  );
}

export async function stopProcess(
  options: StopProcessOptions
): Promise<HelloResult | undefined> {
  const { layout, timeoutMs = STOP_PROCESS_TIMEOUT_MS } = options;
  const found = await tryOpen(layout, Math.min(timeoutMs, ANSWER_TIMEOUT_MS));
  if (!found) {
    if (daemonAlive(layout)) {
      throw new ProcessTimeoutError(
        `the Marbles process for ${layout.marblesDir} did not answer on ${layout.socket}`
      );
    }
    return undefined;
  }
  await stopOpened(found, layout, timeoutMs, () =>
    options.onStopping?.(found.hello)
  );
  return found.hello;
}

export interface StopProcessOptions {
  readonly layout: Layout;
  readonly onStopping?: (hello: HelloResult) => void;
  readonly timeoutMs?: number;
}

function sameStore(opened: Opened, layout: Layout): Opened {
  if (opened.hello.artifacts === layout.artifacts) {
    return opened;
  }
  opened.channel.close();
  throw new ProcessMismatchError(
    `the Marbles process for ${layout.marblesDir} keeps artifacts in ${opened.hello.artifacts}, not ${layout.artifacts}; stop it with \`marbles stop\` to start one with the other store`,
    "store_mismatch"
  );
}

async function stopOpened(
  { channel, hello }: Opened,
  layout: Layout,
  timeoutMs: number,
  onAgreed?: () => void
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const left = (): number => Math.max(0, deadline - Date.now());
  try {
    await within(
      channel.request(DAEMON_METHODS.shutdown),
      Math.min(timeoutMs, ANSWER_TIMEOUT_MS),
      "asking the Marbles process to stop"
    );
    onAgreed?.();
    await within(channel.closed, left(), "stopping the Marbles process");
  } finally {
    channel.close();
  }
  await waitUntil(
    () => !claimedBy(layout, hello.pid),
    left(),
    "the Marbles process's exit"
  );
}

async function dialUntil(
  options: ConnectOptions,
  timeoutMs: number
): Promise<Opened> {
  const { layout } = options;
  const deadline = Date.now() + timeoutMs;
  let spawned: SpawnedDaemon | undefined;
  let checkedStartupFailure = false;
  let startupFailure: string | undefined;
  for (;;) {
    const channel = await tryOpen(
      layout,
      Math.max(RETRY_MS, deadline - Date.now())
    );
    if (channel) {
      return channel;
    }
    if (
      !checkedStartupFailure &&
      spawned !== undefined &&
      spawned.child.exitCode !== null &&
      !daemonAlive(layout)
    ) {
      checkedStartupFailure = true;
      startupFailure = readStartupFailure(spawned);
      if (startupFailure !== undefined && !daemonClaimed(layout)) {
        throw new DaemonCommandError("not_ready", startupFailure);
      }
    }
    if (spawned === undefined && !daemonAlive(layout)) {
      spawned = startDetachedDaemon(options);
    }
    if (Date.now() > deadline) {
      throw startupFailure === undefined
        ? new ProcessTimeoutError(
            `the Marbles process did not answer on ${layout.socket} (see ${layout.daemonLog})`
          )
        : new DaemonCommandError("not_ready", startupFailure);
    }
    await sleep(RETRY_MS);
  }
}

async function tryOpen(
  layout: Layout,
  timeoutMs: number
): Promise<Opened | undefined> {
  try {
    return await open(layout, timeoutMs);
  } catch {
    return undefined;
  }
}

async function waitUntil(
  condition: () => boolean,
  timeoutMs: number,
  what: string
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new ProcessTimeoutError(`${what} timed out`);
    }
    await sleep(RETRY_MS);
  }
}

function clientOver(
  { channel, hello, sendSub, subscriptions }: Opened,
  layout: Layout
): MarblesClient {
  async function command<K extends CommandMethod>(
    method: K,
    input: CommandWireInput<K>
  ): Promise<CommandResult<K>> {
    return parseCommandResult(method, await channel.request(method, input));
  }
  let closedByUs = false;
  return {
    attach: (source, options = {}) =>
      command("workspaces.attach", {
        ...(options.exactSource ? { exactSource: true } : {}),
        ...(options.setup === undefined ? {} : { setup: options.setup }),
        ...(options.triggers === undefined
          ? {}
          : { triggers: options.triggers }),
        root: options.root ?? process.cwd(),
        source,
      }),
    close() {
      closedByUs = true;
      channel.close();
    },
    closed: channel.closed.then((reason) =>
      explainDisconnect(layout, hello, reason, closedByUs)
    ),
    command,
    async detach(id) {
      await command("workspaces.detach", { id });
    },
    hello,
    reload: (id) => command("workspaces.reload", { id }),
    async shutdown() {
      await channel.request(DAEMON_METHODS.shutdown);
    },
    subscribe(id, handlers) {
      let set = subscriptions.get(id);
      if (!set) {
        set = new Set();
        subscriptions.set(id, set);
        sendSub(DAEMON_METHODS.subscribe, id);
      }
      set.add(handlers);
      return () => {
        const current = subscriptions.get(id);
        current?.delete(handlers);
        if (current?.size === 0) {
          subscriptions.delete(id);
          sendSub(DAEMON_METHODS.unsubscribe, id);
        }
      };
    },
    workspace: (summary) => remoteWorkspace(command, summary, layout),
    async workspaces() {
      const items: WorkspaceSummary[] = [];
      let cursor: number | undefined;
      for (;;) {
        const page = await command("workspaces.list", {
          ...(cursor === undefined ? {} : { cursor }),
          hostedOnly: true,
        });
        items.push(...page.items);
        if (
          page.nextCursor === undefined ||
          (cursor !== undefined && page.nextCursor <= cursor)
        ) {
          return items;
        }
        cursor = page.nextCursor;
      }
    },
  };
}

type CommandCaller = <K extends CommandMethod>(
  method: K,
  input: CommandWireInput<K>
) => Promise<CommandResult<K>>;

const TASK_ERROR_CODE_SET: ReadonlySet<string> = new Set(TASK_ERROR_CODES);

function asTaskError(error: unknown): unknown {
  if (
    error instanceof RemoteError &&
    error.code !== undefined &&
    TASK_ERROR_CODE_SET.has(error.code)
  ) {
    const refusal = new TaskError(error.code as TaskErrorCode, "");
    refusal.message = error.message;
    return refusal;
  }
  return error;
}

function mapTaskPage<T>(page: {
  readonly items: readonly { readonly task: T }[];
  readonly nextCursor?: number;
  readonly total: number;
}) {
  return {
    items: page.items.map(({ task }) => task),
    ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
    total: page.total,
  };
}

const REMOTE_TASKS: {
  readonly [K in TaskCommandKind]: (
    command: CommandCaller,
    workspace: string,
    taskCommand: TaskCommand<K>
  ) => Promise<TaskCommandResult<K>>;
} = {
  create: async (command, workspace, { tasks }) =>
    (await command("tasks.create", { tasks: [...tasks], workspace })).tasks,
  dependencies: async (command, workspace, { id }) => {
    const { dependents, dependsOn } = await command("tasks.dependencies", {
      id,
      workspace,
    });
    return { dependents, dependsOn };
  },
  get: async (command, workspace, { depth, id }) =>
    (
      await command("tasks.get", {
        ...(depth === undefined ? {} : { depth }),
        id,
        workspace,
      })
    ).item.task,
  inspect: async (command, workspace, { depth, id }) => {
    const { item } = await command("tasks.get", {
      ...(depth === undefined ? {} : { depth }),
      id,
      relations: true,
      workspace,
    });
    return {
      ...item.task,
      dependents: item.dependents ?? [],
      dependsOn: item.dependsOn ?? [],
    };
  },
  list: async (command, workspace, { query }) =>
    mapTaskPage(await command("tasks.list", { query, workspace })),
  ready: async (command, workspace, { query }) =>
    mapTaskPage(await command("tasks.ready", { query, workspace })),
  remove: (command, workspace, { expectedRevision, id }) =>
    command("tasks.remove", {
      ...(expectedRevision === undefined ? {} : { expectedRevision }),
      id,
      workspace,
    }),
  update: async (command, workspace, { updates }) =>
    (await command("tasks.update", { updates: [...updates], workspace })).tasks,
};

async function runRemoteTask<K extends TaskCommandKind>(
  command: CommandCaller,
  workspace: string,
  taskCommand: TaskCommand<K>
): Promise<TaskCommandResult<K>> {
  const run: (
    command: CommandCaller,
    workspace: string,
    taskCommand: TaskCommand<K>
  ) => Promise<TaskCommandResult<K>> = REMOTE_TASKS[taskCommand.kind];
  try {
    return await run(command, workspace, taskCommand);
  } catch (error) {
    throw asTaskError(error);
  }
}

function remoteWorkspace(
  command: CommandCaller,
  { config, id, root }: Pick<WorkspaceSummary, "config" | "id" | "root">,
  layout: Layout
): WorkspaceConnection {
  const send = async <K extends CommandMethod>(
    method: K,
    input: CommandWireInput<K>
  ): Promise<void> => {
    await command(method, input);
  };
  return {
    actions: {
      answer: (entryId, answer, options) =>
        send("feed.answer", {
          answer,
          entryId,
          ...(options?.expectedRevision === undefined
            ? {}
            : { expectedRevision: options.expectedRevision }),
          ...(options?.suspensionId === undefined
            ? {}
            : { suspensionId: options.suspensionId }),
          workspace: id,
        }),
      launch: async (name, input) =>
        (
          await command("runs.launch", {
            ...(input === undefined ? {} : { input }),
            name,
            workspace: id,
          })
        ).runId,
      runs: {
        cancel: (runId) => send("runs.abort", { runId, workspace: id }),
        deleteTrigger: (triggerId) =>
          send("triggers.delete", { triggerId, workspace: id }),
        pause: (runId, stepId) =>
          send("runs.pause", { runId, stepId, workspace: id }),
        resume: (runId, stepId, prompt) =>
          send("runs.resume", {
            ...(prompt === undefined ? {} : { prompt }),
            runId,
            stepId,
            workspace: id,
          }),
        send: (runId, stepId, input) =>
          send("runs.send", { ...input, runId, stepId, workspace: id }),
        setTriggerEnabled: (triggerId, enabled) =>
          send("triggers.setEnabled", { enabled, triggerId, workspace: id }),
        steer: (runId, stepId, prompt) =>
          send("runs.steer", { prompt, runId, stepId, workspace: id }),
        stopActivity: (sessionId, activityId) =>
          send("activities.stop", { activityId, sessionId, workspace: id }),
        stream: (runId, signal) =>
          runOutputStream(layout.marblesDir, runId, signal),
        toolOutputs: async (sessionId, toolCallIds) =>
          (
            await command("sessions.toolOutputs", {
              sessionId,
              toolCallIds: [...toolCallIds],
              workspace: id,
            })
          ).outputs,
      },
    },
    cancelRun: (runId) => command("runs.cancel", { runId, workspace: id }),
    config,
    describe: () => command("workspaces.describe", { id }),
    dispatchAgent: (options) =>
      command("runs.dispatchAgent", { ...options, workspace: id }),
    dispatchWorkflow: (name, input, options) =>
      command("runs.dispatchWorkflow", {
        ...(input === undefined ? {} : { input }),
        ...(options?.key === undefined ? {} : { key: options.key }),
        name,
        workspace: id,
      }),
    async getRun(runId) {
      const {
        item: { workspaceId: _workspaceId, ...info },
      } = await command("runs.get", { id: runId, workspace: id });
      return info;
    },
    id,
    async listRuns(query = {}) {
      const page = await command("runs.list", { query, workspace: id });
      return {
        items: page.items.map(
          ({ record: _record, workspaceId: _workspaceId, ...summary }) =>
            summary
        ),
        ...(page.nextCursor === undefined
          ? {}
          : { nextCursor: page.nextCursor }),
        total: page.total,
      };
    },
    providerUsage: (options) =>
      command("provider.usage", {
        ...(options?.force === undefined ? {} : { force: options.force }),
        workspace: id,
      }),
    roll: (name, input) =>
      command("runs.roll", {
        ...(input === undefined ? {} : { input }),
        name,
        workspace: id,
      }),
    root,
    snapshot: () => command("dashboard.snapshot", { workspace: id }),
    tasks: (taskCommand) => runRemoteTask(command, id, taskCommand),
  };
}
