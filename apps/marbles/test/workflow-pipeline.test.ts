import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkflowDefinition, WorkflowPipeline } from "@foundry.sh/marbles";
import { durable, step, workflow } from "@foundry.sh/marbles";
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

    const strictFlow = workflow("strict-flow").parallel([strictA, strictB]);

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

    let composedWithCalls = 0;
    const composedMapperFlow = workflow("composed-mapper-flow")
      .parallel({ x: produceX })
      .next(
        consumeXY.with((available: { x: number }) => {
          composedWithCalls += 1;
          return { y: available.x + 5 };
        }),
        ({ x }) => ({ x: x * 3 })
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
      .parallel([branchLeft, branchRight])
      .next(inspectResults);

    const engine = await startEngine({
      collect: [
        transformFlow,
        untypedPrevFlow,
        strictFlow,
        overrideBindingFlow,
        singleExecWithFnFlow,
        composedMapperFlow,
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
    ).resolves.toEqual(["A:hello", "B:42"]);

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
      engine.run("composed-mapper-flow", {}),
      ".next(boundConsumer, mapper) composes with .with(fn)"
    ).resolves.toBe(11);
    expect(composedWithCalls, "composed .with(fn) runs exactly once").toBe(1);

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

  it("handles $prev branch collisions, open nested workflows, output transforms, dynamic branch arrays, and empty parallel stages", async () => {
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
    const openInner = workflow("open-inner").parallel([
      knownPart,
      mappedPart.with((input: { sha: string }) => ({ commit: input.sha })),
    ]);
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
    const dynamicBranches = ["a", "b"].map((name) => pkgStep.with({ name }));
    const dynamicFlow = workflow("dynamic-flow").parallel(dynamicBranches);
    expectTypeOf(dynamicFlow).toMatchTypeOf<
      WorkflowPipeline<{ target: string }, string[], { target: string }>
    >();

    expect(() => workflow("empty-arr").parallel([])).toThrow(
      "workflow.parallel(): expected at least one branch"
    );
    expect(() => workflow("empty-obj").parallel({})).toThrow(
      "workflow.parallel(): expected at least one branch"
    );
    expect(() => workflow("empty-chained").next(seed).parallel([])).toThrow(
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
    ).resolves.toEqual(["src", "deadbeef"]);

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
      "dynamic mapped array executes all branches"
    ).resolves.toEqual(["a@es2022", "b@es2022"]);
  });

  it("supports standalone workflow().do(), chained .do(results, input) after stages, and workflow().build() tree builder", async () => {
    const events: string[] = [];

    const standaloneDo = workflow("standalone-do")
      .input(z.object({ count: z.number(), label: z.string() }))
      .do(async (input) => {
        expectTypeOf(input).toEqualTypeOf<{ count: number; label: string }>();
        await Promise.resolve();
        events.push(`standalone:${input.label}`);
        return { doubled: input.count * 2, label: input.label };
      });

    expectTypeOf(standaloneDo).toMatchTypeOf<
      WorkflowPipeline<
        { count: number; label: string },
        { doubled: number; label: string },
        { count: number; label: string }
      >
    >();

    const formatDoubled = step("format-doubled")
      .input(z.object({ doubled: z.number(), label: z.string() }))
      .do(({ doubled, label }) => `${label}=${String(doubled)}`);

    const doThenNext = workflow("do-then-next")
      .input(z.object({ count: z.number(), label: z.string() }))
      .do(async ({ count, label }) => {
        await Promise.resolve();
        return { doubled: count * 2, label };
      })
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
      .do(async (results, input) => {
        expectTypeOf(results).toEqualTypeOf<{
          a: { ok: boolean; path: string };
          b: string;
        }>();
        expectTypeOf(input).toEqualTypeOf<{ dir: string; tag: string }>();
        await Promise.resolve();
        events.push("after-parallel-do");
        return {
          aOk: results.a.ok,
          aPath: results.a.path,
          bVal: results.b,
          inputDir: input.dir,
          inputTag: input.tag,
        };
      });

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
      .do(async (results, input) => {
        expectTypeOf(results).toEqualTypeOf<{ ok: boolean; path: string }>();
        expectTypeOf(input).toEqualTypeOf<{ dir: string }>();
        await Promise.resolve();
        return `${input.dir}->${results.path}`;
      })
      .do((results, input) => `${results} (${input.dir})`);

    const builtLeaf = step("built-leaf")
      .input(z.object({ env: z.string() }))
      .do(({ env }) => `deployed:${env}`);

    const builtFlow = workflow("built-flow")
      .input(z.object({ env: z.enum(["staging", "prod"]) }))
      .build((input) => builtLeaf({}, { env: input.env }));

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
      "chained .do() preserves exact inferred input schema without opening additionalProperties"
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
      "standalone workflow().do() chains into .next()"
    ).resolves.toBe("res=12");

    events.length = 0;
    await expect(
      engine.run("parallel-then-do", { dir: "src", tag: "v2" }),
      "chained .parallel(...).do(results, input) receives both stage results and inferred input"
    ).resolves.toEqual({
      aOk: true,
      aPath: "src/a",
      bVal: "v2:src/b",
      inputDir: "src",
      inputTag: "v2",
    });
    expect(
      events.at(-1),
      "preceding parallel steps finish before .do() runs"
    ).toBe("after-parallel-do");
    expect(events.slice(0, 2).sort()).toEqual(["branch-a", "branch-b"]);

    await expect(
      engine.run("next-then-do-then-do", { dir: "pkg" }),
      "chained .next().do().do() threads results and input"
    ).resolves.toBe("pkg->pkg/a (pkg)");

    await expect(
      engine.run("built-flow", { env: "prod" }),
      "workflow().build() constructs and runs DAG as before"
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
      .parallel([
        consumeText.with(async (input: { raw: string }) => {
          await Promise.resolve();
          return { text: `staged:${input.raw}` };
        }),
      ]);

    const asyncAfterParallelWith = workflow("async-after-parallel-with")
      .parallel({ raw: step("raw-val").do(() => "joined") })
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
      .do((result, input) => ({ input, result }));

    const nestedTransformOuter = workflow("nested-transform-outer").next(
      workflow("nested-transform-inner").next(withDefaultsAndTransform)
    );

    const sharedRaw = step("shared-raw")
      .input(z.object({ x: z.string() }))
      .do(({ x }) => `raw:${x}`);
    const sharedParsed = step("shared-parsed")
      .input(z.object({ x: z.string().transform(Number) }))
      .do(({ x }) => x + 1);
    const sharedTransformFlow = workflow("shared-transform-flow").parallel([
      sharedRaw,
      sharedParsed,
    ]);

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
    const strictExtraFlow = workflow("strict-extra-flow").parallel([
      strictA,
      strictB,
    ]);

    const strippedStep = step("stripped-step")
      .input(z.object({ keep: z.string() }))
      .do(({ keep }) => keep);
    const strippedFlow = workflow("stripped-flow")
      .next(strippedStep)
      .do((result, input) => ({ input, result }));

    const chainedEmpty = workflow("chained-empty").next(seedRaw);
    expect(() => chainedEmpty.parallel({})).toThrow(
      "workflow.parallel(): expected at least one branch"
    );
    expect(chainedEmpty.parallel().kind, "zero-arg lock still works").toBe(
      "node"
    );
    expect(
      strippedFlow.parallel({}, { keep: "v" }).kind,
      "two-arg lock with empty children still works"
    ).toBe("node");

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
    ).resolves.toEqual(["staged:from-prev"]);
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
    ).resolves.toEqual(["raw:5", 6]);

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
    const nestedIncInner = workflow("nested-inc-inner").parallel([incA, incB]);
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

    const noInputFlow = workflow("no-input-lock-flow").do(() => "ok");
    expect(
      noInputFlow.parallel({}, undefined).kind,
      "two-arg .parallel({}, undefined) preserves lock behavior"
    ).toBe("node");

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
    ).resolves.toEqual([2, 2]);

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
