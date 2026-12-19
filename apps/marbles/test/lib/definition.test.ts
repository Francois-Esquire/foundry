import { describe, expect, it } from "vitest";
import { z } from "zod";

import { step, workflow } from "~/authoring/builder";
import { Catalog } from "~/authoring/catalog";
import { isLockedNode } from "~/lib/definitions";
import { declared } from "../helpers/engine";

const ALREADY_REGISTERED = /already registered/;
const NAME_AND_FUNCTION = /workflow\(\): give it a name and a function/;

describe("definitions and locking", () => {
  it("names register in the catalog; anonymous definitions do not", () => {
    const review = step("review").do(() => "ok");
    const internal = workflow().do(() => "internal");
    const weekly = workflow("weekly").next(step("one").do(() => 1));
    const collected = Catalog.collect([review, internal, weekly]);
    expect([...collected.definitions.keys()]).toEqual(["review", "weekly"]);
  });

  it("refuses a repeated name across steps and workflows", () => {
    const first = step("x").do(() => null);
    const second = workflow("x").next(step("y").do(() => 1));
    expect(() => Catalog.collect([first, second])).toThrow(ALREADY_REGISTERED);
  });

  it("locks a workflow as a branch, as it locks a step", async () => {
    const inner = workflow("inner").next(step("one").do(() => 1));
    const parent = step("parent")
      .input(z.object({ a: z.number() }))
      .do((input) => input.a);
    const outer = workflow("outer").parallel({ a: inner }).next(parent);
    const node = await outer.setup({});
    expect(isLockedNode(node)).toBe(true);
    expect(node.mode).toBe("parallel");
    expect(
      node.children.map(([key, child]) => [key, child.definition])
    ).toEqual([["a", inner]]);
  });

  it("workflow accepts a chain, a body, or the builder", () => {
    const leaf = step("leaf").do(() => 1);
    const fromChain = workflow("a").next(leaf);
    const fromBody = workflow("b", () => 1);
    const fromBuilder = workflow("c")
      .input(z.object({ task: z.string() }))
      .do((input) => input.task);
    expect(fromChain.setup).toBeDefined();
    expect(fromBody.setup).toBeDefined();
    expect(fromBuilder.setup).toBeDefined();
    expect(fromBuilder.input).toBeDefined();
    expect(() => workflow("d", {} as never)).toThrow(NAME_AND_FUNCTION);
  });

  it("types preset input from the schema's input and checks branches against it", () => {
    const implement = step("implement")
      .input(z.object({ task: z.string() }))
      .output(z.string())
      .do(() => "branch");
    const review = step("review")
      .input(
        z.object({
          branch: z.string().optional(),
          target: z.string().default("."),
        })
      )
      .do((input) => input.target);
    const count = step("count").do(() => 1);
    const publish = step("publish")
      .input(z.object({ exitCode: z.number(), findings: z.string() }))
      .do((input) => input);
    const coerce = step("coerce")
      .input(z.object({ n: z.string().transform(Number) }))
      .do((input) => input.n);

    expect(coerce.with({ n: "2" }).binding).toEqual({
      kind: "literal",
      values: { n: "2" },
    });
    const named = workflow("typed-weekly")
      .parallel({ exitCode: count, findings: review })
      .next(publish);
    expect(named.name).toBe("typed-weekly");

    const typeOnly = () => {
      // @ts-expect-error a required key takes its own type
      implement.with({ task: 1 });
      // @ts-expect-error a key the input does not declare
      implement.with({ other: "t" });
      // @ts-expect-error a transform takes its input type, not its output
      coerce.with({ n: 2 });
      workflow("mistyped")
        .parallel({ exitCode: count, findings: count })
        // @ts-expect-error a number-producing branch for a string key
        .next(publish);
    };
    expect(typeOnly).toBeTypeOf("function");
    expect(Catalog.collect([named]).definitions.size).toBe(1);
  });

  it("carries describe, input, and output through the builder", () => {
    const def = step("typed")
      .describe("A typed step")
      .input(z.object({ n: z.number() }))
      .output(z.string())
      .do((input) => String(input.n));
    expect(def.description).toBe("A typed step");
    expect(def.input).toBeDefined();
    expect(def.output).toBeDefined();
    const [entry] = declared([def]).entries();
    expect(entry).toMatchObject({
      description: "A typed step",
      kind: "step",
      name: "typed",
    });
    expect(entry?.input.fields).toEqual([
      { label: "N", name: "n", required: true, type: "number" },
    ]);
  });
});
