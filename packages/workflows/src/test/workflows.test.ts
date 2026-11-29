import type { JsonValue } from "@foundry/lib/json";
import {
  claimRun,
  enqueueJob,
  type QueueService,
  saveRunCheckpoint,
  settleRun,
  yieldRun,
} from "@foundry/queue";
import { makeMemoryQueueStore } from "@foundry/queue/store/memory";
import { makeSqliteQueueStore } from "@foundry/queue/store/sqlite";
import { isJsonValue } from "@foundry/workflows";
import { suspendForApproval } from "@foundry/workflows/approval";
import {
  ChannelEventSchema,
  type ChannelMessage,
} from "@foundry/workflows/channels";
import type { DefinitionGraphBuilder } from "@foundry/workflows/definitions";
import {
  isSuspendSignal,
  parseSuspensionOccurrenceKey,
  suspensionOccurrenceKey,
} from "@foundry/workflows/executable";
import {
  restoreWorkflow,
  runResultOf,
  WorkflowCheckpointSchema,
  workflowHandler,
} from "@foundry/workflows/queue-handler";
import { Step, type StepContext } from "@foundry/workflows/step";
import { withStepHooks } from "@foundry/workflows/step-hooks";
import { bail } from "@foundry/workflows/types";
import { Workflow } from "@foundry/workflows/workflow";
import { Deferred, Effect, Exit, Fiber, TestClock } from "effect";
import { describe, expect, it } from "vitest";
import { TurnYieldSignal } from "../control-signals";
import { chunksOf, collect, eventsOf, read, tick } from "./helpers/messages";
import {
  hosted,
  jobIn,
  pendingSuspension,
  queueStores,
  sqliteDatabases,
  until,
} from "./helpers/queue";
import { makeRunContext } from "./helpers/run-context";
import { failure, loose } from "./helpers/steps";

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
        expect(suspension, "approval request").toMatchObject({
          key: suspensionOccurrenceKey(
            ["release", "approve"],
            "release-approval",
            0,
            "grant-1"
          ),
          kind: "approval",
          reason: "ship it?",
          request: { channel: `stable ${version}` },
        });
        expect(
          parseSuspensionOccurrenceKey(suspension.key),
          "approval key decoded"
        ).toEqual({
          correlationId: "grant-1",
          name: "release-approval",
          occurrence: 0,
          stepPath: ["release", "approve"],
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
    expect(review.status, "bare-name resume requeues").toBe("queued");
    expect(
      (await suspendedAt()).suspension?.stepPath,
      "bare name ignored"
    ).toEqual(["wf", "stepA"]);
    await review.resumeOccurrence(
      ["wf", "stepA"],
      "approval",
      0,
      { approved: true },
      "grant-wrong"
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
      "grant-a"
    );
    expect(await suspendedAt(), "second step waits").toMatchObject({
      suspension: { correlationId: "grant-b", stepPath: ["wf", "stepB"] },
    });
    await review.resolveOccurrence(
      ["wf", "stepB"],
      "approval",
      0,
      { approved: false },
      "grant-b"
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

interface Trace {
  readonly name: string;
  readonly tenant?: string;
  readonly traceId?: string;
}

class Greet extends Step<string, string, Trace> {
  readonly definitionKey = "greet";
  readonly name = "Greet";
  readonly description = "Say hello in context.";

  protected execute(input: string, ctx: StepContext<string, string, Trace>) {
    return Promise.resolve(
      `${ctx.tenant ?? "none"}:${ctx.traceId ?? "none"}:${input}`
    );
  }
}

class AddOne extends Step<number, number> {
  readonly definitionKey = "add-one";
  calls = 0;

  protected execute(input: number) {
    this.calls += 1;
    return Promise.resolve(input + 1);
  }
}

class Nested extends Workflow<number, number> {
  readonly definitionKey = "nested";

  protected define(graph: DefinitionGraphBuilder<number, number>): void {
    graph.step(new AddOne()).output(({ "add-one": value }) => value as number);
  }
}

class Catalog extends Workflow<number, JsonValue, Trace> {
  readonly definitionKey = "catalog";
  readonly name = "Catalog";
  readonly add = new AddOne();
  defines = 0;

  protected define(
    graph: DefinitionGraphBuilder<
      number,
      JsonValue,
      Record<never, never>,
      Trace
    >
  ): void {
    this.defines += 1;
    graph
      .step("nested", new Nested())
      .step("__proto__", this.add, ({ input }) => input)
      .step("local.segment.with.dots", new AddOne(), ({ input }) => input * 10)
      .parallel("both", { __proto__: new AddOne(), kept: new AddOne() })
      .sequence("chain", [new AddOne()])
      .branch("pick", (n) => (n as number) > 1, {
        ifFalse: new Leaf(),
        ifTrue: new AddOne(),
      })
      .step("greet", new Greet(), ({ input }) => String(input))
      .output((values) => ({
        both: values.both as JsonValue,
        dotted: values["local.segment.with.dots"] as number,
        greet: values.greet as string,
        nested: values.nested as number,
        proto: Object.getOwnPropertyDescriptor(values, "__proto__")?.value,
      }));
  }
}

describe("definitions authored as classes", () => {
  it("describe their graph, run in context, and materialize as workflows", async () => {
    const greet = new Greet();
    const catalog = new Catalog();

    expect(greet.definition, "leaf descriptor").toEqual({
      definitionKey: "greet",
      description: "Say hello in context.",
      graph: {
        definitionKey: "greet",
        description: "Say hello in context.",
        kind: "step",
        name: "Greet",
        nodeKey: "greet",
      },
      kind: "step",
      name: "Greet",
      schemaVersion: 1,
    });
    expect(Object.isFrozen(greet.definition.graph), "frozen").toBe(true);
    expect(new AddOne().definition, "bare descriptor").toEqual({
      definitionKey: "add-one",
      graph: { definitionKey: "add-one", kind: "step", nodeKey: "add-one" },
      kind: "step",
      schemaVersion: 1,
    });
    const { graph } = catalog.definition;
    expect(
      graph.children?.map((node) => [node.nodeKey, node.kind]),
      "workflow graph"
    ).toEqual([
      ["nested", "workflow"],
      ["__proto__", "step"],
      ["local.segment.with.dots", "step"],
      ["both", "parallel"],
      ["chain", "sequence"],
      ["pick", "branch"],
      ["greet", "step"],
    ]);
    expect(graph.children?.[0]?.children?.[0], "nested graph").toMatchObject({
      definitionKey: "add-one",
      nodeKey: "add-one",
    });
    expect(
      JSON.stringify(catalog.definition),
      "no output in graph"
    ).not.toContain("output");
    expect(catalog.add.calls, "describing runs nothing").toBe(0);

    expect(
      await greet
        .create({ tenant: "create" })
        .run("body", { traceId: "trace" }),
      "context merged"
    ).toBe("create:trace:body");
    expect(
      await greet.create({ tenant: "create" }).run("body", { tenant: "run" }),
      "run context wins"
    ).toBe("run:none:body");
    expect(await greet.run("sugar", { tenant: "direct" }), "run sugar").toBe(
      "direct:none:sugar"
    );
    expect(
      await Promise.all([
        catalog.run(1),
        catalog.create({ tenant: "t" }).run(2),
      ]),
      "concurrent runs share one plan"
    ).toEqual([
      {
        both: { __proto__: 2, kept: 2 },
        dotted: 11,
        greet: "none:none:1",
        nested: 2,
        proto: 2,
      },
      {
        both: { __proto__: 3, kept: 3 },
        dotted: 21,
        greet: "t:none:2",
        nested: 3,
        proto: 3,
      },
    ]);
    expect(catalog.defines, "planned once").toBe(1);
    expect(catalog.add.calls, "one leaf, two runs").toBe(2);

    const workflow = (await catalog.factory()(5)) as Workflow<
      number,
      JsonValue
    >;
    expect(workflow.kind, "factory makes a workflow").toBe("workflow");
    expect(await workflow.run(), "factory run").toMatchObject({ nested: 6 });
    expect(
      Object.keys(workflow.root.steps).filter((key) =>
        key.startsWith("catalog.nested")
      ),
      "nested steps live in the parent tree"
    ).toEqual(["catalog.nested", "catalog.nested.add-one"]);
    await catalog.dispose();
    const step = (await greet.factory()("x", {
      claimEffect: () => Promise.resolve(true),
      emitOutput: () => Promise.resolve(),
      runId: "run-9",
    })) as Step<string, string>;
    expect(await step.run(), "leaf factory").toBe("none:none:x");
  });
});

describe("hooks around a failing or waiting body", () => {
  it("run failure and suspension branches and rebuild a persisted failure", async () => {
    const seen: string[] = [];
    let bodyCalls = 0;
    const charge = withStepHooks<string, string>(
      {
        config: { maxAttempts: 2, retry: { maxAttempts: 2 } },
        execute: () => {
          bodyCalls += 1;
          return Promise.reject(new RangeError("card declined"));
        },
        input: "order-1",
        name: "charge",
      },
      {
        after: {
          failure: [
            {
              execute: ({ error, input }) => {
                seen.push(`failure:${input}:${error.message}`);
                return Promise.resolve();
              },
              name: "record",
            },
          ],
          success: [{ execute: () => Promise.resolve(), name: "record" }],
        },
      }
    );
    const failed = await charge.run().catch((error: Error) => error);
    expect(
      {
        calls: bodyCalls,
        message: failed instanceof RangeError && failed.message,
      },
      "body retried then failed"
    ).toEqual({ calls: 2, message: "card declined" });
    expect(
      charge.steps["charge.@after.failure.record"]?.status,
      "failure hook"
    ).toBe("complete");
    const rebuilt = await failure(charge.run());
    expect(
      {
        calls: bodyCalls,
        name: rebuilt.name,
        rangeError: rebuilt instanceof RangeError,
      },
      "rerun rebuilds the failure without the body"
    ).toEqual({ calls: 2, name: "RangeError", rangeError: true });
    const rebuiltKinds: string[] = [];
    for (const kind of [
      EvalError,
      ReferenceError,
      SyntaxError,
      TypeError,
      URIError,
      class QuotaError extends Error {
        override name = "QuotaError";
      },
    ]) {
      const once = withStepHooks<null, null>(
        {
          execute: () => Promise.reject(new kind("refused")),
          input: null,
          name: "once",
        },
        {}
      );
      await once.run().catch(() => undefined);
      const again = await failure(once.run());
      rebuiltKinds.push(`${again.name}:${again instanceof kind || again.name}`);
    }
    expect(rebuiltKinds, "error classes rebuilt on rerun").toEqual([
      "EvalError:true",
      "ReferenceError:true",
      "SyntaxError:true",
      "TypeError:true",
      "URIError:true",
      "QuotaError:QuotaError",
    ]);
    const bailing = withStepHooks<null, null>(
      {
        execute: () => Promise.resolve(bail({ code: "stop" })),
        input: null,
        name: "bailing",
      },
      {}
    );
    await bailing.run().catch(() => undefined);
    expect(
      await bailing.run().catch((error: { bail?: unknown }) => error.bail),
      "a persisted bail is rebuilt"
    ).toEqual({ _bail: true, error: { code: "stop" } });

    const loud = withStepHooks<string, string>(
      {
        execute: () => Promise.reject(new Error("body error")),
        input: "x",
        name: "loud",
      },
      {
        after: {
          failure: [
            {
              execute: () => Promise.reject(new Error("hook error")),
              name: "explode",
            },
          ],
        },
      }
    );
    const hookFailure = await failure(loud.run());
    expect(
      {
        cause: (hookFailure.cause as Error).message,
        message: hookFailure.message,
      },
      "hook failure wins with the body as cause"
    ).toEqual({ cause: "body error", message: "hook error" });

    const wait = withStepHooks<string, string>(
      {
        execute: async (input, ctx) => {
          const first = await ctx.suspend<string>({
            name: "wait",
            reason: "first",
          });
          const second = await ctx.suspend<string>({
            name: "wait",
            reason: "second",
          });
          return `${input}:${first}:${second}`;
        },
        input: "doc",
        name: "review",
      },
      {
        after: {
          suspension: [
            {
              execute: ({ occurrence }) => {
                seen.push(`suspended:${occurrence}`);
                return Promise.resolve();
              },
              name: "checkpoint",
            },
          ],
        },
        before: [
          {
            execute: () => {
              seen.push("before");
              return Promise.resolve();
            },
            name: "prepare",
          },
        ],
      }
    );
    const firstWait = await failure(wait.run());
    expect(firstWait.name, "first occurrence").toBe("SuspendSignal");
    await wait.resolveOccurrence(["review", "@body"], "wait", 0, "one");
    await wait.run().catch(() => undefined);
    await wait.resolveOccurrence(["review", "@body"], "wait", 1, "two");
    expect(await wait.run(), "both occurrences resolved").toBe("doc:one:two");
    expect(seen, "hook calls").toEqual([
      "failure:order-1:card declined",
      "before",
      "suspended:0",
      "suspended:1",
    ]);
    expect(
      Object.keys(wait.steps).filter((key) => key.includes("suspension:")),
      "one branch per occurrence"
    ).toEqual([
      "review.@after.suspension:0",
      "review.@after.suspension:0.checkpoint",
      "review.@after.suspension:1",
      "review.@after.suspension:1.checkpoint",
    ]);
  });
});

describe("queue outcomes a host reads back", () => {
  it("maps bails, unstorable output, failures and cancellation onto job states and results", async () => {
    const signals: AbortSignal[] = [];
    const bodies: Record<string, () => Promise<unknown>> = {
      "bad-request": () => Promise.reject(new Error("unused")),
      bailed: () => Promise.resolve(bail({ reason: "rejected" })),
      "bailed-text": () => Promise.resolve(bail("no")),
      broken: () => Promise.reject(new TypeError("broken")),
      "factory-refused": () => Promise.reject(new Error("unused")),
      long: () => Promise.resolve(null),
      mapped: () => Promise.resolve(new Map([["key", "value"]])),
      undefined: () => Promise.resolve(undefined),
    };
    const states = await hosted(
      await (
        queueStores[0]?.[1] ?? (() => Promise.reject(new Error("no store")))
      )(),
      (queue) =>
        Effect.gen(function* () {
          yield* queue.register(
            "outcome",
            workflowHandler(async (input) => {
              const name = String(input);
              if (name === "factory-refused") {
                return Promise.reject("factory refused");
              }
              if (name === "long") {
                return Step.create<null, JsonValue>({
                  execute: (_input, ctx) =>
                    new Promise((resolve) => {
                      signals.push(ctx.signal);
                      ctx.signal.addEventListener("abort", () => resolve(null));
                    }),
                  input: null,
                  name,
                });
              }
              if (name === "bad-request") {
                return Step.create<null, JsonValue>({
                  execute: (_input, ctx) =>
                    ctx.suspend({
                      name: "ask",
                      reason: "bad",
                      request: { at: new Date(0) } as never,
                    }),
                  input: null,
                  name,
                });
              }
              return Workflow.create<null, JsonValue>({
                execute: () =>
                  (bodies[name]?.() ??
                    Promise.resolve(null)) as Promise<JsonValue>,
                input: null,
                name,
              });
            })
          );
          const submitted = yield* Effect.forEach(Object.keys(bodies), (name) =>
            Effect.map(
              queue.submit({
                handler: { name: "outcome" },
                input: name,
                policy: { retry: { maxAttempts: 1 } },
              }),
              (job) => [name, job.id] as const
            )
          );
          yield* until(
            Effect.sync(() => signals.length),
            (count) => count === 1,
            "long step running"
          );
          const long = submitted.find(([name]) => name === "long")?.[1];
          if (long !== undefined) {
            yield* queue.cancel(long, "stop");
          }
          return yield* Effect.forEach(submitted, ([name, id]) =>
            Effect.gen(function* () {
              const job = yield* until(
                queue.getJob(id),
                (found) =>
                  found !== undefined &&
                  ["complete", "failed", "cancelled"].includes(
                    found.state.kind
                  ),
                name
              );
              const [run] = yield* queue.listRuns({ jobId: id });
              return [
                name,
                job?.state,
                run === undefined ? null : runResultOf(run),
              ] as const;
            })
          );
        })
    );
    expect(
      Object.fromEntries(states.map(([name, state]) => [name, state])),
      "job states"
    ).toMatchObject({
      "bad-request": {
        error: {
          message: "Suspension request must be a finite, acyclic JSON value",
        },
        kind: "failed",
      },
      bailed: {
        error: { message: '{"reason":"rejected"}', name: "bailed" },
        kind: "failed",
      },
      "bailed-text": {
        error: { message: "no", name: "bailed" },
        kind: "failed",
      },
      broken: {
        error: { message: "broken", name: "TypeError" },
        kind: "failed",
      },
      "factory-refused": {
        error: { message: "factory refused", name: "Error" },
        kind: "failed",
      },
      long: { kind: "cancelled", reason: "stop" },
      mapped: {
        error: {
          message: "workflow checkpoint is not a JSON value",
          name: "not-json",
        },
        kind: "failed",
      },
      undefined: { kind: "complete", output: null },
    });
    expect(signals[0]?.aborted, "cancel aborts the running step").toBe(true);
    expect(
      Object.fromEntries(states.map(([name, , result]) => [name, result])),
      "run results"
    ).toMatchObject({
      broken: { error: new Error("broken"), status: "failed" },
      long: { reason: "stop", status: "cancelled" },
      undefined: { status: "complete", value: null },
    });
  });
});

describe("a restart between suspension and approval", () => {
  it("resumes from the SQLite checkpoint in a new queue and restores a workflow by hand", async () => {
    const files = sqliteDatabases("file");
    const database = await files.open();
    const calls: string[] = [];
    const pipeline = () =>
      Step.create<null, JsonValue>({
        execute: async (_input, ctx) => {
          await ctx.next();
          return {
            fetched: ctx.resultOf<number>("fetch") ?? null,
            signed: ctx.resultOf<string>("sign") ?? null,
          };
        },
        input: null,
        name: "pipeline",
      })
        .step<null, number>({
          execute: () => {
            calls.push("fetch");
            return Promise.resolve(21);
          },
          input: null,
          name: "fetch",
        })
        .step<null, string>({
          execute: (_input, ctx) => {
            calls.push("sign");
            return ctx.suspend<string>({
              kind: "human",
              name: "sign-off",
              reason: "sign",
            });
          },
          input: null,
          name: "sign",
        });
    const register = (queue: QueueService) =>
      queue.register("pipeline", workflowHandler(pipeline));
    const storeOn = (db: typeof database) =>
      makeSqliteQueueStore({ database: db, scope: "queue" });

    const jobId = await hosted(storeOn(database), (queue) =>
      Effect.gen(function* () {
        yield* register(queue);
        const job = yield* queue.submit({ handler: { name: "pipeline" } });
        yield* jobIn(queue, job.id, "suspended");
        return job.id;
      })
    );
    expect(calls, "before the restart").toEqual(["fetch", "sign"]);

    const reopened = await files.reopen(database);
    const after = await hosted(storeOn(reopened), (queue) =>
      Effect.gen(function* () {
        yield* register(queue);
        const suspension = yield* pendingSuspension(
          queue,
          "suspension survived"
        );
        yield* queue.resolveSuspension(suspension.id, "signed");
        const job = yield* jobIn(queue, jobId, "complete");
        const runs = yield* queue.listRuns({ jobId });
        return { job, runs };
      })
    );
    expect(after.job.state, "after the restart").toMatchObject({
      kind: "complete",
      output: { fetched: 21, signed: "signed" },
    });
    expect(calls, "completed steps not repeated").toEqual([
      "fetch",
      "sign",
      "sign",
    ]);

    const restored = Workflow.attach(pipeline(), null);
    await restoreWorkflow(restored, after.runs.at(-1)?.checkpoint);
    expect(await restored.run(), "restored by hand").toEqual({
      fetched: 21,
      signed: "signed",
    });
    expect(calls, "restore replays settled steps").toHaveLength(3);
    const ignored = Workflow.attach(pipeline(), null);
    await restoreWorkflow(ignored, { not: "a checkpoint" });
    await restoreWorkflow(ignored, {
      steps: { "pipeline.fetch": { name: "fetch", status: "lost" } },
      tree: null,
    });
    expect(
      ignored.root.steps["pipeline.fetch"]?.status,
      "unparseable checkpoint"
    ).toBe("pending");
  });
});

class Leaf extends Step<unknown, string> {
  readonly definitionKey: string;

  constructor(definitionKey = "leaf") {
    super();
    this.definitionKey = definitionKey;
  }

  protected execute() {
    return Promise.resolve("leaf");
  }
}

const authoring = (
  definitionKey: string,
  define: (graph: DefinitionGraphBuilder<unknown, unknown>) => void
) =>
  new (class extends Workflow<unknown, unknown> {
    readonly definitionKey = definitionKey;
    protected define(graph: DefinitionGraphBuilder<unknown, unknown>): void {
      define(graph);
    }
  })();

class Recursive extends Workflow<unknown, unknown> {
  readonly definitionKey = "recursive";
  protected define(graph: DefinitionGraphBuilder<unknown, unknown>): void {
    graph.step("again", this).output(() => null);
  }
}

class Keyless extends Step<unknown, unknown> {
  protected execute() {
    return Promise.resolve(null);
  }
}

class KeylessWorkflow extends Workflow<unknown, unknown> {
  protected define(graph: DefinitionGraphBuilder<unknown, unknown>): void {
    graph.output(() => null);
  }
}

const body = (
  execute: StepSpecOf["execute"],
  extra: Partial<StepSpecOf> = {}
) =>
  Step.create<unknown, unknown>({
    execute,
    input: null,
    name: "refused",
    ...extra,
  });

type StepSpecOf = Parameters<typeof Step.create<unknown, unknown>>[0];

const claimed = () => {
  const child = Step.create<unknown, unknown>({
    execute: () => Promise.resolve(null),
    input: null,
    name: "child",
  });
  body(() => Promise.resolve(null)).step(child);
  return child;
};

describe("refusals", () => {
  it("rejects malformed definitions, misuse of steps, and bad runtime values", async () => {
    const recursive = new Recursive();
    const rows: readonly (readonly [string, () => unknown, string | object])[] =
      [
        [
          "untrimmed definition key",
          () => new Leaf(" bad ").definition,
          { code: "invalid-definition-key", definitionKey: " bad " },
        ],
        [
          "keyless step",
          () => new Keyless().definition,
          "Step definitions require a definitionKey",
        ],
        [
          "keyless workflow",
          () => new KeylessWorkflow().definition,
          "Workflow definitions require a definitionKey",
        ],
        [
          "duplicate step key",
          () =>
            authoring("dup", (g) =>
              g.step("same", new Leaf()).step("same", new Leaf())
            ).definition,
          { code: "duplicate-node-key", path: ["same"] },
        ],
        [
          "duplicate group key",
          () =>
            authoring("dup-group", (g) =>
              g.step("same", new Leaf()).parallel("same", {})
            ).definition,
          { code: "duplicate-node-key" },
        ],
        [
          "duplicate sequence child",
          () =>
            authoring("dup-seq", (g) =>
              g.sequence("s", [new Leaf(), new Leaf()])
            ).definition,
          { code: "duplicate-node-key", path: ["leaf"] },
        ],
        [
          "empty race",
          () => authoring("race", (g) => g.race("winner", {})).definition,
          { code: "invalid-composition", path: ["winner"] },
        ],
        [
          "untrimmed node key",
          () =>
            authoring("node", (g) => g.step(" bad ", new Leaf())).definition,
          { code: "invalid-node-key", definitionKey: "node" },
        ],
        [
          "missing output",
          () => authoring("none", (g) => g.step(new Leaf())).definition,
          { code: "missing-output" },
        ],
        [
          "duplicate output",
          () =>
            authoring("twice", (g) => {
              g.output(() => 1);
              g.output(() => 2);
            }).definition,
          { code: "duplicate-output" },
        ],
        [
          "recursive definition",
          () => recursive.definition,
          { code: "definition-cycle" },
        ],
        [
          "recursive definition again",
          () => recursive.definition,
          { code: "definition-cycle" },
        ],
        ["definition id", () => new Leaf().id, "do not have a runtime id"],
        [
          "definition children",
          () => new Leaf().children,
          "no runtime substrate",
        ],
        [
          "definition workflow root",
          () => authoring("w", (g) => g.output(() => 1)).root,
          "no runtime state",
        ],
        [
          "runtime step definition",
          () => body(() => Promise.resolve(1)).definition,
          "Bound runtime Steps do not expose",
        ],
        [
          "runtime workflow definition",
          () =>
            Workflow.create({
              execute: () => Promise.resolve(1),
              input: null,
              name: "w",
            }).definition,
          "Bound runtime Workflows do not expose",
        ],
        [
          "a source that is not a definition",
          () =>
            authoring("foreign", (g) =>
              g
                .step("foreign", { definition: new Leaf().definition })
                .output(() => null)
            ).run(null),
          "Definition must be a Step or Workflow definition",
        ],
        [
          "children on a definition step",
          () =>
            new Leaf().step({
              execute: () => Promise.resolve(null),
              input: null,
              name: "child",
            }),
          "Definition Steps have no runtime state",
        ],
        [
          "a bound child added to a running parent",
          async () => {
            const parent = body(() => Promise.resolve(1));
            await parent.run();
            parent.step(claimed());
          },
          "already bound or claimed by another parent",
        ],
        [
          "claimed child before its parent runs",
          () => claimed().status,
          "not bound",
        ],
        [
          "child claimed twice",
          () => body(() => Promise.resolve(1)).step(claimed()),
          "already bound or claimed",
        ],
        [
          "child claimed twice at create",
          () => body(() => Promise.resolve(1), { children: [claimed()] }),
          "already bound",
        ],
        [
          "skip a complete step",
          async () => {
            const s = body(() => Promise.resolve(1));
            await s.run();
            s.skip();
          },
          "can only skip a pending step",
        ],
        [
          "progress out of range",
          () => {
            body(() => Promise.resolve(1)).progress = 101;
          },
          "step.progress must be in [0, 100]",
        ],
        [
          "progress not a number",
          () => {
            body(() => Promise.resolve(1)).progress = Number.NaN;
          },
          RangeError,
        ],
        [
          "unserializable chunk",
          () => body(() => Promise.resolve(1)).write(10n),
          "refused.write: value is not JSON-serializable",
        ],
        [
          "unserializable output",
          () => body(() => Promise.resolve(10n)).run(),
          "refused.complete: value is not JSON-serializable",
        ],
        [
          "thrown string",
          () => body(() => Promise.reject("literal")).run(),
          "literal",
        ],
        [
          "unparseable timeout",
          () =>
            body(() => Promise.resolve(1), {
              config: { timeout: "potato" },
            }).run(),
          "Unparseable duration: potato",
        ],
        [
          "unparseable timeout unit",
          () =>
            body(() => Promise.resolve(1), {
              config: { timeout: "5seconds" },
            }).run(),
          "Unparseable duration: 5seconds",
        ],
        [
          "non-JSON suspension request",
          () =>
            body((_i, ctx) =>
              ctx.suspend({ name: "x", reason: "y", request: Number.NaN })
            ).run(),
          "finite, acyclic JSON value",
        ],
        [
          "empty race at runtime",
          () => body((_i, ctx) => ctx.race({})).run(),
          'race "race" empty',
        ],
        [
          "throwing branch predicate",
          () =>
            body((_i, ctx) =>
              ctx.branch(
                () => {
                  throw new Error("predicate bug");
                },
                claimed(),
                claimed(),
                null
              )
            ).run(),
          "predicate bug",
        ],
        [
          "bailing branch arm",
          () =>
            body((_i, ctx) =>
              ctx.branch(
                () => true,
                body(() => Promise.resolve(bail("arm"))),
                claimed(),
                null
              )
            ).run(),
          'Step "branch" bailed: "arm"',
        ],
        [
          "bailing invoke",
          () =>
            body((_i, ctx) =>
              ctx.invoke(
                body(() => Promise.resolve(bail({ code: 1 }))),
                null
              )
            ).run(),
          'Step "refused" bailed: {"code":1}',
        ],
        [
          "bailing sequence",
          () =>
            body((_i, ctx) =>
              ctx.sequence([body(() => Promise.resolve(bail("seq")))], null)
            ).run(),
          'Sequence "sequence" bailed at "refused": "seq"',
        ],
        [
          "bailing child under next",
          () =>
            body(
              async (_i, ctx) => {
                await ctx.next();
                return 1;
              },
              {
                children: [
                  {
                    execute: () => Promise.resolve(bail({ code: "nope" })),
                    input: null,
                    name: "bailer",
                  },
                ],
              }
            ).run(),
          { bail: { error: { code: "nope" } }, stepName: "bailer" },
        ],
        [
          "bailing step",
          () => body(() => Promise.resolve(bail("hard"))).run(),
          { bail: { _bail: true, error: "hard" }, stepName: "refused" },
        ],
        [
          "bailing workflow",
          () =>
            Workflow.create({
              execute: () => Promise.resolve(bail("wf")),
              input: null,
              name: "w",
            }).run(),
          'Workflow "w" bailed: "wf"',
        ],
        [
          "reserved hook name",
          () =>
            withStepHooks(
              { execute: () => Promise.resolve(1), input: null, name: "h" },
              {
                before: [
                  { execute: () => Promise.resolve(), name: "@internal" },
                ],
              }
            ),
          'cannot begin with reserved "@"',
        ],
        [
          "empty hook name",
          () =>
            withStepHooks(
              { execute: () => Promise.resolve(1), input: null, name: "h" },
              {
                after: {
                  success: [{ execute: () => Promise.resolve(), name: "" }],
                },
              }
            ),
          'Invalid Step hook name ""',
        ],
        [
          "duplicate hook name",
          () =>
            withStepHooks(
              { execute: () => Promise.resolve(1), input: null, name: "h" },
              {
                after: {
                  failure: [
                    { execute: () => Promise.resolve(), name: "a" },
                    { execute: () => Promise.resolve(), name: "a" },
                  ],
                },
              }
            ),
          'Duplicate Step hook name "a" in after.failure',
        ],
      ];
    for (const [stage, attempt, expected] of rows) {
      const outcome = await Promise.resolve()
        .then(attempt)
        .then(
          () => "accepted",
          (error: unknown) => error
        );
      if (typeof expected === "string") {
        expect(
          outcome instanceof Error ? outcome.message : String(outcome),
          stage
        ).toContain(expected);
      } else if (typeof expected === "function") {
        expect(outcome, stage).toBeInstanceOf(expected);
      } else {
        expect(outcome, stage).toMatchObject(expected);
      }
    }
  });
});

describe("streams and generators under abort", () => {
  it("stop pulling, close their sources, and leave a readable record", async () => {
    const closed: string[] = [];
    let gate: (() => void) | undefined;
    const stalled = new Promise<void>((resolve) => {
      gate = resolve;
    });
    const tailer = Step.create<null, string>({
      async *execute(_input, ctx) {
        try {
          yield "line 1";
          await stalled;
          ctx.step.abort("tail stopped");
          yield "line 2";
          return "never";
        } finally {
          closed.push("generator");
        }
      },
      input: null,
      name: "tailer",
    });
    const tailing = tailer.run().catch((error: Error) => error.message);
    gate?.();
    expect(await tailing, "generator aborted between yields").toBe(
      'Step "tailer" aborted'
    );

    const failing = await Step.create<null, string>({
      async *execute() {
        yield "partial";
        throw new Error("generator bug");
      },
      input: null,
      name: "failing",
    })
      .run()
      .catch((error: Error) => error.message);
    expect(failing, "generator throw").toBe("generator bug");

    const piper = Step.create<null, string>({
      execute: async (_input, ctx) => {
        await ctx.pipe(
          new ReadableStream<string>({
            cancel: () => {
              closed.push("readable");
            },
            pull: (controller) => {
              controller.enqueue("row");
              ctx.step.abort("enough");
            },
          })
        );
        return "piped";
      },
      input: null,
      name: "piper",
    });
    await piper.run().catch(() => undefined);
    const iterated = Step.create<null, string>({
      execute: async (_input, ctx) => {
        await ctx.pipe({
          [Symbol.asyncIterator]: () => ({
            next: () => {
              ctx.step.abort("enough");
              return Promise.resolve({ done: false, value: "item" });
            },
            return: () => {
              closed.push("iterator");
              return Promise.resolve({ done: true, value: undefined });
            },
          }),
        });
        return "iterated";
      },
      input: null,
      name: "iterated",
    });
    await iterated.run().catch(() => undefined);
    await iterated.pipe(iterate(["ignored"]));
    expect(closed, "sources closed on abort").toEqual([
      "generator",
      "readable",
      "iterator",
    ]);

    const lone = await Step.from("lone", () => Promise.resolve("alone"));
    expect(await lone.run(), "Step.from").toBe("alone");
    const asked = await lone
      .suspend({ name: "direct", reason: "asked directly" })
      .catch((error: unknown) => error);
    expect(isSuspendSignal(asked), "direct suspend").toBe(true);
    expect(lone.state.results, "state getter").toEqual({ lone: "alone" });
    await lone.dispose();
    const late = await read(lone.subscribe(), 10);
    expect(
      eventsOf(late).map((event) => event._tag),
      "subscribe after dispose"
    ).toEqual(["step.started", "step.progress", "step.complete"]);
    await (await Step.from("unused", () => Promise.resolve(null))).dispose();

    const halted = Step.create<null, null>({
      execute: () => Promise.resolve(null),
      input: null,
      name: "halted",
    });
    const live = read(halted.stream, 1);
    halted.abort();
    expect(
      [await live, await read(halted.stream, 1)],
      "streams end when the step aborts"
    ).toEqual([[], []]);
    const viewer = new AbortController();
    const view = halted.subscribe(viewer.signal);
    await view.cancel();
    viewer.abort();

    expect(
      [
        isJsonValue({ list: [1, "two", null, true], nested: { ok: 1 } }),
        isJsonValue(Object.create(null)),
        isJsonValue(undefined),
        isJsonValue(Number.POSITIVE_INFINITY),
        isJsonValue(new Date(0)),
        isJsonValue(Object.assign([1], { extra: true })),
        isJsonValue(new Array<number>(2).fill(1, 0, 1)),
        isJsonValue({ [Symbol("hidden")]: 1 }),
        isJsonValue(Object.defineProperty({}, "hidden", { value: 1 })),
        isJsonValue({
          get computed() {
            return 1;
          },
        }),
        isJsonValue(Object.setPrototypeOf([1], Object.prototype)),
        isJsonValue(
          new Proxy(
            {},
            {
              ownKeys: () => {
                throw new Error("trap");
              },
            }
          )
        ),
      ],
      "what a host may store"
    ).toEqual([
      true,
      true,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
    ]);

    expect(
      [
        parseSuspensionOccurrenceKey("not a key"),
        parseSuspensionOccurrenceKey('[["a"],"b",-1]'),
      ],
      "malformed occurrence keys"
    ).toEqual([undefined, undefined]);
  });
});

describe("cooperative yielding under a turn budget", () => {
  it("yields between steps on a hosted queue and stateless workers without re-running completed steps", async () => {
    let clockMs = 0;
    const hostedCalls: string[] = [];
    const makeFlow = () =>
      Step.create<null, JsonValue>({
        execute: async (_input, ctx) => {
          await ctx.next();
          return {
            one: ctx.resultOf<number>("one") ?? 0,
            two: ctx.resultOf<number>("two") ?? 0,
          };
        },
        input: null,
        name: "budgeted",
      })
        .step<null, number>({
          execute: async () => {
            hostedCalls.push("one");
            clockMs += 150;
            return 10;
          },
          input: null,
          name: "one",
        })
        .step<null, number>({
          execute: async () => {
            hostedCalls.push("two");
            clockMs += 50;
            return 32;
          },
          input: null,
          name: "two",
        });

    const hostedResult = await hosted(
      await Effect.runPromise(makeMemoryQueueStore),
      (queue) =>
        Effect.gen(function* () {
          yield* queue.register(
            "budgeted",
            workflowHandler(() => makeFlow(), {
              now: () => clockMs,
              turnBudgetMs: 100,
            })
          );
          const job = yield* queue.submit({ handler: { name: "budgeted" } });
          return {
            job: yield* jobIn(queue, job.id, "complete"),
            runs: yield* queue.listRuns({ jobId: job.id }),
          };
        })
    );

    expect(hostedResult.job.state, "hosted budgeted completion").toMatchObject({
      kind: "complete",
      output: { one: 10, two: 32 },
    });
    expect(hostedCalls, "hosted steps run once").toEqual(["one", "two"]);
    expect(hostedResult.runs, "single run").toHaveLength(1);
    expect(hostedResult.runs[0]?.attempt, "attempt preserved").toBe(1);

    let statelessClock = 0;
    const statelessCalls: string[] = [];
    const statelessHandler = workflowHandler(
      () =>
        Step.create<null, JsonValue>({
          execute: async (_input, ctx) => {
            await ctx.next();
            return {
              a: ctx.resultOf<number>("a") ?? 0,
              b: ctx.resultOf<number>("b") ?? 0,
            };
          },
          input: null,
          name: "stateless-yield",
        })
          .step<null, number>({
            execute: async () => {
              statelessCalls.push("a");
              statelessClock += 200;
              return 1;
            },
            input: null,
            name: "a",
          })
          .step<null, number>({
            execute: async () => {
              statelessCalls.push("b");
              statelessClock += 200;
              return 2;
            },
            input: null,
            name: "b",
          }),
      { now: () => statelessClock, turnBudgetMs: 0 }
    );

    const statelessOut = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* makeMemoryQueueStore;
        const job = yield* enqueueJob(store, {
          handler: { name: "stateless-yield" },
        });
        const turn1 = yield* claimRun(store, {
          handlerNames: ["stateless-yield"],
        });
        if (turn1 === undefined) {
          throw new Error("expected turn 1 claim");
        }
        const outcome1 = yield* statelessHandler({
          checkpoint: turn1.run.checkpoint,
          job: turn1.job,
          resolutions: new Map(),
          run: turn1.run,
          saveCheckpoint: (cp) =>
            saveRunCheckpoint(store, turn1.run.id, turn1.lease, cp).pipe(
              Effect.asVoid
            ),
          signal: new AbortController().signal,
        });
        yield* yieldRun(store, turn1.run.id, turn1.lease);

        const turn2 = yield* claimRun(store, {
          handlerNames: ["stateless-yield"],
        });
        if (turn2 === undefined) {
          throw new Error("expected turn 2 claim");
        }
        const outcome2 = yield* statelessHandler({
          checkpoint: turn2.run.checkpoint,
          job: turn2.job,
          resolutions: new Map(),
          run: turn2.run,
          saveCheckpoint: (cp) =>
            saveRunCheckpoint(store, turn2.run.id, turn2.lease, cp).pipe(
              Effect.asVoid
            ),
          signal: new AbortController().signal,
        });
        yield* settleRun(
          store,
          turn2.run.id,
          turn2.lease,
          Exit.succeed(outcome2)
        );
        return { job: yield* store.getJob(job.id), outcome1, outcome2 };
      })
    );

    expect(statelessOut.outcome1, "first stateless turn yields").toEqual({
      kind: "yield",
    });
    expect(statelessOut.outcome2, "second stateless turn completes").toEqual({
      kind: "complete",
      output: { a: 1, b: 2 },
    });
    expect(statelessCalls, "stateless steps run once").toEqual(["a", "b"]);
    expect(statelessOut.job?.state, "stateless job complete").toMatchObject({
      kind: "complete",
      output: { a: 1, b: 2 },
    });
  });

  it("drains already-admitted parallel arms before yielding and skips completed arms on resume", async () => {
    let clockMs = 0;
    const turnState: { yielded: boolean } = { yielded: false };
    let sideEffectsAfterYield = 0;
    const armRuns: string[] = [];

    const makeArm = (label: string, delayMs: number) => ({
      input: label,
      step: Step.create<unknown, unknown>({
        execute: async () => {
          armRuns.push(label);
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          if (turnState.yielded) {
            sideEffectsAfterYield += 1;
          }
          clockMs += 10;
          return `out:${label}`;
        },
        input: "",
        name: label,
      }),
    });

    const handler = workflowHandler(
      () =>
        Step.create<null, JsonValue>({
          execute: async (_input, ctx) =>
            (await ctx.parallel(
              {
                a: makeArm("a", 5),
                b: makeArm("b", 25),
                c: makeArm("c", 5),
              },
              { concurrency: 2, name: "quiescent-par" }
            )) as JsonValue,
          input: null,
          name: "par-yield",
        }),
      { now: () => clockMs, turnBudgetMs: 0 }
    );

    let checkpoint: JsonValue | undefined;
    const outcome1 = await Effect.runPromise(
      handler(
        makeRunContext({
          saveCheckpoint: (cp) =>
            Effect.sync(() => {
              checkpoint = cp;
            }),
        })
      )
    );
    turnState.yielded = true;
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(outcome1, "first parallel turn yields").toEqual({ kind: "yield" });
    expect(sideEffectsAfterYield, "admitted arms drained before yield").toBe(0);
    expect(armRuns, "only admitted arms ran in turn 1").toEqual(["a", "b"]);

    turnState.yielded = false;
    const outcome2 = await Effect.runPromise(
      handler(
        makeRunContext({
          checkpoint,
          saveCheckpoint: (cp) =>
            Effect.sync(() => {
              checkpoint = cp;
            }),
        })
      )
    );

    expect(outcome2, "resumed parallel completes").toEqual({
      kind: "complete",
      output: { a: "out:a", b: "out:b", c: "out:c" },
    });
    expect(armRuns, "completed arms not re-run").toEqual(["a", "b", "c"]);
  });
});

describe("checkpointing, clocks, and bounded concurrency", () => {
  it("serializes sync checkpoints, avoids duplicate yield saves, strips transient data, and enforces guardrails", async () => {
    let activeSaves = 0;
    let maxActiveSaves = 0;
    let syncSaveCount = 0;

    const syncHandler = workflowHandler(
      () =>
        Step.create<null, JsonValue>({
          execute: async (_input, ctx) =>
            (await ctx.parallel({
              a: {
                input: 1,
                step: Step.create<unknown, unknown>({
                  execute: async (n) => (n as number) + 1,
                  input: 0,
                  name: "a",
                }),
              },
              b: {
                input: 2,
                step: Step.create<unknown, unknown>({
                  execute: async (n) => (n as number) + 2,
                  input: 0,
                  name: "b",
                }),
              },
            })) as JsonValue,
          input: null,
          name: "par-sync",
        }),
      { checkpointMode: "sync" }
    );

    const syncOutcome = await Effect.runPromise(
      syncHandler(
        makeRunContext({
          saveCheckpoint: () =>
            Effect.promise(async () => {
              activeSaves += 1;
              maxActiveSaves = Math.max(maxActiveSaves, activeSaves);
              syncSaveCount += 1;
              await new Promise((resolve) => setTimeout(resolve, 10));
              activeSaves -= 1;
            }),
        })
      )
    );
    expect(syncOutcome, "sync parallel output").toEqual({
      kind: "complete",
      output: { a: 2, b: 4 },
    });
    expect(maxActiveSaves, "sync saves never overlap").toBe(1);
    expect(syncSaveCount, "each step checkpointed").toBeGreaterThanOrEqual(2);

    let yieldClock = 0;
    let yieldSaves = 0;
    const dedupHandler = workflowHandler(
      () =>
        Step.create<null, string>({
          execute: async (_input, ctx) => {
            await ctx.next();
            return "done";
          },
          input: null,
          name: "no-dup-save",
        })
          .step<null, string>({
            execute: async () => {
              yieldClock += 100;
              return "one";
            },
            input: null,
            name: "one",
          })
          .step<null, string>({
            execute: async () => "two",
            input: null,
            name: "two",
          }),
      { checkpointMode: "sync", now: () => yieldClock, turnBudgetMs: 0 }
    );
    const dedupOutcome = await Effect.runPromise(
      dedupHandler(
        makeRunContext({
          saveCheckpoint: () =>
            Effect.sync(() => {
              yieldSaves += 1;
            }),
        })
      )
    );
    expect(dedupOutcome, "yielded without duplicate save").toEqual({
      kind: "yield",
    });
    expect(yieldSaves, "single checkpoint save on yield").toBe(1);

    const transientSaved: JsonValue[] = [];
    const secretRoot = Step.create<{ readonly secret: string }, string>({
      execute: async (input) => `used:${input.secret}`,
      input: { secret: "top-secret-token" },
      name: "secret-step",
    });
    const transientHandler = workflowHandler(() =>
      Workflow.attach(
        secretRoot,
        { secret: "top-secret-token" },
        { results: "transient" }
      )
    );
    const transientOutcome = await Effect.runPromise(
      transientHandler(
        makeRunContext({
          saveCheckpoint: (value) =>
            Effect.sync(() => {
              transientSaved.push(value);
            }),
        })
      )
    );
    expect(transientOutcome, "transient output stripped").toEqual({
      kind: "complete",
      output: null,
    });
    const serialized = JSON.stringify(transientSaved);
    expect(serialized, "input stripped from checkpoint").not.toContain(
      "top-secret-token"
    );
    expect(serialized, "output stripped from checkpoint").not.toContain(
      "used:"
    );
    expect(
      WorkflowCheckpointSchema.parse(transientSaved.at(-1)).tree?.input,
      "tree.input omitted"
    ).toBeUndefined();

    let oversizeSaves = 0;
    const oversizeOutcome = await Effect.runPromise(
      workflowHandler(
        () =>
          Step.create<null, string>({
            execute: async () => "x".repeat(2048),
            input: null,
            name: "huge",
          }),
        { maxCheckpointBytes: 256 }
      )(
        makeRunContext({
          saveCheckpoint: () =>
            Effect.sync(() => {
              oversizeSaves += 1;
            }),
        })
      )
    );
    expect(oversizeSaves, "oversize checkpoint not saved").toBe(0);
    expect(oversizeOutcome, "oversize checkpoint bails").toMatchObject({
      error: {
        message: expect.stringContaining("maxCheckpointBytes"),
        name: "checkpoint-too-large",
      },
      kind: "bailed",
    });

    let transientBudgetRan = false;
    const badConfigOutcome = await Effect.runPromise(
      workflowHandler(
        () =>
          Workflow.attach(
            Step.create<null, string>({
              execute: async () => {
                transientBudgetRan = true;
                return "never";
              },
              input: null,
              name: "transient-budget",
            }),
            null,
            { results: "transient" }
          ),
        { turnBudgetMs: 50 }
      )(makeRunContext())
    );
    expect(transientBudgetRan, "rejected config never runs step").toBe(false);
    expect(badConfigOutcome, "transient + turnBudgetMs bails").toMatchObject({
      error: {
        message: expect.stringContaining("transient"),
        name: "invalid-config",
      },
      kind: "bailed",
    });
  });

  it("applies injectable now clocks, logs synchronously, and caps parallel concurrency", async () => {
    let tickMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    const now = () => {
      const current = tickMs;
      tickMs += 1000;
      return current;
    };
    let logsSeenImmediately = 0;
    const clocked = Workflow.create<void, "ok">({
      execute: (_input, context) => {
        context.log("info", "deterministic", { phase: "begin" });
        logsSeenImmediately = clocked.state.telemetry.logs.length;
        return Promise.resolve("ok" as const);
      },
      input: undefined,
      name: "clocked",
      now,
    });
    await clocked.run();
    expect(logsSeenImmediately, "ctx.log visible synchronously").toBe(1);
    expect(
      clocked.state.createdAt.startsWith("2026-01-01T00:00:"),
      "createdAt uses injected now"
    ).toBe(true);
    expect(
      clocked.state.completedAt?.startsWith("2026-01-01T00:00:"),
      "completedAt uses injected now"
    ).toBe(true);
    expect(
      clocked.state.telemetry.logs[0]?.at.startsWith("2026-01-01T00:00:"),
      "telemetry log uses injected now"
    ).toBe(true);
    expect(
      clocked.root.state.steps.clocked?.startedAt?.startsWith(
        "2026-01-01T00:00:"
      ),
      "step startedAt uses injected now"
    ).toBe(true);
    await clocked.dispose();

    const fixedNow = Date.UTC(2030, 4, 15, 12, 30, 0);
    const attached = Workflow.attach(
      Step.create<null, string>({
        execute: async () => "ok",
        input: null,
        name: "attached-clocked",
      }),
      null,
      { now: () => fixedNow }
    );
    expect(attached.state.createdAt, "Workflow.attach createdAt").toBe(
      "2030-05-15T12:30:00.000Z"
    );
    await attached.dispose();

    let active = 0;
    let peak = 0;
    const makeArm = (id: number) => ({
      input: id,
      step: Step.create<unknown, unknown>({
        execute: async (value) => {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((resolve) => setTimeout(resolve, 15));
          active -= 1;
          return (value as number) * 10;
        },
        input: 0,
        name: `arm-${id}`,
      }),
    });
    const bounded = Step.create<void, Record<string, unknown>>({
      execute: async (_input, ctx) =>
        ctx.parallel(
          {
            a: makeArm(1),
            b: makeArm(2),
            c: makeArm(3),
            d: makeArm(4),
            e: makeArm(5),
          },
          { concurrency: 2, name: "bounded-par" }
        ),
      input: undefined,
      name: "par-root",
    });
    expect(await bounded.run(), "bounded parallel result").toEqual({
      a: 10,
      b: 20,
      c: 30,
      d: 40,
      e: 50,
    });
    expect(peak, "concurrency capped at 2").toBeLessThanOrEqual(2);
    await bounded.dispose();
  });

  it("keeps stalled checkpoint saves interruptible and prevents stale checkpoint regressions", async () => {
    const saveStarted = Effect.runSync(Deferred.make<void>());
    const releaseSave = Effect.runSync(Deferred.make<void>());

    const handler = workflowHandler(
      () =>
        Workflow.create<null, string>({
          execute: async (_input, ctx) => {
            await ctx.invoke(
              Step.create<null, string>({
                execute: async () => "step-1",
                input: null,
                name: "s1",
              }),
              null
            );
            return "done";
          },
          input: null,
          name: "stalled-save",
        }),
      { checkpointMode: "sync" }
    );

    const context = makeRunContext({
      saveCheckpoint: () =>
        Deferred.succeed(saveStarted, undefined).pipe(
          Effect.zipRight(Deferred.await(releaseSave))
        ),
    });

    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.fork(handler(context));
        yield* Deferred.await(saveStarted);
        return yield* Fiber.interrupt(fiber);
      })
    );
    expect(
      Exit.isInterrupted(exit),
      "stalled saveCheckpoint is interruptible"
    ).toBe(true);

    // Verify concurrent parallel arms cannot regress an already-saved newer checkpoint.
    let saveCalls = 0;
    const savedStepKeys: string[][] = [];
    const parallelHandler = workflowHandler(
      () =>
        Workflow.create<null, Record<string, unknown>>({
          execute: async (_input, ctx) =>
            ctx.parallel(
              {
                a: {
                  input: null,
                  step: Step.create<unknown, unknown>({
                    execute: async () => "A",
                    input: null,
                    name: "a",
                  }),
                },
                b: {
                  input: null,
                  step: Step.create<unknown, unknown>({
                    execute: async () => "B",
                    input: null,
                    name: "b",
                  }),
                },
              },
              "par"
            ),
          input: null,
          name: "parallel-save",
        }),
      { checkpointMode: "sync" }
    );
    const parCtx = makeRunContext({
      saveCheckpoint: (checkpoint) =>
        Effect.sync(() => {
          saveCalls += 1;
          const { steps } = checkpoint as {
            readonly steps?: Record<string, { status: string }>;
          };
          savedStepKeys.push(
            Object.entries(steps ?? {})
              .filter(([, s]) => s.status === "complete")
              .map(([k]) => k)
              .sort()
          );
        }),
    });
    const parOutcome = await Effect.runPromise(parallelHandler(parCtx));
    expect(parOutcome.kind, "parallel completes").toBe("complete");
    expect(saveCalls).toBeGreaterThan(0);
    for (let i = 1; i < savedStepKeys.length; i += 1) {
      const prev = savedStepKeys[i - 1] ?? [];
      const curr = savedStepKeys[i] ?? [];
      for (const key of prev) {
        expect(curr, "checkpoints never regress settled steps").toContain(key);
      }
    }
  });

  it("enforces serialization, failure recording, cancellation precedence, root-only options, and closing chunk streams", async () => {
    // 1. Non-JSON function write rejects with NonSerializableValueError and records step failed.
    const badWriteStep = Step.create<null, string>({
      execute: async (_input, ctx) => {
        ctx.write(() => 1);
        return "unreachable";
      },
      input: null,
      name: "bad-write",
    });
    await expect(badWriteStep.run()).rejects.toThrow("not JSON-serializable");
    expect(
      badWriteStep.state.steps["bad-write"]?.status,
      "step failure recorded for NonSerializableValueError"
    ).toBe("failed");
    await badWriteStep.dispose();

    // 2. Child steps reject root-only now and channelHistoryCapacity options.
    const parent = Step.create<null, null>({
      execute: async () => null,
      input: null,
      name: "parent",
      now: () => 100,
    });
    expect(() =>
      parent.fork({
        execute: async () => null,
        input: null,
        name: "child-now",
        now: () => 200,
      })
    ).toThrow("root-scoped");
    expect(() =>
      parent.fork({
        channelHistoryCapacity: 5,
        execute: async () => null,
        input: null,
        name: "child-cap",
      })
    ).toThrow("root-scoped");
    await parent.dispose();

    // 3. Explicit step/workflow channelHistoryCapacity survives when workflowHandler omits it.
    let stepCapacitySeen: number | undefined;
    const stepCapHandler = workflowHandler(
      () =>
        Step.create<null, string>({
          channelHistoryCapacity: 3,
          execute: async () => "ok",
          input: null,
          name: "explicit-step-cap",
        }),
      {
        onStart: (_runId, wf) => {
          stepCapacitySeen = wf.root.channels.historyCapacity;
        },
      }
    );
    await Effect.runPromise(stepCapHandler(makeRunContext()));
    expect(stepCapacitySeen, "factory step explicit capacity preserved").toBe(
      3
    );

    let wfCapacitySeen: number | undefined;
    const wfCapHandler = workflowHandler(
      () =>
        Workflow.create<null, string>({
          channelHistoryCapacity: 4,
          execute: async () => "ok",
          input: null,
          name: "explicit-wf-cap",
        }),
      {
        onStart: (_runId, wf) => {
          wfCapacitySeen = wf.root.channels.historyCapacity;
        },
      }
    );
    await Effect.runPromise(wfCapHandler(makeRunContext()));
    expect(wfCapacitySeen, "workflow root explicit capacity preserved").toBe(4);

    // 4. Aborting context.signal during checkpoints.finish() fails rather than returning yield.
    let clock = 0;
    const abortController = new AbortController();
    const yieldAbortHandler = workflowHandler(
      () =>
        Workflow.create<null, string>({
          execute: async (_input, ctx) => {
            await ctx.invoke(
              Step.create<null, string>({
                execute: async () => {
                  clock += 50;
                  return "a";
                },
                input: null,
                name: "a",
              }),
              null
            );
            await ctx.invoke(
              Step.create<null, string>({
                execute: async () => "b",
                input: null,
                name: "b",
              }),
              null
            );
            return "done";
          },
          input: null,
          name: "yield-then-abort",
        }),
      {
        checkpointMode: "streaming",
        now: () => clock,
        turnBudgetMs: 10,
      }
    );
    const yieldAbortCtx = makeRunContext({
      saveCheckpoint: () =>
        Effect.sync(() => {
          abortController.abort("cancelled-during-finish");
        }),
      signal: abortController.signal,
    });
    const yieldAbortExit = await Effect.runPromiseExit(
      yieldAbortHandler(yieldAbortCtx)
    );
    expect(
      Exit.isFailure(yieldAbortExit),
      "aborted during finish fails instead of yielding"
    ).toBe(true);

    // 5. chunksFor() opened while parent scope is closing closes cleanly instead of hanging.
    const closingStep = Step.create<null, null>({
      execute: async () => null,
      input: null,
      name: "closing-chunks",
    });
    const { channels } = closingStep;
    const closedStreamPromise = closingStep.dispose().then(async () => {
      const stream = channels.chunksFor(closingStep.id);
      const reader = stream.getReader();
      return reader.read();
    });
    expect(
      (await closedStreamPromise).done,
      "chunksFor closes on disposal"
    ).toBe(true);

    // 6. Cancelled workflow remains cancelled even if a turn yields after cancel.
    const cancelYieldWf = Workflow.create<null, string>({
      execute: async (_input, ctx) => {
        await ctx.invoke(
          Step.create<null, string>({
            execute: async () => "step-a",
            input: null,
            name: "a",
          }),
          null
        );
        await new Promise((resolve) => setTimeout(resolve, 10));
        await ctx.invoke(
          Step.create<null, string>({
            execute: async () => "step-b",
            input: null,
            name: "b",
          }),
          null
        );
        return "done";
      },
      input: null,
      name: "cancel-vs-yield",
    });
    cancelYieldWf.root.executable.setTurnHooks({
      afterStep: () => Effect.void,
      beforeStep: (path) =>
        path.includes("b")
          ? Effect.fail(new TurnYieldSignal(path))
          : Effect.void,
      shouldYield: () => false,
    });
    const running = cancelYieldWf.run().catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 2));
    await cancelYieldWf.cancel("operator-cancelled");
    await running;
    expect(
      cancelYieldWf.status,
      "cancelled workflow stays cancelled after late TurnYieldSignal"
    ).toBe("cancelled");
    expect(cancelYieldWf.state.status).toBe("cancelled");
    await cancelYieldWf.dispose();
  });
});
