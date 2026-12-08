import type { JsonValue } from "@foundry/lib/json";
import type { DefinitionGraphBuilder } from "@foundry/workflows/definitions";
import { Step, type StepContext } from "@foundry/workflows/step";
import { withStepHooks } from "@foundry/workflows/step-hooks";
import { bail } from "@foundry/workflows/types";
import { Workflow } from "@foundry/workflows/workflow";
import { describe, expect, it } from "vitest";
import { failure } from "./helpers/steps";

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
