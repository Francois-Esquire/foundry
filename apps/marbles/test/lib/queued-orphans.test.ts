import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { thisProcess } from "@foundry/lib/node/process-identity";
import { afterEach, beforeEach, expect, it } from "vitest";
import { step } from "~/authoring";
import type { Engine } from "~/lib/engine";
import { testEngine } from "../helpers/engine";
import { exitedPid, leftBehind, storedExecution } from "../helpers/executions";

let root: string;
let state: string;
const engines: Engine[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "marbles-queued-orphans-"));
  state = join(root, "state");
});

afterEach(async () => {
  await Promise.allSettled(engines.splice(0).map((engine) => engine.dispose()));
  await rm(root, { force: true, recursive: true });
});

async function engineHere(
  ran: string[],
  lines: string[] = []
): Promise<Engine> {
  const engine = testEngine({
    dataDir: state,
    print: (line) => lines.push(line),
    root,
  });
  engines.push(engine);
  engine.define(
    step("tidy").do(() => {
      ran.push("tidy");
    })
  );
  engine.task({
    name: "save",
    pool: "system",
    run: () => {
      ran.push("save");
      return 42;
    },
  });
  await engine.start();
  return engine;
}

it("takes a gone process's queued runs as it starts, and runs them", async () => {
  const dead = { pid: exitedPid(), started: null };
  await leftBehind(state, dead.pid, [
    { id: "rn-orphan", input: {} },
    { id: "rn-orphan-step", input: {}, kind: "workflow", name: "tidy" },
  ]);
  const ran: string[] = [];
  const engine = await engineHere(ran);
  await expect.poll(() => ran.toSorted()).toEqual(["save", "tidy"]);
  await expect
    .poll(async () => (await storedExecution(state, "rn-orphan"))?.status)
    .toBe("complete");
  expect(await engine.recoverRuns()).toEqual({ adopted: [], interrupted: [] });
});

it("recovers a gone process's queued run left while it runs, and runs it", async () => {
  const dead = { pid: exitedPid(), started: null };
  const ran: string[] = [];
  const engine = await engineHere(ran);
  await leftBehind(state, dead.pid, [{ id: "rn-offered", input: {} }]);
  const summary = await engine.recoverRuns();
  expect(summary.adopted).toContain("rn-offered");
  await expect.poll(() => ran).toEqual(["save"]);
  await expect
    .poll(async () => (await storedExecution(state, "rn-offered"))?.status)
    .toBe("complete");
});

it("leaves the runs of an owner that dies during a cleanup to the next one", async () => {
  const first = { pid: exitedPid(), started: null };
  const second = { pid: process.ppid, started: null };
  const gone = new Set([first.pid]);
  const dying = new Set<number>();
  const engine = testEngine({
    dataDir: state,
    liveness: { identity: thisProcess, isGone: ({ pid }) => gone.has(pid) },
    print: () => undefined,
    root,
    spawned: join(root, "spawned"),
    stopOrphans: () => {
      for (const pid of dying) {
        gone.add(pid);
      }
      return Promise.resolve({ problems: [], stopped: [] });
    },
  });
  engines.push(engine);
  await engine.start();
  dying.add(second.pid);
  await leftBehind(state, first.pid, [{ id: "rn-first", status: "running" }]);
  await leftBehind(state, second.pid, [{ id: "rn-second", status: "running" }]);
  expect((await engine.recoverRuns()).interrupted).toEqual(["rn-first"]);
  expect((await engine.recoverRuns()).interrupted).toEqual(["rn-second"]);
});

it("moves nothing when the owner is alive", async () => {
  const alive = { pid: process.ppid, started: null };
  await leftBehind(state, alive.pid, [{ id: "rn-alive", input: {} }]);
  const ran: string[] = [];
  const engine = await engineHere(ran);
  expect(await engine.recoverRuns()).toEqual({ adopted: [], interrupted: [] });
  expect(ran).toEqual([]);
  expect(await storedExecution(state, "rn-alive")).toMatchObject({
    owner: { pid: alive.pid },
    status: "queued",
  });
});

it("takes it once when two engines race to recover it", async () => {
  const dead = { pid: exitedPid(), started: null };
  const ran: string[] = [];
  const first = await engineHere(ran);
  const second = await engineHere(ran);
  await leftBehind(state, dead.pid, [{ id: "rn-raced", input: {} }]);
  await Promise.all([first.recoverRuns(), second.recoverRuns()]);
  await expect.poll(() => ran).toEqual(["save"]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(ran).toEqual(["save"]);
});

it("recovers nothing once it has begun to retire", async () => {
  const dead = { pid: exitedPid(), started: null };
  const ran: string[] = [];
  const engine = await engineHere(ran);
  await engine.retire({ pid: thisProcess().pid + 1, started: null });
  await leftBehind(state, dead.pid, [{ id: "rn-late", input: {} }]);
  expect(await engine.recoverRuns()).toEqual({ adopted: [], interrupted: [] });
  expect((await storedExecution(state, "rn-late"))?.owner?.pid).toBe(dead.pid);
});

it("leaves a gone process's unrunnable queued run queued safely and logs why once", async () => {
  const dead = { pid: exitedPid(), started: null };
  const lines: string[] = [];
  const engine = await engineHere([], lines);
  await leftBehind(state, dead.pid, [
    { id: "rn-unknown", input: {}, name: "gone-task" },
  ]);
  await engine.recoverRuns();
  await engine.recoverRuns();
  await engine.recoverRuns();
  const reported = lines.filter(
    (line) => line.includes("rn-unknown") && line.includes("left queued")
  );
  expect(reported).toHaveLength(1);
  expect(reported[0]).toContain('no task named "gone-task" is registered here');
  expect((await storedExecution(state, "rn-unknown"))?.status).toBe("queued");
});
