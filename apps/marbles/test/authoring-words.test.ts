import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandResult, StepDefinition } from "@foundry.sh/marbles";
import { agent, monitor, run, step, workflow } from "@foundry.sh/marbles";
import { Catalog } from "@foundry.sh/marbles/lib";
import { afterEach, describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";
import type { Engine } from "~/lib/engine";
import { buildDefinition } from "~/lib/managers/agents";
import { startEngine } from "./helpers/engine";

const HASHED_AGENT = /^agent-/;
const BLANK_AGENT = /a name cannot be blank/;
const TAKEN_AGENT = /agent "shared" already declared/;
const BLANK_MONITOR = /\.name\(\): a name cannot be blank/;
const ONE_WORD = /a name is one word/;
const NAME_AND_FUNCTION =
  /workflow\(\): give it a name and a function, as in workflow\("checks", async \(\) => \.\.\.\)/;
const MONITOR_TAKEN =
  /monitor "docs": a schedule or monitor of that name is already registered/;

const engines: Engine[] = [];
afterEach(async () => {
  await Promise.all(engines.splice(0).map((engine) => engine.dispose()));
});

describe("agent(name, define)", () => {
  it("names an agent declared by a function, so one helper can declare several", async () => {
    const reviewer = (team: string) =>
      agent(`reviewer-${team}`, () => ({ prompt: `Review for ${team}.` }));
    const byTeam = Object.fromEntries(
      ["web", "api"].map((team) => [team, reviewer(team)])
    );
    expect(byTeam.web?.id).toBe("reviewer-web");
    expect(byTeam.api?.id).toBe("reviewer-api");
    const collected = Catalog.collect(Object.values(byTeam));
    expect([...collected.agents.keys()].sort()).toEqual([
      "reviewer-api",
      "reviewer-web",
    ]);
    await expect(
      buildDefinition(byTeam.api as NonNullable<typeof byTeam.api>)
    ).resolves.toMatchObject({ id: "reviewer-api", prompt: "Review for api." });
  });

  it("refuses a blank name, and one name taken by another function", () => {
    expect(() => agent("  ", () => ({ prompt: "x" }))).toThrow(BLANK_AGENT);
    const first = agent("shared", () => ({ prompt: "one" }));
    const second = agent("shared", () => ({ prompt: "two" }));
    expect(() => Catalog.collect([first, second])).toThrow(TAKEN_AGENT);
  });

  it("still takes a bare function and an object with a name", () => {
    const routed = agent(() => ({ prompt: "Route." }));
    const fixed = agent({ name: "fixed", prompt: "Fixed." });
    expect(routed.id).toMatch(HASHED_AGENT);
    expect(fixed.id).toBe("fixed");
    expect(() => agent({ name: "", prompt: "Blank." })).toThrow(BLANK_AGENT);
  });
});

describe("monitor(source).name(key)", () => {
  it("keys a monitor by the name it is given, wherever it comes in the chain", () => {
    const docs = monitor("docs/**/*.md")
      .name("docs")
      .every("5m")
      .do(() => undefined);
    const feed = monitor("https://example.test/feed")
      .request({ headers: { accept: "application/json" } })
      .name("feed")
      .do(() => undefined);
    const collected = Catalog.collect([docs, feed]);
    expect([...collected.monitors.keys()]).toEqual(["docs", "feed"]);
    expect(collected.monitors.get("docs")?.trigger).toEqual({
      kind: "interval",
      ms: 300_000,
    });
  });

  it("refuses a blank name, one of several words, and a name already taken", () => {
    expect(() => monitor("*.md").name(" ")).toThrow(BLANK_MONITOR);
    expect(() => monitor("*.md").name("two words")).toThrow(ONE_WORD);
    const first = monitor("*.md")
      .name("docs")
      .do(() => undefined);
    const second = monitor("*.txt")
      .name("docs")
      .do(() => undefined);
    expect(() => Catalog.collect([first, second])).toThrow(MONITOR_TAKEN);
  });
});

describe("step(name).exec(command, options)", () => {
  let root: string;

  afterEach(async () => {
    await rm(root, { force: true, recursive: true });
  });

  it("computes its options from the step's input", async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "marbles-exec-")));
    const where = step("where-in")
      .input(z.object({ dir: z.string(), greeting: z.string() }))
      .exec("sh -c 'pwd; printf %s \"$GREETING\"'", (input) => ({
        cwd: input.dir,
        environment: { GREETING: input.greeting },
      }));
    expectTypeOf(where).toEqualTypeOf<
      StepDefinition<
        { dir: string; greeting: string },
        CommandResult,
        { dir: string; greeting: string }
      > & { readonly name: "where-in" }
    >();
    const engine = await startEngine({
      collect: [where],
      print: () => undefined,
      root,
    });
    engines.push(engine);
    await expect(
      engine.run("where-in", { dir: root, greeting: "hi" })
    ).resolves.toMatchObject({ stdout: `${root}\nhi` });
  });

  it("awaits options a function resolves later", async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "marbles-exec-")));
    const checked = step("checked-later").exec("sh -c 'exit 4'", async () => {
      await Promise.resolve();
      return { throwOnError: false };
    });
    const engine = await startEngine({
      collect: [checked],
      print: () => undefined,
      root,
    });
    engines.push(engine);
    await expect(engine.run("checked-later", {})).resolves.toMatchObject({
      exitCode: 4,
    });
  });
});

describe("workflow(name, body)", () => {
  it("runs the whole workflow as one function with no input and returns its value", async () => {
    const checks = step("checks").do(() => "checked");
    const both = workflow("both", async () => {
      const first = await checks;
      return `${first} twice`;
    });
    expect(both).toMatchObject({ kind: "workflow", name: "both" });
    const engine = await startEngine({
      collect: [checks, both],
      print: () => undefined,
    });
    engines.push(engine);
    await expect(run.invoke(both)).resolves.toBe("checked twice");
    await expect(engine.run("both", {})).resolves.toBe("checked twice");
  });

  it("refuses a second argument that is not a function", () => {
    const leaf = step("bare-leaf").do(() => "bare");
    // @ts-expect-error a step is not a body
    expect(() => workflow("wrapped", leaf)).toThrow(NAME_AND_FUNCTION);
    // @ts-expect-error nor is a value
    expect(() => workflow("wrapped", "leaf")).toThrow(NAME_AND_FUNCTION);
  });
});
