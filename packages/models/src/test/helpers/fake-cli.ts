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
const ignore = (): void => undefined;

type TargetStatus = "alive" | "dead" | "unknown";

interface LedgerEntry {
  readonly fixtureId: string;
  readonly pid: number;
  readonly started: string | null;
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

interface InspectionResult {
  readonly alive: VerifiedTarget[];
  readonly transientZombies: number;
  readonly unknown: VerifiedTarget[];
}

interface BatchTerminationResult {
  readonly surviving: number[];
  readonly unverified: number[];
}

export interface RemoveProcessOptions {
  readonly graceMs?: number;
  readonly killMs?: number;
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
  readonly closedFile: string;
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
  readonly watchDir?: boolean;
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
      parsed.pid !== process.pid
    ) {
      return {
        fixtureId: parsed.fixtureId,
        pid: parsed.pid,
        started: typeof parsed.started === "string" ? parsed.started : null,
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
  readonly pid: number;
  readonly seen: SeenProcess | undefined;
}): VerifiedTarget | undefined {
  const unreaped = isUnreaped(params.child);
  if (unreaped) {
    return {
      ...(params.child === undefined ? {} : { child: params.child }),
      pgid: params.seen?.pgid,
      pid: params.pid,
      started: params.seen?.started ?? params.entry?.started ?? null,
    };
  }
  if (
    params.seen === undefined ||
    params.seen.exited === true ||
    params.entry === undefined ||
    params.entry.started === null ||
    compareStarts(params.seen.started, params.entry.started) !== "same"
  ) {
    return undefined;
  }
  return {
    pgid: params.seen.pgid,
    pid: params.pid,
    started: params.entry.started,
  };
}

function collectVerifiedTargets(params: {
  readonly children: ReadonlyMap<number, ChildProcess>;
  readonly excludePids: ReadonlySet<number>;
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

function classifyTarget(
  target: VerifiedTarget,
  listed: ReadonlyMap<number, SeenProcess> | undefined
): TargetStatus {
  if (!processAlive(target.pid)) {
    return "dead";
  }
  if (listed === undefined) {
    return "unknown";
  }
  const found = listed.get(target.pid);
  if (found === undefined) {
    return processAlive(target.pid) ? "unknown" : "dead";
  }
  const unreaped = isUnreaped(target.child);
  if (found.exited === true) {
    return unreaped ? "alive" : "dead";
  }
  if (unreaped) {
    return "alive";
  }
  if (target.started === null) {
    return "unknown";
  }
  const comparison = compareStarts(found.started, target.started);
  if (comparison === "different") {
    return "dead";
  }
  return comparison === "same" ? "alive" : "unknown";
}

function inspectTargets(
  targets: ReadonlyMap<number, VerifiedTarget>
): InspectionResult {
  const reachable = [...targets.values()].filter((target) =>
    processAlive(target.pid)
  );
  if (reachable.length === 0) {
    return { alive: [], transientZombies: 0, unknown: [] };
  }
  const listed = lookProcesses(reachable.map((target) => target.pid));
  const alive: VerifiedTarget[] = [];
  const unknown: VerifiedTarget[] = [];
  let transientZombies = 0;

  for (const target of reachable) {
    const status = classifyTarget(target, listed);
    if (status === "alive") {
      alive.push(target);
    } else if (status === "unknown") {
      unknown.push(target);
    } else if (
      listed?.get(target.pid)?.exited === true &&
      processAlive(target.pid)
    ) {
      transientZombies += 1;
    }
  }

  return { alive, transientZombies, unknown };
}

async function waitUntilDead(
  targets: ReadonlyMap<number, VerifiedTarget>,
  timeoutMs: number
): Promise<{
  readonly alive: VerifiedTarget[];
  readonly unknown: VerifiedTarget[];
}> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const inspected = inspectTargets(targets);
    if (
      inspected.alive.length === 0 &&
      inspected.unknown.length === 0 &&
      inspected.transientZombies === 0
    ) {
      return { alive: [], unknown: [] };
    }
    if (Date.now() >= deadline) {
      return { alive: inspected.alive, unknown: inspected.unknown };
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
): Promise<BatchTerminationResult> {
  if (batch.targets.size === 0) {
    return { surviving: [], unverified: [] };
  }

  for (const pgid of batch.groups) {
    signalSafe(-pgid, "SIGTERM");
  }
  for (const target of batch.targets.values()) {
    signalSafe(target.pid, "SIGTERM");
  }

  const afterGrace = await waitUntilDead(batch.targets, graceMs);
  if (afterGrace.alive.length === 0 && afterGrace.unknown.length === 0) {
    return { surviving: [], unverified: [] };
  }

  if (afterGrace.alive.length > 0) {
    for (const pgid of batch.groups) {
      if (canKillGroup(pgid, afterGrace.alive, batch.targets)) {
        signalSafe(-pgid, "SIGKILL");
      }
    }
    for (const target of afterGrace.alive) {
      signalSafe(target.pid, "SIGKILL");
    }
  }

  const pendingMap = new Map<number, VerifiedTarget>(
    [...afterGrace.alive, ...afterGrace.unknown].map((target) => [
      target.pid,
      target,
    ])
  );
  const afterKill = await waitUntilDead(pendingMap, killMs);
  return {
    surviving: afterKill.alive.map((target) => target.pid),
    unverified: afterKill.unknown.map((target) => target.pid),
  };
}

function markClosed(closedFile: string | undefined): void {
  if (closedFile === undefined) {
    return;
  }
  try {
    writeFileSync(closedFile, "1", "utf8");
  } catch {
    ignore();
  }
}

function removeDirs(dirs: readonly (string | undefined)[]): void {
  for (const dir of dirs) {
    if (dir !== undefined) {
      rmSync(dir, { force: true, recursive: true });
    }
  }
}

function formatCleanupFailure(
  fixtureId: string,
  surviving: readonly number[],
  unverified: readonly number[]
): string {
  const details: string[] = [];
  if (surviving.length > 0) {
    details.push(`surviving PID(s): ${surviving.join(", ")}`);
  }
  if (unverified.length > 0) {
    details.push(`unverified PID(s): ${unverified.join(", ")}`);
  }
  return `Fixture ${fixtureId} failed cleanup (${details.join("; ")})`;
}

function createFixtureLifecycle(params: {
  readonly closedFile?: string;
  readonly fixtureId: string;
  readonly ledgerDir?: string;
  readonly ledgerFile?: string;
  readonly root?: string;
}) {
  const children = new Map<number, ChildProcess>();
  let removing: Promise<void> | undefined;

  const readFixtureLedger = (): Map<number, LedgerEntry> =>
    params.ledgerFile === undefined
      ? new Map()
      : readLedger(params.ledgerFile, params.fixtureId);

  const killSync = (): void => {
    markClosed(params.closedFile);
    const batch = collectVerifiedTargets({
      children,
      excludePids: new Set(),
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
  ): Promise<BatchTerminationResult> => {
    const processed = new Set<number>();
    const surviving = new Set<number>();
    const unverified = new Set<number>();
    for (let pass = 0; pass < 2; pass += 1) {
      const batch = collectVerifiedTargets({
        children,
        excludePids: processed,
        ledger: readFixtureLedger(),
      });
      for (const pid of batch.targets.keys()) {
        processed.add(pid);
      }
      if (batch.targets.size === 0) {
        break;
      }
      const result = await terminateVerifiedBatch(batch, graceMs, killMs);
      for (const pid of result.surviving) {
        surviving.add(pid);
      }
      for (const pid of result.unverified) {
        unverified.add(pid);
      }
    }
    return { surviving: [...surviving], unverified: [...unverified] };
  };

  const performRemove = async (
    options?: RemoveProcessOptions
  ): Promise<void> => {
    markClosed(params.closedFile);
    const result = await runTerminationPasses(
      options?.graceMs ?? DEFAULT_GRACE_MS,
      options?.killMs ?? DEFAULT_KILL_MS
    );
    if (result.surviving.length > 0 || result.unverified.length > 0) {
      throw new Error(
        formatCleanupFailure(
          params.fixtureId,
          result.surviving,
          result.unverified
        )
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

function createManagedFixture(
  name: string,
  options: { readonly maxLifetimeMs?: number; readonly pollMs?: number } = {}
) {
  const fixtureId = randomUUID();
  const root = makePrivateDir(`models-${name}-`);
  const ledgerDir = makePrivateDir("models-ledger-");
  const ledgerFile = join(ledgerDir, "pids.jsonl");
  const closedFile = join(ledgerDir, "closed");
  const maxLifetimeMs = options.maxLifetimeMs ?? DEFAULT_MAX_LIFETIME_MS;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const bin = join(root, name);
  const watchdog: ManagedCliWatchdog = {
    closedFile,
    fixtureId,
    ledgerFile,
    maxLifetimeMs,
    ownerPid: process.pid,
    pollMs,
    watchdogUrl: CHILD_WATCHDOG_URL,
  };
  const lifecycle = createFixtureLifecycle({
    closedFile,
    fixtureId,
    ledgerDir,
    ledgerFile,
    root,
  });
  return { bin, lifecycle, root, watchdog };
}

function writeExecWrapper(bin: string, argv: readonly string[]): void {
  const command = argv.map(shellQuote).join(" ");
  writeFileSync(bin, `#!/bin/sh\nexec ${command} "$@"\n`, "utf8");
  chmodSync(bin, 0o755);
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
  const { bin, lifecycle, root, watchdog } = createManagedFixture(
    options.name,
    {
      ...(options.maxLifetimeMs === undefined
        ? {}
        : { maxLifetimeMs: options.maxLifetimeMs }),
      ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
    }
  );
  const watchdogConfig: TestChildWatchdogOptions = {
    closedFile: watchdog.closedFile,
    exitOnStdinEnd: options.exitOnStdinEnd ?? false,
    fixtureId: watchdog.fixtureId,
    ledgerFile: watchdog.ledgerFile,
    maxLifetimeMs: watchdog.maxLifetimeMs,
    ownerPid: watchdog.ownerPid,
    pollMs: watchdog.pollMs,
    ...(options.watchDir === false ? {} : { watchDir: root }),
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
  writeExecWrapper(bin, [process.execPath, scriptPath]);

  return {
    bin,
    fixtureId: watchdog.fixtureId,
    ledgerFile: watchdog.ledgerFile,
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
  name: "claude" | "codex"
): FakeCli {
  const { bin, lifecycle, root, watchdog } = createManagedFixture(name);
  writeExecWrapper(bin, [
    process.execPath,
    FAKE_CLI_FIXTURE,
    root,
    name,
    String(watchdog.ownerPid),
    watchdog.ledgerFile,
    watchdog.closedFile,
    watchdog.fixtureId,
    String(watchdog.maxLifetimeMs),
  ]);

  const configure = (value: Record<string, unknown>) =>
    writeFileSync(join(root, "config.json"), JSON.stringify(value));
  configure(config);

  return {
    bin,
    configure,
    env: () => {
      const file = join(root, "env.json");
      return existsSync(file)
        ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, string>)
        : undefined;
    },
    fixtureId: watchdog.fixtureId,
    ledgerFile: watchdog.ledgerFile,
    pids: lifecycle.pids,
    remove: lifecycle.remove,
    root,
    track: lifecycle.track,
  };
}

export function fakeCodexCli(config: Record<string, unknown> = {}): FakeCli {
  return fakeCli(config, "codex");
}

export function fakeClaudeCli(config: Record<string, unknown> = {}): FakeCli {
  return fakeCli({ reply: "hello from claude", ...config }, "claude");
}
