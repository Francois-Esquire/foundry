import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { step, workflow } from "~/authoring";
import { Marbles, sqliteStore } from "~/entries/sdk";
import { temporaryDirectory } from "./helpers/temporary";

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
  return {
    calls,
    definitions: [
      count,
      held,
      workflow("checked")
        .config({ retry: { maxAttempts: 3 } })
        .next(flaky),
    ],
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

  expect(
    (await two.runs.list()).map((run) => [run.id, run.status]),
    "the other instance lists every run in the store"
  ).toEqual([
    [counted.id, "complete"],
    [checked.id, "complete"],
  ]);
  expect(
    (await two.runs.list({ name: "checked" })).map((run) => run.id),
    "filtered by name"
  ).toEqual([checked.id]);
  expect(
    (await two.engine.runs()).map((run) => run.id),
    "its engine lists only its own"
  ).toEqual([]);

  one.engine.task({ name: "ping", run: () => "pong" });
  const ping = await one.launch<string>("ping", {});
  expect(await ping.result, "task completes on first instance").toBe("pong");
  expect(
    (await two.runs.list({ name: "ping" })).map((run) => [
      run.id,
      run.kind,
      run.status,
    ]),
    "the other instance reloads task executions when listing all runs"
  ).toEqual([[ping.id, "task", "complete"]]);

  await one.dispose();
  const after = await started({
    definitions: work().definitions,
    root,
    store: sqliteStore(file),
  });
  expect(
    (await after.runs.list()).map((run) => run.id),
    "a later instance reads what the file kept"
  ).toEqual([counted.id, checked.id, ping.id]);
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
    await Promise.all(queued.map((run) => run.result)),
    "all five finish"
  ).toHaveLength(5);

  const driven = work();
  const theirs = await started({
    definitions: driven.definitions,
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
  await Promise.all(together.map((run) => run.result));

  driven.fail(1);
  const unretried = await theirs.launch<string>("checked", {});
  await expect(
    unretried.result,
    "the workflow's own retry is off"
  ).rejects.toThrow("flaked");
  driven.fail(1);
  const asked = await theirs.launch<string>(
    "checked",
    {},
    { retry: { maxAttempts: 2 } }
  );
  expect(await asked.result, "a launch can still ask").toBe("steady");
});

it("refuses work before it starts", () => {
  const marbles = new Marbles({ root: temporaryDirectory("sdk-") });
  expect(() => marbles.engine).toThrow("Marbles has not started");
});
