import {
  type ChildProcess,
  type ExecFileOptions,
  execFile,
} from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  join,
  resolve as resolvePath,
  sep,
} from "node:path";
import {
  FOUNDRY_PROCESSES_DIR_ENV,
  FOUNDRY_ROOT_DIR,
  FOUNDRY_ROOT_ENV,
  resolveFoundryPaths,
} from "@foundry/core/paths";
import { writePrivateFileAtomic } from "./atomic-file";
import {
  compareStarts,
  groupIdTaken,
  groupMembers,
  groupState,
  lookProcesses,
  type ProcessIdentity,
  type ProcessLookup,
  processAlive,
  type SeenProcess,
  thisProcess,
} from "./process-identity";

export interface SpawnRecord {
  readonly group: boolean;
  readonly members?: readonly ProcessIdentity[];
  readonly owner?: ProcessIdentity;
  readonly pid: number;
  readonly started: string;
}

export const SPAWN_RECORD_ENV = "FOUNDRY_TEST_SPAWN_RECORD";
export const SPAWN_OWNER_ENV = "FOUNDRY_TEST_SPAWN_OWNER";

export interface SpawnRecordOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly lookup?: ProcessLookup;
  readonly recovery?: boolean;
}

let recoveryEnabled = true;

export function setSpawnRecovery(enabled: boolean): void {
  recoveryEnabled = enabled;
}

export function spawnRecoveryDirectory({
  env = process.env,
  recovery = true,
}: Pick<SpawnRecordOptions, "env" | "recovery"> = {}): string | undefined {
  if (!(recovery && recoveryEnabled)) {
    return;
  }
  const processesDir = named(env[FOUNDRY_PROCESSES_DIR_ENV]);
  if (processesDir !== undefined) {
    return resolvePath(processesDir);
  }
  let root = named(env[FOUNDRY_ROOT_ENV]);
  if (root === undefined) {
    if (named(env.VITEST) !== undefined) {
      return;
    }
    root = join(homedir(), FOUNDRY_ROOT_DIR);
  }
  return resolveFoundryPaths(resolvePath(root), sep).processes;
}

let reported = false;

export function spawnRecordEnvironment(
  env: Readonly<Record<string, string | undefined>> = process.env
): Record<string, string> {
  const carried: Record<string, string> = {};
  for (const name of [
    SPAWN_RECORD_ENV,
    SPAWN_OWNER_ENV,
    FOUNDRY_ROOT_ENV,
    FOUNDRY_PROCESSES_DIR_ENV,
  ]) {
    const value = env[name];
    if (value !== undefined && value !== "") {
      carried[name] = value;
    }
  }
  return carried;
}

export function notPrivate(
  path: string,
  kind: "directory" | "file"
): string | undefined {
  let stats: ReturnType<typeof lstatSync>;
  try {
    stats = lstatSync(path);
  } catch (error) {
    return `${path} cannot be read: ${String(error)}`;
  }
  if (stats.isSymbolicLink()) {
    return `${path} is a symbolic link`;
  }
  if (kind === "directory" ? !stats.isDirectory() : !stats.isFile()) {
    return `${path} is not a ${kind}`;
  }
  if (process.getuid !== undefined && stats.uid !== process.getuid()) {
    return `${path} belongs to another user`;
  }
  if (stats.mode % 0o100 !== 0) {
    return `${path} is open to group or others (mode ${(stats.mode % 0o1000).toString(8)})`;
  }
}

export function recordSpawned(
  pid: number | undefined,
  group: boolean,
  options: SpawnRecordOptions = {}
): void {
  recordInto(pid, group, options);
}

function recordInto(
  pid: number | undefined,
  group: boolean,
  options: SpawnRecordOptions
): string | undefined {
  const { env = process.env, lookup = RECORD_LOOKUP } = options;
  const all = named(env[SPAWN_RECORD_ENV]);
  const recovery = spawnRecoveryDirectory(options);
  if ((all === undefined && recovery === undefined) || pid === undefined) {
    return;
  }
  try {
    return write(pid, group, all, recovery, lookup);
  } catch (error) {
    if (!reported) {
      reported = true;
      reportLine(
        `could not record process ${String(pid)} in ${[all, recovery].filter(Boolean).join(" and ")}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
}

export function recordChild(
  child: Pick<ChildProcess, "once" | "pid">,
  group = false,
  options: SpawnRecordOptions = {}
): void {
  const started = recordInto(child.pid, group, options);
  const recovery = spawnRecoveryDirectory(options);
  const { pid } = child;
  if (recovery !== undefined && pid !== undefined && started !== undefined) {
    child.once("exit", () => {
      const path = recordPath(recovery, pid);
      try {
        forgetRecord(path, { pid, started });
      } catch (error) {
        reportLine(
          `could not remove the recovery record ${path} of process ${String(pid)}, which has exited; it is kept for a later recovery: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    });
  }
}

export interface ProcessGroupOps {
  kill(target: number, signal: NodeJS.Signals | 0): void;
  members(pgid: number): ReadonlyMap<number, SeenProcess> | undefined;
  report?(line: string): void;
  sleep(ms: number): Promise<void>;
  write?(path: string, text: string): void;
}

export interface GroupStopResult {
  readonly emptied: boolean;
  readonly saved: boolean;
}

export interface RecordGroupOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly graceMs?: number;
  readonly killMs?: number;
  readonly recovery?: boolean;
  readonly signal?: AbortSignal;
  readonly system?: ProcessGroupOps;
}

const GROUP_GRACE_MS = 2000;
const GROUP_KILL_MS = 1000;
const GROUP_POLL_MS = 50;

const RECORD_LOOKUP: ProcessLookup = {
  alive: (pid) => processAlive(pid),
  look: (pids) => lookProcesses(pids),
};

const PROCESS_GROUP_OPS: ProcessGroupOps = {
  kill: (target, signal) => process.kill(target, signal),
  members: groupMembers,
  sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
};

export function recordGroup(
  child: Pick<ChildProcess, "exitCode" | "once" | "pid" | "signalCode">,
  options: RecordGroupOptions = {}
): () => Promise<GroupStopResult> {
  const { pid } = child;
  const started = recordInto(pid, true, options);
  if (pid === undefined) {
    return () => Promise.resolve({ emptied: true, saved: true });
  }
  const recovery = spawnRecoveryDirectory(options);
  const system = options.system ?? PROCESS_GROUP_OPS;
  const record = recovery === undefined ? undefined : recordPath(recovery, pid);
  let reaped = false;
  const held = (): boolean =>
    !reaped && child.exitCode === null && child.signalCode === null;
  let saved = true;
  let told = false;
  const save = (
    members: ReadonlyMap<number, SeenProcess> | undefined
  ): void => {
    if (record === undefined) {
      return;
    }
    if (members === undefined) {
      saved = false;
      return;
    }
    if (!saveMembers(pid, started ?? null, record, members, system)) {
      saved = false;
    }
  };
  let stopping: Promise<GroupStopResult> | undefined;
  let onAbort: (() => void) | undefined;
  const stop = (): Promise<GroupStopResult> => {
    stopping ??= stopGroup(pid, system, {
      graceMs: options.graceMs ?? GROUP_GRACE_MS,
      held,
      killMs: options.killMs ?? GROUP_KILL_MS,
      leader: { pid, started: started ?? null },
      save,
      unlisted: () => {
        if (!told) {
          told = true;
          (system.report ?? reportLine)(
            `the members of group ${String(pid)} could not be listed; ${held() ? "its own unreaped leader proves the group, so it is signalled without them, and they are not written down" : "its leader is reaped, so nothing proves the group still its: not signalled, its recovery record kept"}`
          );
        }
      },
    })
      .then((emptied) => {
        if (emptied && record !== undefined && started !== undefined) {
          forgetRecord(record, { pid, started });
        }
        return { emptied, saved };
      })
      .finally(() => {
        if (onAbort !== undefined) {
          options.signal?.removeEventListener("abort", onAbort);
        }
      });
    return stopping;
  };
  if (options.signal !== undefined) {
    if (options.signal.aborted) {
      stop().catch(() => false);
    } else {
      onAbort = () => {
        stop().catch(() => false);
      };
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
  }
  child.once("exit", () => {
    reaped = true;
    stop().catch(() => false);
  });
  return stop;
}

const hasProcessExited = (
  child: Pick<ChildProcess, "exitCode" | "signalCode">
): boolean => child.exitCode !== null || child.signalCode !== null;

function waitChildExit(
  child: Pick<ChildProcess, "exitCode" | "off" | "once" | "signalCode">,
  timeoutMs: number
): Promise<boolean> {
  if (hasProcessExited(child)) {
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const done = (exited: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      child.off("exit", onExit);
      child.off("close", onExit);
      resolve(exited);
    };
    const onExit = () => done(true);
    const timer = setTimeout(() => done(hasProcessExited(child)), timeoutMs);
    timer.unref();
    child.once("exit", onExit);
    child.once("close", onExit);
    if (hasProcessExited(child)) {
      done(true);
    }
  });
}

export function recordManagedProcess(
  child: Pick<
    ChildProcess,
    "exitCode" | "kill" | "off" | "once" | "pid" | "signalCode"
  >,
  options: RecordGroupOptions = {}
): () => Promise<GroupStopResult> {
  if (process.platform !== "win32") {
    return recordGroup(child, options);
  }
  if (child.pid === undefined) {
    return () => Promise.resolve({ emptied: true, saved: true });
  }
  recordChild(child, false, options);
  const graceMs = options.graceMs ?? GROUP_GRACE_MS;
  const killMs = options.killMs ?? GROUP_KILL_MS;
  let stopping: Promise<GroupStopResult> | undefined;
  let onAbort: (() => void) | undefined;
  const detach = () => {
    if (onAbort) {
      options.signal?.removeEventListener("abort", onAbort);
    }
  };
  const tryKill = (signal: NodeJS.Signals): boolean => {
    try {
      return child.kill(signal);
    } catch {
      return false;
    }
  };
  const stop = (): Promise<GroupStopResult> => {
    stopping ??= (async (): Promise<GroupStopResult> => {
      if (hasProcessExited(child)) {
        return { emptied: true, saved: true };
      }
      tryKill("SIGTERM");
      if (await waitChildExit(child, graceMs)) {
        return { emptied: true, saved: true };
      }
      if (!hasProcessExited(child)) {
        tryKill("SIGKILL");
      }
      return { emptied: await waitChildExit(child, killMs), saved: true };
    })().finally(detach);
    return stopping;
  };
  if (options.signal !== undefined) {
    if (options.signal.aborted) {
      stop().catch(() => false);
    } else {
      onAbort = () => {
        stop().catch(() => false);
      };
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
  }
  child.once("exit", detach);
  return stop;
}

interface GroupStop {
  readonly graceMs: number;
  readonly held: () => boolean;
  readonly killMs: number;
  readonly leader: ProcessIdentity;
  readonly save: (
    members: ReadonlyMap<number, SeenProcess> | undefined
  ) => void;
  readonly unlisted: () => void;
}

async function stopGroup(
  pgid: number,
  system: ProcessGroupOps,
  stop: GroupStop
): Promise<boolean> {
  if (!groupSignal(system, pgid, 0)) {
    return true;
  }
  const listed = system.members(pgid);
  let known = running(listed);
  const first = listing(listed, known, pgid, system, stop);
  if (first !== undefined) {
    return first;
  }
  if (known === undefined || known.size > 0) {
    stop.save(known);
  }
  for (const [signal, ms] of [
    ["SIGTERM", stop.graceMs],
    ["SIGKILL", stop.killMs],
  ] as const) {
    if (signal === "SIGKILL") {
      const proof = reproved(known, pgid, system, stop);
      if (typeof proof === "boolean") {
        return proof;
      }
      known = proof;
    }
    if (!groupSignal(system, pgid, signal)) {
      return true;
    }
    if (await emptiedWithin(system, pgid, ms)) {
      return true;
    }
  }
  return false;
}

function reproved(
  known: ReadonlyMap<number, SeenProcess> | undefined,
  pgid: number,
  system: ProcessGroupOps,
  stop: GroupStop
): boolean | ReadonlyMap<number, SeenProcess> | undefined {
  const listedNow = system.members(pgid);
  const now = running(listedNow);
  const settled = listing(listedNow, now, pgid, system, stop);
  if (settled !== undefined) {
    return settled;
  }
  if (!(stop.held() || (now !== undefined && provedIn(known, now)))) {
    return false;
  }
  if (now === undefined) {
    return known;
  }
  stop.save(now);
  return now;
}

async function emptiedWithin(
  system: ProcessGroupOps,
  pgid: number,
  ms: number
): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (!groupSignal(system, pgid, 0)) {
      return true;
    }
    if (Date.now() >= deadline) {
      break;
    }
    await system.sleep(GROUP_POLL_MS);
  }
  return groupState(system.members(pgid), true) === "empty";
}

function listing(
  listed: ReadonlyMap<number, SeenProcess> | undefined,
  known: ReadonlyMap<number, SeenProcess> | undefined,
  pgid: number,
  system: ProcessGroupOps,
  stop: GroupStop
): boolean | undefined {
  if (reused(known, pgid, stop)) {
    return true;
  }
  const state = groupState(listed, true);
  if (state === "empty") {
    return true;
  }
  if (listed === undefined) {
    stop.unlisted();
    return stop.held() ? undefined : false;
  }
  if (state === "unknown" && !stop.held()) {
    reportUntold(system, pgid);
    return false;
  }
}

function reportUntold(system: ProcessGroupOps, pgid: number): void {
  (system.report ?? reportLine)(
    `group ${String(pgid)} is not listed but a signal still reaches it; not signalled, its recovery record kept for the next start`
  );
}

function reused(
  members: ReadonlyMap<number, SeenProcess> | undefined,
  pgid: number,
  stop: GroupStop
): boolean {
  return groupIdTaken(stop.leader, members?.get(pgid), !stop.held());
}

function running(
  members: ReadonlyMap<number, SeenProcess> | undefined
): ReadonlyMap<number, SeenProcess> | undefined {
  return members === undefined
    ? undefined
    : new Map([...members].filter(([, seen]) => seen.exited !== true));
}

function provedIn(
  known: ReadonlyMap<number, SeenProcess> | undefined,
  now: ReadonlyMap<number, SeenProcess>
): boolean {
  return [...(known ?? [])].some(([pid, seen]) => {
    const found = now.get(pid);
    return (
      found !== undefined &&
      compareStarts(found.started, seen.started) === "same"
    );
  });
}

function saveMembers(
  pgid: number,
  leaderStarted: string | null,
  path: string,
  members: ReadonlyMap<number, SeenProcess>,
  system: ProcessGroupOps
): boolean {
  let failure: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const record = JSON.parse(readFileSync(path, "utf8")) as SpawnRecord;
      if (
        record.pid !== pgid ||
        (leaderStarted !== null &&
          (typeof record.started !== "string" ||
            compareStarts(record.started, leaderStarted) !== "same"))
      ) {
        return false;
      }
      const known = record.members ?? [];
      const added = [...members]
        .filter(([pid, seen]) =>
          known.every(
            (member) =>
              member.pid !== pid ||
              compareStarts(member.started, seen.started) !== "same"
          )
        )
        .map(
          ([pid, seen]): ProcessIdentity => ({ pid, started: seen.started })
        );
      if (added.length > 0 || record.members === undefined) {
        (system.write ?? writePrivate)(
          path,
          JSON.stringify({ ...record, members: [...known, ...added] })
        );
      }
      return true;
    } catch (error) {
      failure = error;
    }
  }
  (system.report ?? reportLine)(
    `could not save the members of group ${String(pgid)} into its recovery record ${path}, so a start after this process died mid-stop could not prove them; stopping the group all the same: ${failure instanceof Error ? failure.message : String(failure)}`
  );
  return false;
}

function reportLine(line: string): void {
  process.stderr.write(`foundry: ${line}\n`);
}

function groupSignal(
  system: ProcessGroupOps,
  pgid: number,
  signal: NodeJS.Signals | 0
): boolean {
  try {
    system.kill(-pgid, signal);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export function recordPath(dir: string, pid: number): string {
  return join(dir, `${String(pid)}.json`);
}

function named(dir: string | undefined): string | undefined {
  return dir === undefined || dir === "" ? undefined : dir;
}

function write(
  pid: number,
  group: boolean,
  all: string | undefined,
  recovery: string | undefined,
  lookup: ProcessLookup
): string | undefined {
  for (const dir of [all, recovery]) {
    if (dir !== undefined) {
      privateDirectory(dir);
    }
  }
  const seen = lookup.look([pid]);
  if (seen === undefined) {
    throw new Error("ps could not say when it started");
  }
  const started = seen.get(pid)?.started;
  if (started === undefined) {
    if (lookup.alive(pid)) {
      throw new Error("it is not listed, yet a signal reaches it");
    }
    return;
  }
  const written = started;
  const record: SpawnRecord = { group, pid, started };
  if (all !== undefined) {
    writePrivate(recordPath(all, pid), JSON.stringify(record));
  }
  if (recovery !== undefined) {
    const owner: ProcessIdentity = thisProcess();
    writePrivate(
      recordPath(recovery, pid),
      JSON.stringify({ ...record, owner })
    );
  }
  return written;
}

function privateDirectory(dir: string): void {
  mkdirSync(dir, { mode: 0o700, recursive: true });
  const problem = notPrivate(dir, "directory");
  if (problem !== undefined) {
    throw new Error(problem);
  }
}

export interface RecordFiles {
  link(existing: string, path: string): void;
  read(path: string): string;
  remove(path: string): void;
  rename(from: string, to: string): void;
}

const RECORD_FILES: RecordFiles = {
  link: (existing, path) => linkSync(existing, path),
  read: (path) => readFileSync(path, "utf8"),
  remove: (path) => rmSync(path, { force: true }),
  rename: (from, to) => renameSync(from, to),
};

export function forgetRecord(
  path: string,
  identity: { readonly pid: number; readonly started: string },
  files: RecordFiles = RECORD_FILES
): void {
  const aside = join(
    dirname(path),
    `.${basename(path)}.${randomUUID()}.forget.json`
  );
  try {
    files.rename(path, aside);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw error;
  }
  let moved: Partial<SpawnRecord> | undefined;
  try {
    moved = JSON.parse(files.read(aside)) as Partial<SpawnRecord>;
  } catch {
    moved = undefined;
  }
  if (
    moved?.pid === identity.pid &&
    typeof moved.started === "string" &&
    compareStarts(moved.started, identity.started) === "same"
  ) {
    files.remove(aside);
    return;
  }
  try {
    files.link(aside, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return;
    }
    throw error;
  }
  files.remove(aside);
}

export function writePrivate(path: string, text: string): void {
  writePrivateFileAtomic(dirname(path), basename(path), text, {
    replaceSymlink: true,
  });
}

export function execFileRecorded(
  file: string,
  args: readonly string[],
  options: ExecFileOptions = {}
): Promise<{ readonly stderr: string; readonly stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      [...args],
      {
        ...options,
        encoding: "utf8",
        ...(options.env
          ? { env: { ...spawnRecordEnvironment(), ...options.env } }
          : {}),
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(Object.assign(error, { stderr, stdout }));
        } else {
          resolve({ stderr, stdout });
        }
      }
    );
    recordChild(child);
  });
}
