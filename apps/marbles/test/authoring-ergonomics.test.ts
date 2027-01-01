import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agent, defineConfig, skills, step, workflow } from "~/authoring";
import { Catalog } from "~/authoring/catalog";
import { createEngine } from "~/create";
import { buildDefinition } from "~/lib/managers/agents";
import { openWorkspace } from "~/workspace/open";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { force: true, recursive: true }))
  );
});

async function makeWorkspace(files: Record<string, string>): Promise<{
  readonly config: string;
  readonly root: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "marbles-ergonomics-"));
  roots.push(root);
  const config = join(root, ".foundry/marbles");
  await mkdir(config, { recursive: true });
  for (const [name, contents] of Object.entries(files)) {
    await writeFile(join(config, name), contents);
  }
  return { config, root };
}

describe("authoring ergonomics", () => {
  it("routes step/workflow .config({ pool }) over file-level defineConfig({ pool }), throws on undeclared pools, and warns on no-op defineConfig", async () => {
    const { config, root } = await makeWorkspace({
      "index.ts": `
        import { defineConfig } from "@foundry.sh/marbles";
        export default defineConfig({ pools: { fast: 1, slow: 2 } });
      `,
      "noop-pool.ts": `
        import { defineConfig } from "@foundry.sh/marbles";
        export default defineConfig({ pool: "fast" });
      `,
      "work.ts": `
        import { defineConfig, step, workflow } from "@foundry.sh/marbles";
        export default defineConfig({ pool: "slow" });
        export const fileDefault = step("file-default").do(() => "from-file");
        export const stepOverride = step("step-override")
          .config({ pool: "fast" })
          .do(() => "from-step");
        export const wfOverride = workflow("wf-override")
          .config({ pool: "fast" })
          .next(fileDefault);
      `,
    });

    const printed: string[] = [];
    const opened = await openWorkspace(
      {
        artifacts: join(root, "artifacts"),
        config,
        marblesDir: join(root, "state"),
      },
      { cwd: root, print: (line) => printed.push(line) }
    );

    expect(
      opened.catalog.poolForDefinition("file-default"),
      "file-level pool fallback"
    ).toBe("slow");
    expect(
      opened.catalog.poolForDefinition("step-override"),
      "step .config({ pool }) overrides file-level pool"
    ).toBe("fast");
    expect(
      opened.catalog.poolForDefinition("wf-override"),
      "workflow .config({ pool }) overrides file-level pool"
    ).toBe("fast");
    expect(
      opened.catalog.warnings.some(
        (warning) =>
          warning.includes("noop-pool.ts") &&
          warning.includes('defineConfig({ pool: "fast" })')
      ),
      "no-op defineConfig({ pool }) warning"
    ).toBe(true);
    expect(
      printed.some(
        (line) =>
          line.includes("[source] warning:") &&
          line.includes("noop-pool.ts") &&
          line.includes("has no effect")
      ),
      "printed no-op warning"
    ).toBe(true);

    const engine = createEngine({
      catalog: opened.catalog,
      print: () => undefined,
      root,
      workspaceId: "ws-ergonomics",
    });
    try {
      await engine.start();
      const [fileRun, stepRun, wfRun] = await Promise.all([
        engine.launch("file-default", {}),
        engine.launch("step-override", {}),
        engine.launch("wf-override", {}),
      ]);
      await Promise.all([fileRun.result, stepRun.result, wfRun.result]);

      const byId = new Map(
        engine.executions.list().map((run) => [run.id, run.pool])
      );
      expect(byId.get(fileRun.id), "executed file-default pool").toBe("slow");
      expect(byId.get(stepRun.id), "executed step-override pool").toBe("fast");
      expect(byId.get(wfRun.id), "executed wf-override pool").toBe("fast");
    } finally {
      await engine.dispose();
    }

    expect(
      () =>
        Catalog.collect({
          exports: {
            bad: step("bad-step")
              .config({ pool: "typo" })
              .do(() => "x"),
          },
          file: "bad.ts",
        }),
      "undeclared step .config({ pool }) throws"
    ).toThrow('step "bad-step" (bad.ts): unknown pool "typo"');

    expect(
      () =>
        Catalog.collect({
          exports: {
            badWf: workflow("bad-wf")
              .config({ pool: "typo" })
              .next(step("ok").do(() => "x")),
          },
          file: "bad.ts",
        }),
      "undeclared workflow .config({ pool }) throws"
    ).toThrow('workflow "bad-wf" (bad.ts): unknown pool "typo"');

    const defaultsOnly = Catalog.collect({
      exports: { default: defineConfig({ sandbox: true }) },
      file: "index.ts",
    });
    expect(
      defaultsOnly.warnings.some((warning) =>
        warning.includes("execution defaults have no effect")
      ),
      "execution defaults with zero definitions warns"
    ).toBe(true);

    const defaultsWithWorkflow = Catalog.collect([
      {
        exports: { default: defineConfig({ sandbox: true }) },
        file: "index.ts",
      },
      {
        exports: { ping: step("ping").do(() => "pong") },
        file: "ping.ts",
      },
    ]);
    expect(
      defaultsWithWorkflow.warnings,
      "workspace-wide execution defaults with definitions in sibling file do not warn"
    ).toEqual([]);

    expect(() => step("bad").config({ pool: "" })).toThrow("non-blank");
    expect(() => workflow("bad").config({ pool: " fast " })).toThrow(
      "non-blank"
    );
  });

  it("allows omitting prompt on agent() with empty-string default and collision-free deterministic hashing across route, skills, settings, and mcp", async () => {
    const claudeA = agent({ provider: "claude-code" });
    const claudeB = agent({ provider: "claude-code" });
    const codex = agent({ provider: "codex" });
    const claudeSonnet = agent({
      model: "claude-sonnet-4-5",
      provider: "claude-code",
    });
    const claudeWithSkills = agent({
      provider: "claude-code",
      skills: skills.load(),
    });
    const tempZero = agent({
      provider: "claude-code",
      settings: { temperature: 0 },
    });
    const tempOne = agent({
      provider: "claude-code",
      settings: { temperature: 1 },
    });
    const mcpAlpha = agent({
      mcp: [
        {
          id: "alpha",
          transport: { command: "mcp-alpha", kind: "stdio" },
        },
      ],
      provider: "claude-code",
    });
    const mcpBeta = agent({
      mcp: [
        {
          id: "beta",
          transport: { command: "mcp-beta", kind: "stdio" },
        },
      ],
      provider: "claude-code",
    });
    const named = agent({ name: "plain-agent", provider: "claude-code" });
    const withPromptA = agent({
      prompt: "Review carefully.",
      provider: "claude-code",
    });
    const withPromptB = agent({
      prompt: "Review carefully.",
      provider: "codex",
    });

    expect(claudeA.prompt, "default prompt is empty string").toBe("");
    expect(claudeA.id, "identical config hashes deterministically").toBe(
      claudeB.id
    );
    expect(claudeA.id, "different providers do not collide").not.toBe(codex.id);
    expect(claudeA.id, "different models do not collide").not.toBe(
      claudeSonnet.id
    );
    expect(claudeA.id, "different skills do not collide").not.toBe(
      claudeWithSkills.id
    );
    expect(tempZero.id, "different settings do not collide").not.toBe(
      tempOne.id
    );
    expect(tempZero.id, "settings vs no-settings do not collide").not.toBe(
      claudeA.id
    );
    expect(mcpAlpha.id, "different mcp servers do not collide").not.toBe(
      mcpBeta.id
    );
    expect(mcpAlpha.id, "mcp vs no-mcp do not collide").not.toBe(claudeA.id);
    expect(named.id, "explicit name preserved").toBe("plain-agent");
    expect(named.prompt, "named prompt-less default").toBe("");
    expect(
      withPromptA.id,
      "existing prompt-based deterministic id preserved"
    ).toBe(withPromptB.id);
    expect(withPromptA.id, "prompted and prompt-less do not collide").not.toBe(
      claudeA.id
    );

    const built = await buildDefinition(claudeA);
    expect(built.prompt).toBe("");

    const catalog = Catalog.collect([
      tempZero,
      tempOne,
      mcpAlpha,
      mcpBeta,
      named,
    ]);
    expect(
      catalog.agents.size,
      "all distinct prompt-less agents register"
    ).toBe(5);
    expect(catalog.agents.has(tempZero.id)).toBe(true);
    expect(catalog.agents.has(tempOne.id)).toBe(true);
    expect(catalog.agents.has(mcpAlpha.id)).toBe(true);
    expect(catalog.agents.has(mcpBeta.id)).toBe(true);
    expect(catalog.agents.has("plain-agent")).toBe(true);
  });

  it("deduplicates cross-file imports cleanly without false-positive or false-negative unexported warnings", async () => {
    const { config, root } = await makeWorkspace({
      "a-shared.ts": `
        import { step, workflow } from "@foundry.sh/marbles";
        export const sharedStep = step("shared-step").do(() => "ok");
        export const sharedUnnamed = workflow().next(sharedStep);
      `,
      "consumer.ts": `
        import { schedule, workflow } from "@foundry.sh/marbles";
        import { pipeline, unnamedPipeline } from "./workflows";
        export const wrapper = workflow("wrapper").next(pipeline);
        export const weekend = schedule(pipeline).every("2h");
        export const alias = workflow("alias").next(unnamedPipeline);
        export const crossUnnamed = schedule(unnamedPipeline).every("5h");
      `,
      "workflows.ts": `
        import { schedule, step, workflow } from "@foundry.sh/marbles";
        export const greet = step("greet").do(() => "hello");
        export const pipeline = workflow("pipeline").next(greet);
        export const morning = schedule(pipeline).every("1h");
        export const unnamedPipeline = workflow().next(greet);
        export const evening = schedule(unnamedPipeline).every("3h");
      `,
      "z-consumer.ts": `
        import { schedule } from "@foundry.sh/marbles";
        import { sharedUnnamed } from "./a-shared";
        export const reverseOrder = schedule(sharedUnnamed).every("6h");
      `,
    });

    const cleanPrinted: string[] = [];
    const opened = await openWorkspace(
      {
        artifacts: join(root, "artifacts"),
        config,
        marblesDir: join(root, "state"),
      },
      { cwd: root, print: (line) => cleanPrinted.push(line) }
    );

    expect(opened.catalog.definitions.has("pipeline")).toBe(true);
    expect(opened.catalog.definitions.has("unnamedPipeline")).toBe(true);
    expect(opened.catalog.definitions.has("sharedUnnamed")).toBe(true);
    expect(opened.catalog.definitions.has("wrapper")).toBe(true);
    expect(opened.catalog.schedules.size).toBe(5);
    expect(
      cleanPrinted.filter((line) => line.includes("unexported")),
      "no false-positive unexported warnings for cross-file imports"
    ).toEqual([]);

    // Regression: genuinely unexported unnamed-target schedules with the same
    // cadence as an exported unnamed pipeline, two distinct unexported unnamed
    // schedules (must not collapse into 1), and unexported observer/monitor
    // sharing a name with exported ones must ALL warn.
    const second = await makeWorkspace({
      "consumer.ts": `
        import { schedule, workflow } from "@foundry.sh/marbles";
        import { pipeline, unnamedPipeline } from "./workflows";
        export const wrapper = workflow("wrapper").next(pipeline);
        export const weekend = schedule(pipeline).every("2h");
        export const alias = workflow("alias").next(unnamedPipeline);
        export const crossUnnamed = schedule(unnamedPipeline).every("5h");
      `,
      "workflows.ts": `
        import { monitor, observe, schedule, step, workflow } from "@foundry.sh/marbles";
        export const greet = step("greet").do(() => "hello");
        export const pipeline = workflow("pipeline").next(greet);
        export const morning = schedule(pipeline).every("1h");
        export const unnamedPipeline = workflow().next(greet);
        export const evening = schedule(unnamedPipeline).every("3h");

        export const exportedMonitor = monitor("https://example.com/health")
          .name("health")
          .every("1m")
          .do(() => "ok");
        export const exportedObserver = observe(workflow, () => undefined, { name: "audit" });

        // Two genuinely unexported unnamed-target schedules with the same cadence
        const hiddenA = workflow().next(step("hidden-a").do(() => 1));
        const hiddenB = workflow().next(step("hidden-b").do(() => 2));
        const forgottenA = schedule(hiddenA).every("3h");
        const forgottenB = schedule(hiddenB).every("3h");
        // Genuinely unexported monitor and observer sharing names with exported ones
        const forgottenMonitor = monitor("https://example.com/shadow")
          .name("health")
          .every("5m")
          .do(() => "shadow");
        const forgottenObserver = observe(workflow, () => undefined, { name: "audit" });
        void forgottenA;
        void forgottenB;
        void forgottenMonitor;
        void forgottenObserver;
      `,
    });

    const warnPrinted: string[] = [];
    await openWorkspace(
      {
        artifacts: join(second.root, "artifacts"),
        config: second.config,
        marblesDir: join(second.root, "state"),
      },
      { cwd: second.root, print: (line) => warnPrinted.push(line) }
    );

    const unexportedWarnings = warnPrinted.filter((line) =>
      line.includes("unexported")
    );
    expect(
      unexportedWarnings,
      "genuinely unexported declarations still warn"
    ).toHaveLength(1);
    expect(unexportedWarnings[0]).toContain("4 unexported declarations");
    expect(unexportedWarnings[0]).toContain("schedule, schedule");
    expect(unexportedWarnings[0]).toContain('monitor "health"');
    expect(unexportedWarnings[0]).toContain('observer "audit"');
  });
});
