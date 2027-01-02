import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { afterEach, expect, it, vi } from "vitest";
import { observe, run, schedule, step, workflow } from "~/authoring";
import { Marbles, sqliteStore } from "~/entries/sdk";
import { WorkspaceRegistry } from "~/storage/workspaces";
import { occurrencesOf, startScheduler } from "./helpers/schedules";
import { temporaryDirectory } from "./helpers/temporary";
import { directFact } from "./helpers/usage-store";

const open: Marbles[] = [];

afterEach(async () => {
  for (const marbles of open.splice(0)) {
    await marbles.dispose();
  }
});

function started(options: ConstructorParameters<typeof Marbles>[0]) {
  const marbles = new Marbles(options);
  open.push(marbles);
  return marbles.start();
}

function work() {
  const calls: string[] = [];
  const gate = Promise.withResolvers<void>();
  let failures = 0;
  const count = step("count").do(() => {
    calls.push("count");
    return calls.length;
  });
  const flaky = step("flaky").do(() => {
    calls.push("flaky");
    if (failures > 0) {
      failures -= 1;
      throw new Error("flaked");
    }
    return "steady";
  });
  const held = step("held").do(async () => {
    calls.push("held");
    await gate.promise;
    return "released";
  });
  const checked = workflow("checked")
    .config({ retry: { maxAttempts: 3 } })
    .next(flaky);
  const relay = workflow("relay").next(
    step("hand-on").do(async () => {
      const { result } = await run.enqueue(checked);
      return await result.catch((error: Error) => error.message);
    })
  );
  const reader = step("reader").do(async () =>
    (await run.list({ status: "complete" })).map(({ id }) => id)
  );
  return {
    calls,
    checked,
    definitions: [count, held, checked, relay, reader],
    fail: (times: number) => {
      failures = times;
    },
    release: gate.resolve,
  };
}

it("launches, keys, retries and lists runs over one SQLite file that two instances share", async () => {
  const root = temporaryDirectory("sdk-");
  const file = join(root, "state", "marbles.db");
  const first = work();
  const second = work();
  const one = await started({
    definitions: first.definitions,
    root,
    store: sqliteStore(file),
  });
  const two = await started({
    definitions: second.definitions,
    root,
    store: sqliteStore(file),
  });
  const elsewhere = await started({
    definitions: work().definitions,
    root,
    store: sqliteStore(file),
    workspaceId: "elsewhere",
  });

  const counted = await one.launch<number>("count", {}, { key: "once" });
  expect(await counted.result, "first launch").toBe(1);
  const again = await one.launch<number>("count", {}, { key: "once" });
  expect(
    [again.id, again.reused, await again.result],
    "the same key gives the same run"
  ).toEqual([counted.id, true, 1]);

  first.fail(2);
  const checked = await one.launch<string>("checked", {});
  expect(await checked.result, "its workflow asks for three attempts").toBe(
    "steady"
  );
  expect(await one.runs.get(checked.id), "read by id").toMatchObject({
    id: checked.id,
    name: "checked",
    output: "steady",
    status: "complete",
  });

  one.engine.task({ name: "ping", run: () => "pong" });
  const ping = await one.launch<string>("ping", {});
  expect(await ping.result, "a host task completes").toBe("pong");
  const holding = await one.launch<string>("held", {});
  await expect.poll(() => first.calls.at(-1)).toBe("held");
  const foreign = await elsewhere.launch<number>("count", {});
  await foreign.result;

  const read = await two.launch<string[]>("reader", {});
  expect(
    await read.result,
    "an authored run.list() on the other instance reads its runs"
  ).toEqual([counted.id, checked.id, ping.id]);

  const before = [
    [counted.id, "workflow", "complete"],
    [checked.id, "workflow", "complete"],
    [ping.id, "task", "complete"],
  ];
  const own = [read.id, "workflow", "complete"];
  const listed = async () =>
    (await two.engine.readRuns()).map(({ id, kind, status }) => [
      id,
      kind,
      status,
    ]);
  expect(
    await listed(),
    "so does its engine, with its own beside them"
  ).toEqual([...before, [holding.id, "workflow", "running"], own]);
  const everyRun = await two.runs.list();
  expect(
    await Promise.all(everyRun.map(({ id }) => two.runs.get(id))),
    "each run it lists can be read by id, whoever launched it"
  ).toEqual(everyRun);
  first.release();
  await holding.result;
  const finished = [...before, [holding.id, "workflow", "complete"], own];
  expect(await listed(), "and follows a run it did not launch").toEqual(
    finished
  );
  const watching = await two.engine.executions.subscribe(() => undefined);
  watching.unsubscribe();
  expect(await listed(), "whatever was read before").toEqual(finished);
  expect(
    await elsewhere.runs.get(counted.id),
    "but not from another workspace"
  ).toBeNull();
  expect(
    (await two.runs.list({ name: "checked" })).map(({ id }) => id),
    "filtered by name"
  ).toEqual([checked.id]);
  expect(
    (await two.engine.runs()).map(({ id }) => id),
    "its engine's run records are only its own"
  ).toEqual([read.id]);
  expect(
    (await elsewhere.runs.list()).map(({ id }) => id),
    "another workspace in the same file lists only its own"
  ).toEqual([foreign.id]);

  await one.dispose();
  const after = await started({
    definitions: work().definitions,
    root,
    store: sqliteStore(file),
  });
  expect(
    (await after.runs.list()).map(({ id }) => id),
    "a later instance reads what the file kept"
  ).toEqual([counted.id, checked.id, ping.id, holding.id, read.id]);
});

it("leaves concurrency and retries to whoever drives it when execution is external", async () => {
  const root = temporaryDirectory("sdk-");
  const own = work();
  const mine = await started({ definitions: own.definitions, root });
  const queued = await Promise.all(
    Array.from({ length: 5 }, () => mine.launch<string>("held", {}))
  );
  await expect
    .poll(() => own.calls.length, { message: "its own limit of four" })
    .toBe(4);
  await new Promise((done) => setTimeout(done, 100));
  expect(own.calls.length, "the fifth waits for a slot").toBe(4);
  own.release();
  expect(
    await Promise.all(queued.map(({ result }) => result)),
    "all five finish"
  ).toHaveLength(5);
  own.fail(1);
  const kept = await mine.launch<string>("relay", {});
  expect(await kept.result, "a run it enqueues keeps its own retry").toBe(
    "steady"
  );

  const driven = work();
  const theirs = await started({
    definitions: [...driven.definitions, schedule(driven.checked).every("1s")],
    execution: "external",
    root,
    workspaceId: "driven",
  });
  const together = await Promise.all(
    Array.from({ length: 12 }, () => theirs.launch<string>("held", {}))
  );
  await expect
    .poll(() => driven.calls.length, { message: "no limit of its own" })
    .toBe(12);
  driven.release();
  await Promise.all(together.map(({ result }) => result));

  driven.fail(1);
  const unretried = await theirs.launch<string>("checked", {});
  await expect(
    unretried.result,
    "the workflow's own retry is off"
  ).rejects.toThrow("flaked");
  driven.fail(1);
  const direct = await theirs.engine.launch<string>("checked", {});
  await expect(direct.result, "through its engine too").rejects.toThrow(
    "flaked"
  );
  driven.fail(1);
  const relayed = await theirs.launch<string>("relay", {});
  expect(await relayed.result, "for a run another run enqueues").toContain(
    "flaked"
  );
  driven.fail(1);
  const scheduler = startScheduler(theirs.engine);
  const occurrence = await vi.waitFor(
    async () => {
      const [first] = await occurrencesOf(theirs.engine, "checked");
      expect(first?.state.kind).toBe("settled");
      return first;
    },
    { interval: 50, timeout: 10_000 }
  );
  await scheduler.stop();
  expect(occurrence?.state, "for a run a schedule starts").toMatchObject({
    outcome: "failed",
  });
  driven.fail(1);
  const asked = await theirs.launch<string>(
    "checked",
    {},
    { retry: { maxAttempts: 2 } }
  );
  expect(await asked.result, "a launch can still ask").toBe("steady");
}, 20_000);

it("tells observers how a run ended once it is out of attempts, and answers them about it", async () => {
  const { checked, definitions, fail } = work();
  const seen: unknown[] = [];
  const cleanup = step("cleanup").do(() => "cleaned");
  const marbles = await started({
    definitions: [
      ...definitions,
      cleanup,
      observe(
        run,
        async (event) => {
          const ended = await run.get(event.data.runId);
          if (ended?.name !== "checked") {
            return;
          }
          const { result } = await run.enqueue(cleanup);
          seen.push([event.type, ended.id, ended.status, await result]);
        },
        { name: "endings", types: ["run.completed", "run.failed"] }
      ),
    ],
    root: temporaryDirectory("sdk-"),
    store: sqliteStore(join(temporaryDirectory("sdk-"), "marbles.db")),
  });

  fail(2);
  const recovered = await marbles.launch("checked", {});
  await recovered.result;
  await expect
    .poll(() => seen, { message: "two failed attempts are not an ending" })
    .toEqual([["run.completed", recovered.id, "complete", "cleaned"]]);

  fail(3);
  const failed = await marbles.engine.enqueueDefinition(checked, {});
  await expect(failed.result).rejects.toThrow("flaked");
  await expect
    .poll(() => seen.slice(1), { message: "the last attempt is" })
    .toEqual([["run.failed", failed.id, "failed", "cleaned"]]);
});

it("refuses work before it starts", () => {
  const marbles = new Marbles({ root: temporaryDirectory("sdk-") });
  expect(() => marbles.engine).toThrow("Marbles has not started");
});

it("keeps host state in memory by default and restores only opted-in JSON state", async () => {
  const root = temporaryDirectory("marbles-host-state-");
  const directory = join(root, "host");
  const workspaceId = "scope";
  const first = await started({ root, workspaceId });
  await first.engine.usage.record(directFact("ephemeral"));
  await first.dispose();
  const second = await started({ root, workspaceId });
  expect((await second.engine.usage.read()).facts).toEqual([]);
  expect(existsSync(directory)).toBe(false);
  await second.dispose();

  const local = await started({ root, state: directory, workspaceId });
  await local.engine.usage.record(directFact("saved"));
  await local.engine.triggers.saveMonitorState("health", {
    observed: { last: "ready" },
  });
  await local.dispose();
  const again = await started({ root, state: directory, workspaceId });
  expect(
    (await again.engine.usage.read()).facts.map((row) => row.turnId)
  ).toEqual(["saved"]);
  expect(await again.engine.triggers.monitorState("health")).toEqual({
    observed: { last: "ready" },
  });
  await again.dispose();
  const other = await started({ root, state: directory, workspaceId: "other" });
  expect((await other.engine.usage.read()).facts).toEqual([]);
  expect(await other.engine.triggers.monitorState("health")).toBeUndefined();
  expect(readdirSync(directory).every((file) => file.endsWith(".json"))).toBe(
    true
  );
  expect(existsSync(join(root, "marbles.db"))).toBe(false);
});

it("keeps registry updates across independent JSON writers and leaves a rejected edit intact", async () => {
  const directory = temporaryDirectory("marbles-registry-");
  const registry = () => new WorkspaceRegistry({ directory });
  await Promise.all([
    registry().touch({ id: "a", root: "/a" }, null, { hosted: true }),
    registry().touch({ id: "b", root: "/a/b" }, "config"),
  ]);
  expect(await registry().parentScope("/a/b", "b")).toBe("a");
  await expect(
    registry().touch({ id: "a", root: "/changed" }, null)
  ).rejects.toThrow("different root");
  expect(await registry().read("a")).toMatchObject({
    hosted: true,
    root: "/a",
  });
  expect(await registry().unhost("a")).toBe(true);
  expect(await registry().unhost("a")).toBe(false);
  expect((await registry().list()).map((item) => item.id)).toEqual(["a", "b"]);
  expect(existsSync(join(directory, "marbles.db"))).toBe(false);
});

it("keeps host data outside a caller-owned SQLite database", async () => {
  const root = temporaryDirectory("sdk-caller-");
  const client = createClient({ url: "file::memory:?cache=shared" });
  const store = sqliteStore(drizzle({ client }));
  try {
    const first = await started({ root, store });
    await first.engine.triggers.saveMonitorState("ready", {
      observed: { value: true },
    });
    await first.engine.usage.record(directFact("first"));
    await first.dispose();
    const second = await started({ root, store });
    expect(await second.engine.triggers.monitorState("ready")).toBeUndefined();
    expect((await second.engine.usage.read()).facts).toEqual([]);
    await second.dispose();
    expect(readdirSync(root)).toEqual([]);
    const state = join(root, "local");
    const local = await started({ root, state, store });
    await local.engine.usage.record(directFact("saved"));
    await local.dispose();
    const withoutSqlite = await started({ root, state });
    expect(
      (await withoutSqlite.engine.usage.read()).facts.map((fact) => fact.turnId)
    ).toEqual(["saved"]);
  } finally {
    client.close();
  }
});
