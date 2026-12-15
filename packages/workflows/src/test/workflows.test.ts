import type { JsonValue } from "@foundry/lib/json";
import { suspendForApproval } from "@foundry/workflows/approval";
import {
  ChannelEventSchema,
  type ChannelMessage,
} from "@foundry/workflows/channels";
import type { DefinitionGraphBuilder } from "@foundry/workflows/definitions";
import {
  parseSuspensionOccurrenceKey,
  suspensionOccurrenceKey,
} from "@foundry/workflows/executable";
import {
  WorkflowCheckpointSchema,
  workflowHandler,
} from "@foundry/workflows/queue-handler";
import { Step, type StepContext } from "@foundry/workflows/step";
import { withStepHooks } from "@foundry/workflows/step-hooks";
import { Workflow } from "@foundry/workflows/workflow";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { chunksOf, collect, eventsOf, read, tick } from "./helpers/messages";
import {
  hosted,
  jobIn,
  pendingSuspension,
  queueStores,
  until,
} from "./helpers/queue";
import { loose } from "./helpers/steps";

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

interface Release {
  readonly stable: boolean;
  readonly targets: readonly string[];
  readonly version: string;
}

interface Ledger {
  readonly calls: string[];
  typesFailures: number;
}

class Plan extends Step<Release, readonly string[]> {
  readonly definitionKey = "release.plan";
  readonly name = "Plan the release";
  readonly #ledger: Ledger;

  constructor(ledger: Ledger) {
    super();
    this.#ledger = ledger;
  }

  protected async *execute(
    input: Release,
    ctx: StepContext<Release, readonly string[]>
  ): AsyncGenerator<unknown, readonly string[], unknown> {
    this.#ledger.calls.push("plan");
    ctx.log("info", "planning", { version: input.version });
    ctx.emit("planned", { count: input.targets.length });
    yield `planning ${input.version}`;
    yield { targets: input.targets };
    return input.targets;
  }
}

class Compile extends Step<readonly string[], readonly string[]> {
  readonly definitionKey = "compile";

  protected execute(targets: readonly string[]) {
    return Promise.resolve(targets.map((target) => `${target}.o`));
  }
}

class Bundle extends Step<readonly string[], string> {
  readonly definitionKey = "bundle";

  protected execute(objects: readonly string[]) {
    return Promise.resolve(`bundle(${objects.join("+")})`);
  }
}

class Lint extends Step<string, string> {
  readonly definitionKey = "lint";

  protected execute(bundle: string) {
    return Promise.resolve(`lint ${bundle}`);
  }
}

class Types extends Step<string, string> {
  readonly definitionKey = "types";
  readonly #ledger: Ledger;

  constructor(ledger: Ledger) {
    super();
    this.#ledger = ledger;
  }

  protected execute(bundle: string) {
    const ledger = this.#ledger;
    ledger.calls.push("types");
    if (ledger.typesFailures > 0) {
      ledger.typesFailures -= 1;
      return Promise.reject(new TypeError("types flaked"));
    }
    return Promise.resolve(`types ${bundle}`);
  }
}

class Primary extends Step<string, string> {
  readonly definitionKey = "primary";

  protected execute(bundle: string) {
    return Promise.resolve(`primary has ${bundle}`);
  }
}

class Backup extends Step<string, string> {
  readonly definitionKey = "backup";

  protected execute(_bundle: string, ctx: StepContext<string, string>) {
    return new Promise<string>((resolve) => {
      ctx.signal.addEventListener("abort", () => resolve("backup aborted"));
    });
  }
}

class Stable extends Step<Release, string> {
  readonly definitionKey = "stable";

  protected execute(input: Release) {
    return Promise.resolve(`stable ${input.version}`);
  }
}

class Canary extends Step<Release, string> {
  readonly definitionKey = "canary";

  protected execute(input: Release) {
    return Promise.resolve(`canary ${input.version}`);
  }
}

class Approve extends Step<string, boolean> {
  readonly definitionKey = "approve";

  protected execute(channel: string, ctx: StepContext<string, boolean>) {
    return suspendForApproval(ctx, {
      correlationId: "grant-1",
      name: "release-approval",
      parseResolution: (raw) => {
        if (typeof raw === "object" && raw !== null && "approved" in raw) {
          return raw.approved === true;
        }
        throw new Error("malformed approval");
      },
      reason: "ship it?",
      request: { channel },
    });
  }
}

class Publish extends Step<{ approved: boolean; channel: string }, string> {
  readonly definitionKey = "publish";

  protected async execute(
    input: { approved: boolean; channel: string },
    ctx: StepContext<{ approved: boolean; channel: string }, string>
  ) {
    if (!input.approved) {
      return "held";
    }
    ctx.fork<string, string>({
      execute: (channel) => Promise.resolve(`notified ${channel}`),
      input: input.channel,
      name: "notify",
    });
    await ctx.next();
    const uploaded = await ctx.invoke(
      Step.create<string, string>({
        execute: (channel) => Promise.resolve(`uploaded to ${channel}`),
        input: "",
        name: "upload",
      }),
      input.channel,
      "upload"
    );
    ctx.step.progress = 50;
    return `${uploaded}; ${ctx.resultOf<string>("notify")}; ${ctx.statusOf("notify")}`;
  }
}

class ReleaseWorkflow extends Workflow<Release, JsonValue> {
  readonly definitionKey = "release";
  readonly name = "Release";
  readonly description = "Plan, build, check, mirror, approve, publish.";
  readonly #ledger: Ledger;

  constructor(ledger: Ledger) {
    super();
    this.#ledger = ledger;
  }

  protected define(graph: DefinitionGraphBuilder<Release, JsonValue>): void {
    graph
      .step("plan", new Plan(this.#ledger))
      .sequence("build", [new Compile(), new Bundle()], ({ plan }) => plan)
      .parallel(
        "checks",
        { lint: new Lint(), types: new Types(this.#ledger) },
        ({ build }) => build
      )
      .race(
        "mirror",
        { backup: new Backup(), primary: new Primary() },
        ({ build }) => build
      )
      .branch(
        "channel",
        (input) => (input as Release).stable,
        { ifFalse: new Canary(), ifTrue: new Stable() },
        ({ input }) => input
      )
      .step("approve", new Approve(), ({ channel }) => String(channel))
      .step("publish", new Publish(), ({ approve, channel }) => ({
        approved: approve === true,
        channel: String(channel),
      }))
      .output(
        (values) =>
          ({
            build: values.build,
            channel: values.channel,
            checks: values.checks,
            mirror: values.mirror,
            plan: values.plan,
            publish: values.publish,
          }) as JsonValue
      );
  }
}

const flakyOnce = (
  name: string,
  retry: NonNullable<Parameters<typeof Step.create>[0]["config"]>["retry"]
) => {
  let failed = false;
  return loose(
    Step.create<number, string>({
      config: { retry },
      execute: (n) => {
        if (!failed) {
          failed = true;
          return Promise.reject(new Error(`${name} flaked`));
        }
        return Promise.resolve(`${name}:${n}`);
      },
      input: 0,
      name,
    })
  );
};

const hanging = (name: string, timeout?: string) =>
  loose(
    Step.create<null, string>({
      ...(timeout === undefined ? {} : { config: { timeout } }),
      execute: (_input, ctx) =>
        new Promise((resolve) => {
          ctx.signal.addEventListener("abort", () => resolve("released"));
        }),
      input: null,
      name,
    })
  );

const readable = (items: readonly unknown[]) =>
  new ReadableStream<unknown>({
    start(controller) {
      for (const item of items) {
        controller.enqueue(item);
      }
      controller.close();
    },
  });

async function* iterate(items: readonly unknown[]) {
  for (const item of items) {
    yield await Promise.resolve(item);
  }
}

describe.each(queueStores)("a release hosted on the %s queue", (_, open) => {
  it("plans, builds, retries a flaky check, waits for approval, and publishes", async () => {
    const version = `v-${_}`;
    const ledger: Ledger = { calls: [], typesFailures: 1 };
    const release = new ReleaseWorkflow(ledger);
    const lifecycle: string[] = [];
    const runs: ChannelMessage[][] = [];
    expect(
      release.definition.graph.children?.map((node) => [
        node.nodeKey,
        node.kind,
        node.children?.map((child) => child.nodeKey) ?? [],
      ]),
      "release graph"
    ).toEqual([
      ["plan", "step", []],
      ["build", "sequence", ["compile", "bundle"]],
      ["checks", "parallel", ["lint", "types"]],
      ["mirror", "race", ["backup", "primary"]],
      ["channel", "branch", ["ifTrue", "ifFalse"]],
      ["approve", "step", []],
      ["publish", "step", []],
    ]);

    const result = await hosted(await open(), (queue) =>
      Effect.gen(function* () {
        yield* queue.register(
          "release",
          workflowHandler(
            (input) => release.factory()(input as unknown as Release),
            {
              onFinish: (_runId, workflow) => {
                lifecycle.push(`finish:${workflow.status}`);
              },
              onStart: (_runId, workflow) => {
                lifecycle.push("start");
                const messages: ChannelMessage[] = [];
                runs.push(messages);
                collect(workflow.root.subscribe(), messages);
              },
            }
          )
        );

        const job = yield* queue.submit({
          handler: { name: "release" },
          input: { stable: true, targets: ["web", "cli"], version },
          policy: {
            retry: {
              backoff: { delayMs: 1000, kind: "fixed" },
              maxAttempts: 2,
            },
          },
        });

        const firstRuns = yield* until(
          queue.listRuns({ jobId: job.id }),
          (all) => all.length === 2,
          "first run failed and second queued"
        );
        expect(firstRuns[0]?.state, "after the flaky check").toMatchObject({
          error: { message: "types flaked", name: "TypeError" },
          kind: "failed",
          retryable: true,
        });
        expect(
          WorkflowCheckpointSchema.parse(firstRuns[0]?.checkpoint).steps,
          "checkpoint after the flaky check"
        ).toMatchObject({
          "release.build": { status: "complete" },
          "release.checks.lint": { status: "complete" },
          "release.checks.types": { status: "failed" },
          "release.plan": { output: ["web", "cli"], status: "complete" },
        });

        yield* TestClock.adjust(1000);
        const suspension = yield* pendingSuspension(queue, "approval asked");
        const suspended = yield* jobIn(queue, job.id, "suspended");
        expect(suspended.state.kind, "while awaiting approval").toBe(
          "suspended"
        );
        const parsedKey = parseSuspensionOccurrenceKey(suspension.key);
        expect(parsedKey, "approval key decoded").toEqual({
          correlationId: "grant-1",
          kind: "approval",
          name: "release-approval",
          occurrence: 0,
          requestDigest: expect.stringMatching(SHA256_HEX_PATTERN),
          stepPath: ["release", "approve"],
        });
        expect(suspension, "approval request").toMatchObject({
          key: suspensionOccurrenceKey(
            ["release", "approve"],
            "release-approval",
            0,
            "grant-1",
            {
              kind: "approval",
              requestDigest: parsedKey?.requestDigest ?? "missing",
            }
          ),
          kind: "approval",
          reason: "ship it?",
          request: { channel: `stable ${version}` },
        });

        yield* queue.resolveSuspension(suspension.id, { approved: true });
        const done = yield* jobIn(queue, job.id, "complete");
        return { done, runs: yield* queue.listRuns({ jobId: job.id }) };
      })
    );

    expect(result.done.state, "after publish").toMatchObject({
      kind: "complete",
      output: {
        build: "bundle(web.o+cli.o)",
        channel: `stable ${version}`,
        checks: {
          lint: "lint bundle(web.o+cli.o)",
          types: "types bundle(web.o+cli.o)",
        },
        mirror: { value: "primary has bundle(web.o+cli.o)", winner: "primary" },
        plan: ["web", "cli"],
        publish: `uploaded to stable ${version}; notified stable ${version}; complete`,
      },
    });
    expect(ledger.calls, "replay skips settled steps").toEqual([
      "plan",
      "types",
      "types",
    ]);
    expect(lifecycle, "host lifecycle").toEqual([
      "start",
      "finish:failed",
      "start",
      "finish:suspended",
      "start",
      "finish:complete",
    ]);
    expect(
      result.runs.map((run) => run.state.kind),
      "runs"
    ).toEqual(["failed", "complete"]);

    const checkpoint = WorkflowCheckpointSchema.parse(
      result.runs.at(-1)?.checkpoint
    );
    expect(checkpoint.tree?.name, "checkpoint tree").toBe("release");
    expect(checkpoint.steps, "final checkpoint").toMatchObject({
      "release.approve": { output: true, status: "complete" },
      "release.channel.ifFalse": { status: "skipped" },
      "release.channel.ifTrue": { status: "complete" },
      "release.mirror.primary": { status: "complete" },
      "release.publish": { progress: 100, status: "complete" },
      "release.publish.notify": { status: "complete" },
      "release.publish.upload": { status: "complete" },
    });
    expect(
      checkpoint.telemetry?.logs.map((entry) => entry.message),
      "telemetry carried across runs"
    ).toEqual(["planning"]);
    expect(
      checkpoint.telemetry?.metrics.values,
      "metrics carried across runs"
    ).toMatchObject({
      "workflow.completions": 1,
      "workflow.failures": 1,
      "workflow.suspensions": 1,
    });

    const [first] = runs;
    expect(chunksOf(first ?? []), "plan chunks").toEqual([
      { kind: "text", text: `planning ${version}` },
      { data: { targets: ["web", "cli"] }, kind: "data" },
    ]);
    const events = runs.flatMap(eventsOf);
    expect(
      events.every((event) => ChannelEventSchema.safeParse(event).success),
      "every event matches the published schema"
    ).toBe(true);
    expect(
      events.find((event) => event._tag === "custom"),
      "custom event"
    ).toMatchObject({ payload: { count: 2 }, type: "planned" });
  });
});

describe("a deployment run in process", () => {
  it("composes children, hooks, retries, timeouts and streams into one result", async () => {
    const order: string[] = [];
    const records: string[] = [];
    const settled: unknown[] = [];
    const double = loose(
      Step.create<number, number>({
        execute: (n) => Promise.resolve(n * 2),
        input: 0,
        name: "double",
      })
    );
    const configure = Step.create<{ service: string }, string>({
      execute: (input) => {
        order.push("configure");
        return Promise.resolve(`configured ${input.service}`);
      },
      input: { service: "api" },
      name: "configure",
    });

    const root = withStepHooks<
      { replicas: number; service: string },
      JsonValue
    >(
      {
        children: [
          {
            async *execute() {
              order.push("fetch");
              yield "fetching";
              return "fetched";
            },
            input: null,
            name: "fetch",
          },
          loose(configure),
        ],
        execute: async (input, ctx) => {
          order.push("body");
          await ctx.next();
          ctx.fork<null, string>({
            execute: () => {
              order.push("late");
              return Promise.resolve("late");
            },
            input: null,
            name: "late",
          });
          const scaled = await ctx.invoke(double, input.replicas, "scale");
          const retried = await ctx.parallel({
            exponential: {
              input: 2,
              step: flakyOnce("exponential", {
                backoff: { initial: "0s", kind: "exponential" },
                maxAttempts: 2,
              }),
            },
            fixed: {
              input: 1,
              step: flakyOnce("fixed", {
                backoff: { delay: "0ms", kind: "fixed" },
                maxAttempts: 2,
              }),
            },
            jittered: {
              input: 4,
              step: flakyOnce("jittered", {
                backoff: { initial: 0, kind: "jittered", max: 0 },
                maxAttempts: 2,
              }),
            },
            linear: {
              input: 3,
              step: flakyOnce("linear", {
                backoff: { initial: "0m", kind: "linear", step: "0h" },
                maxAttempts: 2,
                shouldRetry: (error, attempt) =>
                  attempt === 1 && String(error).includes("flaked"),
              }),
            },
          });
          const raced = await ctx.race(
            {
              quick: { input: 5, step: double },
              stuck: { input: null, step: hanging("stuck") },
            },
            "first-up"
          );
          const arm = await ctx.branch(
            (n) => (n as number) > 1,
            Step.create<unknown, string>({
              execute: () => Promise.resolve("many"),
              input: null,
              name: "many",
            }),
            Step.create<unknown, string>({
              execute: () => Promise.resolve("one"),
              input: null,
              name: "one",
            }),
            input.replicas
          );
          const chained = await ctx.sequence<number>([double, double], 3);
          const timedOut = await ctx
            .invoke(hanging("slow", "0ms"), null)
            .catch((error: Error) => error.message);
          const inTime = await ctx.invoke(
            Step.create<null, string>({
              config: { timeout: "1h" },
              execute: () => Promise.resolve("in time"),
              input: null,
              name: "quick-enough",
            }),
            null
          );
          await ctx.pipe(readable(["piped", { rows: 2 }, null]));
          await ctx.pipe(iterate(["iterated", undefined]));
          ctx.write({ ok: true });
          ctx.write(undefined);
          ctx.emit("deployed", { service: input.service });
          ctx.log("warn", "careful", { replicas: input.replicas });
          const steps = await ctx.steps;
          const results = await ctx.results;
          const state = await ctx.state;
          const tree = await ctx.workflow;
          return {
            arm,
            chained,
            configured: ctx.resultOf<string>("configure") ?? null,
            fetched: ctx.resultOf<string>("fetch") ?? null,
            fetchStatus: ctx.statusOf("fetch") ?? null,
            inTime,
            missing: ctx.statusOf("nothing") ?? ctx.resultOf("nothing") ?? null,
            raced,
            resultCount: Object.keys(results).length,
            retried,
            sameState:
              Object.keys(state.steps).length === Object.keys(steps).length,
            scaled,
            timedOut,
            tree: tree?.name ?? null,
          } as JsonValue;
        },
        id: "deploy-1",
        input: { replicas: 2, service: "api" },
        name: "deploy",
      },
      {
        after: {
          success: [
            {
              execute: (input) => {
                order.push(`audit:${input.input.service}`);
                return Promise.resolve();
              },
              name: "audit",
            },
          ],
        },
        before: [
          {
            execute: (input) => {
              order.push(`authorize:${input.service}`);
              return Promise.resolve();
            },
            name: "authorize",
          },
        ],
      }
    );
    const workflow = Workflow.attach(root, { replicas: 2, service: "api" });
    workflow.step({
      execute: () => {
        order.push("tail");
        return Promise.resolve("tail");
      },
      input: null,
      name: "tail",
    });
    workflow.setAuditSink({
      record: (entry) => records.push(entry.message),
      settle: (outcome) => settled.push(outcome),
    });
    workflow.setRunId("run-1");
    const statuses = read(workflow.statusChanges, 1);

    expect(workflow.status, "before run").toBe("queued");
    expect(
      workflow.state.tree?.steps[0]?.children?.map((n) => n.name),
      "tree"
    ).toEqual(["@before", "@body", "tail"]);
    const output = await workflow.run();

    expect(output, "deploy output").toEqual({
      arm: "many",
      chained: 12,
      configured: "configured api",
      fetched: "fetched",
      fetchStatus: "complete",
      inTime: "in time",
      missing: null,
      raced: { value: 10, winner: "quick" },
      resultCount: expect.any(Number),
      retried: {
        exponential: "exponential:2",
        fixed: "fixed:1",
        jittered: "jittered:4",
        linear: "linear:3",
      },
      sameState: true,
      scaled: 4,
      timedOut: 'Step "slow" timed out after 0ms',
      tree: "deploy",
    });
    expect(order, "execution order").toEqual([
      "authorize:api",
      "body",
      "fetch",
      "configure",
      "late",
      "audit:api",
      "tail",
    ]);
    expect(await statuses, "status stream").toEqual(["queued"]);
    expect(workflow.status, "after run").toBe("complete");
    expect(await workflow.result(), "result").toEqual({
      status: "complete",
      value: output,
    });
    expect(root.id, "explicit id").toBe("deploy-1");
    expect(Object.keys(root.steps).sort(), "step keys").toEqual(
      expect.arrayContaining([
        "deploy",
        "deploy.@after.success.audit",
        "deploy.@before.authorize",
        "deploy.@body",
        "deploy.@body.configure",
        "deploy.@body.fetch",
        "deploy.@body.late",
        "deploy.@body.first-up.quick",
        "deploy.@body.parallel.linear",
        "deploy.@body.branch.ifTrue",
        "deploy.@body.sequence.double",
        "deploy.@body.scale",
        "deploy.tail",
      ])
    );
    expect(
      root.steps["deploy.@body.parallel.fixed"],
      "retried step"
    ).toMatchObject({
      attempt: 2,
      status: "complete",
    });
    expect(root.steps["deploy.@body.slow"], "timed out step").toMatchObject({
      error: { message: 'Step "slow" timed out after 0ms' },
      status: "failed",
    });
    expect(workflow.state, "workflow state").toMatchObject({
      output,
      status: "complete",
      telemetry: {
        logs: [
          { level: "warn", message: "careful", metadata: { replicas: 2 } },
        ],
        metrics: {
          values: {
            "workflow.completions": 1,
            "workflow.runs": 1,
            "workflow.status.complete": 1,
          },
        },
      },
    });
    expect(workflow.state.startedAt, "started").toEqual(expect.any(String));
    expect(records, "audit records").toEqual(["careful"]);
    expect(settled, "audit settle").toEqual([
      expect.objectContaining({ runId: "run-1", status: "complete" }),
    ]);

    const messages: ChannelMessage[] = [];
    const replay = new AbortController();
    const reading = collect(root.subscribe(replay.signal), messages);
    replay.abort();
    await reading;
    expect(chunksOf(messages), "chunks replayed to a late subscriber").toEqual([
      { kind: "text", text: "fetching" },
      { kind: "text", text: "piped" },
      { data: { rows: 2 }, kind: "data" },
      { kind: "text", text: "iterated" },
      { data: { ok: true }, kind: "data" },
    ]);
    expect(
      eventsOf(messages)
        .filter((event) => event._tag !== "step.progress")
        .filter((event) => event.path.join(".") === "deploy.@body.first-up")
        .map((event) => event._tag),
      "wrapper events"
    ).toEqual(["step.started", "step.complete"]);
    expect(
      eventsOf(messages).find((event) => event._tag === "custom"),
      "custom event"
    ).toMatchObject({ payload: { service: "api" }, type: "deployed" });

    await workflow.dispose();
    expect(root.aborted, "after dispose").toBe(true);
  });
});

describe("an operator steering steps", () => {
  it("pauses, skips, watches, aborts and replays a sync job", async () => {
    const calls: string[] = [];
    const aborts: unknown[] = [];
    const sync = await Step.make<
      { batch: number },
      string,
      { name: string; tenant: string }
    >({
      children: [
        {
          execute: () => {
            calls.push("optional");
            return Promise.resolve("optional");
          },
          input: null,
          name: "optional",
        },
      ],
      execute: async (input, ctx) => {
        calls.push(`sync:${ctx.tenant}:${ctx.name}`);
        ctx.step.progress = 30;
        ctx.write(`batch ${input.batch}`);
        await ctx.step.waitIfPaused();
        return `synced ${input.batch}`;
      },
      input: { batch: 3 },
      name: "sync",
      seed: { tenant: "acme" },
    });
    const [optional] = sync.children;
    optional?.skip("not needed");
    expect(
      await optional?.run(),
      "a skipped step runs nothing"
    ).toBeUndefined();

    expect(
      {
        config: sync.config,
        context: sync.context,
        input: sync.input,
        isTerminal: sync.isTerminal,
        output: sync.output,
        path: sync.path,
        progress: sync.progress,
        skipped: optional?.status,
        status: sync.status,
      },
      "before the run"
    ).toEqual({
      config: { blocking: true, maxAttempts: 1 },
      context: { name: "sync", tenant: "acme" },
      input: { batch: 3 },
      isTerminal: false,
      output: undefined,
      path: ["sync"],
      progress: 0,
      skipped: "skipped",
      status: "pending",
    });

    const statuses = read(sync.statusChanges, 4);
    const snapshots = read(sync.changes, 1);
    const chunks = read(sync.stream, 1);
    const outputs = read(sync.outputChanges, 1);
    const progress = read(sync.progressChanges, 2);
    await tick();

    sync.pause("maintenance window");
    sync.pause("again");
    expect(sync.paused, "paused before start").toBe(true);
    const running = sync.run();
    await tick();
    expect(calls, "parked while paused").toEqual([]);
    sync.resume();
    sync.resume();
    expect(await running, "after resume").toBe("synced 3");
    expect(calls, "skipped child never ran").toEqual(["sync:acme:sync"]);
    expect(await statuses, "status stream").toEqual([
      "pending",
      "paused",
      "running",
      "complete",
    ]);
    expect((await snapshots)[0]?.steps, "first snapshot").toBeDefined();
    expect(await chunks, "chunk stream").toEqual([
      { kind: "text", text: "batch 3" },
    ]);
    expect(await outputs, "output stream").toEqual(["synced 3"]);
    expect(await progress, "progress stream").toEqual([30, 100]);
    expect(
      {
        isTerminal: sync.isTerminal,
        output: sync.output,
        progress: sync.progress,
        results: sync.results,
        status: sync.status,
        workflow: sync.workflow,
      },
      "after the run"
    ).toEqual({
      isTerminal: true,
      output: "synced 3",
      progress: 100,
      results: { sync: "synced 3" },
      status: "complete",
      workflow: null,
    });
    expect(await sync.run(), "replay of a complete step").toBe("synced 3");
    expect(calls, "replay ran nothing").toHaveLength(1);
    sync.progress = 5;
    sync.pause();
    sync.abort("too late");
    expect(
      { progress: sync.progress, status: sync.status },
      "controls after complete"
    ).toEqual({ progress: 100, status: "complete" });

    const watcher = Step.from("watch", () => {
      calls.push("watch");
      return Promise.resolve("watched");
    });
    const watch = await watcher;
    const stop = watch.onAbort((reason) => aborts.push(["kept", reason]));
    const dropped = watch.onAbort((reason) => aborts.push(["dropped", reason]));
    watch.onAbort(() => {
      throw new Error("listener bug");
    });
    dropped();
    watch.abort({ code: "halt" });
    watch.abort("second");
    stop();
    watch.onAbort((reason) => aborts.push(["late", reason]));
    await tick();
    expect(
      {
        aborted: watch.aborted,
        reason: watch.reason,
        run: await watch.run(),
        signal: watch.signal.aborted,
        status: watch.status,
      },
      "aborted before start"
    ).toEqual({
      aborted: true,
      reason: { code: "halt" },
      run: undefined,
      signal: true,
      status: "aborted",
    });
    expect(aborts, "abort listeners").toEqual([
      ["kept", { code: "halt" }],
      ["late", { code: "halt" }],
    ]);
    expect(calls, "aborted body never ran").not.toContain("watch");
    await watch.dispose();
    await watch.dispose();

    let release: (() => void) | undefined;
    const worker = Step.create<null, string>({
      children: [
        {
          execute: (_input, ctx) =>
            new Promise((resolve) => {
              ctx.signal.addEventListener("abort", () =>
                resolve("child stopped")
              );
            }),
          input: null,
          name: "child",
        },
      ],
      execute: async (_input, ctx) => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        if (ctx.signal.aborted) {
          throw new Error("cancelled mid-flight");
        }
        return "never";
      },
      input: null,
      name: "worker",
    });
    const working = worker.run().catch((error: Error) => error.message);
    await tick();
    worker.abort("operator");
    release?.();
    expect(await working, "mid-flight abort").toBe("cancelled mid-flight");
    expect(
      { child: worker.children[0]?.aborted, status: worker.status },
      "abort cascades"
    ).toEqual({ child: true, status: "aborted" });
    expect(
      eventsOf(await collectAll(worker.channelStream, worker)).map(
        (e) => e._tag
      ),
      "no failure event after abort"
    ).toEqual(["step.started", "step.aborted"]);
  });
});

const collectAll = async (
  stream: ReadableStream<ChannelMessage>,
  owner: { dispose(): Promise<void> }
) => {
  const messages: ChannelMessage[] = [];
  const reading = collect(stream, messages);
  await owner.dispose();
  await reading;
  return messages;
};

describe("a reviewer resuming workflows in process", () => {
  it("routes approvals by step and correlation, resumes external waits, and cancels", async () => {
    const approval = (name: string, correlationId: string) =>
      Step.create<null, boolean>({
        execute: (_input, ctx) =>
          suspendForApproval(ctx, {
            correlationId,
            name: "approval",
            parseResolution: (raw) => (raw as { approved: boolean }).approved,
            reason: `approve ${name}`,
            request: { name },
          }),
        input: null,
        name,
      });
    const review = Workflow.attach(
      Step.create<null, JsonValue>({
        execute: async (_input, ctx) => {
          const [stepA, stepB] = ctx.children;
          return {
            a: (await stepA?.run()) as boolean,
            b: (await stepB?.run()) as boolean,
          };
        },
        input: null,
        name: "wf",
      })
        .step(approval("stepA", "grant-a"))
        .step(approval("stepB", "grant-b")),
      null
    );
    const suspendedAt = async () => {
      await review.run().catch(() => undefined);
      return {
        status: review.status,
        suspension: review.state.suspension,
      };
    };

    expect(await suspendedAt(), "first run").toMatchObject({
      status: "suspended",
      suspension: {
        correlationId: "grant-a",
        kind: "approval",
        request: { name: "stepA" },
        stepPath: ["wf", "stepA"],
      },
    });
    await review.resume("approval", { approved: true });
    expect(review.status, "unmatched bare-name resume does not requeue").toBe(
      "suspended"
    );
    expect(
      (await suspendedAt()).suspension?.stepPath,
      "bare name ignored"
    ).toEqual(["wf", "stepA"]);
    await review.resumeOccurrence(
      ["wf", "stepA"],
      "approval",
      0,
      { approved: true },
      {
        correlationId: "grant-wrong",
        kind: "approval",
        request: { name: "stepA" },
      }
    );
    expect(
      (await suspendedAt()).suspension?.stepPath,
      "wrong correlation ignored"
    ).toEqual(["wf", "stepA"]);
    await review.resumeOccurrence(
      ["wf", "stepA"],
      "approval",
      0,
      { approved: true },
      {
        correlationId: "grant-a",
        kind: "approval",
        request: { name: "stepA" },
      }
    );
    expect(await suspendedAt(), "second step waits").toMatchObject({
      suspension: { correlationId: "grant-b", stepPath: ["wf", "stepB"] },
    });
    await review.resolveOccurrence(
      ["wf", "stepB"],
      "approval",
      0,
      { approved: false },
      {
        correlationId: "grant-b",
        kind: "approval",
        request: { name: "stepB" },
      }
    );
    expect(await review.run(), "both approvals").toEqual({ a: true, b: false });
    expect(review.state.attempt, "same attempt").toBe(1);
    expect(
      review.state.telemetry.metrics.values,
      "suspension metrics"
    ).toMatchObject({
      "workflow.completions": 1,
      "workflow.suspensions": 4,
    });

    const observed: unknown[] = [];
    const wait = Workflow.create<null, string>({
      execute: async (_input, ctx) => {
        const first = await ctx.suspend<string>({
          meta: { ticket: "TKT-42" },
          name: "first",
          reason: "needs a ticket",
        });
        observed.push(first);
        const second = await ctx.suspend<string>({
          name: "second",
          reason: "needs more",
        });
        return `${first}-${second}`;
      },
      input: null,
      name: "wait",
    });
    expect(await wait.run().catch((e: Error) => e.name), "first wait").toBe(
      "SuspendSignal"
    );
    expect(wait.state.suspension, "external suspension").toMatchObject({
      kind: "external",
      meta: { ticket: "TKT-42" },
      name: "first",
      reason: "needs a ticket",
    });
    await wait.resume("first", "A");
    await wait.run().catch(() => undefined);
    await wait.resolve("second", "B");
    expect(await wait.run(), "both waits resolved").toBe("A-B");
    expect(observed, "body replays from the top").toEqual(["A", "A"]);

    const parked = Workflow.create<null, string>({
      execute: (_input, ctx) =>
        ctx.suspend({ name: "forever", reason: "parked" }),
      input: null,
      name: "parked",
    });
    await parked.run().catch(() => undefined);
    await parked.cancel("user-stop");
    expect(parked.status, "cancelled while suspended").toBe("cancelled");
    expect(await parked.result(), "cancel result").toEqual({
      reason: "user-stop",
      status: "cancelled",
    });

    let begin: (() => void) | undefined;
    const begun = new Promise<void>((resolve) => {
      begin = resolve;
    });
    const long = Workflow.create<null, string>({
      execute: (_input, ctx) =>
        new Promise((_resolve, reject) => {
          begin?.();
          ctx.signal.addEventListener("abort", () =>
            reject(new Error("interrupted"))
          );
        }),
      input: null,
      name: "long",
    });
    const longStates = read(long.stateChanges, 1);
    const longRun = long.run().catch((error: Error) => error.message);
    await begun;
    await long.cancel("user-stop");
    expect(await longRun, "cancelled mid-run").toBe("interrupted");
    expect(
      { result: await long.result(), status: long.status },
      "cancel wins over the failure"
    ).toEqual({
      result: { reason: "user-stop", status: "cancelled" },
      status: "cancelled",
    });
    expect((await longStates)[0]?.status, "state stream").toBe("queued");

    const seeded = Workflow.create<null, string>({
      execute: () => Promise.resolve("ran"),
      input: null,
      name: "seeded",
    });
    await seeded.seedState({
      metadata: { origin: "import" },
      status: "running",
    });
    expect(
      { metadata: seeded.state.metadata, status: seeded.status },
      "seeded state"
    ).toEqual({ metadata: { origin: "import" }, status: "running" });
  });
});
