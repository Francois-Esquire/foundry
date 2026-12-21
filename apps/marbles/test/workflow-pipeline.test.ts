import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  StepDefinition,
  WorkflowDefinition,
  WorkflowPipeline,
} from "@foundry.sh/marbles";
import { bail, durable, step, workflow } from "@foundry.sh/marbles";
import { Catalog, type Engine } from "@foundry.sh/marbles/lib";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
} from "vitest";
import { z } from "zod";
import { startEngine } from "./helpers/engine";

const REQUIRED_DIR = /dir/;
const REQUIRED_LABEL = /label/;
const NEXT_NOT_A_STEP = "workflow.next(): give it a step or a workflow";
const BRANCH_NOT_A_STEP =
  'workflow.parallel(): branch "diff" is not a step or a workflow';
const BRANCHES_SHARE_A_NAME =
  'workflow.parallel(): two branches are named "Same"; use the record form to choose keys';
const BRANCH_HAS_NO_NAME =
  "workflow.parallel(): a workflow without a name has no key; use the record form to choose keys";
const BRANCHES_AS_ARRAY =
  "workflow.parallel(): branches are not passed as an array";
const STEP_NEEDS_NAME = "step(): give it a name";
const WORKFLOW_NEEDS_NAME = "workflow(): give it a name, as in";
const EXPECTED_NUMBER = /Expected number|expected number/i;
const EXPECTED_STRING = /Expected string/i;
const EXPECTED_STRING_OR_NULL = /Expected string or null/i;
const UNRECOGNIZED_KEY = /Unrecognized key/i;

let root: string;
const engines: Engine[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "marbles-pipeline-")));
});

afterEach(async () => {
  await Promise.all(engines.splice(0).map((engine) => engine.dispose()));
  await rm(root, { force: true, recursive: true });
});

describe("workflow pipeline composition", () => {
  it("composes keyed parallel stages, inline step branches, chained .next with mapping steps, .with() bindings, and nested pipelines", async () => {
    const events: string[] = [];

    const lint = step("lint").do(async () => {
      events.push("lint");
      await Promise.resolve();
      return { exitCode: 0, label: "lint-ok" };
    });
    const review = step("review").do(() => {
      events.push("review");
      return "looks good";
    });
    const tests = step("tests").do(() => {
      events.push("tests");
      return { exitCode: 0, passed: 12 };
    });

    const verdict = step("verdict")
      .input(
        z.object({
          lint: z.object({ exitCode: z.number(), label: z.string() }),
          review: z.string(),
          tests: z.object({ exitCode: z.number(), passed: z.number() }),
        })
      )
      .do(({ lint: lintOut, review: reviewOut, tests: testsOut }) => ({
        ok: lintOut.exitCode === 0 && testsOut.exitCode === 0,
        passed: testsOut.passed,
        summary: `${lintOut.label}: ${reviewOut}`,
      }));

    const keyedFlow = workflow("keyed-flow")
      .parallel({ lint, review, tests })
      .next(verdict);
    expectTypeOf(keyedFlow).toMatchTypeOf<
      WorkflowPipeline<
        Record<string, never>,
        { ok: boolean; passed: number; summary: string },
        Record<string, never>
      >
    >();

    const produceStatus = step("produce-status")
      .input(z.object({ status: z.string() }))
      .do(({ status }) => ({ status: `step:${status}` }));

    const consumeBoth = step("consume-both")
      .input(z.object({ fromInput: z.string(), fromPrev: z.string() }))
      .do(({ fromInput, fromPrev }) => `${fromPrev}|${fromInput}`);

    const mappedFlow = workflow("mapped-flow")
      .next(produceStatus)
      .next(
        step("map-status", (results) => {
          expectTypeOf(results).toEqualTypeOf<{ status: string }>();
          return {
            fromInput: String(workflow.input?.status),
            fromPrev: results.status,
          };
        })
      )
      .next(consumeBoth);

    const buildPkg = step("build-pkg")
      .input(z.object({ name: z.string(), target: z.string() }))
      .do(({ name, target }) => `${name}@${target}`);

    const runOnCommit = step("run-on-commit")
      .input(z.object({ commit: z.string() }))
      .do(({ commit }) => `tested:${commit}`);

    const boundFlow = workflow("bound-flow")
      .input(z.object({ headSha: z.string(), target: z.string() }))
      .parallel({
        core: buildPkg.with({ name: "core" }),
        lib: buildPkg.with({ name: "lib" }),
        tested: runOnCommit.with((input: { headSha: string }) => ({
          commit: input.headSha,
        })),
      });

    expectTypeOf(boundFlow).toMatchTypeOf<
      WorkflowDefinition<
        { headSha: string; target: string },
        { core: string; lib: string; tested: string },
        { headSha: string; target: string }
      >
    >();

    const first = step("first")
      .input(z.object({ seed: z.number() }))
      .output(z.object({ base: z.number() }))
      .do(({ seed }) => ({ base: seed * 2 }));
    const addOne = step("add-one")
      .input(z.object({ base: z.number() }))
      .do(({ base }) => base + 1);
    const addTen = step("add-ten")
      .input(z.object({ base: z.number() }))
      .do(({ base }) => base + 10);
    const sumPair = step("sum-pair")
      .input(z.object({ total: z.number() }))
      .do(({ total }) => total);

    const stagedFlow = workflow("staged-flow")
      .next(first)
      .parallel({ one: addOne, ten: addTen })
      .next(step("add-pair", ({ one, ten }) => ({ total: one + ten })))
      .next(sumPair);

    const outerFlow = workflow("outer-flow")
      .next(step("pick-seed", () => 5))
      .next(step("wrap-seed", (seed) => ({ seed })))
      .next(stagedFlow);

    const inlineBranchFlow = workflow("inline-branch-flow")
      .parallel({
        count: step("count", async () => {
          await Promise.resolve();
          return 12;
        }),
        label: step("label", () => "plain"),
        review,
      })
      .next(
        step("tidy", ({ count, label, review: reviewed }) => ({
          count: count + 1,
          label: label.toUpperCase(),
          reviewed,
        }))
      );
    expectTypeOf(inlineBranchFlow).toMatchTypeOf<
      WorkflowDefinition<
        Record<string, never>,
        { count: number; label: string; reviewed: string },
        Record<string, never>
      >
    >();

    const engine = await startEngine({
      collect: [
        keyedFlow,
        mappedFlow,
        boundFlow,
        stagedFlow,
        outerFlow,
        inlineBranchFlow,
      ],
      print: () => undefined,
      root,
    });
    engines.push(engine);

    await expect(
      engine.run("keyed-flow", {}),
      "object parallel + next"
    ).resolves.toEqual({
      ok: true,
      passed: 12,
      summary: "lint-ok: looks good",
    });

    await expect(
      engine.run("mapped-flow", { status: "original" }),
      "mapping step reads the previous result and workflow.input"
    ).resolves.toBe("step:original|original");

    await expect(
      engine.run("bound-flow", { headSha: "abc123", target: "es2022" }),
      "static and derived .with() bindings"
    ).resolves.toEqual({
      core: "core@es2022",
      lib: "lib@es2022",
      tested: "tested:abc123",
    });

    await expect(
      engine.run("staged-flow", { seed: 4 }),
      "multi-stage next -> parallel -> next"
    ).resolves.toBe(27);

    await expect(
      engine.run("outer-flow", {}),
      "nested workflow pipeline"
    ).resolves.toBe(31);

    await expect(
      engine.run("inline-branch-flow", {}),
      "inline step branches beside a step passed by reference"
    ).resolves.toEqual({ count: 13, label: "PLAIN", reviewed: "looks good" });

    expect(events, "parallel branches executed").toContain("lint");
    expect(events, "parallel branches executed").toContain("review");
    expect(events, "parallel branches executed").toContain("tests");
  });

  it("infers unbound inputs bottom-up for types, runtime validation, catalog schemas, and static DAG collection", async () => {
    const checkLint = step("check-lint")
      .input(z.object({ dir: z.string() }))
      .do(({ dir }) => ({ ok: dir.length > 0 }));

    const checkTests = step("check-tests")
      .input(z.object({ dir: z.string(), retries: z.number().optional() }))
      .do(({ dir, retries }) => ({ count: retries ?? 0, dir }));

    const summarize = step("summarize")
      .input(
        z.object({
          dir: z.string(),
          lint: z.object({ ok: z.boolean() }),
          tag: z.string(),
          tests: z.object({ count: z.number(), dir: z.string() }),
        })
      )
      .do(
        ({ dir, lint, tag, tests }) =>
          `${tag}:${dir}:${String(lint.ok)}:${String(tests.count)}`
      );

    const inferred = workflow("inferred")
      .parallel({ lint: checkLint, tests: checkTests })
      .next(summarize);

    expectTypeOf(inferred).toMatchTypeOf<
      WorkflowPipeline<
        { dir: string; retries?: number | undefined; tag: string },
        string,
        { dir: string; retries?: number | undefined; tag: string }
      >
    >();

    const catalog = Catalog.collect([inferred]);
    expect(catalog.hasCollected(checkLint), "static DAG collects lint").toBe(
      true
    );
    expect(catalog.hasCollected(checkTests), "static DAG collects tests").toBe(
      true
    );
    expect(
      catalog.hasCollected(summarize),
      "static DAG collects summarize"
    ).toBe(true);

    const engine = await startEngine({
      collect: [inferred],
      print: () => undefined,
      root,
    });
    engines.push(engine);

    const entry = engine.definitions().find((item) => item.name === "inferred");
    expect(entry?.inputSchema, "synthesized JSON schema").toMatchObject({
      properties: {
        dir: { type: "string" },
        retries: { type: "number" },
        tag: { type: "string" },
      },
      required: expect.arrayContaining(["dir", "tag"]),
      type: "object",
    });
    expect(
      entry?.input.fields.map((field) => field.name).sort(),
      "form fields generated from synthesized schema"
    ).toEqual(["dir", "retries", "tag"]);

    await expect(
      engine.run("inferred", { dir: "packages/core", retries: 2, tag: "v1" }),
      "valid inferred input succeeds"
    ).resolves.toBe("v1:packages/core:true:2");

    await expect(
      engine.run("inferred", { tag: "v1" }),
      "missing required inferred key fails validation"
    ).rejects.toThrow(REQUIRED_DIR);

    await expect(
      engine.run("inferred", {
        dir: "packages/core",
        retries: "bad",
        tag: "v1",
      }),
      "wrong type for inferred optional key fails validation"
    ).rejects.toThrow(EXPECTED_NUMBER);
  });

  it("writes a workflow as a chain of inline steps, as one body, and beside schema steps, and refuses what is not a step", async () => {
    const shout = step("Shout")
      .input(z.object({ text: z.string() }))
      .do(({ text }) => text.toUpperCase());

    const chain = workflow("chain")
      .input(z.object({ pr: z.number().int() }))
      .next(step("Read", ({ pr }) => ({ stdout: `diff of ${pr}` })))
      .next(step("Count", (diff) => diff.stdout.length))
      .next(step("Label", (count) => `${count} characters`));
    expectTypeOf(chain).toMatchTypeOf<
      WorkflowPipeline<{ pr: number }, string, { pr: number }>
    >();

    const fan = workflow("fan")
      .input(z.object({ seed: z.number() }))
      .parallel({
        double: step("Double", ({ seed }) => seed * 2),
        text: step("Text", ({ seed }) => `seed ${seed}`),
      })
      .next(
        step("Join", ({ double, text }) => ({ text: `${text} x2 ${double}` }))
      )
      .parallel({
        loud: shout,
        size: step("Size", (joined) => joined.text.length),
      })
      .next(
        step("Verdict", ({ loud, size }) =>
          size > 100 ? bail("too long") : { loud, size }
        )
      );
    expectTypeOf(fan).toMatchTypeOf<
      WorkflowPipeline<
        { seed: number },
        { loud: string; size: number },
        { seed: number }
      >
    >();

    const body = workflow("body")
      .input(z.object({ repos: z.array(z.string()) }))
      .do(async ({ repos }) => {
        const first = await step("Pick", () => repos[0] ?? "none");
        const audits: string[] = [];
        for (const repo of repos) {
          audits.push(await step(`Audit ${repo}`, () => `audited ${repo}`));
        }
        const again = step("Repeat", () => first.length);
        return { audits, first, twice: [await again, await again] };
      });

    const tag = step("Tag")
      .input(z.object({ label: z.string(), text: z.string() }))
      .do(({ label, text }) => `${label}:${text}`);
    const mixed = workflow("mixed")
      .next(step("Draft", () => ({ text: "draft" })))
      .parallel({
        size: step("Measure", (draft) => draft.text.length),
        tagged: tag,
      });
    expectTypeOf(mixed).toMatchTypeOf<
      WorkflowPipeline<
        { label: string },
        { size: number; tagged: string },
        { label: string }
      >
    >();

    const pickSize = step("Pick size")
      .input(z.object({ Size: z.number() }))
      .do(({ Size }) => Size * 2);
    const named = workflow("named")
      .input(z.object({ seed: z.number() }))
      .parallel(
        step("Lint", ({ seed }) => seed + 1),
        step("Run tests", ({ seed }) => `ran ${seed}`)
      )
      .next(
        step("Sum up", (checks) => {
          expectTypeOf(checks).toEqualTypeOf<{
            Lint: number;
            "Run tests": string;
          }>();
          return { text: `${checks["Run tests"]} after ${checks.Lint}` };
        })
      )
      .parallel(
        step("Size", (summary) => summary.text.length),
        step("Echo", (summary) => summary.text)
      )
      .next(pickSize);
    expectTypeOf(named).toMatchTypeOf<
      WorkflowPipeline<{ seed: number }, number, { seed: number }>
    >();
    const namedMixed = workflow("named-mixed")
      .next(step("Draft", () => ({ text: "draft" })))
      .parallel(
        shout,
        chain.with({ pr: 3 }),
        step("Measure", (draft) => draft.text.length)
      );
    expectTypeOf(namedMixed).toMatchTypeOf<
      WorkflowPipeline<
        Record<string, never>,
        Record<string, number | string>,
        Record<string, never>
      >
    >();

    const countLines = step(
      "Count lines",
      (diff: { stdout: string }) => diff.stdout.split("\n").length
    );
    const byReference = workflow("by-reference")
      .next(step("Read lines", () => ({ stdout: "a\nb\nc" })))
      .next(countLines)
      .next(step("Describe lines", (lines) => `${lines} lines`));
    expectTypeOf(byReference).toMatchTypeOf<
      WorkflowPipeline<Record<string, never>, string, Record<string, never>>
    >();

    workflow("wrong-key")
      .next(step("A", () => ({ a: 1 })))
      // @ts-expect-error the previous result has no `missing` key
      .next(step("B", (prev) => prev.missing));
    workflow("wrong-type")
      .next(step("A", () => 1))
      // @ts-expect-error a number has no `length`
      .next(step("B", (prev) => prev.length));
    const takeNumber = step("Take number", (n: number) => n + 1);
    expectTypeOf(
      workflow("literal-result")
        .next(step("Literal", () => 42 as const))
        .next(takeNumber)
    ).toEqualTypeOf<
      WorkflowPipeline<Record<string, never>, number, Record<string, never>>
    >();
    workflow("wrong-result")
      .next(step("Number", () => 3))
      // @ts-expect-error a number is not the string the next step takes
      .next(step("Upper", (text: string) => text.toUpperCase()));
    const takePair = step(
      "Take pair",
      (pair: { a: number; b: string }) => pair
    );
    workflow("short-result")
      .next(step("Half", () => ({ a: 1 })))
      // @ts-expect-error the previous result has no `b`, and no schema asks the workflow for it
      .next(takePair);
    const takeText = step("Take text", (text: string) => text.toUpperCase());
    expectTypeOf(
      workflow("literal-fan")
        .next(step("Literal", () => 42 as const))
        .parallel({ more: takeNumber })
    ).toEqualTypeOf<
      WorkflowPipeline<
        Record<string, never>,
        { more: number },
        Record<string, never>
      >
    >();
    expectTypeOf(
      workflow("unknown-fan")
        .next(step("Anything", (): unknown => 3))
        .parallel({ upper: takeText })
    ).toEqualTypeOf<
      WorkflowPipeline<
        Record<string, never>,
        { upper: string },
        Record<string, never>
      >
    >();
    workflow("wrong-fan")
      .next(step("Number", () => 3))
      // @ts-expect-error a number is not the string the branch takes
      .parallel({ upper: takeText });
    workflow("short-fan")
      .next(step("Half", () => ({ a: 1 })))
      // @ts-expect-error the previous result has no `b`, and no schema asks the workflow for it
      .parallel({ pair: takePair, tagged: tag });
    expectTypeOf(
      workflow("input-fan")
        .input(z.object({ seed: z.number() }))
        .parallel({
          seeded: step("Seeded", (input: { seed: number | string }) => input),
          tagged: tag,
        })
    ).toMatchTypeOf<
      WorkflowPipeline<
        { label: string; seed: number; text: string },
        { seeded: { seed: number | string }; tagged: string },
        { label: string; seed: number; text: string }
      >
    >();
    workflow("wrong-input-fan")
      .input(z.object({ seed: z.number() }))
      // @ts-expect-error the workflow input is not the string the branch takes
      .parallel({ upper: takeText });
    const given: unknown[] = [];
    const givenInput = workflow("given-input")
      .next(
        step("First", (input: { seed: number }) => {
          given.push(input);
          return { out: input.seed };
        })
      )
      .next(
        step("Second")
          .input(z.object({ extra: z.string(), out: z.number() }))
          .do((second) => second)
      );
    expectTypeOf(givenInput).toEqualTypeOf<
      WorkflowPipeline<
        { extra: string; seed: number },
        { extra: string; out: number },
        { extra: string; seed: number }
      >
    >();
    const boundAfter = workflow("bound-after")
      .input(z.object({ seed: z.number() }))
      .next(step("Half a pair", () => ({ a: 1 })))
      .next(takePair.with({ b: "hi" }));
    const boundFirst = workflow("bound-first")
      .input(z.object({ a: z.number() }))
      .next(takePair.with({ b: "first" }));
    expectTypeOf(boundAfter).toEqualTypeOf<
      WorkflowPipeline<
        { seed: number },
        { a: number; b: string },
        { seed: number }
      >
    >();
    expectTypeOf(boundFirst).toEqualTypeOf<
      WorkflowPipeline<{ a: number }, { a: number; b: string }, { a: number }>
    >();
    const boundAfterText = workflow("bound-after-text")
      .next(step("Plain text", () => "plain"))
      // @ts-expect-error values cannot be laid over a previous result that is not an object
      .next(takePair.with({ b: "hi" }));
    workflow("bound-missing")
      .next(step("Other", () => ({ x: 1 })))
      // @ts-expect-error neither the previous result nor the values supply `a`
      .next(takePair.with({ b: "hi" }));
    workflow("bound-first-missing")
      .input(z.object({ seed: z.number() }))
      // @ts-expect-error neither the workflow input nor the values supply `a`
      .next(takePair.with({ b: "hi" }));
    expectTypeOf(
      workflow("bound-fan")
        .next(step("Half", () => ({ a: 1 })))
        .parallel({ pair: takePair.with({ b: "hi" }) })
    ).toEqualTypeOf<
      WorkflowPipeline<
        Record<string, never>,
        { pair: { a: number; b: string } },
        Record<string, never>
      >
    >();
    workflow("bound-fan-missing")
      .next(step("Other", () => ({ x: 1 })))
      // @ts-expect-error neither the previous result nor the values supply `a`
      .parallel({ pair: takePair.with({ b: "hi" }) });
    workflow("bound-named-fan-missing")
      .next(step("Other", () => ({ x: 1 })))
      // @ts-expect-error neither the previous result nor the values supply `a`
      .parallel(takePair.with({ b: "hi" }), tag);
    workflow("bound-first-fan-missing")
      .input(z.object({ seed: z.number() }))
      // @ts-expect-error neither the workflow input nor the values supply `a`
      .parallel({ pair: takePair.with({ b: "hi" }) });

    workflow("empty-result-fan")
      .next(step("Nothing", () => ({}) as Record<string, never>))
      // @ts-expect-error an empty previous result is not the string the branch takes
      .parallel({ upper: takeText });
    expectTypeOf(
      workflow("never-result-fan")
        .next(
          step("Never", (): never => {
            throw new Error("never returns");
          })
        )
        .parallel({ upper: takeText })
    ).toEqualTypeOf<
      WorkflowPipeline<
        Record<string, never>,
        { upper: string },
        Record<string, never>
      >
    >();
    workflow("wrong-first-input")
      .input(z.object({ seed: z.number() }))
      // @ts-expect-error the workflow input is not the string the first step takes
      .next(step("Seed length", (text: string) => text.length));

    const total = step<{ items: number[] }, number>(
      "Total",
      ({ items }) => items.length
    );
    const builtTotal = step<{ items: number[] }, number>("Built total").do(
      ({ items }) => items.length
    );
    expectTypeOf(builtTotal).toEqualTypeOf(total);
    expectTypeOf(total.__rawInput).toEqualTypeOf<
      readonly [{ items: number[] }] | undefined
    >();
    expectTypeOf(total.__output).toEqualTypeOf<number | undefined>();
    // @ts-expect-error a string is not the number the step says it returns
    step<{ items: number[] }, number>("Wrong return", () => "text");
    // @ts-expect-error a string is not the number the step says it returns
    step<{ items: number[] }, number>("Wrong built return").do(() => "text");
    // @ts-expect-error the input the step says it takes has no `missing` key
    step<{ items: number[] }, number>("Wrong key", ({ missing }) => missing);
    // @ts-expect-error the input the step says it takes has no `missing` key
    step<{ items: number[] }, number>("No key").do((typed) => typed.missing);
    expectTypeOf(
      step<{ items: number[] }, number>("Schema wins")
        .input(z.object({ text: z.string() }))
        .output(z.string())
        .do(({ text }) => text)
    ).toMatchTypeOf<
      StepDefinition<{ text: string }, string, { text: string }>
    >();
    expectTypeOf(
      step<{ dir: string }>("List").exec(({ dir }) => ["ls", dir]).__rawInput
    ).toEqualTypeOf<readonly [{ dir: string }] | undefined>();
    expectTypeOf(
      step<{ items: number[] }, number>("Bailing total", ({ items }) =>
        items.length === 0 ? bail("empty") : items.length
      ).__output
    ).toEqualTypeOf<number | undefined>();
    expectTypeOf(
      step<string>("Upper").do((text) => text.toUpperCase()).__rawInput
    ).toEqualTypeOf<readonly [string] | undefined>();
    expectTypeOf(
      step<string>("List text").exec((dir) => ["ls", dir]).__rawInput
    ).toEqualTypeOf<readonly [string] | undefined>();
    // @ts-expect-error a string is not the empty input the step says it takes
    step<Record<string, never>, number>("Declared empty").do(
      (text: string) => text.length
    );
    expectTypeOf(
      workflow("exec-chain")
        .next(step("Dir", () => ({ dir: "/tmp" })))
        .next(step("List dir").exec(({ dir }) => ["ls", dir])).__rawInput
    ).toEqualTypeOf<readonly [Record<string, never>] | undefined>();

    const either = step(
      "Either",
      (outcome: { ok: true; value: number } | { error: string }) =>
        "ok" in outcome ? outcome.value : outcome.error
    );
    const maybeText = step<string | null, number>("Maybe text", (text) =>
      text === null ? 0 : text.length
    );
    workflow("union-after-number")
      .next(step("Number", () => 42))
      // @ts-expect-error a number is neither member of the union the step takes
      .next(either);
    workflow("nullable-after-number")
      .next(step("Number", () => 42))
      // @ts-expect-error a number is not the string or null the step takes
      .next(maybeText);
    workflow("union-fan-after-number")
      .next(step("Number", () => 42))
      // @ts-expect-error a number is neither member of the union the branch takes
      .parallel({ either, other: step("Other", () => 1) });
    workflow("nullable-after-text")
      .next(step("Text", () => "text"))
      .next(maybeText);
    expectTypeOf(workflow("union-first").next(either).__rawInput).toEqualTypeOf<
      readonly [{ ok: true; value: number } | { error: string }] | undefined
    >();

    const optionalPair = step(
      "Optional pair",
      (p: { a: number; b?: string }) => p
    );
    const allBound = takePair.with({ a: 1, b: "bound" });
    workflow("optional-left-over")
      .next(step("Half", () => ({ a: 1 })))
      .next(optionalPair.with({ a: 2 }));
    workflow("optional-wrong-type")
      .next(step("Wrong b", () => ({ b: 1 })))
      // @ts-expect-error the previous result's `b` is a number, not the string the step takes
      .next(optionalPair.with({ a: 2 }));
    workflow("bound-after-loose-record")
      .next(step("Counts", (): Record<string, number> => ({ a: 1 })))
      // @ts-expect-error a record of any keys does not promise the `a` the step takes
      .next(takePair.with({ b: "hi" }));
    workflow("all-bound-after-object")
      .next(step("Other", () => ({ x: 1 })))
      .next(allBound);
    workflow("all-bound-after-array")
      .next(step("List", () => [1, 2]))
      // @ts-expect-error values cannot be laid over a previous result that is an array
      .next(allBound);
    workflow("length-after-array")
      .next(step("List", () => [1, 2]))
      .next(
        // @ts-expect-error an array is not an object result, though it has a `length`
        step(
          "Length and b",
          (shaped: { length: number; b: string }) => shaped
        ).with({ b: "hi" })
      );

    workflow("declared-empty-text")
      .input(z.object({}))
      // @ts-expect-error the declared empty input is not the string the first step takes
      .next(step("Upper first", (text: string) => text.toUpperCase()));
    workflow("declared-empty-key")
      .input(z.object({}))
      // @ts-expect-error the declared empty input has no `a`
      .next(step("Need a", (needed: { a: number }) => needed.a));
    workflow("declared-empty-fine")
      .input(z.object({}))
      .next(step("Needs nothing", () => 1));
    // @ts-expect-error a workflow's input is an object, not a string
    workflow("text-input").input(z.string());
    // @ts-expect-error a workflow's input is an object, not an array
    workflow("list-input").input(z.array(z.string()));

    const typedFan = workflow("typed-fan")
      .next(step("Items", () => ({ items: [1, 2] })))
      .parallel(
        step("Length").do((listed) => listed.items.length),
        step<{ items: number[] }, string, "Joined">("Joined").do(({ items }) =>
          items.join("+")
        )
      )
      .next(
        step("Report").do((sizes) => {
          expectTypeOf(sizes.Length).toEqualTypeOf<number>();
          expectTypeOf(sizes.Joined).toEqualTypeOf<string>();
          return `${sizes.Length}: ${sizes.Joined}`;
        })
      );
    expectTypeOf(typedFan).toEqualTypeOf<
      WorkflowPipeline<Record<string, never>, string, Record<string, never>>
    >();
    workflow("typed-wrong-result")
      .next(step("Number", () => 3))
      // @ts-expect-error a number is not the input the step says it takes
      .next(builtTotal);
    workflow("built-wrong-key")
      .next(step("A", () => ({ a: 1 })))
      // @ts-expect-error the previous result has no `missing` key
      .next(step("B").do((prev) => prev.missing));
    workflow("wrong-branch")
      .parallel({ a: step("A", () => 1) })
      // @ts-expect-error branch `a` is a number
      .next(step("B", ({ a }) => a.toUpperCase()));

    workflow("wrong-named-branch")
      .parallel(step("A", () => 1))
      // @ts-expect-error no branch is named `B`
      .next(step("C", (results) => results.B));
    workflow("wrong-named-fan")
      .next(step("Number", () => 3))
      // @ts-expect-error a number is not the string the first branch takes
      .parallel(takeText, takeNumber);
    workflow("short-named-fan")
      .next(step("Half", () => ({ a: 1 })))
      // @ts-expect-error the previous result has no `b`, and no schema asks the workflow for it
      .parallel(takePair, tag);

    const notAStep = () => 1;
    expect(
      // @ts-expect-error a bare function is not a step
      () => workflow("next-function").next(notAStep),
      ".next(function) on a new workflow"
    ).toThrow(NEXT_NOT_A_STEP);
    expect(
      // @ts-expect-error a bare function is not a step
      () => chain.next(notAStep),
      ".next(function) mid-chain"
    ).toThrow(NEXT_NOT_A_STEP);
    expect(
      // @ts-expect-error a bare function is not a branch
      () => workflow("branch-function").parallel({ diff: notAStep }),
      "bare function branch on a new workflow"
    ).toThrow(BRANCH_NOT_A_STEP);
    expect(
      // @ts-expect-error a bare function is not a branch
      () => chain.parallel({ diff: notAStep }),
      "bare function branch mid-chain"
    ).toThrow(BRANCH_NOT_A_STEP);
    expect(
      () =>
        workflow("same-names").parallel(
          step("Same", () => 1),
          step("Same", () => 2)
        ),
      "two argument branches with one name"
    ).toThrow(BRANCHES_SHARE_A_NAME);
    expect(
      () => chain.parallel(workflow().next(step("Inner", () => 1)), shout),
      "an argument branch that is a workflow without a name"
    ).toThrow(BRANCH_HAS_NO_NAME);
    expect(
      // @ts-expect-error a parallel stage has at least one branch
      () => workflow("no-branches").parallel(),
      "no branches at all"
    ).toThrow("workflow.parallel(): expected at least one branch");
    expect(
      // @ts-expect-error branches are arguments or a record, never an array
      () => workflow("array-branches").parallel([takeText]),
      "branches in an array"
    ).toThrow(BRANCHES_AS_ARRAY);
    expect(() => step(""), "empty step name").toThrow(STEP_NEEDS_NAME);
    expect(() => step("  "), "blank step name").toThrow(STEP_NEEDS_NAME);
    for (const blank of ["", "   ", 7 as unknown as string]) {
      expect(() => workflow(blank), "blank workflow name").toThrow(
        WORKFLOW_NEEDS_NAME
      );
      expect(
        () => workflow(blank, () => 1),
        "blank workflow name with a body"
      ).toThrow(WORKFLOW_NEEDS_NAME);
    }
    expect(
      Reflect.get(
        step("Outside", () => 1),
        "then"
      ),
      "a step outside a run is not awaitable"
    ).toBeUndefined();

    const engine = await startEngine({
      collect: [
        chain,
        fan,
        body,
        mixed,
        named,
        namedMixed,
        byReference,
        givenInput,
        boundAfter,
        boundFirst,
        boundAfterText,
        typedFan,
      ],
      print: () => undefined,
      root,
    });
    engines.push(engine);

    expect(await engine.run("chain", { pr: 12 }), "chain").toBe(
      "10 characters"
    );
    expect(await engine.run("fan", { seed: 4 }), "fan").toEqual({
      loud: "SEED 4 X2 8",
      size: 11,
    });
    expect(await engine.run("body", { repos: ["a", "b"] }), "body").toEqual({
      audits: ["audited a", "audited b"],
      first: "a",
      twice: [1, 1],
    });
    expect(
      await engine.run("mixed", { label: "v1" }),
      "inline branch takes the previous result; schema branch adds a workflow input key"
    ).toEqual({ size: 5, tagged: "v1:draft" });
    await expect(
      engine.run("mixed", {}),
      "the schema branch's workflow input key is required at launch"
    ).rejects.toThrow(REQUIRED_LABEL);
    expect(
      await engine.run("named", { seed: 4 }),
      "argument branches are keyed by their names, for an inline step and for a schema step"
    ).toBe(26);
    expect(
      await engine.run("named-mixed", {}),
      "a schema step, a bound workflow and an inline step as argument branches"
    ).toEqual({ chain: "9 characters", Measure: 5, Shout: "DRAFT" });
    expect(
      await engine.run("by-reference", {}),
      "a step without a schema passed by reference takes the previous result"
    ).toBe("3 lines");
    expect(
      await engine.run("given-input", { extra: "e", seed: 42 }),
      "a first step without a schema takes the workflow input as given"
    ).toEqual({ extra: "e", out: 42 });
    expect(given, "what the first step was given").toEqual([
      { extra: "e", seed: 42 },
    ]);
    expect(
      await engine.run("bound-after", { seed: 4 }),
      "a step without a schema bound with values takes the previous result under them"
    ).toEqual({ a: 1, b: "hi" });
    expect(
      await engine.run("bound-first", { a: 7 }),
      "a first step without a schema bound with values takes the workflow input under them"
    ).toEqual({ a: 7, b: "first" });
    await expect(
      engine.run("bound-after-text", {}),
      "values cannot be laid over a previous result that is not an object"
    ).rejects.toThrow(
      'step "Take pair": .with({ ... }) needs an object result from the previous stage'
    );
    expect(
      await engine.run("typed-fan", {}),
      "steps written with .do() or with type arguments and no schema take the previous result"
    ).toBe("2: 1+2");
    await expect(
      engine.run("given-input", { extra: 5, seed: 42 }),
      "a key a later schema names is still validated"
    ).rejects.toThrow(EXPECTED_STRING);
  });

  it("rejects conflicting input key types and incompatible stage outputs at compile time", () => {
    const needsStringX = step("str-x")
      .input(z.object({ x: z.string() }))
      .do(({ x }) => x);
    const needsNumberX = step("num-x")
      .input(z.object({ x: z.number() }))
      .do(({ x }) => x);

    // @ts-expect-error — conflicting key "x" (string vs number) in object parallel
    workflow("conflict-record").parallel({ a: needsStringX, b: needsNumberX });

    workflow("conflict-explicit")
      .input(z.object({ x: z.boolean() }))
      // @ts-expect-error — conflicting key "x" between explicit .input() and .next()
      .next(needsStringX);

    const returnsNum = step("ret-num").do(() => 42);
    const expectsStrA = step("exp-str-a")
      .input(z.object({ a: z.string() }))
      .do(({ a }) => a);

    // @ts-expect-error — previous stage outputs { a: number }, next expects { a: string }
    workflow("mismatch-output").parallel({ a: returnsNum }).next(expectsStrA);

    // @ts-expect-error — wrong static value type in step.with()
    needsStringX.with({ x: 123 });

    expect(true).toBe(true);
  });

  it("chains .next(a).next(b).next(c) in order with output threading and bottom-up input inference", async () => {
    const order: string[] = [];

    const fetchBase = step("seq-fetch")
      .input(z.object({ seed: z.number() }))
      .output(z.object({ base: z.number() }))
      .do(({ seed }) => {
        order.push("fetch");
        return { base: seed * 2 };
      });

    const scaleBase = step("seq-scale")
      .input(z.object({ base: z.number(), factor: z.number() }))
      .output(z.object({ scaled: z.number() }))
      .do(({ base, factor }) => {
        order.push("scale");
        return { scaled: base * factor };
      });

    const formatResult = step("seq-format")
      .input(z.object({ label: z.string(), scaled: z.number() }))
      .do(({ label, scaled }) => {
        order.push("format");
        return `${label}:${String(scaled)}`;
      });

    const seqFlow = workflow("seq-flow")
      .next(fetchBase)
      .next(scaleBase)
      .next(formatResult);

    expectTypeOf(seqFlow).toMatchTypeOf<
      WorkflowPipeline<
        { factor: number; label: string; seed: number },
        string,
        { factor: number; label: string; seed: number }
      >
    >();

    const prep = step("seq-prep").do(() => 3);
    const afterParallel = workflow("seq-after-parallel")
      .parallel({ seed: prep })
      .next(fetchBase)
      .next(scaleBase)
      .next(formatResult);

    expectTypeOf(afterParallel).toMatchTypeOf<
      WorkflowPipeline<
        { factor: number; label: string },
        string,
        { factor: number; label: string }
      >
    >();

    const catalog = Catalog.collect([seqFlow, afterParallel]);
    expect(catalog.hasCollected(fetchBase), "static DAG collects step 1").toBe(
      true
    );
    expect(catalog.hasCollected(scaleBase), "static DAG collects step 2").toBe(
      true
    );
    expect(
      catalog.hasCollected(formatResult),
      "static DAG collects step 3"
    ).toBe(true);

    const engine = await startEngine({
      collect: [seqFlow, afterParallel],
      print: () => undefined,
      root,
    });
    engines.push(engine);

    await expect(
      engine.run("seq-flow", { factor: 5, label: "total", seed: 4 }),
      "runs steps in series and returns last output"
    ).resolves.toBe("total:40");
    expect(order, "executed strictly in series order").toEqual([
      "fetch",
      "scale",
      "format",
    ]);

    order.length = 0;
    await expect(
      engine.run("seq-after-parallel", { factor: 10, label: "chained" }),
      "threads parallel output into the chained .next calls"
    ).resolves.toBe("chained:60");
    expect(order, "executed chained sequence in series order").toEqual([
      "fetch",
      "scale",
      "format",
    ]);
  });

  it("handles transform schemas, unschematized outputs, strict objects, .with() precedence/composition, and outer workflow context in post-stage parallel", async () => {
    const parseCount = step("parse-count")
      .input(z.object({ n: z.string().transform(Number) }))
      .do(({ n }) => n * 2);

    const transformFlow = workflow("transform-flow").next(parseCount);

    const untypedProducer = step("untyped-producer").do(() => ({ a: 10 }));
    const downstreamConsumer = step("downstream-consumer")
      .input(z.object({ a: z.number(), label: z.string() }))
      .do(({ a, label }) => `${label}:${String(a)}`);

    const untypedPrevFlow = workflow("untyped-prev-flow")
      .next(untypedProducer)
      .next(downstreamConsumer);

    const strictA = step("strict-a")
      .input(z.strictObject({ a: z.string() }))
      .do(({ a }) => `A:${a}`);
    const strictB = step("strict-b")
      .input(z.strictObject({ b: z.number() }))
      .do(({ b }) => `B:${String(b)}`);

    const strictFlow = workflow("strict-flow").parallel({
      a: strictA,
      b: strictB,
    });

    const produceX = step("produce-x").do(() => 1);
    const consumeX = step("consume-x")
      .input(z.object({ x: z.number() }))
      .do(({ x }) => x);

    const overrideBindingFlow = workflow("override-binding-flow")
      .parallel({ x: produceX })
      .next(consumeX.with({ x: 99 }));

    let withMapperCalls = 0;
    const consumeXY = step("consume-xy")
      .input(z.object({ x: z.number(), y: z.number() }))
      .do(({ x, y }) => x + y);

    const singleExecWithFnFlow = workflow("single-exec-with-fn")
      .parallel({ x: produceX })
      .next(
        consumeXY.with((available: { x: number }) => {
          withMapperCalls += 1;
          return { y: available.x * 10 };
        })
      );

    const seedStep = step("ctx-seed")
      .input(z.object({ seed: z.number() }))
      .do(({ seed }) => ({ base: seed * 2 }));

    const branchLeft = step("ctx-left")
      .input(z.object({ base: z.number() }))
      .do(({ base }) => ({
        base: base + 1,
        prevSeen: workflow.results.get(seedStep),
        wfInput: workflow.input,
        wfName: workflow.name,
      }));

    const branchRight = step("ctx-right")
      .input(z.object({ base: z.number() }))
      .do(({ base }) => ({
        base: base + 10,
        wfInput: workflow.input,
        wfName: workflow.name,
      }));

    const inspectResults = step("ctx-inspect").do(() => ({
      leftResult: workflow.results.get(branchLeft),
      rightResult: workflow.results.get(branchRight),
      seedResult: workflow.results.get(seedStep),
      wfName: workflow.name,
    }));

    const postStageParallelFlow = workflow("post-stage-parallel")
      .next(seedStep)
      .parallel({ left: branchLeft, right: branchRight })
      .next(inspectResults);

    const engine = await startEngine({
      collect: [
        transformFlow,
        untypedPrevFlow,
        strictFlow,
        overrideBindingFlow,
        singleExecWithFnFlow,
        postStageParallelFlow,
      ],
      print: () => undefined,
      root,
    });
    engines.push(engine);

    await expect(
      engine.run("transform-flow", { n: "5" }),
      "transform schema runs once at the leaf step"
    ).resolves.toBe(10);

    const untypedEntry = engine
      .definitions()
      .find((item) => item.name === "untyped-prev-flow");
    expect(
      untypedEntry?.inputSchema,
      "downstream input schema preserved after step without .output()"
    ).toMatchObject({
      properties: {
        a: { type: "number" },
        label: { type: "string" },
      },
      type: "object",
    });
    await expect(
      engine.run("untyped-prev-flow", { label: "ok" }),
      "untyped previous step threads produced key while downstream unbound key works"
    ).resolves.toBe("ok:10");
    await expect(
      engine.run("untyped-prev-flow", { label: 123 }),
      "invalid downstream key rejected at launch even after untyped step"
    ).rejects.toThrow(EXPECTED_STRING);

    await expect(
      engine.run("strict-flow", { a: "hello", b: 42 }),
      "strictObject branches receive projected keys"
    ).resolves.toEqual({ a: "A:hello", b: "B:42" });

    await expect(
      engine.run("override-binding-flow", {}),
      "explicit .with() literal takes precedence over keyed parallel branch output"
    ).resolves.toBe(99);

    await expect(
      engine.run("single-exec-with-fn", {}),
      ".with(fn) runs with resolved parallel branch results"
    ).resolves.toBe(11);
    expect(withMapperCalls, ".with(fn) runs exactly once").toBe(1);

    await expect(
      engine.run("post-stage-parallel", { seed: 4 }),
      "post-stage .parallel() preserves outer workflow name, input, and results"
    ).resolves.toEqual({
      leftResult: {
        base: 9,
        prevSeen: { base: 8 },
        wfInput: { seed: 4 },
        wfName: "post-stage-parallel",
      },
      rightResult: {
        base: 18,
        wfInput: { seed: 4 },
        wfName: "post-stage-parallel",
      },
      seedResult: { base: 8 },
      wfName: "post-stage-parallel",
    });
  });

  it("handles $prev branch collisions, open nested workflows, output transforms, dynamic branch records, and empty parallel stages", async () => {
    const seed = step("prev-seed").do(() => ({ base: 7 }));
    const collidingBranch = step("prev-branch")
      .input(z.object({ base: z.number() }))
      .do(({ base }) => base + 1);
    const otherBranch = step("other-branch")
      .input(z.object({ base: z.number() }))
      .do(({ base }) => base + 2);

    const prevKeyFlow = workflow("prev-key-flow")
      .next(seed)
      .parallel({ $prev: collidingBranch, other: otherBranch });

    const knownPart = step("known-part")
      .input(z.object({ dir: z.string() }))
      .do(({ dir }) => dir);
    const mappedPart = step("mapped-part")
      .input(z.object({ commit: z.string() }))
      .do(({ commit }) => commit);
    const openInner = workflow("open-inner").parallel({
      known: knownPart,
      mapped: mappedPart.with((input: { sha: string }) => ({
        commit: input.sha,
      })),
    });
    const openOuter = workflow("open-outer").next(openInner);

    const transformOut = step("transform-out")
      .output(
        z
          .object({ raw: z.string() })
          .transform(({ raw }) => ({ parsed: Number(raw) }))
      )
      .do(() => ({ raw: "42" }));
    const needsRaw = step("needs-raw")
      .input(z.object({ raw: z.string() }))
      .do(({ raw }) => `raw:${raw}`);
    const outputTransformFlow = workflow("output-transform-flow")
      .next(transformOut)
      .next(needsRaw);

    const pkgStep = step("pkg-step")
      .input(z.object({ name: z.string(), target: z.string() }))
      .do(({ name, target }) => `${name}@${target}`);
    const dynamicBranches = Object.fromEntries(
      ["a", "b"].map((name) => [name, pkgStep.with({ name })])
    );
    const dynamicFlow = workflow("dynamic-flow").parallel(dynamicBranches);
    expectTypeOf(dynamicFlow).toMatchTypeOf<
      WorkflowPipeline<
        { target: string },
        Record<string, string>,
        { target: string }
      >
    >();

    expect(() => workflow("empty-obj").parallel({})).toThrow(
      "workflow.parallel(): expected at least one branch"
    );

    const engine = await startEngine({
      collect: [prevKeyFlow, openOuter, outputTransformFlow, dynamicFlow],
      print: () => undefined,
      root,
    });
    engines.push(engine);

    await expect(
      engine.run("prev-key-flow", {}),
      "branch named $prev does not collide with predecessor stage"
    ).resolves.toEqual({ $prev: 8, other: 9 });

    await expect(
      engine.run("open-outer", { dir: "src", sha: "deadbeef" }),
      "nested open workflow preserves extra input keys"
    ).resolves.toEqual({ known: "src", mapped: "deadbeef" });

    const transformEntry = engine
      .definitions()
      .find((item) => item.name === "output-transform-flow");
    expect(
      transformEntry?.inputSchema,
      "output transform does not hide downstream launch field matching pre-transform key"
    ).toMatchObject({
      properties: { raw: { type: "string" } },
      type: "object",
    });

    await expect(
      engine.run("dynamic-flow", { target: "es2022" }),
      "dynamic mapped record executes all branches"
    ).resolves.toEqual({ a: "a@es2022", b: "b@es2022" });
  });

  it("supports standalone workflow().do(), inline steps after stages that read workflow.input, and a chain that passes the workflow input to its step", async () => {
    const events: string[] = [];

    const standaloneDo = workflow("standalone-do")
      .input(z.object({ count: z.number(), label: z.string() }))
      .do(async (input) => {
        expectTypeOf(input).toEqualTypeOf<{ count: number; label: string }>();
        await Promise.resolve();
        events.push(`standalone:${input.label}`);
        return { doubled: input.count * 2, label: input.label };
      });

    expectTypeOf(standaloneDo).toEqualTypeOf<
      WorkflowDefinition<
        { count: number; label: string },
        { doubled: number; label: string },
        { count: number; label: string }
      >
    >();
    expect(standaloneDo, "a body is the whole workflow").not.toHaveProperty(
      "next"
    );
    expect(standaloneDo).not.toHaveProperty("parallel");

    const bailingDo = workflow("bailing-do")
      .input(z.object({ count: z.number() }))
      .do(({ count }) => (count > 0 ? "kept" : bail("nothing to keep")));
    expectTypeOf(bailingDo.__output).toEqualTypeOf<string | undefined>();

    const formatDoubled = step("format-doubled")
      .input(z.object({ doubled: z.number(), label: z.string() }))
      .do(({ doubled, label }) => `${label}=${String(doubled)}`);

    // @ts-expect-error a body is the whole workflow, so nothing chains after it
    standaloneDo.next?.(formatDoubled);

    const doThenNext = workflow("do-then-next")
      .input(z.object({ count: z.number(), label: z.string() }))
      .next(
        step("double")
          .input(z.object({ count: z.number(), label: z.string() }))
          .do(async ({ count, label }) => {
            await Promise.resolve();
            return { doubled: count * 2, label };
          })
      )
      .next(formatDoubled);

    const branchA = step("do-branch-a")
      .input(z.object({ dir: z.string() }))
      .do(async ({ dir }) => {
        await Promise.resolve();
        events.push("branch-a");
        return { ok: true, path: `${dir}/a` };
      });

    const branchB = step("do-branch-b")
      .input(z.object({ dir: z.string(), tag: z.string() }))
      .do(async ({ dir, tag }) => {
        await Promise.resolve();
        events.push("branch-b");
        return `${tag}:${dir}/b`;
      });

    const parallelThenDo = workflow("parallel-then-do")
      .parallel({ a: branchA, b: branchB })
      .next(
        step("combine", async (results) => {
          expectTypeOf(results).toEqualTypeOf<{
            a: { ok: boolean; path: string };
            b: string;
          }>();
          await Promise.resolve();
          events.push("after-parallel-do");
          return {
            aOk: results.a.ok,
            aPath: results.a.path,
            bVal: results.b,
            inputDir: String(workflow.input?.dir),
            inputTag: String(workflow.input?.tag),
          };
        })
      );

    expectTypeOf(parallelThenDo).toMatchTypeOf<
      WorkflowPipeline<
        { dir: string; tag: string },
        {
          aOk: boolean;
          aPath: string;
          bVal: string;
          inputDir: string;
          inputTag: string;
        },
        { dir: string; tag: string }
      >
    >();

    const chainedDoAfterNext = workflow("next-then-do-then-do")
      .next(branchA)
      .next(
        step("arrow", async (results) => {
          expectTypeOf(results).toEqualTypeOf<{ ok: boolean; path: string }>();
          await Promise.resolve();
          return `${String(workflow.input?.dir)}->${results.path}`;
        })
      )
      .next(
        step("suffix", (text) => `${text} (${String(workflow.input?.dir)})`)
      );

    const builtLeaf = step("built-leaf")
      .input(z.object({ env: z.string() }))
      .do(({ env }) => `deployed:${env}`);

    const builtFlow = workflow("built-flow")
      .input(z.object({ env: z.enum(["staging", "prod"]) }))
      .next(builtLeaf);

    const catalog = Catalog.collect([
      standaloneDo,
      doThenNext,
      parallelThenDo,
      chainedDoAfterNext,
      builtFlow,
    ]);
    expect(catalog.hasCollected(branchA), "collects parallel branch A").toBe(
      true
    );
    expect(catalog.hasCollected(branchB), "collects parallel branch B").toBe(
      true
    );
    expect(catalog.hasCollected(formatDoubled), "collects chained next").toBe(
      true
    );

    const engine = await startEngine({
      collect: [
        standaloneDo,
        doThenNext,
        parallelThenDo,
        chainedDoAfterNext,
        builtFlow,
      ],
      print: () => undefined,
      root,
    });
    engines.push(engine);

    const parallelDoEntry = engine
      .definitions()
      .find((item) => item.name === "parallel-then-do");
    expect(
      parallelDoEntry?.inputSchema,
      "an inline step after a stage preserves exact inferred input schema without opening additionalProperties"
    ).toEqual({
      properties: {
        dir: { type: "string" },
        tag: { type: "string" },
      },
      required: ["dir", "tag"],
      type: "object",
    });

    await expect(
      engine.run("standalone-do", { count: 7, label: "run" }),
      "standalone workflow().do() executes async body and returns value"
    ).resolves.toEqual({ doubled: 14, label: "run" });

    await expect(
      engine.run("standalone-do", { count: "bad", label: "run" }),
      "standalone workflow().do() validates input schema"
    ).rejects.toThrow(EXPECTED_NUMBER);

    await expect(
      engine.run("do-then-next", { count: 6, label: "res" }),
      "a step's result chains into .next()"
    ).resolves.toBe("res=12");

    events.length = 0;
    await expect(
      engine.run("parallel-then-do", { dir: "src", tag: "v2" }),
      "an inline step after .parallel(...) receives the branch record and reads workflow.input"
    ).resolves.toEqual({
      aOk: true,
      aPath: "src/a",
      bVal: "v2:src/b",
      inputDir: "src",
      inputTag: "v2",
    });
    expect(
      events.at(-1),
      "preceding parallel steps finish before the inline step runs"
    ).toBe("after-parallel-do");
    expect(events.slice(0, 2).sort()).toEqual(["branch-a", "branch-b"]);

    await expect(
      engine.run("next-then-do-then-do", { dir: "pkg" }),
      "chained inline steps thread results and read workflow.input"
    ).resolves.toBe("pkg->pkg/a (pkg)");

    await expect(
      engine.run("built-flow", { env: "prod" }),
      "a chain passes the workflow input to its step"
    ).resolves.toBe("deployed:prod");
  });

  it("awaits async .with(fn) mappers, preserves defaults/transforms, validates nullable array types and extraneous keys, rejects empty pipeline.parallel({}), and isolates export-inferred pipeline durable caches", async () => {
    const consumeText = step("consume-text")
      .input(z.object({ text: z.string() }))
      .do(({ text }) => text);

    const asyncSingleWith = workflow("async-single-with").next(
      consumeText.with(async (input: { raw: string }) => {
        await Promise.resolve();
        return { text: `single:${input.raw}` };
      })
    );

    const asyncParallelWith = workflow("async-parallel-with").parallel({
      a: consumeText.with(async (input: { raw: string }) => {
        await Promise.resolve();
        return { text: `a:${input.raw}` };
      }),
      b: consumeText.with(async (input: { raw: string }) => {
        await Promise.resolve();
        return { text: `b:${input.raw}` };
      }),
    });

    const seedRaw = step("seed-raw").do(() => ({ raw: "from-prev" }));
    const asyncStagedWith = workflow("async-staged-with")
      .next(seedRaw)
      .parallel({
        staged: consumeText.with(async (input: { raw: string }) => {
          await Promise.resolve();
          return { text: `staged:${input.raw}` };
        }),
      });

    const asyncAfterParallelWith = workflow("async-after-parallel-with")
      .parallel({ raw: step("raw-val", () => "joined") })
      .next(
        consumeText.with(async (input: { raw: string }) => {
          await Promise.resolve();
          return { text: `after:${input.raw}` };
        })
      );

    const withDefaultsAndTransform = step("defaults-transform")
      .input(
        z.object({
          count: z.string().transform(Number),
          retries: z.number().default(3),
          tag: z.string().trim().default("main"),
        })
      )
      .do(({ count, retries, tag }) => ({ count, retries, tag }));

    const defaultsTransformFlow = workflow("defaults-transform-flow")
      .next(withDefaultsAndTransform)
      .next(
        step("echo-defaults", (result) => ({ input: workflow.input, result }))
      );

    const nestedTransformOuter = workflow("nested-transform-outer").next(
      workflow("nested-transform-inner").next(withDefaultsAndTransform)
    );

    const sharedRaw = step("shared-raw")
      .input(z.object({ x: z.string() }))
      .do(({ x }) => `raw:${x}`);
    const sharedParsed = step("shared-parsed")
      .input(z.object({ x: z.string().transform(Number) }))
      .do(({ x }) => x + 1);
    const sharedTransformFlow = workflow("shared-transform-flow").parallel({
      parsed: sharedParsed,
      raw: sharedRaw,
    });

    const produceA = step("produce-a").do(() => ({ a: "ok" }));
    const partialNullableAndDefault = step("partial-nullable-default")
      .input(
        z.object({
          a: z.string(),
          note: z.string().nullable(),
          retries: z.number().default(5),
        })
      )
      .do(({ a, note, retries }) => ({ a, note, retries }));

    const partialFlow = workflow("partial-nullable-flow")
      .next(produceA)
      .next(partialNullableAndDefault);

    const strictA = step("strict-extra-a")
      .input(z.strictObject({ a: z.string() }))
      .do(({ a }) => a);
    const strictB = step("strict-extra-b")
      .input(z.strictObject({ b: z.number() }))
      .do(({ b }) => b);
    const strictExtraFlow = workflow("strict-extra-flow").parallel({
      a: strictA,
      b: strictB,
    });

    const strippedStep = step("stripped-step")
      .input(z.object({ keep: z.string() }))
      .do(({ keep }) => keep);
    const strippedFlow = workflow("stripped-flow")
      .next(strippedStep)
      .next(
        step("echo-stripped", (result) => ({ input: workflow.input, result }))
      );

    const chainedEmpty = workflow("chained-empty").next(seedRaw);
    expect(() => chainedEmpty.parallel({})).toThrow(
      "workflow.parallel(): expected at least one branch"
    );

    let sharedCalls = 0;
    const sharedDurableStep = step("shared-durable-step").do(() =>
      durable(() => {
        sharedCalls += 1;
        return sharedCalls;
      })
    );
    const alpha = workflow().next(sharedDurableStep);
    const beta = workflow().next(sharedDurableStep);

    let doCalls = 0;
    const anonA = workflow().do(() =>
      durable(() => {
        doCalls += 1;
        return `a:${String(doCalls)}`;
      })
    );
    const anonB = workflow().do(() =>
      durable(() => {
        doCalls += 1;
        return `b:${String(doCalls)}`;
      })
    );

    const catalog = Catalog.collect([
      asyncSingleWith,
      asyncParallelWith,
      asyncStagedWith,
      asyncAfterParallelWith,
      defaultsTransformFlow,
      nestedTransformOuter,
      sharedTransformFlow,
      partialFlow,
      strictExtraFlow,
      strippedFlow,
    ]);
    catalog.collect({ alpha, beta });

    const engine = await startEngine({
      catalog,
      print: () => undefined,
      root,
    });
    engines.push(engine);

    await expect(
      engine.run("async-single-with", { raw: "one" }),
      "async .with(fn) on first .next()"
    ).resolves.toBe("single:one");
    await expect(
      engine.run("async-parallel-with", { raw: "two" }),
      "async .with(fn) in .parallel()"
    ).resolves.toEqual({ a: "a:two", b: "b:two" });
    await expect(
      engine.run("async-staged-with", {}),
      "async .with(fn) in post-stage .parallel()"
    ).resolves.toEqual({ staged: "staged:from-prev" });
    await expect(
      engine.run("async-after-parallel-with", {}),
      "async .with(fn) in fused parallel .next()"
    ).resolves.toBe("after:joined");

    const validatedDefaults = await defaultsTransformFlow.input?.[
      "~standard"
    ].validate({ count: "7", tag: "  beta  " });
    expect(
      validatedDefaults,
      "synthesized schema preserves defaults/transforms"
    ).toEqual({
      value: { count: 7, retries: 3, tag: "beta" },
    });
    await expect(
      engine.run("defaults-transform-flow", { count: "7", tag: "  beta  " }),
      "defaults and transforms visible in workflow.input and leaf step"
    ).resolves.toEqual({
      input: { count: 7, retries: 3, tag: "beta" },
      result: { count: 7, retries: 3, tag: "beta" },
    });
    await expect(
      engine.run("nested-transform-outer", { count: "9" }),
      "nested pipeline runs transform once without double-validation error"
    ).resolves.toEqual({ count: 9, retries: 3, tag: "main" });
    await expect(
      engine.run("shared-transform-flow", { x: "5" }),
      "conflicting transforms on a shared key isolate cleanly per branch"
    ).resolves.toEqual({ parsed: 6, raw: "raw:5" });

    await expect(
      engine.run("partial-nullable-flow", { note: null }),
      "nullable array type accepts null and applies partial default"
    ).resolves.toEqual({ a: "ok", note: null, retries: 5 });
    await expect(
      engine.run("partial-nullable-flow", { note: "hi" }),
      "nullable array type accepts string"
    ).resolves.toEqual({ a: "ok", note: "hi", retries: 5 });
    await expect(
      engine.run("partial-nullable-flow", { note: 123 }),
      "nullable array type rejects non-string non-null values"
    ).rejects.toThrow(EXPECTED_STRING_OR_NULL);

    await expect(
      engine.run("strict-extra-flow", { a: "ok", b: 1, extra: "nope" }),
      "strict inferred pipeline rejects extraneous keys"
    ).rejects.toThrow(UNRECOGNIZED_KEY);
    await expect(
      engine.run("stripped-flow", { extra: "drop-me", keep: "yes" }),
      "non-strict inferred pipeline strips extraneous keys"
    ).resolves.toEqual({
      input: { keep: "yes" },
      result: "yes",
    });

    expect(await engine.run("alpha", {}), "export-inferred alpha").toBe(1);
    expect(
      await engine.run("beta", {}),
      "export-inferred beta has its own durableOwner"
    ).toBe(2);
    expect(await engine.run("alpha", {}), "alpha reuses its own cache").toBe(1);

    expect(await engine.execute(anonA, {}), "anonymous pipeline A").toBe("a:1");
    expect(
      await engine.execute(anonB, {}),
      "distinct anonymous pipeline B does not collide with A"
    ).toBe("b:2");
  });

  it("validates catchall fields, preserves object-level transforms, prevents double shared transforms in nested pipelines, and re-validates after open predecessor outputs", async () => {
    const catchallStep = step("catchall-step")
      .input(z.object({ x: z.string() }).catchall(z.number()))
      .do((input) => input);
    const catchallFlow = workflow("catchall-flow").next(catchallStep);

    const renameStep = step("rename-step")
      .input(
        z
          .object({ x: z.string() })
          .transform(({ x }) => ({ renamed: `renamed:${x}` }))
      )
      .do(({ renamed }) => renamed);
    const renameFlow = workflow("rename-flow").next(renameStep);

    const incA = step("inc-a")
      .input(z.object({ x: z.number().transform((n) => n + 1) }))
      .do(({ x }) => x);
    const incB = step("inc-b")
      .input(z.object({ x: z.number().transform((n) => n + 1) }))
      .do(({ x }) => x);
    const nestedIncInner = workflow("nested-inc-inner").parallel({
      a: incA,
      b: incB,
    });
    const nestedIncOuter = workflow("nested-inc-outer").next(nestedIncInner);

    const loosePrev = step("loose-prev")
      .output(z.looseObject({ a: z.string() }))
      .do(() => ({ a: "ok", count: "not-a-number" }));
    const expectsNumCount = step("expects-num-count")
      .input(z.object({ count: z.number() }))
      .do(({ count }) => count * 2);
    const loosePrevFlow = workflow("loose-prev-flow")
      .next(loosePrev)
      .next(expectsNumCount);

    const parseStrFirst = step("parse-str-first")
      .input(z.object({ x: z.string().transform((v) => Number(v)) }))
      .do(({ x }) => ({ doubled: x * 2 }));
    const parseStrSecond = step("parse-str-second")
      .input(
        z.object({
          doubled: z.number(),
          x: z.string().transform((v) => Number(v)),
        })
      )
      .do(({ doubled, x }) => doubled + x);
    const sharedTransformFlow = workflow("shared-transform-flow")
      .next(parseStrFirst)
      .next(parseStrSecond);

    const engine = await startEngine({
      collect: [
        catchallFlow,
        renameFlow,
        nestedIncOuter,
        loosePrevFlow,
        sharedTransformFlow,
      ],
      print: () => undefined,
      root,
    });
    engines.push(engine);

    await expect(
      engine.run("catchall-flow", { extra: "bad", x: "ok" }),
      "catchall rejects invalid extra field"
    ).rejects.toThrow(EXPECTED_NUMBER);
    await expect(
      engine.run("catchall-flow", { extra: 42, x: "ok" }),
      "catchall accepts valid extra field"
    ).resolves.toEqual({ extra: 42, x: "ok" });

    await expect(
      engine.run("rename-flow", { x: "ok" }),
      "object-level transform delivers renamed keys to leaf step"
    ).resolves.toBe("renamed:ok");

    await expect(
      engine.run("nested-inc-outer", { x: 1 }),
      "nested pipeline runs shared branch transforms exactly once"
    ).resolves.toEqual({ a: 2, b: 2 });

    await expect(
      engine.run("loose-prev-flow", { count: 5 }),
      "downstream step still validates when loose predecessor injects an unvalidated key"
    ).rejects.toThrow(EXPECTED_NUMBER);

    await expect(
      engine.run("shared-transform-flow", { x: "21" }),
      "later non-preparsed stage receives raw workflow input instead of earlier slot's transformed value"
    ).resolves.toBe(63);
  });
});
