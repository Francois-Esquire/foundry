import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkflowDefinition, WorkflowPipeline } from "@foundry.sh/marbles";
import { step, workflow } from "@foundry.sh/marbles";
import { Catalog } from "@foundry.sh/marbles/lib";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
} from "vitest";
import { z } from "zod";
import type { Engine } from "~/lib/engine";
import { startEngine } from "./helpers/engine";

const REQUIRED_DIR = /dir/;
const EXPECTED_NUMBER = /Expected number|expected number/i;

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
  it("composes array/object parallel stages, chained .next with and without mappers, .with() bindings, and nested pipelines", async () => {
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

    const tupleFlow = workflow("tuple-flow").parallel([lint, review, tests]);
    expectTypeOf(tupleFlow).toMatchTypeOf<
      WorkflowDefinition<
        Record<string, never>,
        [
          { exitCode: number; label: string },
          string,
          { exitCode: number; passed: number },
        ],
        Record<string, never>
      >
    >();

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

    // Mapper keeps previous stage results and original workflow input separate (even with overlapping key "status")
    const produceStatus = step("produce-status")
      .input(z.object({ status: z.string() }))
      .do(({ status }) => ({ status: `step:${status}` }));

    const consumeBoth = step("consume-both")
      .input(z.object({ fromInput: z.string(), fromPrev: z.string() }))
      .do(({ fromInput, fromPrev }) => `${fromPrev}|${fromInput}`);

    const mappedFlow = workflow("mapped-flow")
      .next(produceStatus)
      .next(consumeBoth, (results, input) => {
        expectTypeOf(results).toEqualTypeOf<{ status: string }>();
        expectTypeOf(input).toEqualTypeOf<{ status: string }>();
        return { fromInput: input.status, fromPrev: results.status };
      });

    // step.with(literal) and step.with(mapper)
    const buildPkg = step("build-pkg")
      .input(z.object({ name: z.string(), target: z.string() }))
      .do(({ name, target }) => `${name}@${target}`);

    const runOnCommit = step("run-on-commit")
      .input(z.object({ commit: z.string() }))
      .do(({ commit }) => `tested:${commit}`);

    const boundFlow = workflow("bound-flow")
      .input(z.object({ headSha: z.string(), target: z.string() }))
      .parallel([
        buildPkg.with({ name: "core" }),
        buildPkg.with({ name: "lib" }),
        runOnCommit.with((input: { headSha: string }) => ({
          commit: input.headSha,
        })),
      ]);

    expectTypeOf(boundFlow).toMatchTypeOf<
      WorkflowDefinition<
        { headSha: string; target: string },
        [string, string, string],
        { headSha: string; target: string }
      >
    >();

    // Multi-stage: .next -> .parallel -> .next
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
      .parallel([addOne, addTen])
      .next(sumPair, ([a, b]) => ({ total: a + b }));

    // Nested pipeline inside another pipeline
    const outerFlow = workflow("outer-flow")
      .next(step("pick-seed").do(() => 5))
      .next(stagedFlow, (seed) => ({ seed }));

    const engine = await startEngine({
      collect: [
        tupleFlow,
        keyedFlow,
        mappedFlow,
        boundFlow,
        stagedFlow,
        outerFlow,
      ],
      print: () => undefined,
      root,
    });
    engines.push(engine);

    await expect(
      engine.run("tuple-flow", {}),
      "array parallel"
    ).resolves.toEqual([
      { exitCode: 0, label: "lint-ok" },
      "looks good",
      { exitCode: 0, passed: 12 },
    ]);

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
      "mapped next with separate results & input"
    ).resolves.toBe("step:original|original");

    await expect(
      engine.run("bound-flow", { headSha: "abc123", target: "es2022" }),
      "static and derived .with() bindings"
    ).resolves.toEqual(["core@es2022", "lib@es2022", "tested:abc123"]);

    await expect(
      engine.run("staged-flow", { seed: 4 }),
      "multi-stage next -> parallel -> next"
    ).resolves.toBe(27);

    await expect(
      engine.run("outer-flow", {}),
      "nested workflow pipeline"
    ).resolves.toBe(31);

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

  it("rejects conflicting input key types and incompatible stage outputs at compile time", () => {
    const needsStringX = step("str-x")
      .input(z.object({ x: z.string() }))
      .do(({ x }) => x);
    const needsNumberX = step("num-x")
      .input(z.object({ x: z.number() }))
      .do(({ x }) => x);

    // @ts-expect-error — conflicting key "x" (string vs number) in array parallel
    workflow("conflict-array").parallel([needsStringX, needsNumberX]);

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

    // @ts-expect-error — conflicting key "x" (string vs number) in sequential .next([...])
    workflow("conflict-seq").next([needsStringX, needsNumberX]);

    const returnsBaseNum = step("ret-base-num").do(() => ({ base: 42 }));
    const expectsBaseStr = step("exp-base-str")
      .input(z.object({ base: z.string() }))
      .do(({ base }) => base);

    // @ts-expect-error — previous step in .next([...]) outputs { base: number }, next expects { base: string }
    workflow("mismatch-seq").next([returnsBaseNum, expectsBaseStr]);

    // @ts-expect-error — wrong static value type in step.with()
    needsStringX.with({ x: 123 });

    expect(true).toBe(true);
  });

  it("chains sequential arrays in .next([a, b, c]) in order with output threading and bottom-up input inference", async () => {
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

    const seqFlow = workflow("seq-flow").next([
      fetchBase,
      scaleBase,
      formatResult,
    ]);

    expectTypeOf(seqFlow).toMatchTypeOf<
      WorkflowPipeline<
        { factor: number; label: string; seed: number },
        string,
        { factor: number; label: string; seed: number }
      >
    >();

    // Chaining .next([...]) after .parallel({...})
    const prep = step("seq-prep").do(() => 3);
    const afterParallel = workflow("seq-after-parallel")
      .parallel({ seed: prep })
      .next([fetchBase, scaleBase, formatResult]);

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
      "threads parallel output into sequential .next([...])"
    ).resolves.toBe("chained:60");
    expect(order, "executed chained sequence in series order").toEqual([
      "fetch",
      "scale",
      "format",
    ]);
  });
});
