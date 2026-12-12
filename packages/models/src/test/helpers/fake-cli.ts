import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  compareStarts,
  groupMembers,
  lookProcesses,
  processAlive,
  type SeenProcess,
  thisProcess,
} from "@foundry/lib/node/process-identity";
import type { TestChildWatchdogOptions } from "../fixtures/child-watchdog";

const FAKE_CLI_FIXTURE = fileURLToPath(
  new URL("../fixtures/fake-cli.ts", import.meta.url)
);
const CHILD_WATCHDOG_URL = new URL(
  "../fixtures/child-watchdog.ts",
  import.meta.url
).href;

const DEFAULT_GRACE_MS = 300;
const DEFAULT_KILL_MS = 2000;
const DEFAULT_MAX_LIFETIME_MS = 30_000;
const DEFAULT_POLL_MS = 50;
const POLL_MS = 15;
const START_TOLERANCE_MS = 2000;
const ignore = (): void => undefined;

interface LedgerEntry {
  readonly createdAt: number;
  readonly fixtureId: string;
  readonly pid: number;
  readonly ppid: number;
}

interface VerifiedTarget {
  readonly child?: ChildProcess;
  readonly pgid: number | undefined;
  readonly pid: number;
  readonly started: string | null;
}

interface VerifiedBatch {
  readonly groups: Set<number>;
  readonly targets: Map<number, VerifiedTarget>;
}

export interface RemoveProcessOptions {
  readonly graceMs?: number;
  readonly killMs?: number;
}

export interface FakeCliOptions {
  readonly maxLifetimeMs?: number;
}

export interface FakeCli {
  readonly bin: string;
  configure(config: Record<string, unknown>): void;
  env(): Record<string, string> | undefined;
  readonly fixtureId: string;
  readonly ledgerFile: string;
  pids(): number[];
  remove(options?: RemoveProcessOptions): Promise<void>;
  readonly root: string;
  track<T extends ChildProcess>(child: T): T;
}

export interface ManagedCliWatchdog {
  readonly fixtureId: string;
  readonly ledgerFile: string;
  readonly maxLifetimeMs: number;
  readonly ownerPid: number;
  readonly pollMs: number;
  readonly watchdogUrl: string;
}

export interface ManagedCliScriptOptions {
  readonly exitOnStdinEnd?: boolean;
  readonly maxLifetimeMs?: number;
  readonly name: string;
  readonly pollMs?: number;
  readonly script: string | ((watchdog: ManagedCliWatchdog) => string);
  readonly watchDir?: string | false;
}

export interface ManagedCliScript {
  readonly bin: string;
  readonly fixtureId: string;
  readonly ledgerFile: string;
  pids(): number[];
  remove(options?: RemoveProcessOptions): Promise<void>;
  readonly root: string;
  readonly scriptPath: string;
  track<T extends ChildProcess>(child: T): T;
  readonly watchdog: ManagedCliWatchdog;
}

const activeCleanups = new Set<() => void>();
let exitHookInstalled = false;
let cachedMyPgid: number | undefined;

function ensureExitHook(): void {
  if (exitHookInstalled) {
    return;
  }
  exitHookInstalled = true;
  process.once("exit", () => {
    for (const cleanup of [...activeCleanups]) {
      try {
        cleanup();
      } catch {
        ignore();
      }
    }
    activeCleanups.clear();
  });
}

function registerExitCleanup(cleanup: () => void): () => void {
  ensureExitHook();
  activeCleanups.add(cleanup);
  return () => {
    activeCleanups.delete(cleanup);
  };
}

function myPgid(): number | undefined {
  if (cachedMyPgid === undefined) {
    cachedMyPgid = lookProcesses([process.pid])?.get(process.pid)?.pgid;
  }
  return cachedMyPgid;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function makePrivateDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  return dir;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function signalSafe(target: number, signal: NodeJS.Signals): void {
  try {
    process.kill(target, signal);
  } catch {
    ignore();
  }
}

function isUnreaped(child: ChildProcess | undefined): boolean {
  return (
    child !== undefined && child.exitCode === null && child.signalCode === null
  );
}

function parsePsStartMs(started: string): number | undefined {
  if (!started.startsWith("ps:")) {
    return undefined;
  }
  const parsed = Date.parse(`${started.slice(3)} UTC`);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function parseLinuxStart(
  started: string
): { readonly boot: string; readonly ticks: bigint } | undefined {
  if (!started.startsWith("linux:")) {
    return undefined;
  }
  const rest = started.slice("linux:".length);
  const sep = rest.indexOf(":");
  if (sep === -1) {
    return undefined;
  }
  try {
    return {
      boot: rest.slice(0, sep),
      ticks: BigInt(rest.slice(sep + 1)),
    };
  } catch {
    return undefined;
  }
}

function matchesLedgerStart(
  seen: SeenProcess,
  entry: LedgerEntry,
  fixtureCreatedAt: number
): boolean {
  const psMs = parsePsStartMs(seen.started);
  if (psMs !== undefined) {
    return (
      psMs >= fixtureCreatedAt - START_TOLERANCE_MS &&
      psMs <= entry.createdAt + START_TOLERANCE_MS
    );
  }
  const linux = parseLinuxStart(seen.started);
  const selfStarted = thisProcess().started;
  const selfLinux =
    selfStarted === null ? undefined : parseLinuxStart(selfStarted);
  if (linux !== undefined && selfLinux !== undefined) {
    return linux.boot === selfLinux.boot && linux.ticks >= selfLinux.ticks;
  }
  return false;
}

function parseLedgerLine(
  line: string,
  fixtureId: string
): LedgerEntry | undefined {
  const trimmed = line.trim();
  if (!trimmed) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(trimmed) as Partial<LedgerEntry>;
    if (
      parsed.fixtureId === fixtureId &&
      typeof parsed.pid === "number" &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 1 &&
      parsed.pid !== process.pid &&
      typeof parsed.createdAt === "number"
    ) {
      return {
        createdAt: parsed.createdAt,
        fixtureId: parsed.fixtureId,
        pid: parsed.pid,
        ppid: typeof parsed.ppid === "number" ? parsed.ppid : 0,
      };
    }
  } catch {
    ignore();
  }
  return undefined;
}

function readLedger(
  ledgerFile: string,
  fixtureId: string
): Map<number, LedgerEntry> {
  const entries = new Map<number, LedgerEntry>();
  if (!existsSync(ledgerFile)) {
    return entries;
  }
  let raw: string;
  try {
    raw = readFileSync(ledgerFile, "utf8");
  } catch {
    return entries;
  }
  for (const line of raw.split("\n")) {
    const entry = parseLedgerLine(line, fixtureId);
    if (entry !== undefined) {
      entries.set(entry.pid, entry);
    }
  }
  return entries;
}

function collectCandidatePids(
  children: ReadonlyMap<number, ChildProcess>,
  ledger: ReadonlyMap<number, LedgerEntry>,
  excludePids: ReadonlySet<number>
): number[] {
  const candidatePids = new Set<number>();
  for (const pid of children.keys()) {
    if (pid > 1 && pid !== process.pid && !excludePids.has(pid)) {
      candidatePids.add(pid);
    }
  }
  for (const pid of ledger.keys()) {
    if (pid > 1 && pid !== process.pid && !excludePids.has(pid)) {
      candidatePids.add(pid);
    }
  }
  return [...candidatePids].filter((pid) => processAlive(pid));
}

function addGroupMembers(
  pgid: number,
  children: ReadonlyMap<number, ChildProcess>,
  targets: Map<number, VerifiedTarget>
): void {
  const members = groupMembers(pgid);
  for (const [memberPid, memberSeen] of members ?? []) {
    if (
      memberPid <= 1 ||
      memberPid === process.pid ||
      memberSeen.exited === true ||
      targets.has(memberPid)
    ) {
      continue;
    }
    const memberChild = children.get(memberPid);
    targets.set(memberPid, {
      ...(memberChild === undefined ? {} : { child: memberChild }),
      pgid: memberSeen.pgid,
      pid: memberPid,
      started: memberSeen.started,
    });
  }
}

function verifyCandidate(params: {
  readonly child: ChildProcess | undefined;
  readonly entry: LedgerEntry | undefined;
  readonly fixtureCreatedAt: number;
  readonly pid: number;
  readonly seen: SeenProcess | undefined;
}): VerifiedTarget | undefined {
  const unreaped = isUnreaped(params.child);
  if (params.seen?.exited === true && !unreaped) {
    return undefined;
  }
  const verified =
    unreaped ||
    (params.seen !== undefined &&
      params.entry !== undefined &&
      matchesLedgerStart(params.seen, params.entry, params.fixtureCreatedAt));
  if (!verified) {
    return undefined;
  }
  return {
    ...(params.child === undefined ? {} : { child: params.child }),
    pgid: params.seen?.pgid,
    pid: params.pid,
    started: params.seen?.started ?? null,
  };
}

function collectVerifiedTargets(params: {
  readonly children: ReadonlyMap<number, ChildProcess>;
  readonly excludePids: ReadonlySet<number>;
  readonly fixtureCreatedAt: number;
  readonly ledger: ReadonlyMap<number, LedgerEntry>;
}): VerifiedBatch {
  const livePids = collectCandidatePids(
    params.children,
    params.ledger,
    params.excludePids
  );
  const targets = new Map<number, VerifiedTarget>();
  const groups = new Set<number>();
  if (livePids.length === 0) {
    return { groups, targets };
  }

  const listed = lookProcesses(livePids);
  const currentPgid = myPgid();

  for (const pid of livePids) {
    const seen = listed?.get(pid);
    const verified = verifyCandidate({
      child: params.children.get(pid),
      entry: params.ledger.get(pid),
      fixtureCreatedAt: params.fixtureCreatedAt,
      pid,
      seen,
    });
    if (verified === undefined) {
      continue;
    }
    targets.set(pid, verified);
    if (
      seen !== undefined &&
      seen.pgid === pid &&
      seen.pgid > 1 &&
      seen.pgid !== currentPgid
    ) {
      groups.add(seen.pgid);
      addGroupMembers(seen.pgid, params.children, targets);
    }
  }

  return { groups, targets };
}

function isTargetSurviving(
  target: VerifiedTarget,
  listed: ReadonlyMap<number, SeenProcess> | undefined,
  options: {
    readonly includeZombies: boolean;
    readonly strictStartMatch: boolean;
  }
): boolean {
  const unreaped = isUnreaped(target.child);
  if (listed === undefined) {
    return unreaped;
  }
  const found = listed.get(target.pid);
  if (found === undefined) {
    return processAlive(target.pid) && unreaped;
  }
  if (found.exited === true) {
    return options.includeZombies || unreaped;
  }
  if (unreaped) {
    return true;
  }
  if (target.started === null) {
    return false;
  }
  const comparison = compareStarts(found.started, target.started);
  return options.strictStartMatch
    ? comparison === "same"
    : comparison !== "different";
}

function survivingTargets(
  targets: ReadonlyMap<number, VerifiedTarget>,
  options: {
    readonly includeZombies: boolean;
    readonly strictStartMatch: boolean;
  }
): VerifiedTarget[] {
  const aliveCandidates = [...targets.values()].filter((target) =>
    processAlive(target.pid)
  );
  if (aliveCandidates.length === 0) {
    return [];
  }
  const listed = lookProcesses(aliveCandidates.map((target) => target.pid));
  return aliveCandidates.filter((target) =>
    isTargetSurviving(target, listed, options)
  );
}

async function waitUntilDead(
  targets: ReadonlyMap<number, VerifiedTarget>,
  timeoutMs: number
): Promise<VerifiedTarget[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const remaining = survivingTargets(targets, {
      includeZombies: true,
      strictStartMatch: false,
    });
    if (remaining.length === 0) {
      return [];
    }
    if (Date.now() >= deadline) {
      return survivingTargets(targets, {
        includeZombies: false,
        strictStartMatch: true,
      });
    }
    await sleep(POLL_MS);
  }
}

function canKillGroup(
  pgid: number,
  provedSurvivors: readonly VerifiedTarget[],
  targets: ReadonlyMap<number, VerifiedTarget>
): boolean {
  const members = groupMembers(pgid);
  const leaderTarget = targets.get(pgid);
  const leaderSeen = members?.get(pgid);
  if (
    leaderTarget !== undefined &&
    leaderSeen !== undefined &&
    leaderSeen.exited !== true &&
    !isUnreaped(leaderTarget.child) &&
    leaderTarget.started !== null &&
    compareStarts(leaderSeen.started, leaderTarget.started) === "different"
  ) {
    return false;
  }
  if (leaderTarget !== undefined && isUnreaped(leaderTarget.child)) {
    return true;
  }
  if (members === undefined) {
    return false;
  }
  return provedSurvivors.some((survivor) => {
    const seen = members.get(survivor.pid);
    return (
      seen !== undefined &&
      seen.exited !== true &&
      (isUnreaped(survivor.child) ||
        (survivor.started !== null &&
          compareStarts(seen.started, survivor.started) === "same"))
    );
  });
}

async function terminateVerifiedBatch(
  batch: VerifiedBatch,
  graceMs: number,
  killMs: number
): Promise<number[]> {
  if (batch.targets.size === 0) {
    return [];
  }

  for (const pgid of batch.groups) {
    signalSafe(-pgid, "SIGTERM");
  }
  for (const target of batch.targets.values()) {
    signalSafe(target.pid, "SIGTERM");
  }

  const afterGrace = await waitUntilDead(batch.targets, graceMs);
  if (afterGrace.length === 0) {
    return [];
  }

  const survivorMap = new Map<number, VerifiedTarget>(
    afterGrace.map((target) => [target.pid, target])
  );
  for (const pgid of batch.groups) {
    if (canKillGroup(pgid, afterGrace, batch.targets)) {
      signalSafe(-pgid, "SIGKILL");
    }
  }
  for (const target of afterGrace) {
    signalSafe(target.pid, "SIGKILL");
  }

  const afterKill = await waitUntilDead(survivorMap, killMs);
  return afterKill.map((target) => target.pid);
}

function removeDirs(dirs: readonly (string | undefined)[]): void {
  for (const dir of dirs) {
    if (dir !== undefined) {
      rmSync(dir, { force: true, recursive: true });
    }
  }
}

function createFixtureLifecycle(params: {
  readonly fixtureId: string;
  readonly ledgerDir?: string;
  readonly ledgerFile?: string;
  readonly root?: string;
}) {
  const fixtureCreatedAt = Date.now();
  const children = new Map<number, ChildProcess>();
  let removing: Promise<void> | undefined;

  const readFixtureLedger = (): Map<number, LedgerEntry> =>
    params.ledgerFile === undefined
      ? new Map()
      : readLedger(params.ledgerFile, params.fixtureId);

  const killSync = (): void => {
    const batch = collectVerifiedTargets({
      children,
      excludePids: new Set(),
      fixtureCreatedAt,
      ledger: readFixtureLedger(),
    });
    for (const pgid of batch.groups) {
      signalSafe(-pgid, "SIGKILL");
    }
    for (const target of batch.targets.values()) {
      signalSafe(target.pid, "SIGKILL");
    }
    removeDirs([params.root, params.ledgerDir]);
  };

  const unregister = registerExitCleanup(killSync);

  const runTerminationPasses = async (
    graceMs: number,
    killMs: number
  ): Promise<number[]> => {
    const processed = new Set<number>();
    const survivors = new Set<number>();
    for (let pass = 0; pass < 2; pass += 1) {
      const batch = collectVerifiedTargets({
        children,
        excludePids: processed,
        fixtureCreatedAt,
        ledger: readFixtureLedger(),
      });
      for (const pid of batch.targets.keys()) {
        processed.add(pid);
      }
      if (batch.targets.size === 0) {
        if (pass === 0) {
          break;
        }
        continue;
      }
      const remaining = await terminateVerifiedBatch(batch, graceMs, killMs);
      for (const pid of remaining) {
        survivors.add(pid);
      }
    }
    return [...survivors];
  };

  const performRemove = async (
    options?: RemoveProcessOptions
  ): Promise<void> => {
    const survivors = await runTerminationPasses(
      options?.graceMs ?? DEFAULT_GRACE_MS,
      options?.killMs ?? DEFAULT_KILL_MS
    );
    if (survivors.length > 0) {
      throw new Error(
        `Fixture ${params.fixtureId} left surviving child process(es): ${survivors.join(", ")}`
      );
    }
    unregister();
    removeDirs([params.root, params.ledgerDir]);
  };

  return {
    pids: (): number[] => {
      const seen = new Set<number>();
      for (const pid of children.keys()) {
        seen.add(pid);
      }
      for (const pid of readFixtureLedger().keys()) {
        seen.add(pid);
      }
      return [...seen];
    },
    remove: (options?: RemoveProcessOptions): Promise<void> => {
      removing ??= performRemove(options);
      return removing;
    },
    track: <T extends ChildProcess>(child: T): T => {
      if (child.pid !== undefined) {
        children.set(child.pid, child);
      }
      return child;
    },
  };
}

export class ManagedProcessScope {
  private readonly lifecycle: ReturnType<typeof createFixtureLifecycle>;

  constructor() {
    this.lifecycle = createFixtureLifecycle({ fixtureId: randomUUID() });
  }

  track<T extends ChildProcess>(child: T): T {
    return this.lifecycle.track(child);
  }

  dispose(options?: RemoveProcessOptions): Promise<void> {
    return this.lifecycle.remove(options);
  }
}

export function createManagedCliScript(
  options: ManagedCliScriptOptions
): ManagedCliScript {
  const fixtureId = randomUUID();
  const root = makePrivateDir(`models-${options.name}-`);
  const ledgerDir = makePrivateDir("models-ledger-");
  const ledgerFile = join(ledgerDir, "pids.jsonl");
  const maxLifetimeMs = options.maxLifetimeMs ?? DEFAULT_MAX_LIFETIME_MS;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const watchdog: ManagedCliWatchdog = {
    fixtureId,
    ledgerFile,
    maxLifetimeMs,
    ownerPid: process.pid,
    pollMs,
    watchdogUrl: CHILD_WATCHDOG_URL,
  };
  const watchdogConfig: TestChildWatchdogOptions = {
    exitOnStdinEnd: options.exitOnStdinEnd ?? false,
    fixtureId,
    ledgerFile,
    maxLifetimeMs,
    ownerPid: process.pid,
    pollMs,
    ...(options.watchDir === false
      ? {}
      : { watchDir: options.watchDir ?? root }),
  };

  const body =
    typeof options.script === "function"
      ? options.script(watchdog)
      : options.script;
  const scriptPath = join(root, `${options.name}.mjs`);
  writeFileSync(
    scriptPath,
    `import { installTestChildWatchdog as __foundryInstallTestChildWatchdog } from ${JSON.stringify(CHILD_WATCHDOG_URL)};
__foundryInstallTestChildWatchdog(${JSON.stringify(watchdogConfig)});
${body}
`,
    "utf8"
  );
  chmodSync(scriptPath, 0o700);

  const bin = join(root, options.name);
  writeFileSync(
    bin,
    `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(scriptPath)} "$@"\n`,
    "utf8"
  );
  chmodSync(bin, 0o755);

  const lifecycle = createFixtureLifecycle({
    fixtureId,
    ledgerDir,
    ledgerFile,
    root,
  });

  return {
    bin,
    fixtureId,
    ledgerFile,
    pids: lifecycle.pids,
    remove: lifecycle.remove,
    root,
    scriptPath,
    track: lifecycle.track,
    watchdog,
  };
}

function fakeCli(
  config: Record<string, unknown>,
  name: "claude" | "codex",
  options: FakeCliOptions = {}
): FakeCli {
  const fixtureId = randomUUID();
  const root = makePrivateDir(`models-${name}-`);
  const ledgerDir = makePrivateDir("models-ledger-");
  const ledgerFile = join(ledgerDir, "pids.jsonl");
  const maxLifetimeMs = options.maxLifetimeMs ?? DEFAULT_MAX_LIFETIME_MS;
  const bin = join(root, name);

  writeFileSync(
    bin,
    `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(FAKE_CLI_FIXTURE)} ${shellQuote(root)} ${shellQuote(name)} ${shellQuote(String(process.pid))} ${shellQuote(ledgerFile)} ${shellQuote(fixtureId)} ${shellQuote(String(maxLifetimeMs))} "$@"\n`,
    "utf8"
  );
  chmodSync(bin, 0o755);

  const configure = (value: Record<string, unknown>) =>
    writeFileSync(join(root, "config.json"), JSON.stringify(value));
  configure(config);

  const lifecycle = createFixtureLifecycle({
    fixtureId,
    ledgerDir,
    ledgerFile,
    root,
  });

  return {
    bin,
    configure,
    env: () => {
      const file = join(root, "env.json");
      return existsSync(file)
        ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, string>)
        : undefined;
    },
    fixtureId,
    ledgerFile,
    pids: lifecycle.pids,
    remove: lifecycle.remove,
    root,
    track: lifecycle.track,
  };
}

export function fakeCodexCli(
  config: Record<string, unknown> = {},
  options?: FakeCliOptions
): FakeCli {
  return fakeCli({ reply: "hello from codex", ...config }, "codex", options);
}

export function fakeClaudeCli(
  config: Record<string, unknown> = {},
  options?: FakeCliOptions
): FakeCli {
  return fakeCli({ reply: "hello from claude", ...config }, "claude", options);
}

export function alive(pid: number): boolean {
  return processAlive(pid);
}
