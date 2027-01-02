import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { processAlive } from "@foundry/lib/node/process-identity";
import { queueRuns } from "@foundry/queue/store/tables";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readExecution } from "~/database/executions";
import {
  readDatabase,
  readStoredSchedules,
  recordedWorkspaces,
} from "~/database/open";
import { databasePath } from "~/paths";
import { connect, type MarblesClient } from "~/process/client";
import { type Daemon, type DaemonOptions, startDaemon } from "~/process/daemon";
import { readProcessGenerations } from "~/process/instance";
import { startedAt } from "~/process/spawned";
import { readStatus } from "~/process/status";
import { handClock } from "./helpers/clock";
import { exitedPid, seedExecution, withExecutions } from "./helpers/executions";
import {
  type GenerationFiles as Fixture,
  generationFiles,
  gone,
  logged,
  openGate as open,
  startSwitchingWorkspace,
  switchFrom as switchGeneration,
  whenLogged,
} from "./helpers/generation-switch";
import { testHome } from "./helpers/home";
import { outputLines } from "./helpers/output-lines";

const daemons: Daemon[] = [];

afterEach(async () => {
  await Promise.all(daemons.splice(0).map((daemon) => daemon.close()));
});

const zodPath = createRequire(import.meta.url).resolve("zod");
const NOT_HOSTED_OR_FOUND_RE = /^(not_hosted|not_found)$/;
const OPEN_STATUS = /^(running|suspended)$/;
const fixtureEntry = (name: string) =>
  join(import.meta.dirname, "fixtures", name);

async function withEnv<T>(
  vars: Readonly<Record<string, string>>,
  work: () => Promise<T>
): Promise<T> {
  for (const [k, v] of Object.entries(vars)) {
    process.env[k] = v;
  }
  try {
    return await work();
  } finally {
    for (const k of Object.keys(vars)) {
      delete process.env[k];
    }
  }
}

function writeWorkspace(
  baseDir: string,
  name: string,
  text: string,
  file = "marbles.config.ts"
): { readonly root: string; readonly source: string } {
  const root = join(baseDir, name);
  mkdirSync(root, { recursive: true });
  const source = join(root, file);
  writeFileSync(source, text);
  return { root, source };
}

function gatedSource(
  loading: string,
  release: string,
  body: string,
  guard?: string
): string {
  const wait = `writeFileSync(${JSON.stringify(loading)}, String(process.pid));\nwhile (!existsSync(${JSON.stringify(release)})) await new Promise((r) => setTimeout(r, 20));`;
  const block = guard
    ? `if (existsSync(${JSON.stringify(guard)})) {\n${wait}\n}`
    : wait;
  return `import { existsSync, writeFileSync } from "node:fs";\n${block}\n${body}\n`;
}

function moduleText(
  fixture: Pick<Fixture, "gates" | "log">,
  revision: number,
  {
    asking = false,
    broken = false,
    defaultLimit = 1,
    holding = false,
    suspending = false,
    strict = false,
    ticking = false,
  } = {}
): string {
  const holds = [1, 2]
    .map(
      (n) =>
        `export const hold${String(n)} = step("hold${String(n)}").do(async () => {\n  note("hold${String(n)}");\n  while (!existsSync(${JSON.stringify(join(fixture.gates, String(n)))})) await new Promise((r) => setTimeout(r, 50));\n  return process.pid;\n});`
    )
    .join("\n");
  return [
    'import { appendFileSync, existsSync } from "node:fs";',
    `export default { pools: { default: ${String(defaultLimit)} } };`,
    'import { observe, run, schedule, step, tasks } from "@foundry.sh/marbles";',
    `import { z } from ${JSON.stringify(zodPath)};`,
    broken ? 'throw new Error("boom in revision");' : "",
    `const note = (what) => appendFileSync(${JSON.stringify(fixture.log)}, what + " " + process.pid + "\\n");`,
    'export const where = step("where").do(() => { note("where"); return process.pid; });',
    holds,
    `export const asking = step("asking").do(async () => {\n  note("asking");\n  const answer = await run.ask.question({ title: "Go on?", choices: ["yes", "no"] });\n  note("answered");\n  return answer;\n});`,
    ticking
      ? `export const tick = step("tick").do(async () => {\n  appendFileSync(${JSON.stringify(fixture.log)}, "tick " + process.pid + " " + Date.now() + "\\n");\n  await new Promise((r) => setTimeout(r, 700));\n  appendFileSync(${JSON.stringify(fixture.log)}, "tock " + process.pid + " " + Date.now() + "\\n");\n});\nexport const tickSchedule = schedule(tick).every("1s");`
      : "",
    asking
      ? `export const scheduledAsk = step("scheduled-ask").do(async () => {\n  note("scheduled-ask");\n  const answer = await run.ask.question({ title: "Scheduled?", choices: ["yes", "no"] });\n  note("scheduled-answered");\n  return answer;\n});\nexport const scheduledAskSchedule = schedule(scheduledAsk).every("1s");`
      : "",
    holding
      ? `export const scheduledHold = step("scheduled-hold").do(async () => {\n  note("scheduled-hold");\n  while (!existsSync(${JSON.stringify(join(fixture.gates, "scheduled-hold"))})) await new Promise((r) => setTimeout(r, 50));\n  note("scheduled-held");\n  return process.pid;\n});\nexport const scheduledHoldSchedule = schedule(scheduledHold).every("1s");`
      : "",
    suspending
      ? `export const scheduledLate = step("scheduled-late").do(async () => {\n  note("scheduled-late");\n  while (!existsSync(${JSON.stringify(join(fixture.gates, "scheduled-late"))})) await new Promise((r) => setTimeout(r, 50));\n  const answer = await run.ask.question({ title: "Scheduled late?", choices: ["yes", "no"] });\n  note("scheduled-late-answered");\n  return answer;\n});\nexport const scheduledLateSchedule = schedule(scheduledLate).every("1s");`
      : "",
    'export const crash = step("crash").do(() => process.exit(1));',
    `export const late = step("late").do(async () => {\n  note("late");\n  while (!existsSync(${JSON.stringify(join(fixture.gates, "late"))})) await new Promise((r) => setTimeout(r, 50));\n  const answer = await run.ask.question({ title: "Late?", choices: ["yes", "no"] });\n  note("answered-late");\n  return answer;\n});`,
    `export const picky = step("picky").input(z.object({ n: ${strict ? "z.string()" : "z.number()"} })).do(async () => {\n  note("picky");\n  return await run.ask.question({ title: "Picky?", choices: ["yes", "no"] });\n});`,
    `export const seenObserver = observe(tasks, async function seen(event) {\n  for (const change of event.data.tasks) note("seen-" + ((await tasks.get(change.id))?.title ?? "-"));\n});\nexport const add = step("add").input(z.object({ title: z.string() })).do(async (input) => {\n  await tasks.create({ title: input.title });\n});`,
    `const revision = ${String(revision)};`,
    "",
  ].join("\n");
}

const spawnedCounts = new Map<string, number>();

function trackSpawnPrint(
  state: string,
  inner?: (line: string) => void
): (line: string) => void {
  spawnedCounts.set(state, 0);
  return (line: string) => {
    if (
      line.includes("[marbles] engine generation ") &&
      line.includes(" starting: ")
    ) {
      spawnedCounts.set(state, (spawnedCounts.get(state) ?? 0) + 1);
    }
    inner?.(line);
  };
}

function setUp({
  daemon = {},
  defaultLimit = 1,
  ticking = false,
}: {
  readonly daemon?: Partial<DaemonOptions>;
  readonly defaultLimit?: number;
  readonly ticking?: boolean;
} = {}) {
  const fixture = generationFiles(testHome({ providers: false }));
  return startSwitchingWorkspace(
    fixture,
    moduleText(fixture, 0, { defaultLimit, ticking }),
    {
      ...daemon,
      print: trackSpawnPrint(fixture.machine.marblesDir, daemon.print),
    },
    (started) => daemons.push(started)
  );
}

const stored = async (
  fixture: Pick<Fixture, "machine">,
  id: string
): Promise<boolean | undefined> =>
  (await recordedWorkspaces(fixture.machine.marblesDir)).find(
    (e) => e.id === id
  )?.hosted;

async function crashableDaemon(options: Parameters<typeof moduleText>[2] = {}) {
  const home = testHome({ providers: false });
  const fixture = generationFiles(home);
  writeFileSync(fixture.source, moduleText(fixture, 0, options));
  const child = spawn(process.execPath, [fixtureEntry("daemon-process.ts")], {
    env: home.env,
    stdio: ["ignore", "pipe", "inherit"],
  });
  home.track(child.pid, false);
  const lines = outputLines(child.stdout);
  await vi.waitFor(
    () => expect(lines.some((line) => line.startsWith("ready "))).toBe(true),
    { interval: 50, timeout: 60_000 }
  );
  return { child, fixture, lines };
}

async function crash(child: ReturnType<typeof spawn>): Promise<void> {
  const pid = child.pid ?? 0;
  expect(startedAt(pid)).not.toBeNull();
  const exited = new Promise((resolve) => child.once("exit", resolve));
  process.kill(pid, "SIGKILL");
  await exited;
}

const numbered = (fixture: Pick<Fixture, "machine">): number =>
  spawnedCounts.get(fixture.machine.marblesDir) ?? 0;

const switchFrom = (
  fixture: Fixture & { readonly client: MarblesClient },
  before: number,
  revision: number,
  options: Parameters<typeof moduleText>[2] = {}
): Promise<number> =>
  switchGeneration(
    fixture,
    before,
    revision,
    moduleText(fixture, revision, options)
  );

const readyOn = (
  fixture: { readonly client: MarblesClient },
  which: (pid: number) => boolean
): Promise<number> =>
  vi.waitFor(
    async () => {
      const [summary] = await fixture.client.workspaces();
      expect(summary?.state).toBe("ready");
      const pid = summary?.pid ?? 0;
      expect(which(pid)).toBe(true);
      return pid;
    },
    { interval: 200, timeout: 90_000 }
  );

async function restartAfterCrash(
  fixture: Pick<Fixture, "machine">,
  first: number
): Promise<{
  readonly client: MarblesClient;
  readonly daemon: Daemon;
  readonly pid: number;
}> {
  const daemon = await startDaemon({
    layout: fixture.machine,
    print: () => undefined,
  });
  daemons.push(daemon);
  const client = await connect({ layout: fixture.machine, start: false });
  const pid = await readyOn({ client }, (p) => p !== first && p > 0);
  return { client, daemon, pid };
}

const openEntry = (
  workspace: ReturnType<MarblesClient["workspace"]>,
  title?: string
): Promise<string> =>
  vi.waitFor(
    async () => {
      const { feed } = await workspace.snapshot();
      const entry = feed.find(
        (e) =>
          e.input?.status === "open" &&
          (title === undefined || e.body.includes(title))
      );
      expect(entry).toBeDefined();
      return entry?.id ?? "";
    },
    { interval: 100, timeout: 60_000 }
  );

async function executions(fixture: Pick<Fixture, "machine">, scope: string) {
  return (
    (await readDatabase(
      databasePath(fixture.machine.marblesDir),
      async (db) => {
        const runs = await db
          .select({ id: queueRuns.id })
          .from(queueRuns)
          .where(eq(queueRuns.scope, scope));
        const found = await Promise.all(
          runs.map((run) => readExecution(db, run.id, scope))
        );
        return found.flatMap((run) =>
          run === null
            ? []
            : [
                {
                  id: run.id,
                  name: run.name,
                  ownerPid: run.owner?.pid,
                  status: run.status,
                },
              ]
        );
      }
    )) ?? []
  );
}

const waitRunStatus = (
  fixture: Pick<Fixture, "machine">,
  scope: string,
  match: { readonly id?: string; readonly name?: string },
  status: string
): Promise<void> =>
  vi.waitFor(
    async () => {
      const rows = await executions(fixture, scope);
      const row = rows.find((r) =>
        match.id === undefined ? r.name === match.name : r.id === match.id
      );
      expect(row?.status).toBe(status);
    },
    { interval: 200, timeout: 60_000 }
  );

const waitLine = (lines: readonly string[], needle: string, timeout = 60_000) =>
  vi.waitFor(
    () => expect(lines.some((line) => line.includes(needle))).toBe(true),
    { interval: 50, timeout }
  );

async function scheduleState(
  fixture: Pick<Fixture, "machine">,
  scope: string,
  key: string
) {
  const s = (await readStoredSchedules(fixture.machine.marblesDir, scope)).find(
    (e) => e.key === key
  );
  return s && { lastStatus: s.lastStatus ?? null, ownerPid: s.running };
}

const suspendedRun = (
  fixture: Pick<Fixture, "machine">,
  scope: string,
  name: string
): Promise<string> =>
  vi.waitFor(
    async () => {
      const rows = (await executions(fixture, scope)).filter(
        (row) => row.name === name
      );
      expect(rows.map((row) => row.status)).toEqual(["suspended"]);
      return rows[0]?.id ?? "";
    },
    { interval: 100, timeout: 30_000 }
  );

const answerRun = (
  workspace: ReturnType<MarblesClient["workspace"]>,
  runId: string
): Promise<void> =>
  vi.waitFor(
    async () => {
      const { feed } = await workspace.snapshot();
      const entry = feed.find(
        (each) => each.input?.status === "open" && each.run === runId
      );
      expect(entry).toBeDefined();
      if (entry === undefined) {
        return;
      }
      await workspace.actions.answer(entry.id, "yes");
    },
    { interval: 500, timeout: 60_000 }
  );

function provedGeneration(
  fixture: Pick<Fixture, "machine">,
  pid: number,
  state: "current" | "retiring"
): void {
  const [record] = readProcessGenerations(fixture.machine.marblesDir).filter(
    (generation) => generation.pid === pid
  );
  expect(record?.role).toBe(state);
  expect(record?.started).toBe(startedAt(pid));
}

describe("engine generations", () => {
  it("terminates the old generation at once when it has no runs, and new work runs on the new one", async () => {
    const fixture = await setUp();
    const first = fixture.summary.pid ?? 0;
    const second = await switchFrom(fixture, first, 1);
    await gone(first, 10_000);
    expect(
      (await fixture.client.workspace(fixture.summary).roll("where")).value
    ).toBe(second);
  }, 90_000);

  it("lets the old generation finish the run it has, hands its queued run to the new one, then ends it", async () => {
    const fixture = await setUp();
    const first = fixture.summary.pid ?? 0;
    const workspace = fixture.client.workspace(fixture.summary);
    const holding = workspace.roll("hold1");
    await whenLogged(fixture, `hold1 ${String(first)}`);
    await workspace.actions.launch("where", {});
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(logged(fixture)).not.toContain(`where ${String(first)}`);

    const second = await switchFrom(fixture, first, 1);
    expect(processAlive(first)).toBe(true);
    open(1, fixture);
    expect((await holding).value).toBe(first);
    await gone(first);
    await whenLogged(fixture, `where ${String(second)}`);
    expect(logged(fixture)).not.toContain(`where ${String(first)}`);
    expect((await workspace.roll("where")).value).toBe(second);
  }, 120_000);

  it("hands a suspended run to the new generation, which resumes it when answered", async () => {
    const fixture = await setUp();
    const first = fixture.summary.pid ?? 0;
    const workspace = fixture.client.workspace(fixture.summary);
    await workspace.actions.launch("asking", {});
    const entry = await openEntry(workspace);
    const second = await switchFrom(fixture, first, 1);
    await gone(first);
    await workspace.actions.answer(entry, "yes");
    await whenLogged(fixture, `answered ${String(second)}`);
  }, 120_000);

  it("keeps the current generation running when the candidate does not load, and switches once the source is fixed", async () => {
    const fixture = await setUp();
    const first = fixture.summary.pid ?? 0;
    writeFileSync(fixture.source, moduleText(fixture, 1, { broken: true }));
    await vi.waitFor(
      async () =>
        expect((await fixture.client.workspaces())[0]?.error).toContain(
          "boom in revision"
        ),
      { interval: 100, timeout: 60_000 }
    );
    expect((await fixture.client.workspaces())[0]).toMatchObject({
      pid: first,
      state: "ready",
    });
    const workspace = fixture.client.workspace(fixture.summary);
    expect((await workspace.roll("where")).value).toBe(first);

    const second = await switchFrom(fixture, first, 2);
    expect((await workspace.roll("where")).value).toBe(second);
    expect((await fixture.client.workspaces())[0]?.error).toBeUndefined();
  }, 120_000);

  it("recovers the runs of a retired generation that dies mid-run on the healthy current generation without restarting it", async () => {
    const fixture = await setUp();
    const first = fixture.summary.pid ?? 0;
    const workspace = fixture.client.workspace(fixture.summary);
    const holding = workspace.roll("hold1");
    holding.catch(() => undefined);
    await whenLogged(fixture, `hold1 ${String(first)}`);
    const second = await switchFrom(fixture, first, 1);
    expect(processAlive(first)).toBe(true);

    provedGeneration(fixture, first, "retiring");
    process.kill(first, "SIGKILL");
    await expect(holding).rejects.toThrow();
    await waitRunStatus(
      fixture,
      fixture.summary.id,
      { name: "hold1" },
      "interrupted"
    );
    expect((await fixture.client.workspaces())[0]).toMatchObject({
      pid: second,
      state: "ready",
    });
    expect(await fixture.daemon.idle()).toEqual({ scheduled: false });
    expect((await workspace.roll("where")).value).toBe(second);
  }, 150_000);

  it("keeps several generations alive through two switches in a row, each finishing its own run", async () => {
    const fixture = await setUp({ defaultLimit: 3 });
    const first = fixture.summary.pid ?? 0;
    const workspace = fixture.client.workspace(fixture.summary);
    const one = workspace.roll("hold1");
    await whenLogged(fixture, `hold1 ${String(first)}`);
    const second = await switchFrom(fixture, first, 1, { defaultLimit: 3 });
    const two = workspace.roll("hold2");
    await whenLogged(fixture, `hold2 ${String(second)}`);
    const third = await switchFrom(fixture, second, 2, { defaultLimit: 3 });
    expect([first, second, third].every((pid) => processAlive(pid))).toBe(true);
    expect((await workspace.roll("where")).value).toBe(third);

    open(2, fixture);
    expect((await two).value).toBe(second);
    await gone(second);
    expect(processAlive(first)).toBe(true);
    open(1, fixture);
    expect((await one).value).toBe(first);
    await gone(first);
    expect(existsSync(fixture.log)).toBe(true);
  }, 180_000);

  it("never ticks one schedule in two live generations at once, across switches", async () => {
    const fixture = await setUp({ ticking: true });
    const first = fixture.summary.pid ?? 0;
    await vi.waitFor(
      () =>
        expect(logged(fixture).some((line) => line.startsWith("tock "))).toBe(
          true
        ),
      { interval: 100, timeout: 30_000 }
    );
    const second = await switchFrom(fixture, first, 1, { ticking: true });
    const third = await switchFrom(fixture, second, 2, { ticking: true });
    await vi.waitFor(
      () =>
        expect(
          logged(fixture).some((line) =>
            line.startsWith(`tock ${String(third)} `)
          )
        ).toBe(true),
      { interval: 200, timeout: 60_000 }
    );
    const runs: { pid: string; start: number; end?: number }[] = [];
    for (const [what, pid, at] of logged(fixture)
      .filter((line) => line.startsWith("tick ") || line.startsWith("tock "))
      .map((line) => line.split(" "))) {
      if (what === "tick") {
        runs.push({ pid: pid ?? "", start: Number(at) });
      } else {
        const started = runs.find(
          (run) => run.pid === pid && run.end === undefined
        );
        if (started !== undefined) {
          started.end = Number(at);
        }
      }
    }
    runs.sort((a, b) => a.start - b.start);
    expect(new Set(runs.map((run) => run.pid)).size).toBeGreaterThan(1);
    for (const [index, run] of runs.entries()) {
      const before = runs[index - 1];
      if (before?.end !== undefined) {
        expect(run.start).toBeGreaterThanOrEqual(before.end);
        expect(run.start - before.end).toBeGreaterThanOrEqual(900);
      }
    }
  }, 150_000);

  it("starts the next generation when the current one dies", async () => {
    const fixture = await setUp();
    const first = fixture.summary.pid ?? 0;
    provedGeneration(fixture, first, "current");
    process.kill(first, "SIGKILL");
    const second = await readyOn(fixture, (pid) => pid !== first);
    expect(
      (await fixture.client.workspace(fixture.summary).roll("where")).value
    ).toBe(second);
  }, 120_000);

  it("cancels a run on the retired generation that owns it", async () => {
    const fixture = await setUp();
    const first = fixture.summary.pid ?? 0;
    const workspace = fixture.client.workspace(fixture.summary);
    const runId = await workspace.actions.launch("hold1", {});
    await whenLogged(fixture, `hold1 ${String(first)}`);
    await switchFrom(fixture, first, 1);
    await workspace.actions.runs.cancel(runId);
    await waitRunStatus(
      fixture,
      fixture.summary.id,
      { name: "hold1" },
      "cancelled"
    );
    await gone(first);
  }, 120_000);

  it("answers a question the new generation adopted while the old one still runs", async () => {
    const fixture = await setUp({ defaultLimit: 2 });
    const first = fixture.summary.pid ?? 0;
    const workspace = fixture.client.workspace(fixture.summary);
    await workspace.actions.launch("asking", {});
    const entry = await openEntry(workspace);
    const holding = workspace.roll("hold1");
    await whenLogged(fixture, `hold1 ${String(first)}`);
    const second = await switchFrom(fixture, first, 1, { defaultLimit: 2 });
    expect(processAlive(first)).toBe(true);

    await workspace.actions.answer(entry, "yes");
    await whenLogged(fixture, `answered ${String(second)}`);
    open(1, fixture);
    expect((await holding).value).toBe(first);
    await gone(first);
    expect(
      logged(fixture).filter((line) => line.startsWith("answered "))
    ).toEqual([`answered ${String(second)}`]);
    expect(
      (await executions(fixture, fixture.summary.id)).find(
        (row) => row.name === "asking"
      )?.status
    ).toBe("complete");
  }, 150_000);

  it("leaves a workspace whose first attach fails unregistered, so others still switch", async () => {
    const home = testHome({ providers: false });
    const { source: brokenSource } = writeWorkspace(
      home.path,
      "broken",
      'throw new Error("never loads");\n'
    );
    daemons.push(
      await startDaemon({ layout: home.layout, print: () => undefined })
    );
    const client = await connect({ layout: home.layout, start: false });
    try {
      await expect(client.attach(brokenSource)).rejects.toThrow("never loads");
      const files = generationFiles(home);
      writeFileSync(files.source, moduleText(files, 0));
      const summary = await client.attach(files.source);
      const first = summary.pid ?? 0;
      const second = await switchFrom({ ...files, client }, first, 1);
      expect((await client.workspace(summary).roll("where")).value).toBe(
        second
      );
    } finally {
      client.close();
    }
  }, 120_000);

  it("replaces a current generation that crashes as soon as it is attached, and recovers its run", async () => {
    const fixture = await setUp();
    const first = fixture.summary.pid ?? 0;
    const workspace = fixture.client.workspace(fixture.summary);
    await expect(workspace.roll("crash")).rejects.toThrow();
    const second = await readyOn(fixture, (pid) => pid !== first);
    await waitRunStatus(
      fixture,
      fixture.summary.id,
      { name: "crash" },
      "interrupted"
    );
    expect((await workspace.roll("where")).value).toBe(second);
  }, 120_000);

  it("hands a run that suspends after the switch to the current generation, and answers it there", async () => {
    const fixture = await setUp();
    const first = fixture.summary.pid ?? 0;
    const workspace = fixture.client.workspace(fixture.summary);
    await workspace.actions.launch("late", {});
    await whenLogged(fixture, `late ${String(first)}`);
    const second = await switchFrom(fixture, first, 1);
    open("late", fixture);
    await workspace.actions.answer(await openEntry(workspace, "Late?"), "yes");
    await whenLogged(fixture, `answered-late ${String(second)}`);
    expect(
      logged(fixture).filter((line) => line.startsWith("answered-late "))
    ).toEqual([`answered-late ${String(second)}`]);
    await waitRunStatus(
      fixture,
      fixture.summary.id,
      { name: "late" },
      "complete"
    );
    await gone(first);
  }, 150_000);

  it("keeps a run suspended across switches to code it no longer fits, and finishes it on the current generation once answered", async () => {
    const fixture = await setUp();
    const first = fixture.summary.pid ?? 0;
    const workspace = fixture.client.workspace(fixture.summary);
    await workspace.actions.launch("picky", { n: 1 });
    await openEntry(workspace, "Picky?");
    const strict = await switchFrom(fixture, first, 1, { strict: true });
    await gone(first);
    const fitting = await switchFrom(fixture, strict, 2);
    await workspace.actions.answer(await openEntry(workspace, "Picky?"), "yes");
    await waitRunStatus(
      fixture,
      fixture.summary.id,
      { name: "picky" },
      "complete"
    );
    expect((await workspace.roll("where")).value).toBe(fitting);
  }, 180_000);

  it("stops every live generation when the daemon stops, the retired one with its run", async () => {
    const fixture = await setUp();
    const first = fixture.summary.pid ?? 0;
    const workspace = fixture.client.workspace(fixture.summary);
    const holding = workspace.roll("hold1");
    holding.catch(() => undefined);
    await whenLogged(fixture, `hold1 ${String(first)}`);
    const second = await switchFrom(fixture, first, 1);
    expect(processAlive(first)).toBe(true);
    fixture.client.close();
    await daemons.pop()?.close();
    expect(processAlive(first)).toBe(false);
    expect(processAlive(second)).toBe(false);
    expect(readProcessGenerations(fixture.machine.marblesDir)).toEqual([]);
  }, 150_000);

  it("delivers each task change once and only once across a retirement", async () => {
    const fixture = await setUp();
    const first = fixture.summary.pid ?? 0;
    const workspace = fixture.client.workspace(fixture.summary);
    await workspace.roll("add", { title: "before" });
    await whenLogged(fixture, `seen-before ${String(first)}`);
    const second = await switchFrom(fixture, first, 1);
    await workspace.roll("add", { title: "after" });
    await whenLogged(fixture, `seen-after ${String(second)}`);
    await gone(first);
    const third = await switchFrom(fixture, second, 2);
    await workspace.roll("add", { title: "last" });
    await whenLogged(fixture, `seen-last ${String(third)}`);
    expect(logged(fixture).filter((line) => line.startsWith("seen-"))).toEqual([
      `seen-before ${String(first)}`,
      `seen-after ${String(second)}`,
      `seen-last ${String(third)}`,
    ]);
  }, 180_000);

  it("switches when a helper or a data file its source imports changes", async () => {
    const fixture = await setUp();
    const first = fixture.summary.pid ?? 0;
    const shared = join(fixture.gates, "..", "shared");
    mkdirSync(shared);
    const helper = join(shared, "helper.ts");
    const data = join(shared, "values.json");
    writeFileSync(helper, "export const value = 1;\n");
    writeFileSync(data, '{ "value": 1 }\n');
    writeFileSync(
      fixture.source,
      `import { value } from ${JSON.stringify(helper)};\nimport values from ${JSON.stringify(data)};\n${moduleText(fixture, 1)}export const read = () => [value, values.value];\n`
    );
    const second = await readyOn(fixture, (pid) => pid !== first);
    writeFileSync(helper, "export const value = 200;\n");
    const third = await readyOn(fixture, (pid) => pid !== second);
    writeFileSync(data, '{ "value": 200 }\n');
    await readyOn(fixture, (pid) => pid !== third);
  }, 180_000);

  it("starts no other generation after an attach when nothing changed", async () => {
    const fixture = await setUp();
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(await fixture.daemon.idle()).toEqual({ scheduled: false });
    expect(
      readProcessGenerations(fixture.machine.marblesDir).map((g) => g.pid)
    ).toEqual([fixture.summary.pid]);
  }, 60_000);

  it("starts exactly one generation for an idle reload, and one more for each after it", async () => {
    const clock = handClock();
    const lines: string[] = [];
    const fixture = await setUp({
      daemon: { clock, print: (line) => lines.push(line) },
    });
    const first = fixture.summary.pid ?? 0;
    const second = (await fixture.client.reload(fixture.summary.id)).pid ?? 0;
    expect(second).not.toBe(first);
    await gone(first);
    expect(await fixture.daemon.idle(), lines.join("\n")).toEqual({
      scheduled: false,
    });
    clock.advance(10 * 60_000);
    await fixture.daemon.idle();
    expect(numbered(fixture)).toBe(2);

    const third = (await fixture.client.reload(fixture.summary.id)).pid ?? 0;
    await gone(second);
    expect(await fixture.daemon.idle(), lines.join("\n")).toEqual({
      scheduled: false,
    });
    clock.advance(10 * 60_000);
    await fixture.daemon.idle();
    expect(numbered(fixture)).toBe(3);
    expect(
      (await fixture.client.workspace(fixture.summary).roll("where")).value
    ).toBe(third);
  }, 120_000);

  it("asks for no switch while one is under way, however long its load takes", async () => {
    const clock = handClock();
    const lines: string[] = [];
    const home = testHome({ providers: false });
    const loading = join(home.path, "loading");
    const loaded = join(home.path, "loaded");
    const { source } = writeWorkspace(
      home.path,
      "project",
      gatedSource(
        loading,
        loaded,
        'import { step } from "@foundry.sh/marbles";\nexport const where = step("where").do(() => process.pid);'
      )
    );
    const daemon = await startDaemon({
      clock,
      layout: home.layout,
      print: trackSpawnPrint(home.layout.marblesDir, (line) =>
        lines.push(line)
      ),
    });
    daemons.push(daemon);
    const client = await connect({ layout: home.layout, start: false });
    try {
      const attaching = client.attach(source);
      await vi.waitFor(() => expect(existsSync(loading)).toBe(true), {
        interval: 20,
        timeout: 60_000,
      });
      await new Promise((resolve) => setTimeout(resolve, 1500));
      writeFileSync(loaded, "");
      expect((await attaching).state).toBe("ready");
      expect(await daemon.idle(), lines.join("\n")).toEqual({
        scheduled: false,
      });
      expect(numbered({ machine: home.layout })).toBe(1);
    } finally {
      client.close();
    }
  }, 120_000);

  it("starts the next generation, after the backoff, when a workspace's engine did not start, though nothing changed", async () => {
    const clock = handClock();
    const lines: string[] = [];
    const marker = join(testHome({ providers: false }).path, "fail-start");
    await withEnv({ MARBLES_TEST_FAIL_START: marker }, async () => {
      const fixture = await setUp({
        daemon: {
          clock,
          generationEntry: fixtureEntry("generation-failing-start.ts"),
          print: (line) => lines.push(line),
        },
      });
      const first = fixture.summary.pid ?? 0;
      writeFileSync(marker, "");
      await fixture.client.reload(fixture.summary.id).catch(() => undefined);
      expect((await fixture.client.workspaces())[0]?.state).toBe("failed");
      expect((await fixture.daemon.idle()).scheduled, lines.join("\n")).toBe(
        true
      );
      expect(lines.join("\n")).toContain("did not start");

      rmSync(marker);
      clock.advance(1000);
      await fixture.daemon.idle();
      const [started] = await fixture.client.workspaces();
      expect(started?.state).toBe("ready");
      expect(started?.pid).not.toBe(first);
      expect(await fixture.daemon.idle()).toEqual({ scheduled: false });
      expect(
        (await fixture.client.workspace(fixture.summary).roll("where")).value
      ).toBe(started?.pid);
    });
  }, 150_000);

  it("shows its workspaces failed at once when the candidate that took over from their generation does not start", async () => {
    const clock = handClock();
    const lines: string[] = [];
    const marker = join(testHome({ providers: false }).path, "throw-start");
    await withEnv({ MARBLES_TEST_THROW_START: marker }, async () => {
      const fixture = await setUp({
        daemon: {
          clock,
          generationEntry: fixtureEntry("generation-throwing-start.ts"),
          print: (line) => lines.push(line),
        },
      });
      const first = fixture.summary.pid ?? 0;
      writeFileSync(marker, "");
      await expect(fixture.client.reload(fixture.summary.id)).rejects.toThrow(
        "the test throws in this start"
      );
      const [failed] = await fixture.client.workspaces();
      expect(failed?.state, lines.join("\n")).toBe("failed");
      expect(failed?.error).toContain("the test throws in this start");
      await gone(first);

      rmSync(marker);
      clock.advance(1000);
      await fixture.daemon.idle();
      const [started] = await fixture.client.workspaces();
      expect(started?.state, lines.join("\n")).toBe("ready");
      expect(started?.pid).not.toBe(first);
    });
  }, 150_000);

  it("leaves nothing of a first attach that failed while another workspace is hosted, so a retry starts clean and switches go on", async () => {
    const fixture = await setUp();
    const first = fixture.summary.pid ?? 0;
    const { client, machine } = fixture;
    const { root: broken, source: brokenSource } = writeWorkspace(
      machine.baseDir,
      "broken",
      'throw new Error("never loads");\n'
    );
    const brokenId = machine.workspace(broken).id;

    for (let i = 0; i < 2; i += 1) {
      await expect(client.attach(brokenSource)).rejects.toThrow("never loads");
      expect((await client.workspaces()).map((e) => e.id)).toEqual([
        fixture.summary.id,
      ]);
      expect(await stored(fixture, brokenId)).not.toBe(true);
    }

    expect(await switchFrom(fixture, first, 1)).not.toBe(first);
    const other = join(broken, "other.ts");
    writeFileSync(
      other,
      'import { step } from "@foundry.sh/marbles";\nexport const fine = step("fine").do(() => "fine");\n'
    );
    expect(await client.attach(other)).toMatchObject({
      config: other,
      state: "ready",
    });
    expect(await stored(fixture, brokenId)).toBe(true);
  }, 150_000);

  it("waits for a retire under way when told to stop during it, closing its hosts only after the retire", async () => {
    const release = join(testHome({ providers: false }).path, "release-retire");
    await withEnv({ MARBLES_TEST_RELEASE_RETIRE: release }, async () => {
      const lines: string[] = [];
      const fixture = await setUp({
        daemon: {
          generationEntry: fixtureEntry("generation-held-retire.ts"),
          print: (line) => lines.push(line),
        },
      });
      const first = fixture.summary.pid ?? 0;
      writeFileSync(fixture.source, moduleText(fixture, 1));
      await waitLine(lines, "retire held");
      process.kill(first, "SIGTERM");
      await new Promise((resolve) => setTimeout(resolve, 1000));
      writeFileSync(release, "");
      await gone(first, 60_000);
      const said = lines.join("\n");
      expect(said).toContain("hosts closing with 0 retire(s) under way");
      expect(said).not.toContain("hosts closing with 1 retire(s) under way");
    });
  }, 150_000);

  it("leaves a gone process's queued run the current generation cannot run safely queued and reports it once", async () => {
    const lines: string[] = [];
    const fixture = await setUp({
      daemon: { print: (line) => lines.push(line) },
    });
    const at = new Date().toISOString();
    await withExecutions(
      fixture.machine.marblesDir,
      (seeds) =>
        seedExecution(seeds, {
          id: "rn-unrunnable",
          input: {},
          kind: "task",
          name: "gone-task",
          owner: { pid: exitedPid(), started: null },
          pool: "marbles",
          status: "queued",
          timestamps: { queuedAt: at, updatedAt: at },
        }),
      fixture.summary.id
    );
    const reported = () =>
      lines.filter(
        (line) => line.includes("rn-unrunnable") && line.includes("left queued")
      );
    await vi.waitFor(() => expect(reported()).toHaveLength(1), {
      interval: 100,
      timeout: 15_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 2500));
    const left = reported();
    expect(left).toHaveLength(1);
    expect(left[0]).toContain('no task named "gone-task" is registered here');
    expect(
      (await executions(fixture, fixture.summary.id)).find(
        (row) => row.name === "gone-task"
      )?.status
    ).toBe("queued");
  }, 150_000);

  it("runs on the current generation a queued run whose retired generation died before handing it over", async () => {
    const clock = handClock();
    const lines: string[] = [];
    const marker = join(testHome({ providers: false }).path, "fail-handover");
    const busy = `${marker}.busy`;
    await withEnv(
      {
        MARBLES_TEST_FAIL_HANDOVER: marker,
        MARBLES_TEST_FAIL_ORPHAN_TAKE: busy,
      },
      async () => {
        const fixture = await setUp({
          daemon: {
            clock,
            generationEntry: fixtureEntry("generation-failing-handover.ts"),
            print: (line) => lines.push(line),
          },
        });
        const first = fixture.summary.pid ?? 0;
        const workspace = fixture.client.workspace(fixture.summary);
        const holding = workspace.roll("hold1");
        holding.catch(() => undefined);
        await whenLogged(fixture, `hold1 ${String(first)}`);
        await workspace.actions.launch("where", {});
        writeFileSync(marker, "");
        writeFileSync(fixture.source, moduleText(fixture, 1));
        const current = await fixture.client.reload(fixture.summary.id);
        expect(current.state).toBe("ready");
        expect(current.pid).not.toBe(first);
        provedGeneration(fixture, first, "retiring");
        writeFileSync(busy, "");
        process.kill(first, "SIGKILL");
        await gone(first);
        await waitLine(
          lines,
          "[recovery] injected SQLITE_BUSY during orphan take",
          15_000
        );
        expect(
          logged(fixture).filter((line) => line.startsWith("where "))
        ).toEqual([]);

        await vi.waitFor(
          () =>
            expect(
              logged(fixture).filter((line) => line.startsWith("where ")),
              lines.join("\n")
            ).toEqual([`where ${String(current.pid)}`]),
          { interval: 100, timeout: 30_000 }
        );
        expect(lines.some((line) => line.includes("where queued again"))).toBe(
          true
        );
      }
    );
  }, 150_000);

  it("runs a queued run handed over on the next generation via queue retire and store watch", async () => {
    const fixture = await setUp();
    const first = fixture.summary.pid ?? 0;
    const workspace = fixture.client.workspace(fixture.summary);
    const holding = workspace.roll("hold1");
    await whenLogged(fixture, `hold1 ${String(first)}`);
    await workspace.actions.launch("where", {});
    const second = await switchFrom(fixture, first, 1);
    open(1, fixture);
    expect((await holding).value).toBe(first);
    await gone(first);
    await whenLogged(fixture, `where ${String(second)}`);
    expect(logged(fixture)).not.toContain(`where ${String(first)}`);
  }, 150_000);

  it("launches again on the current generation a launch a generation refused as retiring, recording it once", async () => {
    const marker = join(testHome({ providers: false }).path, "refuse-launch");
    await withEnv({ MARBLES_TEST_REFUSE_LAUNCH: marker }, async () => {
      const fixture = await setUp({
        daemon: {
          generationEntry: fixtureEntry("generation-retiring-launch.ts"),
        },
      });
      writeFileSync(marker, "");
      await fixture.client
        .workspace(fixture.summary)
        .actions.launch("where", {});
      expect(existsSync(marker)).toBe(false);
      await whenLogged(fixture, `where ${String(fixture.summary.pid ?? 0)}`);
      expect(
        (await executions(fixture, fixture.summary.id)).filter(
          (row) => row.name === "where"
        )
      ).toHaveLength(1);
    });
  }, 150_000);

  it("switches when a text file its source imports under the root changes, though no tree covers it", async () => {
    const fixture = await setUp();
    const first = fixture.summary.pid ?? 0;
    const prompt = join(fixture.gates, "..", "project", "prompt.md");
    writeFileSync(prompt, "Say hello.\n");
    writeFileSync(
      fixture.source,
      `import prompt from "./prompt.md" with { type: "text" };\n${moduleText(fixture, 1)}export const told = step("told").do(() => prompt);\n`
    );
    const second = await readyOn(fixture, (pid) => pid !== first);
    const workspace = fixture.client.workspace(fixture.summary);
    expect((await workspace.roll("told")).value).toBe("Say hello.\n");
    writeFileSync(prompt, "Say goodbye, at length.\n");
    await readyOn(fixture, (pid) => pid !== second);
    expect((await workspace.roll("told")).value).toBe(
      "Say goodbye, at length.\n"
    );
  }, 150_000);

  it("drains a detached workspace in the retired generation too, its runs reachable until they end", async () => {
    const lines: string[] = [];
    const fixture = await setUp({
      daemon: { print: (line) => lines.push(line) },
    });
    const first = fixture.summary.pid ?? 0;
    const workspace = fixture.client.workspace(fixture.summary);
    const runId = await workspace.actions.launch("hold1", {});
    await whenLogged(fixture, `hold1 ${String(first)}`);
    const second = await switchFrom(fixture, first, 1);
    const detaching = fixture.client.detach(fixture.summary.id);
    const settled = await Promise.race([
      detaching.then(() => "detached" as const),
      waitLine(lines, "detaching · waiting for engine generation 1").then(
        () => "waiting" as const
      ),
    ]);
    expect(settled).toBe("waiting");
    await workspace.actions.runs.cancel(runId);
    await detaching;
    expect(
      (await executions(fixture, fixture.summary.id)).find(
        (r) => r.name === "hold1"
      )?.status
    ).toBe("cancelled");
    await gone(first);
    expect(processAlive(second)).toBe(true);
    expect(await fixture.client.workspaces()).toEqual([]);
  }, 150_000);

  it("lets other work through while a detach waits for a retired generation, refusing new work for the detaching workspace and holding its attaches until it ends", async () => {
    const lines: string[] = [];
    const fixture = await setUp({
      daemon: { print: (line) => lines.push(line) },
    });
    const first = fixture.summary.pid ?? 0;
    const workspace = fixture.client.workspace(fixture.summary);
    const runId = await workspace.actions.launch("hold1", {});
    await whenLogged(fixture, `hold1 ${String(first)}`);
    await switchFrom(fixture, first, 1);
    const detaching = fixture.client.detach(fixture.summary.id);
    detaching.catch(() => undefined);
    await waitLine(lines, "detaching · waiting for engine generation 1");
    const listed = (await fixture.client.workspaces()).find(
      (each) => each.id === fixture.summary.id
    );
    expect(listed?.state).toBe("stopped");
    expect(listed?.error).toContain("detaching");
    await expect(workspace.actions.launch("hold2", {})).rejects.toThrow(
      "is detaching"
    );
    await expect(workspace.snapshot()).rejects.toThrow("is detaching");
    const order: string[] = [];
    const attaches = [1, 2].map((n) =>
      fixture.client.attach(fixture.source).then((summary) => {
        order.push(`attach ${String(n)}`);
        return summary;
      })
    );
    const detached = detaching.then(() => order.push("detach"));
    const { source: otherSource } = writeWorkspace(
      join(fixture.gates, ".."),
      "other",
      moduleText(fixture, 0)
    );
    const other = await fixture.client.attach(otherSource);
    expect(other.state).toBe("ready");
    await workspace.actions.runs.cancel(runId);
    await detached;
    await gone(first);
    const [again, twice] = await Promise.all(attaches);
    expect(order[0]).toBe("detach");
    expect(again?.state).toBe("ready");
    expect(twice?.id).toBe(again?.id);
    expect(again?.pid).not.toBe(first);
    expect(
      (await fixture.client.workspaces()).map((each) => each.id).sort()
    ).toEqual([other.id, fixture.summary.id].sort());
  }, 150_000);

  it("switches while a detach drains the current generation, which retires leaving that workspace's queue to the drain", async () => {
    const lines: string[] = [];
    const fixture = await setUp({
      daemon: { print: (line) => lines.push(line) },
    });
    const first = fixture.summary.pid ?? 0;
    const { source: otherSource } = writeWorkspace(
      join(fixture.gates, ".."),
      "other",
      moduleText(fixture, 0)
    );
    const other = await fixture.client.attach(otherSource);
    const workspace = fixture.client.workspace(fixture.summary);
    await workspace.actions.launch("hold1", {});
    await whenLogged(fixture, `hold1 ${String(first)}`);
    await workspace.actions.launch("where", {});
    const detaching = fixture.client.detach(fixture.summary.id);
    detaching.catch(() => undefined);
    await waitLine(
      lines,
      `[${fixture.summary.id}] detaching · waiting for engine generation 1`
    );
    await fixture.client.reload(other.id);
    const now = (await fixture.client.workspaces()).find(
      (e) => e.id === other.id
    );
    expect(now?.state).toBe("ready");
    expect(now?.pid).not.toBe(first);
    open(1, fixture);
    await detaching;
    await gone(first);
    expect(logged(fixture)).toContain(`where ${String(first)}`);
    const rows = await executions(fixture, fixture.summary.id);
    expect(rows.find((row) => row.name === "hold1")?.status).toBe("complete");
    expect(rows.find((row) => row.name === "where")?.status).toBe("complete");
    expect((await fixture.client.workspaces()).map((e) => e.id)).toEqual([
      other.id,
    ]);
  }, 150_000);

  it("detaches nothing when the registration write of a detach fails", async () => {
    const marker = join(testHome({ providers: false }).path, "fail-unhost");
    await withEnv({ MARBLES_TEST_FAIL_UNHOST: marker }, async () => {
      const fixture = await setUp({
        daemon: {
          generationEntry: fixtureEntry("generation-registry-hooks.ts"),
        },
      });
      writeFileSync(marker, "");
      await expect(fixture.client.detach(fixture.summary.id)).rejects.toThrow(
        "injected registration failure"
      );
      expect((await fixture.client.workspaces())[0]?.state).toBe("ready");
      expect(await stored(fixture, fixture.summary.id)).toBe(true);
      expect((await fixture.client.attach(fixture.source)).state).toBe("ready");
      expect(await stored(fixture, fixture.summary.id)).toBe(true);
    });
  }, 150_000);

  it("puts the registration back when a detach's drain fails, says it failed, and loads it afresh on the next attach", async () => {
    const marker = join(testHome({ providers: false }).path, "fail-stop");
    await withEnv({ MARBLES_TEST_FAIL_STOP: marker }, async () => {
      const fixture = await setUp({
        daemon: { generationEntry: fixtureEntry("generation-failing-stop.ts") },
      });
      writeFileSync(marker, "");
      await expect(fixture.client.detach(fixture.summary.id)).rejects.toThrow(
        "the test refuses this drain"
      );
      const [listed] = await fixture.client.workspaces();
      expect(listed?.state).toBe("failed");
      expect(listed?.error).toContain("detach failed");
      expect(await stored(fixture, fixture.summary.id)).toBe(true);
      const generations = numbered(fixture);
      await new Promise((resolve) => setTimeout(resolve, 1500));
      expect(await fixture.daemon.idle()).toEqual({ scheduled: false });
      expect(numbered(fixture)).toBe(generations);
      expect((await fixture.client.workspaces())[0]?.state).toBe("failed");
      const again = await fixture.client.attach(fixture.source);
      expect(again.state).toBe("ready");
      expect(await stored(fixture, fixture.summary.id)).toBe(true);
      expect((await fixture.client.workspace(again).roll("where")).value).toBe(
        again.pid
      );
    });
  }, 150_000);

  it("says so when it cannot put the registration back after a failed drain, and the next attach repairs it", async () => {
    const dir = testHome({ providers: false }).path;
    const stopMarker = join(dir, "fail-stop");
    const touchMarker = join(dir, "fail-touch");
    await withEnv(
      {
        MARBLES_TEST_FAIL_STOP: stopMarker,
        MARBLES_TEST_FAIL_TOUCH: touchMarker,
      },
      async () => {
        const fixture = await setUp({
          daemon: {
            generationEntry: fixtureEntry("generation-registry-hooks.ts"),
          },
        });
        writeFileSync(stopMarker, "");
        writeFileSync(touchMarker, "");
        await expect(fixture.client.detach(fixture.summary.id)).rejects.toThrow(
          "the test refuses this drain"
        );
        const [listed] = await fixture.client.workspaces();
        expect(listed?.state).toBe("failed");
        expect(listed?.error).toContain("injected restore failure");
        expect(await stored(fixture, fixture.summary.id)).toBe(false);
        expect((await fixture.client.attach(fixture.source)).state).toBe(
          "ready"
        );
        expect(await stored(fixture, fixture.summary.id)).toBe(true);
      }
    );
  }, 150_000);

  it("leaves a workspace unregistered and unhosted when the daemon stops between a detach's steps", async () => {
    const lines: string[] = [];
    const fixture = await setUp({
      daemon: { print: (line) => lines.push(line) },
    });
    const first = fixture.summary.pid ?? 0;
    await fixture.client.workspace(fixture.summary).actions.launch("hold1", {});
    await whenLogged(fixture, `hold1 ${String(first)}`);
    const detaching = fixture.client.detach(fixture.summary.id);
    detaching.catch(() => undefined);
    await waitLine(lines, "detaching · waiting for engine generation 1");
    expect(await stored(fixture, fixture.summary.id)).toBe(false);
    fixture.client.close();
    await daemons.pop()?.close();
    expect(processAlive(first)).toBe(false);
    daemons.push(
      await startDaemon({ layout: fixture.machine, print: () => undefined })
    );
    const client = await connect({ layout: fixture.machine, start: false });
    try {
      expect(await client.workspaces()).toEqual([]);
      expect(await stored(fixture, fixture.summary.id)).toBe(false);
    } finally {
      client.close();
    }
  }, 150_000);

  it("finishes a detach whose generation retires and closes its hosts while it drops the registration", async () => {
    const lines: string[] = [];
    const fixture = await setUp({
      daemon: {
        generationEntry: fixtureEntry("generation-slow-unregister.ts"),
        print: (line) => lines.push(line),
      },
    });
    const first = fixture.summary.pid ?? 0;
    const { source: otherSource } = writeWorkspace(
      join(fixture.gates, ".."),
      "other",
      moduleText(fixture, 0)
    );
    const other = await fixture.client.attach(otherSource);
    await fixture.client.workspace(fixture.summary).actions.launch("hold1", {});
    await whenLogged(fixture, `hold1 ${String(first)}`);
    const detaching = fixture.client.detach(fixture.summary.id);
    detaching.catch(() => undefined);
    await waitLine(
      lines,
      `[${fixture.summary.id}] detaching · waiting for engine generation 1`
    );
    await fixture.client.reload(other.id);
    open(1, fixture);
    await detaching;
    await gone(first);
    const said = lines.join("\n");
    expect(said).toContain("hosts closing with 0 unregister(s) under way");
    expect(said).not.toContain("hosts closing with 1 unregister(s) under way");
    expect((await fixture.client.workspaces()).map((e) => e.id)).toEqual([
      other.id,
    ]);
    expect(await stored(fixture, fixture.summary.id)).toBe(false);
  }, 150_000);

  it("when the daemon crashes with the workspace attached, the next hosts it afresh and leaves the orphaned generation its runs, queued ones too", async () => {
    const { child, fixture, lines } = await crashableDaemon();
    const client = await connect({ layout: fixture.machine, start: false });
    const summary = await client.attach(fixture.source);
    const first = summary.pid ?? 0;
    const workspace = client.workspace(summary);
    await workspace.actions.launch("hold1", {});
    await whenLogged(fixture, `hold1 ${String(first)}`);
    await workspace.actions.launch("where", {});
    await crash(child);
    client.close();
    expect(lines.some((line) => line.startsWith("ready "))).toBe(true);
    expect(processAlive(first)).toBe(true);

    const { client: next, pid: second } = await restartAfterCrash(
      fixture,
      first
    );
    try {
      const rows = await executions(fixture, summary.id);
      expect(rows.find((row) => row.name === "hold1")?.status).toBe("running");
      expect(rows.find((row) => row.name === "where")?.status).toBe("queued");

      open(1, fixture);
      await whenLogged(fixture, `where ${String(first)}`);
      await gone(first, 60_000);
      expect(logged(fixture)).not.toContain(`where ${String(second)}`);
      const settled = await executions(fixture, summary.id);
      expect(settled.find((row) => row.name === "hold1")?.status).toBe(
        "complete"
      );
      expect(settled.find((row) => row.name === "where")?.status).toBe(
        "complete"
      );
      expect((await next.workspace(summary).roll("where")).value).toBe(second);
    } finally {
      next.close();
    }
  }, 180_000);

  it("when the daemon crashes, the orphaned generation lets go of a scheduled run suspended on a question and exits, and the next daemon's generation answers it", async () => {
    const { child, fixture } = await crashableDaemon({ asking: true });
    const client = await connect({ layout: fixture.machine, start: false });
    const summary = await client.attach(fixture.source);
    const first = summary.pid ?? 0;
    await whenLogged(fixture, `scheduled-ask ${String(first)}`);
    const suspended = await suspendedRun(fixture, summary.id, "scheduled-ask");
    await crash(child);
    client.close();
    await gone(first, 60_000);
    expect(
      (await executions(fixture, summary.id))
        .filter((row) => row.name === "scheduled-ask")
        .map((row) => row.status)
    ).toEqual(["suspended"]);

    const { client: next, pid: second } = await restartAfterCrash(
      fixture,
      first
    );
    try {
      await answerRun(next.workspace(summary), suspended);
      await waitRunStatus(fixture, summary.id, { id: suspended }, "complete");
      expect(logged(fixture)).toContain(`scheduled-answered ${String(second)}`);
    } finally {
      next.close();
    }
  }, 180_000);

  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    it(`when the daemon crashes, ${signal} sent to the orphaned generation while it drains cancels the scheduled run it is running, as a stop does`, async () => {
      const { child, fixture } = await crashableDaemon({ holding: true });
      const client = await connect({ layout: fixture.machine, start: false });
      const summary = await client.attach(fixture.source);
      const first = summary.pid ?? 0;
      await whenLogged(fixture, `scheduled-hold ${String(first)}`);
      await crash(child);
      client.close();
      await new Promise((resolve) => setTimeout(resolve, 1000));
      expect(processAlive(first)).toBe(true);
      process.kill(first, signal);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      open("scheduled-hold", fixture);
      await gone(first, 60_000);
      expect(
        (await executions(fixture, summary.id))
          .filter((row) => row.name === "scheduled-hold")
          .map((row) => row.status)
      ).toEqual(["cancelled"]);
      expect(
        await scheduleState(fixture, summary.id, "scheduled-hold")
      ).toEqual({
        lastStatus: "cancelled",
        ownerPid: null,
      });
    }, 180_000);
  }

  it("when the daemon crashes, the orphaned generation finishes the scheduled run it is running, records it, fires no more and exits", async () => {
    const { child, fixture } = await crashableDaemon({ holding: true });
    const client = await connect({ layout: fixture.machine, start: false });
    const summary = await client.attach(fixture.source);
    const first = summary.pid ?? 0;
    await whenLogged(fixture, `scheduled-hold ${String(first)}`);
    await crash(child);
    client.close();
    expect(processAlive(first)).toBe(true);
    open("scheduled-hold", fixture);
    await gone(first, 60_000);
    expect(
      logged(fixture).filter((line) => line.startsWith("scheduled-hold"))
    ).toEqual([`scheduled-hold ${String(first)}`]);
    expect(logged(fixture)).toContain(`scheduled-held ${String(first)}`);
    expect(
      (await executions(fixture, summary.id))
        .filter((row) => row.name === "scheduled-hold")
        .map((row) => row.status)
    ).toEqual(["complete"]);
    expect(await scheduleState(fixture, summary.id, "scheduled-hold")).toEqual({
      lastStatus: "complete",
      ownerPid: null,
    });
  }, 180_000);

  it("when the daemon crashes, a scheduled run that suspends while the orphaned generation drains stays suspended, and the next daemon's generation answers it", async () => {
    const { child, fixture } = await crashableDaemon({ suspending: true });
    const client = await connect({ layout: fixture.machine, start: false });
    const summary = await client.attach(fixture.source);
    const first = summary.pid ?? 0;
    await whenLogged(fixture, `scheduled-late ${String(first)}`);
    await crash(child);
    client.close();
    expect(processAlive(first)).toBe(true);
    open("scheduled-late", fixture);
    await gone(first, 60_000);
    const suspended = await suspendedRun(fixture, summary.id, "scheduled-late");
    expect(await scheduleState(fixture, summary.id, "scheduled-late")).toEqual({
      lastStatus: null,
      ownerPid: null,
    });

    const { client: next, pid: second } = await restartAfterCrash(
      fixture,
      first
    );
    try {
      await answerRun(next.workspace(summary), suspended);
      await waitRunStatus(fixture, summary.id, { id: suspended }, "complete");
      expect(logged(fixture)).toContain(
        `scheduled-late-answered ${String(second)}`
      );
    } finally {
      next.close();
    }
  }, 180_000);

  it("when the daemon crashes, the schedule whose suspended run the orphan let go waits under the next daemon until that run is answered, then dispatches again", async () => {
    const { child, fixture } = await crashableDaemon({ asking: true });
    const client = await connect({ layout: fixture.machine, start: false });
    const summary = await client.attach(fixture.source);
    const first = summary.pid ?? 0;
    const suspended = await suspendedRun(fixture, summary.id, "scheduled-ask");
    await crash(child);
    client.close();
    await gone(first, 60_000);
    expect(await scheduleState(fixture, summary.id, "scheduled-ask")).toEqual({
      lastStatus: null,
      ownerPid: null,
    });

    const { client: next, pid: second } = await restartAfterCrash(
      fixture,
      first
    );
    try {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      expect(logged(fixture)).not.toContain(`scheduled-ask ${String(second)}`);
      expect(
        (await executions(fixture, summary.id))
          .filter((row) => row.name === "scheduled-ask")
          .map((row) => row.status)
      ).toEqual(["suspended"]);
      await answerRun(next.workspace(summary), suspended);
      await waitRunStatus(fixture, summary.id, { id: suspended }, "complete");
      expect(logged(fixture)).toContain(`scheduled-answered ${String(second)}`);
      await whenLogged(fixture, `scheduled-ask ${String(second)}`);
      await vi.waitFor(
        async () => {
          expect(
            (await scheduleState(fixture, summary.id, "scheduled-ask"))
              ?.lastStatus
          ).toBeNull();
          const again = (await executions(fixture, summary.id)).filter(
            (row) => row.name === "scheduled-ask" && row.id !== suspended
          );
          expect(again.map((row) => row.status)).toEqual([
            expect.stringMatching(OPEN_STATUS),
          ]);
        },
        { interval: 200, timeout: 30_000 }
      );
    } finally {
      next.close();
    }
  }, 180_000);

  it("cancels a scheduled run suspended on a question when the daemon stops", async () => {
    const fixture = generationFiles(testHome({ providers: false }));
    const { client, summary } = await startSwitchingWorkspace(
      fixture,
      moduleText(fixture, 0, { asking: true }),
      {},
      (started) => daemons.push(started)
    );
    const first = summary.pid ?? 0;
    await suspendedRun(fixture, summary.id, "scheduled-ask");
    client.close();
    await daemons.pop()?.close();
    expect(processAlive(first)).toBe(false);
    expect(
      (await executions(fixture, summary.id))
        .filter((row) => row.name === "scheduled-ask")
        .map((row) => row.status)
    ).toEqual(["cancelled"]);
    expect(await scheduleState(fixture, summary.id, "scheduled-ask")).toEqual({
      lastStatus: "cancelled",
      ownerPid: null,
    });
  }, 180_000);

  it("when the daemon crashes between a detach's steps, the next leaves the workspace detached and the generation finishing its run", async () => {
    const { child, fixture, lines } = await crashableDaemon();
    const client = await connect({ layout: fixture.machine, start: false });
    const summary = await client.attach(fixture.source);
    const first = summary.pid ?? 0;
    const runId = await client.workspace(summary).actions.launch("hold1", {});
    await whenLogged(fixture, `hold1 ${String(first)}`);
    const detaching = client.detach(summary.id);
    detaching.catch(() => undefined);
    await waitLine(lines, "detaching · waiting for engine generation 1");
    expect(await stored(fixture, summary.id)).toBe(false);
    await crash(child);
    client.close();
    expect(processAlive(first)).toBe(true);
    daemons.push(
      await startDaemon({ layout: fixture.machine, print: () => undefined })
    );
    const next = await connect({ layout: fixture.machine, start: false });
    try {
      expect(await next.workspaces()).toEqual([]);
      expect(await stored(fixture, summary.id)).toBe(false);
      expect(processAlive(first)).toBe(true);
      open(1, fixture);
      await gone(first, 60_000);
      expect(
        (await executions(fixture, summary.id)).find((r) => r.name === "hold1")
          ?.status
      ).toBe("complete");
      expect(runId).toBeDefined();
    } finally {
      next.close();
    }
  }, 180_000);

  it("completes a daemon stop while a detach waits for a retired generation, refusing the attach that waited on it", async () => {
    const lines: string[] = [];
    const fixture = await setUp({
      daemon: { print: (line) => lines.push(line) },
    });
    const first = fixture.summary.pid ?? 0;
    await fixture.client.workspace(fixture.summary).actions.launch("hold1", {});
    await whenLogged(fixture, `hold1 ${String(first)}`);
    const second = await switchFrom(fixture, first, 1);
    const settled = fixture.client.detach(fixture.summary.id).then(
      () => "detached",
      () => "refused"
    );
    await waitLine(lines, "detaching · waiting for engine generation 1");
    const attaching = fixture.client.attach(fixture.source).then(
      () => "attached",
      () => "refused"
    );
    await daemons.pop()?.close();
    expect(processAlive(first)).toBe(false);
    expect(processAlive(second)).toBe(false);
    expect(["detached", "refused"]).toContain(await settled);
    expect(await attaching).toBe("refused");
  }, 150_000);

  it("reports a workspace that did not load at boot as not running, and the one that did with its generation", async () => {
    const fixture = await setUp();
    const { source: otherSource } = writeWorkspace(
      join(fixture.gates, ".."),
      "other",
      moduleText(fixture, 0)
    );
    const other = await fixture.client.attach(otherSource);
    fixture.client.close();
    await daemons.pop()?.close();
    writeFileSync(otherSource, 'throw new Error("never loads");\n');
    daemons.push(
      await startDaemon({ layout: fixture.machine, print: () => undefined })
    );
    const client = await connect({ layout: fixture.machine, start: false });
    try {
      const pid = await vi.waitFor(
        async () => {
          const now = await client.workspaces();
          const healthy = now.find((each) => each.id === fixture.summary.id);
          expect(healthy?.state).toBe("ready");
          expect(now.find((each) => each.id === other.id)?.state).toBe(
            "failed"
          );
          return healthy?.pid ?? 0;
        },
        { interval: 200, timeout: 60_000 }
      );
      const status = await readStatus(fixture.machine.marblesDir);
      expect(
        status.workspaces.find((each) => each.id === fixture.summary.id)
      ).toMatchObject({ alive: true, host: "generation", pid });
      expect(
        status.workspaces.find((each) => each.id === other.id)
      ).toMatchObject({ alive: false, host: null, pid: null });
    } finally {
      client.close();
    }
  }, 150_000);

  it("stops an activity through the generation that holds its session, the other refusing with no effect", async () => {
    const marker = join(testHome({ providers: false }).path, "standin");
    await withEnv({ MARBLES_TEST_STANDIN: marker }, async () => {
      const fixture = await setUp({
        daemon: { generationEntry: fixtureEntry("generation-with-standin.ts") },
      });
      const first = fixture.summary.pid ?? 0;
      expect(readFileSync(marker, "utf8")).toBe(String(first));
      const workspace = fixture.client.workspace(fixture.summary);
      const holding = workspace.roll("hold1");
      await whenLogged(fixture, `hold1 ${String(first)}`);
      await switchFrom(fixture, first, 1);
      const retiringRun = (await workspace.snapshot()).runs.find(
        (run) => run.name === "hold1" && run.status === "running"
      );
      expect(retiringRun?.activities).toContainEqual(
        expect.objectContaining({
          actions: ["stop"],
          command: "tail -f build.log",
          id: "activity",
          sessionId: "session",
          startedAt: 1_700_000_000_000,
          status: "running",
          stop: { available: true },
          title: "test",
        })
      );
      await workspace.actions.runs.stopActivity("session", "activity");
      expect(readFileSync(`${marker}.log`, "utf8")).toBe(
        `stop ${String(first)}\n`
      );
      open(1, fixture);
      await holding;
    });
  }, 150_000);

  it("switches to an edit a helper got while the first generation loaded it", async () => {
    const home = testHome({ providers: false });
    const loading = join(home.path, "loading");
    const go = join(home.path, "go");
    const { root, source } = writeWorkspace(
      home.path,
      "project",
      `import { value } from "./helper.ts";\n${gatedSource(loading, go, 'import { step } from "@foundry.sh/marbles";\nexport const read = step("read").do(() => value);')}`
    );
    const helper = join(root, "helper.ts");
    writeFileSync(helper, "export const value = 1;\n");
    daemons.push(
      await startDaemon({ layout: home.layout, print: () => undefined })
    );
    const client = await connect({ layout: home.layout, start: false });
    try {
      const attaching = client.attach(source);
      await vi.waitFor(() => expect(existsSync(loading)).toBe(true), {
        interval: 20,
        timeout: 60_000,
      });
      writeFileSync(helper, "export const value = 200;\n");
      writeFileSync(go, "");
      const workspace = client.workspace(await attaching);
      await vi.waitFor(
        async () => expect((await workspace.roll("read")).value).toBe(200),
        { interval: 250, timeout: 60_000 }
      );
    } finally {
      client.close();
    }
  }, 120_000);

  it("switches to an edit of a helper a run imported after the load", async () => {
    const fixture = await setUp();
    const first = fixture.summary.pid ?? 0;
    const helper = join(fixture.gates, "..", "project", "runtime-helper.ts");
    writeFileSync(helper, "export const value = 1;\n");
    writeFileSync(
      fixture.source,
      `${moduleText(fixture, 1)}export const runtime = step("runtime").do(async () => (await import("./runtime-helper.ts")).value);\n`
    );
    const second = await readyOn(fixture, (pid) => pid !== first);
    const workspace = fixture.client.workspace(fixture.summary);
    expect((await workspace.roll("runtime")).value).toBe(1);
    writeFileSync(helper, "export const value = 200;\n");
    await readyOn(fixture, (pid) => pid !== second);
    expect((await workspace.roll("runtime")).value).toBe(200);
  }, 150_000);

  it("switches once a broken helper that kept a candidate from loading is fixed", async () => {
    const fixture = await setUp();
    const first = fixture.summary.pid ?? 0;
    const helper = join(fixture.gates, "..", "project", "broken-helper.ts");
    writeFileSync(
      helper,
      'throw new Error("broken helper");\nexport const value = 2;\n'
    );
    writeFileSync(
      fixture.source,
      `import { value } from "./broken-helper.ts";\n${moduleText(fixture, 1)}export const fixed = step("fixed").do(() => value);\n`
    );
    await vi.waitFor(
      async () =>
        expect((await fixture.client.workspaces())[0]?.error).toContain(
          "broken helper"
        ),
      { interval: 200, timeout: 60_000 }
    );
    expect((await fixture.client.workspaces())[0]?.pid).toBe(first);
    writeFileSync(helper, "export const value = 200;\n");
    await readyOn(fixture, (pid) => pid !== first);
    expect(
      (await fixture.client.workspace(fixture.summary).roll("fixed")).value
    ).toBe(200);
  }, 150_000);

  it("allows cancelling an active run on a detaching current generation so its drain finishes", async () => {
    const fixture = await setUp();
    const first = fixture.summary.pid ?? 0;
    const workspace = fixture.client.workspace(fixture.summary);
    const runId = await workspace.actions.launch("hold1", {});
    await whenLogged(fixture, `hold1 ${String(first)}`);

    const detaching = fixture.client.detach(fixture.summary.id);
    await vi.waitFor(
      async () =>
        expect((await fixture.client.workspaces())[0]?.error).toContain(
          "detaching"
        ),
      { interval: 50, timeout: 15_000 }
    );

    await expect(workspace.roll("where")).rejects.toThrow("detaching");
    await expect(workspace.snapshot()).rejects.toThrow("detaching");

    await workspace.actions.runs.cancel(runId);
    await detaching;
    expect(
      (await executions(fixture, fixture.summary.id)).find(
        (r) => r.name === "hold1"
      )?.status
    ).toBe("cancelled");
    expect(await stored(fixture, fixture.summary.id)).toBe(false);
  }, 90_000);

  it("keeps a workspace attached while a candidate swap is staging", async () => {
    const home = testHome({ providers: false });
    const loadingA = join(home.path, "loading-a");
    const releaseA = join(home.path, "release-a");
    const simpleStep =
      'import { step } from "@foundry.sh/marbles";\nexport const where = step("where").do(() => process.pid);\n';
    const { source: sourceA } = writeWorkspace(
      home.path,
      "project-a",
      simpleStep
    );
    const { source: sourceB } = writeWorkspace(
      home.path,
      "project-b",
      simpleStep
    );
    daemons.push(
      await startDaemon({ layout: home.layout, print: () => undefined })
    );
    const client = await connect({ layout: home.layout, start: false });
    try {
      const summaryA = await client.attach(sourceA);
      const first = summaryA.pid ?? 0;
      writeFileSync(sourceA, gatedSource(loadingA, releaseA, simpleStep));
      await vi.waitFor(() => expect(existsSync(loadingA)).toBe(true), {
        interval: 25,
        timeout: 60_000,
      });

      const summaryB = await client.attach(sourceB);
      expect(summaryB).toMatchObject({ pid: first, state: "ready" });

      writeFileSync(releaseA, "");
      const second = await vi.waitFor(
        async () => {
          const list = await client.workspaces();
          const a = list.find((entry) => entry.id === summaryA.id);
          const b = list.find((entry) => entry.id === summaryB.id);
          expect(a?.state).toBe("ready");
          expect(a?.pid).not.toBe(first);
          expect(b).toMatchObject({ pid: a?.pid, state: "ready" });
          return a?.pid ?? 0;
        },
        { interval: 100, timeout: 60_000 }
      );
      expect((await client.workspace(summaryA).roll("where")).value).toBe(
        second
      );
      expect((await client.workspace(summaryB).roll("where")).value).toBe(
        second
      );
    } finally {
      client.close();
    }
  }, 120_000);

  it("retries a detach queued behind a reload against the promoted successor", async () => {
    const home = testHome({ providers: false });
    const gate = join(home.path, "gate-reload");
    const loading = join(home.path, "reload-loading");
    const release = join(home.path, "reload-release");
    const { source } = writeWorkspace(
      home.path,
      "project",
      gatedSource(
        loading,
        release,
        'import { step } from "@foundry.sh/marbles";\nexport const where = step("where").do(() => process.pid);',
        gate
      )
    );
    daemons.push(
      await startDaemon({ layout: home.layout, print: () => undefined })
    );
    const client = await connect({ layout: home.layout, start: false });
    try {
      const summary = await client.attach(source);
      writeFileSync(gate, "");
      const reloading = client.reload(summary.id);
      await vi.waitFor(() => expect(existsSync(loading)).toBe(true), {
        interval: 25,
        timeout: 60_000,
      });

      const detaching = client.detach(summary.id);
      await new Promise((resolve) => setTimeout(resolve, 100));
      writeFileSync(release, "");

      await Promise.all([reloading, detaching]);
      expect(await client.workspaces()).toEqual([]);
      expect(await stored({ machine: home.layout }, summary.id)).toBe(false);
    } finally {
      client.close();
    }
  }, 120_000);

  it("waits for a retiring peer's detach drain on reattach and never undoes the reattach", async () => {
    const fixture = await setUp();
    const first = fixture.summary.pid ?? 0;
    const { source: otherSource } = writeWorkspace(
      join(fixture.gates, ".."),
      "project-other",
      'import { step } from "@foundry.sh/marbles";\nexport const ping = step("ping").do(() => process.pid);\n'
    );
    const otherSummary = await fixture.client.attach(otherSource);
    const workspace = fixture.client.workspace(fixture.summary);
    await workspace.actions.launch("hold1", {});
    await whenLogged(fixture, `hold1 ${String(first)}`);

    const detaching = fixture.client.detach(fixture.summary.id);
    await vi.waitFor(
      async () => expect(await stored(fixture, fixture.summary.id)).toBe(false),
      { interval: 25, timeout: 15_000 }
    );

    const second = (await fixture.client.reload(otherSummary.id)).pid ?? 0;
    expect(second).not.toBe(first);
    expect(processAlive(first)).toBe(true);

    let reattached = false;
    const attaching = fixture.client.attach(fixture.source).then((summary) => {
      reattached = true;
      return summary;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(reattached).toBe(false);

    open(1, fixture);
    const [, attached] = await Promise.all([detaching, attaching]);
    await gone(first);
    expect(attached).toMatchObject({ pid: second, state: "ready" });
    expect(await stored(fixture, fixture.summary.id)).toBe(true);

    const third = (await fixture.client.reload(otherSummary.id)).pid ?? 0;
    expect(third).not.toBe(second);
    expect(await stored(fixture, fixture.summary.id)).toBe(true);
    expect(
      (await fixture.client.workspaces()).find(
        (e) => e.id === fixture.summary.id
      )
    ).toMatchObject({ pid: third, state: "ready" });
    expect((await workspace.roll("where")).value).toBe(third);
  }, 150_000);

  it("never exposes a provisional hosted row to a candidate swap while a failing attach is loading", async () => {
    const home = testHome({ providers: false });
    const loadingB = join(home.path, "loading-b");
    const releaseB = join(home.path, "release-b");
    const { source: sourceA } = writeWorkspace(
      home.path,
      "project-a",
      'import { step } from "@foundry.sh/marbles";\nexport const where = step("where").do(() => ({ pid: process.pid, rev: 1 }));\n'
    );
    const { root: rootB, source: sourceB } = writeWorkspace(
      home.path,
      "project-b",
      gatedSource(
        loadingB,
        releaseB,
        'throw new Error("boom during failing attach");'
      )
    );
    daemons.push(
      await startDaemon({ layout: home.layout, print: () => undefined })
    );
    const client = await connect({ layout: home.layout, start: false });
    try {
      const summaryA = await client.attach(sourceA);
      const first = summaryA.pid ?? 0;
      const rejected = client.attach(sourceB).then(
        () => ({ ok: true as const }),
        (error: unknown) => ({ error, ok: false as const })
      );
      await vi.waitFor(() => expect(existsSync(loadingB)).toBe(true), {
        interval: 25,
        timeout: 60_000,
      });

      writeFileSync(
        sourceA,
        'import { step } from "@foundry.sh/marbles";\nexport const where = step("where").do(() => ({ pid: process.pid, rev: 2 }));\n'
      );
      const second = await readyOn({ client }, (pid) => pid !== first);
      expect(await client.workspaces()).toEqual([
        expect.objectContaining({
          id: summaryA.id,
          pid: second,
          state: "ready",
        }),
      ]);

      writeFileSync(releaseB, "");
      const outcome = await rejected;
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(String(outcome.error)).toContain("boom during failing attach");
      }
      expect(
        await stored({ machine: home.layout }, home.layout.workspace(rootB).id)
      ).toBeUndefined();
      expect(await client.workspaces()).toEqual([
        expect.objectContaining({
          id: summaryA.id,
          pid: second,
          state: "ready",
        }),
      ]);
    } finally {
      client.close();
    }
  }, 120_000);

  it("unregisters a started engine when WorkspaceRegistry.touch fails during attach so reattach loads fresh source", async () => {
    const home = testHome({ providers: false });
    const touchMarker = join(home.path, "fail-touch");
    const { root, source } = writeWorkspace(
      home.path,
      "project",
      'import { step } from "@foundry.sh/marbles";\nexport const version = step("version").do(() => "v1");\n'
    );
    await withEnv({ MARBLES_TEST_FAIL_TOUCH: touchMarker }, async () => {
      daemons.push(
        await startDaemon({
          generationEntry: fixtureEntry("generation-registry-hooks.ts"),
          layout: home.layout,
          print: () => undefined,
        })
      );
      const client = await connect({ layout: home.layout, start: false });
      try {
        writeFileSync(touchMarker, "");
        await expect(client.attach(source)).rejects.toThrow(
          "injected restore failure"
        );

        const workspaceId = home.layout.workspace(root).id;
        expect(await client.workspaces()).toEqual([]);
        expect(await stored({ machine: home.layout }, workspaceId)).not.toBe(
          true
        );
        await expect(
          client.command("runs.roll", {
            name: "version",
            workspace: workspaceId,
          })
        ).rejects.toMatchObject({
          code: expect.stringMatching(NOT_HOSTED_OR_FOUND_RE),
        });

        writeFileSync(
          source,
          'import { step } from "@foundry.sh/marbles";\nexport const version = step("version").do(() => "v2");\n'
        );
        const attached = await client.attach(source);
        expect(attached.state).toBe("ready");
        expect((await client.workspace(attached).roll("version")).value).toBe(
          "v2"
        );
      } finally {
        client.close();
      }
    });
  }, 120_000);
});
