import { isJsonValue } from "@foundry/workflows";
import type { ChannelMessage } from "@foundry/workflows/channels";
import { isSuspendSignal } from "@foundry/workflows/executable";
import { bail as bailWith } from "@foundry/workflows/types";
import { Workflow } from "@foundry/workflows/workflow";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { step, workflow } from "~/authoring/builder";
import { feed } from "~/authoring/feed";
import { run } from "~/authoring/run";
import type { AnyDefinition } from "~/lib/definitions";
import type { Bindings } from "~/lib/definitions/bindings";
import { RunScopes } from "~/lib/runs/scope";
import { factoryFor } from "~/lib/runs/tree";
import { createLog } from "~/lib/shared/log";
import { named } from "../helpers/launch";
import { locked, lockedWorkflow } from "../helpers/locked";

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
    const review = step("review")
      .input(z.object({ target: z.string().default(".") }))
      .output(z.string())
      .do((input) => {
        order.push(`review:${input.target}`);
        return `reviewed ${input.target}`;
      });
    const test = step("test").do(() => {
      order.push("test");
      return 0;
    });
    const publish = step("publish")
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
    const weekly = workflow("weekly")
      .parallel({ exitCode: test, findings: review.with({ target: "docs" }) })
      .next(publish.with({ title: "Weekly" }));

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
    const slow = step("slow").do(async () => {
      seen.push("slow:start");
      await new Promise((resolve) => setTimeout(resolve, 15));
      seen.push("slow:end");
      return 1;
    });
    const fast = step("fast").do(() => {
      seen.push("fast");
      return 2;
    });
    const sum = step("sum")
      .input(z.object({ a: z.number(), b: z.number() }))
      .do((input) => input.a + input.b);

    const inSeries = lockedWorkflow("series", () =>
      locked(sum, { a: locked(slow), b: locked(fast) })
    );
    await expect((await launch(inSeries)).wf.run()).resolves.toBe(3);
    expect(seen).toEqual(["slow:start", "slow:end", "fast"]);

    seen.length = 0;
    const together = workflow("parallel")
      .parallel({ a: slow, b: fast })
      .next(sum);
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
    const echo = step("echo")
      .input(z.object({ task: z.string() }))
      .do((input) => input.task.toUpperCase());
    const ship = lockedWorkflow(
      "ship",
      (input: { task: string }) => {
        setups += 1;
        return locked(echo, {}, { task: input.task });
      },
      { input: z.object({ task: z.string() }) }
    );
    const first = await launch(ship, { task: "a" });
    await expect(first.wf.run()).resolves.toBe("A");
    const second = await launch(ship, { task: "b" });
    await expect(second.wf.run()).resolves.toBe("B");
    expect(setups).toBe(2);
  });

  it("a finished child is skipped when a suspended sibling resumes", async () => {
    const ran: string[] = [];
    const gather = step("gather").do(() => {
      ran.push("gather");
      return "notes";
    });
    const approve = step("approve")
      .input(z.object({ notes: z.string() }))
      .do(async (input) => {
        ran.push("approve");
        const { approved } = await run.ask.approval({
          body: input.notes,
          title: "Ship it?",
        });
        return approved;
      });
    const flow = workflow("flow").parallel({ notes: gather }).next(approve);
    const { wf } = await launch(flow);

    const signal = await wf.run().then(
      () => undefined,
      (error: unknown) => (isSuspendSignal(error) ? error : undefined)
    );
    expect(wf.status).toBe("suspended");
    expect(signal).toBeDefined();
    expect(ran).toEqual(["gather", "approve"]);

    if (!signal) {
      throw new Error("Expected approval suspension");
    }
    const { suspension } = signal;
    if (!isJsonValue(suspension.request)) {
      throw new Error("Expected JSON approval request");
    }
    await wf.resumeOccurrence(
      suspension.stepPath ?? signal.originPath,
      suspension.name,
      suspension.occurrence ?? 0,
      "approve",
      {
        bindRequest: true,
        kind: suspension.kind,
        request: suspension.request,
      }
    );
    await expect(wf.run()).resolves.toBe(true);
    expect(ran).toEqual(["gather", "approve", "approve"]);
  });

  it("identifies asks and reports by their position in the body", async () => {
    const twice = step("twice").do(async () => {
      await feed.post({ milestone: true, title: "start" });
      const first = await run.ask.question({ title: "first?" });
      const second = await run.ask.question({
        choices: ["a", "b"],
        title: "second?",
      });
      await feed.post({ caption: "done", key: "final", title: "end" });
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
    const talk = step("talk")
      .input(z.object({ who: z.string() }))
      .do((input) => {
        run.stream.write(`hi ${input.who}`);
        feed.log("logged", input.who);
        return input.who;
      });
    const join = step("join")
      .input(z.object({ a: z.string(), b: z.string() }))
      .do((input) => `${input.a}+${input.b}`);
    const flow = workflow("chat")
      .parallel({ a: talk.with({ who: "x" }), b: talk.with({ who: "y" }) })
      .next(join);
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
    const hang = step("hang").do(
      () =>
        new Promise<string>((_resolve, reject) => {
          const { signal } = run;
          signal?.addEventListener("abort", () => {
            seen.push(signal.aborted);
            reject(signal.reason);
          });
        })
    );
    const bail = step("bail").do(() => {
      run.abort(new Error("unrecoverable"));
      return "never";
    });
    const both = step("both")
      .input(z.object({ a: z.string(), b: z.string() }))
      .do((input) => input);
    const flow = workflow("abort").parallel({ a: hang, b: bail }).next(both);
    const { wf } = await launch(flow);
    await expect(wf.run()).rejects.toThrow("unrecoverable");
    expect(wf.status).toBe("failed");
    expect(seen).toEqual([true]);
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

  it("a failing parallel sibling aborts the others, and the run fails only once they have stopped", async () => {
    const seen: string[] = [];
    const hang = step("hang").do(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      seen.push(run.signal?.aborted ? "stopped after the abort" : "ran");
      return "late";
    });
    const bail = step("bail").do((): string => {
      throw new Error("boom");
    });
    const both = step("both")
      .input(z.object({ a: z.string(), b: z.string() }))
      .do((input) => input);
    const flow = workflow("fails").parallel({ a: hang, b: bail }).next(both);
    const { wf } = await launch(flow);
    await expect(wf.run()).rejects.toThrow("boom");
    expect(seen).toEqual(["stopped after the abort"]);
    expect(wf.status).toBe("failed");
    expect(
      Object.entries(wf.state.steps)
        .map(([key, state]) => [key, state.status])
        .sort()
    ).toEqual([
      ["fails", "failed"],
      ["fails.a", "failed"],
      ["fails.b", "failed"],
    ]);
  });

  it("aborts only the parallel frame when a step catches a failed parallel sub-workflow", async () => {
    const seen: string[] = [];
    const hang = step("hang").do(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      seen.push(run.signal?.aborted ? "sibling-aborted" : "sibling-ran");
      return "late";
    });
    const bail = step("bail").do((): string => {
      throw new Error("sub-parallel boom");
    });
    const both = step("both")
      .input(z.object({ a: z.string(), b: z.string() }))
      .do((input) => input);
    const subWf = workflow("sub-parallel")
      .parallel({ a: hang, b: bail })
      .next(both);
    const followUp = step("follow-up").do(() => ({
      aborted: run.signal?.aborted ?? true,
      value: "recovered",
    }));
    const caller = step("caller").do(async () => {
      let caught = "";
      try {
        await run.invoke(subWf, {});
      } catch (error) {
        caught = error instanceof Error ? error.message : String(error);
      }
      const after = (await run.invoke(followUp, {})) as {
        readonly aborted: boolean;
        readonly value: string;
      };
      return {
        after,
        callerAborted: run.signal?.aborted ?? true,
        caught,
      };
    });
    const { wf } = await launch(caller);
    await expect(wf.run()).resolves.toEqual({
      after: { aborted: false, value: "recovered" },
      callerAborted: false,
      caught: "sub-parallel boom",
    });
    expect(seen).toEqual(["sibling-aborted"]);
  });

  it("a rejected launch registers no run scope", async () => {
    const typed = step("typed")
      .input(z.object({ n: z.number() }))
      .do((input) => input.n);
    await expect(
      factoryFor(named(typed), () => bindings, scopes)({ n: "x" }, undefined)
    ).rejects.toThrow(TYPED_INPUT);
    const broken = lockedWorkflow("broken", () => {
      throw new Error("no tree today");
    });
    await expect(
      factoryFor(named(broken), () => bindings, scopes)({}, undefined)
    ).rejects.toThrow("no tree today");
    expect(scopes.size).toBe(0);
  });

  it("runs a workflow inside a run's tree as a subtree it sets up when its turn comes", async () => {
    let ran = 0;
    const leaf = step("leaf").do(() => {
      ran += 1;
      return 1;
    });
    const inner = workflow("inner").next(leaf);
    const outer = workflow("outer").next(inner);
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
  it("aborts the body's signal when a timeout passes, and fails the attempt", async () => {
    let seen: unknown;
    const slow = step("slow")
      .config({ timeout: 30 })
      .do(
        () =>
          new Promise((resolve) => {
            const { signal } = run;
            signal?.addEventListener("abort", () => {
              seen = signal.reason;
              resolve("too late");
            });
          })
      );
    const { wf } = await launch(slow);
    await expect(wf.run()).rejects.toThrow(TIMED_OUT);
    expect(String(seen)).toMatch(TIMED_OUT);
  });

  it("retries an attempt fresh, without replaying what it recorded or re-running children", async () => {
    let inner = 0;
    let child = 0;
    let attempts = 0;
    const count = step("count").do(() => {
      inner += 1;
      return inner;
    });
    const prepare = step("prepare").do(() => {
      child += 1;
      return "ready";
    });
    const flaky = step("flaky")
      .config({ retry: { maxAttempts: 2 } })
      .do(async () => {
        attempts += 1;
        const seenInner = await run.invoke(count);
        if (attempts === 1) {
          throw new Error("first attempt fails");
        }
        return seenInner;
      });
    const { wf } = await launch(
      workflow("retrying").parallel({ ready: prepare }).next(flaky)
    );
    await expect(wf.run()).resolves.toBe(2);
    expect(attempts).toBe(2);
    expect(inner).toBe(2);
    expect(child).toBe(1);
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
    expect(() => step("late").config({ timeout: "soon" })).toThrow(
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
