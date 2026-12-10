import type { ChannelMessage } from "@foundry/workflows/channels";
import { bail as bailWith } from "@foundry/workflows/types";
import { Workflow } from "@foundry/workflows/workflow";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { step, workflow } from "~/authoring/builder";
import { feed } from "~/authoring/feed";
import { sandbox } from "~/authoring/resources";
import { run } from "~/authoring/run";
import type { AnyDefinition } from "~/lib/definitions";
import type { Bindings, ManagerArgs } from "~/lib/definitions/bindings";
import { type RunsSource, scopedRuns } from "~/lib/managers/runs";
import type { RunEnvironment } from "~/lib/runs/environment";
import { RunScopes } from "~/lib/runs/scope";
import { factoryFor } from "~/lib/runs/tree";
import { createLog } from "~/lib/shared/log";
import { named } from "../helpers/launch";

function unbound<T extends object>(name: string): T {
  return new Proxy({} as T, {
    get(_target, property) {
      if (property === "then") {
        return;
      }
      throw new Error(`${name} is not available in this host`);
    },
  });
}

const TYPED_INPUT = /"typed" input: n/;
const TYPED_OUTPUT = /"typed" output/;
const TIMED_OUT = /"slow" timed out after 30/;
const UNREADABLE_TIMEOUT = /cannot read timeout "soon"/;
const ABANDONED = (path: string) =>
  expect.stringContaining(`step "${path}" did not stop when aborted`);
const NOT_JSON =
  /"dated" returned a value that is not JSON: runs\[0\]\.at is a Date/;

const lines: string[] = [];

const bindings: Bindings = {
  agents: () => unbound("agents"),
  artifacts: () => unbound("artifacts"),
  log: createLog((_level, message) => lines.push(message)),
  root: process.cwd(),
  sandboxes: () => unbound("sandboxes"),
  workspaces: () => unbound("workspaces"),
};

let scopes = new RunScopes();

afterEach(() => {
  lines.length = 0;
  scopes = new RunScopes();
});

async function launch(definition: AnyDefinition, input: unknown = {}) {
  const root = await factoryFor(
    named(definition),
    () => bindings,
    scopes
  )(input, undefined);
  const wf = Workflow.attach(root, input);
  return { root, wf };
}

async function collect(
  stream: ReadableStream<ChannelMessage>
): Promise<ChannelMessage[]> {
  const items: ChannelMessage[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      return items;
    }
    items.push(value);
  }
}

describe("trees", () => {
  it("runs children first and hands the parent their results merged with literals", async () => {
    const order: string[] = [];
    const review = step()
      .input(z.object({ target: z.string().default(".") }))
      .output(z.string())
      .do((input) => {
        order.push(`review:${input.target}`);
        return `reviewed ${input.target}`;
      });
    const test = step().do(() => {
      order.push("test");
      return 0;
    });
    const publish = step()
      .input(
        z.object({
          exitCode: z.number(),
          findings: z.string(),
          title: z.string(),
        })
      )
      .do((input) => {
        order.push("publish");
        return `${input.title}: ${input.findings} (${input.exitCode})`;
      });
    const weekly = workflow(
      "weekly",
      publish.parallel(
        { exitCode: test({}), findings: review({}, { target: "docs" }) },
        { title: "Weekly" }
      )
    );

    const { wf } = await launch(weekly);
    await expect(wf.run()).resolves.toBe("Weekly: reviewed docs (0)");
    expect(order.slice(-1)).toEqual(["publish"]);
    expect(order).toHaveLength(3);
    expect(Object.keys(wf.state.steps).sort()).toEqual([
      "weekly",
      "weekly.exitCode",
      "weekly.findings",
    ]);
  });

  it("series runs children in key order; parallel runs them together", async () => {
    const seen: string[] = [];
    const slow = step().do(async () => {
      seen.push("slow:start");
      await new Promise((resolve) => setTimeout(resolve, 15));
      seen.push("slow:end");
      return 1;
    });
    const fast = step().do(() => {
      seen.push("fast");
      return 2;
    });
    const sum = step()
      .input(z.object({ a: z.number(), b: z.number() }))
      .do((input) => input.a + input.b);

    const inSeries = workflow("series", sum({ a: slow({}), b: fast({}) }));
    await expect((await launch(inSeries)).wf.run()).resolves.toBe(3);
    expect(seen).toEqual(["slow:start", "slow:end", "fast"]);

    seen.length = 0;
    const together = workflow(
      "parallel",
      sum.parallel({ a: slow({}), b: fast({}) })
    );
    await expect((await launch(together)).wf.run()).resolves.toBe(3);
    expect(seen).toEqual(["slow:start", "fast", "slow:end"]);
  });

  it("validates launch input, merged input, and output", async () => {
    const typed = step("typed")
      .input(z.object({ n: z.number() }))
      .output(z.string())
      .do((input) => (input.n > 0 ? "ok" : (42 as unknown as string)));

    await expect(
      factoryFor(named(typed), () => bindings, scopes)({ n: "x" }, undefined)
    ).rejects.toThrow(TYPED_INPUT);

    await expect((await launch(typed, { n: 1 })).wf.run()).resolves.toBe("ok");
    await expect((await launch(typed, { n: 0 })).wf.run()).rejects.toThrow(
      TYPED_OUTPUT
    );
  });

  it("a workflow's setup runs each time and returns the tree", async () => {
    let setups = 0;
    const echo = step()
      .input(z.object({ task: z.string() }))
      .do((input) => input.task.toUpperCase());
    const ship = workflow("ship")
      .input(z.object({ task: z.string() }))
      .do((input) => {
        setups += 1;
        return echo({}, { task: input.task });
      });
    const first = await launch(ship, { task: "a" });
    await expect(first.wf.run()).resolves.toBe("A");
    const second = await launch(ship, { task: "b" });
    await expect(second.wf.run()).resolves.toBe("B");
    expect(setups).toBe(2);
  });

  it("a finished child is skipped when a suspended sibling resumes", async () => {
    const ran: string[] = [];
    const gather = step().do(() => {
      ran.push("gather");
      return "notes";
    });
    const approve = step()
      .input(z.object({ notes: z.string() }))
      .do(async (input) => {
        ran.push("approve");
        const { approved } = await run.ask.approval({
          body: input.notes,
          title: "Ship it?",
        });
        return approved;
      });
    const flow = workflow("flow", approve({ notes: gather({}) }));
    const { wf } = await launch(flow);

    await wf.run().catch(() => undefined);
    expect(wf.status).toBe("suspended");
    expect(ran).toEqual(["gather", "approve"]);

    await wf.resume("marbles.ask#0", "approve");
    await expect(wf.run()).resolves.toBe(true);
    expect(ran).toEqual(["gather", "approve", "approve"]);
  });

  it("a pause waits for a launch already under way, so the resumed body gets the same run back", async () => {
    const launched: string[] = [];
    let land: () => void = () => undefined;
    const landed = new Promise<void>((resolve) => {
      land = resolve;
    });
    let submitted: () => void = () => undefined;
    const submitting = new Promise<void>((resolve) => {
      submitted = resolve;
    });
    const source = {
      enqueue: async (...[, , , admit]: Parameters<RunsSource["enqueue"]>) => {
        admit?.();
        const id = `rn-${String(launched.push("child"))}`;
        submitted();
        await landed;
        return { id, result: Promise.resolve(undefined) };
      },
      resultOf: () => Promise.resolve(undefined),
    } as unknown as RunsSource;
    const child = step("child").do(() => "child");
    const parent = step("parent").do(async () => {
      const { id } = await child.enqueue({});
      return id;
    });
    const root = await factoryFor(
      named(parent),
      () => ({
        ...bindings,
        runs: (args) => scopedRuns(source, args as ManagerArgs),
      }),
      scopes
    )({}, undefined);
    const wf = Workflow.attach(root, {});
    const running = wf.run().catch(() => undefined);
    await submitting;
    expect([...scopes][0]?.pause("parent", "hold")).toBe(true);
    let suspended = false;
    running.then(() => {
      suspended = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(suspended, "the run waits for the launch to land").toBe(false);
    land();
    await running;
    expect(wf.status).toBe("suspended");
    expect(
      Object.values([...scopes][0]?.recorded().ledger ?? {}),
      "the suspended run has the launch in its record"
    ).toContainEqual(expect.objectContaining({ run: "rn-1" }));
    await wf.resume("marbles.pause:0", {});
    await expect(wf.run()).resolves.toBe("rn-1");
    expect(launched).toHaveLength(1);
  });

  it("pausing a nested workflow waits for a launch its descendant has submitted, so a resume from the record submits it once", async () => {
    const launched: string[] = [];
    let land: () => void = () => undefined;
    const landed = new Promise<void>((resolve) => {
      land = resolve;
    });
    let submitted: () => void = () => undefined;
    const submitting = new Promise<void>((resolve) => {
      submitted = resolve;
    });
    const source = {
      enqueue: async (...[, , , admit]: Parameters<RunsSource["enqueue"]>) => {
        admit?.();
        const id = `rn-${String(launched.push("child"))}`;
        if (launched.length === 1) {
          submitted();
          await landed;
        }
        return { id, result: Promise.resolve(undefined) };
      },
      resultOf: () => Promise.resolve(undefined),
    } as unknown as RunsSource;
    const child = step("child").do(() => "child");
    const leaf = step("leaf").do(async () => {
      const { id } = await child.enqueue({});
      return id;
    });
    const inner = workflow("inner").do(() => leaf({}));
    const report = step()
      .input(z.object({ id: z.string() }))
      .do((input) => input.id);
    const flow = workflow("outer", report({ id: inner({}) }));
    const launchedBindings = () => ({
      ...bindings,
      runs: (args?: ManagerArgs) => scopedRuns(source, args as ManagerArgs),
    });
    const root = await factoryFor(
      named(flow),
      launchedBindings,
      scopes
    )({}, { runId: "rn-outer" });
    const wf = Workflow.attach(root, {});
    const running = wf.run().catch(() => undefined);
    await submitting;
    expect(scopes.get("rn-outer")?.pause("outer.id", "hold")).toBe(true);
    let suspended = false;
    running.then(() => {
      suspended = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(suspended, "the nested workflow waits for the launch to land").toBe(
      false
    );
    land();
    await running;
    expect(wf.status).toBe("suspended");
    const recorded = scopes.get("rn-outer")?.recorded();
    const resumed = new RunScopes(() => Promise.resolve(recorded));
    const again = await factoryFor(
      named(flow),
      launchedBindings,
      resumed
    )({}, { runId: "rn-outer" });
    await expect(Workflow.attach(again, {}).run()).resolves.toBe("rn-1");
    expect(launched, "the resumed run reuses the recorded launch").toEqual([
      "child",
    ]);
  });

  it("identifies asks and reports by their position in the body", async () => {
    const twice = step("twice").do(async () => {
      feed.milestone({ title: "start" });
      const first = await run.ask.question({ title: "first?" });
      const second = await run.ask.question({
        choices: ["a", "b"],
        title: "second?",
      });
      feed.result({ body: "done", key: "final", title: "end" });
      return `${first}/${second}`;
    });
    const { root, wf } = await launch(twice);
    const controller = new AbortController();
    const messages = collect(root.subscribe(controller.signal));

    await wf.run().catch(() => undefined);
    await wf.resume("marbles.ask#0", "one");
    await wf.run().catch(() => undefined);
    expect(wf.status).toBe("suspended");
    await wf.resume("marbles.ask#1", "b");
    await expect(wf.run()).resolves.toBe("one/b");
    controller.abort();

    const events = await messages;
    const suspensions = events.flatMap((message) =>
      message._tag === "event" && message.event._tag === "step.suspended"
        ? [message.event.suspension]
        : []
    );
    expect(suspensions.map((s) => [s.name, s.occurrence, s.request])).toEqual([
      [
        "marbles.ask#0",
        0,
        {
          body: "",
          choices: [],
          key: "ask:0",
          mode: "question",
          title: "first?",
        },
      ],
      [
        "marbles.ask#1",
        0,
        {
          body: "",
          choices: ["a", "b"],
          key: "ask:1",
          mode: "question",
          title: "second?",
        },
      ],
    ]);
    const posts = events.flatMap((message) =>
      message._tag === "event" &&
      message.event._tag === "custom" &&
      message.event.type === "marbles.feed.post"
        ? [message.event.payload as { key: string; kind: string }]
        : []
    );
    expect(posts.map((post) => `${post.kind}:${post.key}`)).toEqual([
      "milestone:milestone:0",
      "milestone:milestone:0",
      "milestone:milestone:0",
      "result:final",
    ]);
  });

  it("stream.write tags chunks with the step path and log reaches the host", async () => {
    const talk = step()
      .input(z.object({ who: z.string() }))
      .do((input) => {
        run.stream.write(`hi ${input.who}`);
        feed.log("logged", input.who);
        return input.who;
      });
    const join = step()
      .input(z.object({ a: z.string(), b: z.string() }))
      .do((input) => `${input.a}+${input.b}`);
    const flow = workflow(
      "chat",
      join({ a: talk({}, { who: "x" }), b: talk({}, { who: "y" }) })
    );
    const { root, wf } = await launch(flow);
    const controller = new AbortController();
    const messages = collect(root.subscribe(controller.signal));
    await expect(wf.run()).resolves.toBe("x+y");
    controller.abort();
    const chunks = (await messages).flatMap((message) =>
      message._tag === "chunk" && message.chunk.payload.kind === "text"
        ? [`${message.chunk.path.join(".")}:${message.chunk.payload.text}`]
        : []
    );
    expect(chunks).toEqual(["chat.a:hi x", "chat.b:hi y"]);
    expect(lines).toEqual(["logged x", "logged y"]);
  });

  it("run.abort fails the run and aborts every frame's signal", async () => {
    const seen: boolean[] = [];
    const hang = step().do(
      () =>
        new Promise<string>((_resolve, reject) => {
          const { signal } = run;
          signal?.addEventListener("abort", () => {
            seen.push(signal.aborted);
            setTimeout(() => reject(signal.reason), 20);
          });
        })
    );
    const bail = step().do(() => {
      run.abort(new Error("unrecoverable"));
      return "never";
    });
    const both = step()
      .input(z.object({ a: z.string(), b: z.string() }))
      .do((input) => input);
    const flow = workflow("abort", both.parallel({ a: hang({}), b: bail({}) }));
    const { wf } = await launch(flow);
    await expect(wf.run()).rejects.toThrow("unrecoverable");
    expect(wf.status).toBe("failed");
    expect(seen).toEqual([true]);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(
      lines,
      "a body that stops shortly after its signal is not reported"
    ).toEqual([]);
    expect(scopes.size).toBe(1);
  });

  it("exposes the run scope with id, path, and a stable session reference", async () => {
    let observed:
      | {
          id: string | null;
          path: readonly string[] | null;
          session: string | undefined;
        }
      | undefined;
    const peek = step("peek").do(() => {
      observed = { id: run.id, path: run.path, session: run.session?.id };
      return run.session?.id;
    });
    const { wf } = await launch(peek);
    const result = await wf.run();
    expect(observed?.path).toEqual(["peek"]);
    expect(observed?.session).toBe(result);
    expect(scopes.get(observed?.id ?? "")).toBeDefined();
  });

  it("a failing parallel sibling aborts the others, and the run fails without waiting for one that ignores its signal", async () => {
    const seen: string[] = [];
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const hang = step().do(async () => {
      await held;
      seen.push(run.signal?.aborted ? "ended after the abort" : "ran");
      return "late";
    });
    let setupBegan: () => void = () => undefined;
    const settingUp = new Promise<void>((resolve) => {
      setupBegan = resolve;
    });
    const nestedStep = step().do(() => {
      seen.push("nested step ran");
      return "nested";
    });
    const nested = workflow("nested").do(async () => {
      setupBegan();
      await held;
      return nestedStep({});
    });
    const bail = step().do(async (): Promise<string> => {
      await settingUp;
      throw new Error("boom");
    });
    const all = step()
      .input(z.object({ a: z.string(), b: z.string(), c: z.string() }))
      .do((input) => input);
    const flow = workflow(
      "fails",
      all.parallel({ a: hang({}), b: bail({}), c: nested({}) })
    );
    const { wf } = await launch(flow);
    await expect(wf.run()).rejects.toThrow("boom");
    expect(seen, "failed while the sibling still ran").toEqual([]);
    await vi.waitFor(() => expect(lines).toHaveLength(2));
    expect(lines, "a hung body and a hung nested setup are reported").toEqual(
      expect.arrayContaining([ABANDONED("fails.a"), ABANDONED("fails.c")])
    );
    release();
    await vi.waitFor(() => expect(seen).toEqual(["ended after the abort"]));
    expect(lines, "its late value is discarded").toHaveLength(2);
    expect(wf.status).toBe("failed");
    expect(
      Object.entries(wf.state.steps)
        .map(([key, state]) => [key, state.status])
        .sort(),
      "the nested setup that ended late started no subtree"
    ).toEqual([
      ["fails", "failed"],
      ["fails.a", "failed"],
      ["fails.b", "failed"],
      ["fails.c", "failed"],
    ]);
  });

  it("a rejected launch registers no run scope", async () => {
    const typed = step("typed")
      .input(z.object({ n: z.number() }))
      .do((input) => input.n);
    await expect(
      factoryFor(named(typed), () => bindings, scopes)({ n: "x" }, undefined)
    ).rejects.toThrow(TYPED_INPUT);
    const broken = workflow("broken").do(() => {
      throw new Error("no tree today");
    });
    await expect(
      factoryFor(named(broken), () => bindings, scopes)({}, undefined)
    ).rejects.toThrow("no tree today");
    expect(scopes.size).toBe(0);
  });

  it("runs a workflow inside a run's tree as a subtree it sets up when its turn comes", async () => {
    let ran = 0;
    const leaf = step().do(() => {
      ran += 1;
      return 1;
    });
    const inner = workflow("inner", leaf({}));
    const outer = workflow("outer").do(() => inner({}));
    const { wf } = await launch(outer);
    expect(ran).toBe(0);
    await expect(wf.run()).resolves.toBe(1);
    expect(ran).toBe(1);
  });

  it("parses launch input once, so a transform sees the raw value", async () => {
    const coerce = step("coerce")
      .input(z.object({ n: z.string().transform(Number) }))
      .do((input) => ({ n: input.n, type: typeof input.n }));
    await expect((await launch(coerce, { n: "2" })).wf.run()).resolves.toEqual({
      n: 2,
      type: "number",
    });
  });
});

describe("step config", () => {
  it("owns each attempt's sandbox environment by that attempt, which a retry takes over", async () => {
    const owners: (() => boolean)[] = [];
    const boxed: Bindings = {
      ...bindings,
      environment: (request) => {
        if (request.live !== undefined) {
          owners.push(request.live);
        }
        return {
          cwd: process.cwd(),
          dispose: () => Promise.resolve(),
          prepare: () => Promise.resolve(),
        } as unknown as RunEnvironment;
      },
    };
    let attempts = 0;
    const flaky = step("boxed")
      .config({ retry: { maxAttempts: 2 }, sandbox: sandbox({ image: "img" }) })
      .do(() => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("try again");
        }
        return owners.map((live) => live());
      });
    const root = await factoryFor(
      named(workflow("boxed-flow", flaky({}))),
      () => boxed,
      scopes
    )({}, undefined);
    await expect(
      Workflow.attach(root, {}).run(),
      "only the retry's environment may still record"
    ).resolves.toEqual([false, true]);
  });

  it("aborts the body's signal when a timeout passes, and fails the attempt at the deadline", async () => {
    let seen: unknown;
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow = step("slow")
      .config({ timeout: 30 })
      .do(async () => {
        const { signal } = run;
        signal?.addEventListener("abort", () => {
          seen = signal.reason;
        });
        await held;
        throw new Error("too late to matter");
      });
    const { wf } = await launch(slow);
    await expect(wf.run()).rejects.toThrow(TIMED_OUT);
    expect(String(seen)).toMatch(TIMED_OUT);
    await vi.waitFor(() => expect(lines).toEqual([ABANDONED("slow")]));
    release();
    await held;
    expect(wf.status, "its late throw is discarded").toBe("failed");
  });

  it("times out a step that ignores its signal inside a nested workflow", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<string>((resolve) => {
      release = () => resolve("late");
    });
    const slow = step("slow")
      .config({ timeout: 30 })
      .do(() => held);
    const inner = workflow("inner", slow({}));
    const outer = workflow("outer").do(() => inner({}));
    const { wf } = await launch(outer);
    await expect(wf.run()).rejects.toThrow(TIMED_OUT);
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    expect(lines).toEqual([ABANDONED("outer.$workflow")]);
    release();
    await held;
    expect(wf.status).toBe("failed");
  });

  it("retries an attempt fresh, without replaying what it recorded or re-running children", async () => {
    let inner = 0;
    let child = 0;
    let attempts = 0;
    const count = step().do(() => {
      inner += 1;
      return inner;
    });
    const prepare = step().do(() => {
      child += 1;
      return "ready";
    });
    const flaky = step("flaky")
      .config({ retry: { maxAttempts: 2 } })
      .do(async () => {
        attempts += 1;
        const seenInner = await count.run();
        if (attempts === 1) {
          throw new Error("first attempt fails");
        }
        return seenInner;
      });
    const { wf } = await launch(
      workflow("retrying", flaky({ ready: prepare({}) }))
    );
    await expect(wf.run()).resolves.toBe(2);
    expect(attempts).toBe(2);
    expect(inner).toBe(2);
    expect(child).toBe(1);
  });

  it("retries a timed-out attempt in a frame of its own, refusing what the abandoned body calls later", async () => {
    let inner = 0;
    const count = step().do(() => {
      inner += 1;
      return inner;
    });
    let wake: () => void = () => undefined;
    const woken = new Promise<void>((resolve) => {
      wake = resolve;
    });
    let report: (outcome: unknown) => void = () => undefined;
    const lateCall = new Promise<unknown>((resolve) => {
      report = resolve;
    });
    let attempts = 0;
    const slow = step("slow")
      .config({ retry: { maxAttempts: 2 }, timeout: 300 })
      .do(async () => {
        attempts += 1;
        const first = await count.run();
        if (attempts === 1) {
          await woken;
          run.stream.write("stale");
          await run.stream.pipe(
            new ReadableStream<string>({
              start(source) {
                source.enqueue("stale pipe");
                source.close();
              },
            })
          );
          run.abort(new Error("the abandoned body gave up"));
          report(await count.run().catch((error: unknown) => error));
          throw new Error("too late to matter");
        }
        run.stream.write("fresh");
        wake();
        const refused = await lateCall;
        const second = await count.run();
        return { first, refused: String(refused), second };
      });
    const { root, wf } = await launch(slow);
    const controller = new AbortController();
    const messages = collect(root.subscribe(controller.signal));
    const result = await wf.run();
    controller.abort();
    expect(result, "the abandoned body's run.abort is ignored").toEqual({
      first: 2,
      refused: expect.stringMatching(TIMED_OUT),
      second: 3,
    });
    expect(
      (await messages).flatMap((message) =>
        message._tag === "chunk" && message.chunk.payload.kind === "text"
          ? [message.chunk.payload.text]
          : []
      ),
      "the abandoned body writes nothing to the stream"
    ).toEqual(["fresh"]);
    expect(attempts).toBe(2);
    expect(inner, "the abandoned body ran no child").toBe(3);
    expect(
      Object.keys(wf.state.steps)
        .filter((key) => key.startsWith("slow."))
        .sort()
    ).toEqual(["slow.$run-0-1", "slow.$run-0-2", "slow.$run-1-2"]);
  });

  it("passes a bail through an output schema", async () => {
    const refuses = step("refuses")
      .output(z.string())
      .do(() => bailWith("not today"));
    const { wf } = await launch(refuses);
    const outcome = await wf.run().then(
      (value) => ({ value }),
      (error: unknown) => ({ error: String(error) })
    );
    expect(JSON.stringify(outcome)).not.toContain("output");
    expect(JSON.stringify(outcome)).toContain("not today");
  });

  it("refuses a timeout it cannot read", () => {
    expect(() => step().config({ timeout: "soon" })).toThrow(
      UNREADABLE_TIMEOUT
    );
  });
});

describe("results", () => {
  it("fails a step whose result is not JSON, naming where", async () => {
    const dated = step("dated").do(() => ({ runs: [{ at: new Date(0) }] }));
    const { wf } = await launch(dated);
    await expect(wf.run()).rejects.toThrow(NOT_JSON);
  });

  it("passes plain data, nulls, and nothing", async () => {
    const plain = step("plain").do(() => ({
      empty: null,
      list: [1, "two", { three: true }],
      skipped: undefined,
    }));
    const { wf } = await launch(plain);
    await expect(wf.run()).resolves.toEqual({
      empty: null,
      list: [1, "two", { three: true }],
      skipped: undefined,
    });
  });
});
