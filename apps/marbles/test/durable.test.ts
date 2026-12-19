import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createQueueClient } from "@foundry/queue/client";
import { Tasks } from "@foundry/tasks";
import {
  agent,
  artifact,
  durable,
  monitor,
  run,
  schedule,
  step,
} from "@foundry.sh/marbles";
import { Catalog } from "@foundry.sh/marbles/lib";
import { spawn } from "bun";
import { afterEach, expect, it, vi } from "vitest";
import type { Engine } from "~/lib/engine";
import { TASKS } from "~/lib/events/source";
import { testEngine } from "./helpers/engine";
import { CODEX } from "./helpers/harnesses";
import { testHome } from "./helpers/home";
import { locked, lockedWorkflow } from "./helpers/locked";
import { startScheduler } from "./helpers/schedules";
import { temporaryDirectory } from "./helpers/temporary";

const engines: Engine[] = [];
afterEach(async () => {
  await Promise.all(engines.splice(0).map((engine) => engine.dispose()));
});

it("reuses successful computations by context, source and dependency values", async () => {
  let calls = 0;
  const compute = () => {
    calls += 1;
    return { count: calls };
  };
  const read = step("read").do(async () => {
    await Promise.resolve();
    return Promise.all([
      durable(compute, [{ a: 1, b: [2] }]),
      durable(compute, [{ a: 1, b: [2] }]),
    ]);
  });
  const engine = testEngine({ pools: { default: { limit: 1 } } });
  engines.push(engine);
  engine.define(read);
  await engine.start();
  expect(await engine.execute(read, {})).toEqual([{ count: 1 }, { count: 1 }]);
  expect(await engine.execute(read, {})).toEqual([{ count: 1 }, { count: 1 }]);
  expect(calls).toBe(1);
  let recountCalls = 0;
  const recount = () =>
    step("recount").do(() =>
      durable(() => {
        recountCalls += 1;
        return recountCalls;
      })
    );
  expect(await engine.execute(recount(), {})).toBe(1);
  expect(await engine.execute(recount(), {})).toBe(1);
});

it("collects callback schedules and runs their durable calls", async () => {
  let calls = 0;
  const tick = schedule("tick")
    .every("5m")
    .do(
      async () =>
        await durable(() => {
          calls += 1;
          return calls;
        })
    );
  const catalog = Catalog.collect([tick]);
  catalog.validate();
  const engine = testEngine({ collect: [tick] });
  engines.push(engine);
  await engine.start();
  const target = engine.definition(tick.workflow);
  expect(target).toBeDefined();
  if (!target) {
    throw new Error("schedule callback was not registered");
  }
  expect(await engine.execute(target, {})).toBe(1);
  expect(await engine.execute(target, {})).toBe(1);
});

it("keys values structurally, isolates definitions, nests, and retries failures", async () => {
  let calls = 0;
  let dependencies: readonly unknown[] | undefined;
  let name = "first";
  const failures = new Set<string>();
  let compute = async () => {
    await Promise.resolve();
    calls += 1;
    return { count: calls };
  };
  const read = step("values").do(() => durable(name, compute, dependencies));
  const other = step("other").do(() => durable(name, compute, dependencies));
  const nested = step("nested").do(() =>
    durable(async () => await durable(() => "nested"))
  );
  const empty = step("empty").do(() => durable(() => undefined));
  const engine = testEngine();
  engines.push(engine);
  for (const definition of [read, other, nested, empty]) {
    engine.define(definition);
  }
  await engine.start();
  expect(await engine.execute(read, {}), "first result").toEqual({ count: 1 });
  dependencies = [];
  expect(await engine.execute(read, {}), "omitted equals empty").toEqual({
    count: 1,
  });
  dependencies = [1];
  expect(await engine.execute(read, {}), "new dependency").toEqual({
    count: 2,
  });
  dependencies = [];
  expect(await engine.execute(read, {}), "old key reused").toEqual({
    count: 1,
  });
  name = "second";
  expect(await engine.execute(read, {}), "new name").toEqual({ count: 3 });
  expect(await engine.execute(other, {}), "separate context").toEqual({
    count: 4,
  });
  compute = async () => ({ count: 100 });
  expect(await engine.execute(read, {}), "changed callback").toEqual({
    count: 100,
  });
  expect(await engine.execute(nested, {})).toBe("nested");
  expect(await engine.execute(empty, {})).toBeUndefined();
  expect(await engine.execute(empty, {})).toBeUndefined();
  compute = async () => {
    if (failures.has("compute")) {
      throw new Error("try again");
    }
    return { count: 200 };
  };
  failures.add("compute");
  await expect(engine.execute(read, {})).rejects.toThrow("try again");
  failures.clear();
  expect(await engine.execute(read, {}), "failure does not poison key").toEqual(
    { count: 200 }
  );
  const invalid = step("invalid").do(() => durable(() => 1, [new Date()]));
  await expect(engine.execute(invalid, {})).rejects.toThrow("not plain");
  await expect(durable(() => 1)).rejects.toThrow("inside a Marbles callback");
});

it("retains values across history pruning, database reopen, and overlapping engines", async () => {
  const state = temporaryDirectory("marbles-durable-");
  let calls = 0;
  const read = step("persisted").do(() =>
    durable(async () => {
      await Promise.resolve();
      calls += 1;
      return { count: calls };
    })
  );
  const open = async () => {
    const engine = testEngine({ state });
    engines.push(engine);
    engine.define(read);
    await engine.start();
    return engine;
  };
  const first = await open();
  const second = await open();
  const values = await Promise.all([
    first.execute(read, {}),
    second.execute(read, {}),
  ]);
  expect(values).toEqual([{ count: 1 }, { count: 1 }]);
  expect(calls, "one persisted computation").toBe(1);
  await first.executions.prune(
    first.executions.list().map((entry) => entry.id),
    () => "test"
  );
  await Promise.all([first.dispose(), second.dispose()]);
  const third = await open();
  expect(
    await third.execute(read, {}),
    "result survives pruning and reopen"
  ).toEqual({ count: 1 });
  expect(calls).toBe(1);
  await third.dispose();
});

it("establishes contexts for workflow setup, agents and observers after await", async () => {
  let calls = 0;
  const compute = () => {
    calls += 1;
    return calls;
  };
  const leaf = step("leaf").do(() => "done");
  const flow = lockedWorkflow("flow", async () => {
    await Promise.resolve();
    await durable(compute);
    return locked(leaf);
  });
  const recipe = agent("recipe", async () => {
    await Promise.resolve();
    const value = await durable(compute);
    return { prompt: `Review ${value}` };
  });
  const seen: number[] = [];
  const engine = testEngine();
  engines.push(engine);
  engine.define(flow);
  engine.observe(
    TASKS,
    async () => {
      await Promise.resolve();
      seen.push(await durable(compute));
    },
    { name: "watch" }
  );
  await engine.start();
  expect(await engine.execute(flow, {})).toBe("done");
  expect(await engine.execute(flow, {})).toBe("done");
  expect(calls, "workflow setup reused").toBe(1);
  await engine.agents.session(recipe);
  await engine.agents.session(recipe);
  expect(calls, "agent reused in its own context").toBe(2);
  const tasks = new Tasks({ store: engine.taskStore });
  await tasks.create({ title: "one" });
  await tasks.create({ title: "two" });
  await vi.waitFor(() => expect(seen).toEqual([3, 3]));
  expect(calls, "observer reused in its own context").toBe(3);
});

it("reuses durable values during real schedule occurrences and monitor callbacks", async () => {
  const root = temporaryDirectory("marbles-durable-monitor-");
  const seen: number[] = [];
  let computed = 0;
  const compute = () => {
    computed += 1;
    return computed;
  };
  let ticks = 0;
  const tick = schedule("frequent")
    .every("20ms")
    .do(async () => {
      ticks += 1;
      await durable(compute);
    });
  const engine = testEngine({ collect: [tick], root });
  engines.push(engine);
  const watched = monitor("*.md")
    .name("docs")
    .do(async () => {
      await Promise.resolve();
      seen.push(await durable(compute));
    });
  engine.monitor(watched);
  await engine.start();
  const scheduler = startScheduler(engine);
  try {
    await vi.waitFor(() => expect(ticks).toBeGreaterThanOrEqual(2), {
      timeout: 5000,
    });
  } finally {
    await scheduler.stop();
  }
  expect(computed, "schedule occurrences share a value").toBe(1);
  writeFileSync(join(root, "guide.md"), "one");
  await engine.run(watched.key, {});
  writeFileSync(join(root, "guide.md"), "two");
  await engine.run(watched.key, {});
  expect(seen, "monitor calls share their own value").toEqual([2, 2]);
});

it("recovers an interrupted computation after its process is killed", async () => {
  const home = testHome();
  const state = join(home.path, "state");
  const log = join(home.path, "computations");
  const entered = join(home.path, "entered");
  const helper = resolve(import.meta.dirname, "fixtures/durable-process.ts");
  const launchProcess = (hold: boolean) => {
    const child = spawn(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `import { runDurableProcess } from ${JSON.stringify(helper)}; await runDurableProcess(${JSON.stringify(state)}, ${JSON.stringify(log)}, ${JSON.stringify(entered)}, ${String(hold)});`,
      ],
      {
        cwd: resolve(import.meta.dirname, ".."),
        env: home.env,
        stderr: "pipe",
        stdout: "pipe",
      }
    );
    home.track(child.pid, false);
    return child;
  };
  const first = launchProcess(true);
  try {
    await vi.waitFor(
      () => {
        expect(first.exitCode, "original process remains alive").toBeNull();
        expect(existsSync(entered), "original computation started").toBe(true);
      },
      { timeout: 10_000 }
    );
  } finally {
    first.kill("SIGKILL");
    await first.exited;
  }
  for (const stage of ["recovery", "saved result reuse"]) {
    const next = launchProcess(false);
    const output = new Response(next.stdout).text();
    const errors = new Response(next.stderr).text();
    try {
      expect(await next.exited, await errors).toBe(0);
      expect((await output).trim(), stage).toBe("2");
    } finally {
      next.kill();
      await next.exited;
    }
  }
  expect(
    readFileSync(log, "utf8").trim().split("\n"),
    "only interrupted work is repeated"
  ).toHaveLength(2);
}, 30_000);

it("keeps shared computation alive when one caller is cancelled", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const read = step("shared").do(() =>
    durable(async () => {
      calls += 1;
      entered.resolve();
      await release.promise;
      return 42;
    })
  );
  const engine = testEngine();
  engines.push(engine);
  engine.define(read);
  await engine.start();
  const first = await engine.enqueueDefinition(read, {});
  const cancelled = first.result.catch(() => undefined);
  try {
    await entered.promise;
    const second = engine.execute(read, {});
    await engine.cancel(first.id);
    release.resolve();
    await cancelled;
    expect(await second).toBe(42);
    expect(await engine.execute(read, {})).toBe(42);
    expect(calls).toBe(1);
  } finally {
    release.resolve();
    await cancelled;
  }
});

it("reuses a successful value when the containing step retries", async () => {
  let computed = 0;
  let attempts = 0;
  const read = step("retry")
    .config({ retry: { maxAttempts: 2 } })
    .do(async () => {
      const value = await durable(() => {
        computed += 1;
        return computed;
      });
      attempts += 1;
      if (attempts === 1) {
        throw new Error("retry the remaining work");
      }
      return value;
    });
  const engine = testEngine();
  engines.push(engine);
  engine.define(read);
  await engine.start();
  expect(await engine.execute(read, {})).toBe(1);
  expect(attempts).toBe(2);
  expect(computed).toBe(1);
});

it("allows a running step to call durable while its generation retires", async () => {
  const entered = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const read = step("retiring").do(async () => {
    entered.resolve();
    await proceed.promise;
    return await durable(() => "finished");
  });
  const engine = testEngine({ pools: { default: { limit: 1 } } });
  engines.push(engine);
  engine.define(read);
  await engine.start();
  const pending = engine.execute(read, {});
  pending.catch(() => undefined);
  try {
    await entered.promise;
    const retired = await engine.retire({ pid: 0, started: "successor" });
    proceed.resolve();
    expect(await pending).toBe("finished");
    await retired.ended;
  } finally {
    proceed.resolve();
    await pending.catch(() => undefined);
  }
});

function regressionEngine(options: Parameters<typeof testEngine>[0] = {}) {
  const engine = testEngine(options);
  engines.push(engine);
  return engine;
}
it("schedule builder can be reused", () => {
  const builder = schedule(() => 1);
  expect(() =>
    Catalog.collect([builder.every("1h"), builder.every("2h")])
  ).not.toThrow();
});
it("context getters invalidate", async () => {
  const engine = regressionEngine();
  await engine.dispose();
  expect(engine.context.models).toBeUndefined();
  expect(engine.context.providerUsage).toBeUndefined();
});
it("concurrent startup callers succeed", async () => {
  const engine = regressionEngine();
  const a = agent(async () => ({ prompt: String(await durable(() => 1)) }));
  const result = await Promise.allSettled([
    engine.agents.session(a),
    engine.agents.session(a),
  ]);
  expect(result.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
});
it.each(["pool", "register"])(
  "setup failure retries: %definition",
  async (mode) => {
    let failed = false;
    const engine = regressionEngine({
      createQueueClient: (options) => {
        const c = createQueueClient(options);
        return {
          ...c,
          configurePool: (pool) => {
            if (mode === "pool" && pool.name === "marbles.durable" && !failed) {
              failed = true;
              return Promise.reject(new Error("transient"));
            }
            return c.configurePool(pool);
          },
          register: (name, handler) => {
            if (
              mode === "register" &&
              name.startsWith("marbles.durable:") &&
              !failed
            ) {
              failed = true;
              return Promise.reject(new Error("transient"));
            }
            return c.register(name, handler);
          },
        };
      },
    });
    const definition = step("setup").do(() => durable(() => 1));
    engine.define(definition);
    await engine.start();
    await expect(engine.execute(definition, {})).rejects.toThrow("transient");
    expect(await engine.execute(definition, {})).toBe(1);
  }
);
it("dynamic child retains value across parent retries", async () => {
  let calls = 0,
    attempts = 0;
  const child = step("child").do(() =>
    durable(() => {
      calls += 1;
      return calls;
    })
  );
  const parent = step("parent")
    .config({ retry: { maxAttempts: 2 } })
    .do(async () => {
      const value = await run.invoke(child);
      attempts += 1;
      if (attempts === 1) {
        throw new Error("retry");
      }
      return value;
    });
  const engine = regressionEngine();
  engine.define(parent);
  await engine.start();
  expect(await engine.execute(parent, {})).toBe(1);
  expect(calls).toBe(1);
});
it("nested workflow setups isolate sibling contexts", async () => {
  let calls = 0;
  const helper = () =>
    durable(() => {
      calls += 1;
      return calls;
    });
  const leaf = step("leaf").do(() => 1);
  const alpha = lockedWorkflow("alpha", async () => {
    await helper();
    return locked(leaf);
  });
  const beta = lockedWorkflow("beta", async () => {
    await helper();
    return locked(leaf);
  });
  const last = step("last").do(() => calls);
  const root = lockedWorkflow("root", () =>
    locked(last, { a: locked(alpha), b: locked(beta) })
  );
  const engine = regressionEngine();
  engine.define(root);
  await engine.start();
  await engine.execute(root, {});
  expect(calls).toBe(2);
});
it("surviving waiter can use captured helpers in the durable execution", async () => {
  const entered = Promise.withResolvers();
  const joined = Promise.withResolvers();
  const gate = Promise.withResolvers();
  let callers = 0;
  const definition = step("shared-exec").do(() => {
    callers += 1;
    if (callers === 2) {
      joined.resolve();
    }
    return durable(async () => {
      entered.resolve();
      await gate.promise;
      const session = await agent.session(
        agent({
          model: CODEX.model,
          prompt: "Reply.",
          provider: CODEX.provider,
        })
      );
      await session.generate("ok");
      const version = await artifact.create({
        entries: { "note.txt": "ok" },
        name: "durable-note",
        type: "text/plain",
      });
      const command = await run.exec(["printf", "ok"]);
      return {
        metadata: version.metadata,
        runId: run.id,
        stdout: command.stdout,
      };
    });
  });
  const engine = regressionEngine({ pools: { default: { limit: 2 } } });
  engine.define(definition);
  await engine.start();
  const first = await engine.enqueueDefinition(definition, {});
  first.result.catch(() => undefined);
  await entered.promise;
  const second = engine.execute(definition, {});
  second.catch(() => undefined);
  try {
    await joined.promise;
    await engine.cancel(first.id);
    gate.resolve();
    const result = (await second) as {
      stdout: string;
      runId: string;
      metadata: { runId: string };
    };
    expect(result.stdout).toBe("ok");
    expect(result.runId).not.toBe(first.id);
    expect(result.metadata.runId).toBe(result.runId);
  } finally {
    gate.resolve();
  }
});

it("keeps successful cache lookups bounded after repeated failures", async () => {
  const failures = new Set(["compute"]);
  let lookups = 0;
  const engine = regressionEngine({
    createQueueClient: (options) => {
      const client = createQueueClient(options);
      return {
        ...client,
        listJobs: (filter) => {
          lookups += 1;
          return client.listJobs(filter);
        },
      };
    },
  });
  const read = step("lookup").do(() =>
    durable(() => {
      if (failures.has("compute")) {
        throw new Error("retry");
      }
      return 1;
    })
  );
  engine.define(read);
  await engine.start();
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await expect(engine.execute(read, {})).rejects.toThrow("retry");
  }
  failures.clear();
  expect(await engine.execute(read, {})).toBe(1);
  lookups = 0;
  expect(await engine.execute(read, {})).toBe(1);
  expect(
    lookups,
    "successful reuse does not traverse prior failed jobs"
  ).toBeLessThanOrEqual(2);
});

it("registers one shared queue handler across unique keys and uses live bindings on retry", async () => {
  const registeredNames: string[] = [];
  const engine = regressionEngine({
    createQueueClient: (options) => {
      const client = createQueueClient(options);
      return {
        ...client,
        register: (name, handler) => {
          if (name.startsWith("marbles.durable")) {
            registeredNames.push(name);
          }
          return client.register(name, handler);
        },
      };
    },
  });
  const many = step("many-keys").do(async () => {
    const out: number[] = [];
    for (let i = 0; i < 8; i += 1) {
      out.push(await durable(() => i * 2, [i]));
    }
    return out;
  });
  engine.define(many);
  await engine.start();
  expect(await engine.execute(many, {})).toEqual([0, 2, 4, 6, 8, 10, 12, 14]);
  expect(
    registeredNames,
    "single shared durable handler registered regardless of unique key count"
  ).toHaveLength(1);

  const client = createQueueClient();
  const { DurableRuns } = await import("~/lib/runs/durable");
  const { RunScopes } = await import("~/lib/runs/scope");
  const durableRuns = new DurableRuns(client);
  const scopesA = new RunScopes();
  const scopesB = new RunScopes();
  let seenRoot: string | undefined;
  let shouldFail = true;
  try {
    const bindingsA = { ...engine.bindings, root: "/tmp/stale-root" };
    const bindingsB = { ...engine.bindings, root: "/tmp/live-root" };
    await expect(
      durableRuns.run(
        "retry-live-bindings",
        () => {
          if (shouldFail) {
            throw new Error("first attempt fails");
          }
          return "ok";
        },
        bindingsA,
        scopesA
      )
    ).rejects.toThrow("first attempt fails");

    shouldFail = false;
    const { current } = await import("~/lib/runs/scope");
    const result = await durableRuns.run(
      "retry-live-bindings",
      () => {
        seenRoot = current.getStore()?.bindings.root;
        return seenRoot;
      },
      bindingsB,
      scopesB
    );
    expect(result, "retry executes with live bindings, not stale closure").toBe(
      "/tmp/live-root"
    );
  } finally {
    await client.dispose();
  }
});

it("migrates unfinished legacy durable jobs and suspends unattached recovered jobs until reattached", async () => {
  const { QueueStore } = await import("@foundry/queue/store");
  const { makeMemoryQueueStore } = await import("@foundry/queue/store/memory");
  const { Effect, Layer } = await import("effect");
  const { DurableRuns } = await import("~/lib/runs/durable");
  const { RunScopes } = await import("~/lib/runs/scope");
  const engine = regressionEngine();
  await engine.start();

  // 1. Pre-upgrade unfinished legacy job (`marbles.durable:<key>`) does not hang
  const sharedStore = await Effect.runPromise(makeMemoryQueueStore);
  const store = Layer.succeed(QueueStore, sharedStore);
  const legacyClient = createQueueClient({ ownership: "shared", store });
  const upgradedClient = createQueueClient({ ownership: "shared", store });
  try {
    await legacyClient.configurePool({
      limit: Number.MAX_SAFE_INTEGER,
      name: "marbles.durable",
      state: "active",
    });
    await legacyClient.register("marbles.durable:legacy-done", () => ({
      kind: "complete",
      output: { value: "cached-legacy" },
    }));
    const doneJob = await legacyClient.submit({
      handler: { name: "marbles.durable:legacy-done" },
      input: null,
      links: { source: "marbles.durable" },
      policy: { idempotencyKey: "marbles.durable:legacy-done" },
      pool: "marbles.durable",
    });
    await legacyClient.awaitJob(doneJob.id);

    // Pause pool so unfinished legacy + recovered jobs remain queued across restart
    await legacyClient.configurePool({
      limit: Number.MAX_SAFE_INTEGER,
      name: "marbles.durable",
      state: "paused",
    });
    await legacyClient.register("marbles.durable:legacy-pending", () => ({
      kind: "complete",
      output: { value: "never-ran" },
    }));
    await legacyClient.submit({
      handler: { name: "marbles.durable:legacy-pending" },
      input: null,
      links: { source: "marbles.durable" },
      policy: { idempotencyKey: "marbles.durable:legacy-pending" },
      pool: "marbles.durable",
    });
    await legacyClient.register("marbles.durable:run", () => ({
      kind: "complete",
      output: { value: "never-ran" },
    }));
    const jobA = await legacyClient.submit({
      handler: { name: "marbles.durable:run" },
      input: { key: "reattach-a" },
      links: { source: "marbles.durable" },
      policy: { idempotencyKey: "marbles.durable:reattach-a" },
      pool: "marbles.durable",
    });
    const jobB = await legacyClient.submit({
      handler: { name: "marbles.durable:run" },
      input: { key: "reattach-b" },
      links: { source: "marbles.durable" },
      policy: { idempotencyKey: "marbles.durable:reattach-b" },
      pool: "marbles.durable",
    });
    await legacyClient.dispose();
    await upgradedClient.recover({ isOwnerGone: () => true });

    const durableRuns = new DurableRuns(upgradedClient);
    const scopes = new RunScopes();

    // Unfinished legacy job migrates cleanly instead of hanging
    let legacyCalls = 0;
    const migrated = await durableRuns.run(
      "legacy-pending",
      () => {
        legacyCalls += 1;
        return "migrated-value";
      },
      engine.bindings,
      scopes
    );
    expect(migrated, "unfinished legacy job migrates and completes").toBe(
      "migrated-value"
    );
    expect(
      await durableRuns.run(
        "legacy-pending",
        () => {
          legacyCalls += 1;
          return "should-not-rerun";
        },
        engine.bindings,
        scopes
      ),
      "migrated durable value is reused on subsequent lookup"
    ).toBe("migrated-value");
    expect(legacyCalls).toBe(1);

    // Completed legacy job is still reused directly
    expect(
      await durableRuns.run(
        "legacy-done",
        () => "should-not-rerun",
        engine.bindings,
        scopes
      ),
      "completed legacy job value is still reused"
    ).toBe("cached-legacy");

    // Reattaching key A must NOT fail recovered key B
    expect(
      await durableRuns.run(
        "reattach-a",
        () => "ran-a",
        engine.bindings,
        scopes
      ),
      "recovered key A completes once reattached"
    ).toBe("ran-a");
    expect((await upgradedClient.getJob(jobA.id))?.state.kind).toBe("complete");

    const stateB = (await upgradedClient.getJob(jobB.id))?.state.kind;
    expect(stateB, "unattached recovered key B is not marked failed").not.toBe(
      "failed"
    );

    expect(
      await durableRuns.run(
        "reattach-b",
        () => "ran-b",
        engine.bindings,
        scopes
      ),
      "recovered key B resumes and completes once reattached"
    ).toBe("ran-b");
    expect(
      (await upgradedClient.getJob(jobB.id))?.state.kind,
      "key B completed on its original job without forking a failed job"
    ).toBe("complete");
  } finally {
    await upgradedClient.dispose();
  }
});
