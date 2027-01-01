import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  agent,
  artifact,
  defineConfig,
  monitor,
  observe,
  prompt,
  run,
  sandbox,
  schedule,
  skills,
  step,
  workflow,
  workspace,
} from "@foundry.sh/marbles";
import {
  Catalog,
  collectCatalog,
  defineWorkspace,
} from "@foundry.sh/marbles/lib";
import { defineProvider } from "@foundry.sh/marbles/providers";
import { claudeCode } from "@foundry.sh/marbles/providers/claude-code";
import { gateway } from "@foundry.sh/marbles/providers/gateway";
import { vercel } from "@foundry.sh/marbles/providers/vercel";
import { afterEach, describe, expect, it } from "vitest";
import type { InstanceRuntime } from "~/authoring/runtime";
import { releaseEngine, runLoadScope, setHost } from "~/authoring/runtime";
import {
  CommonJsModuleError,
  detectLoaderAdapter,
  openLoadSession,
  UnsupportedLoaderRuntimeError,
} from "~/workspace/loader";
import { openWorkspace } from "~/workspace/open";
import { testHome } from "./helpers/home";

const MARBLES_DIR = resolve(import.meta.dirname, "..");
const DIST_IMPORT = /(?:from|import)\s*["']([^"']+)["']/g;
const AMBIGUOUS_WORKSPACE = /Ambiguous|hosts 2/;

const cleanup: (() => void)[] = [];

afterEach(() => {
  for (const fn of cleanup.splice(0)) {
    fn();
  }
});

function stubRuntime(workspaceId: string): InstanceRuntime & {
  disposed: boolean;
  readonly executed: string[];
} {
  const executed: string[] = [];
  const runtime = {
    context: { cwd: "/", environment: {}, workspaceId },
    disposed: false,
    execute(definition: { readonly name?: string }) {
      executed.push(definition.name ?? "anonymous");
      return Promise.resolve(`ran:${workspaceId}`);
    },
    executed,
    workspaceId,
  };
  return runtime as unknown as InstanceRuntime & {
    disposed: boolean;
    readonly executed: string[];
  };
}

describe("portable authoring and export-based registration", () => {
  it("constructs pure declarations with zero global catalog mutation", () => {
    const build = step("build").do(() => "ok");
    const deploy = workflow("deploy").next(build);
    const reviewer = agent({ prompt: "Review code." });
    const extended = reviewer.extend({ provider: "codex" });
    const repo = workspace({ path: "./repo" });
    const box = sandbox({ image: "node:22" });
    const report = artifact({ name: "report", type: "markdown" });
    const nightly = schedule(deploy).every("1h");
    const watchSrc = monitor("src/**/*.ts").do(() => undefined);
    const onRun = observe(workflow, () => undefined, { name: "on-run" });
    const provider = defineProvider(vercel);
    const config = defineConfig({ pool: "fast", pools: { fast: 2 } });

    const collected = collectCatalog(
      defineWorkspace({
        agents: [extended, reviewer],
        artifacts: [report],
        config,
        definitions: [build, deploy],
        monitors: [watchSrc],
        observers: [onRun],
        providers: [provider],
        sandboxes: [box],
        schedules: [nightly],
        workspaces: [repo],
      })
    );

    expect([...collected.definitions.keys()].sort()).toEqual([
      "build",
      "deploy",
    ]);
    expect(collected.agentIdOf(reviewer)).toBe(collected.agentIdOf(extended));
    expect(collected.workspaces.has("./repo")).toBe(true);
    expect(collected.sandboxes.has(box.id)).toBe(true);
    expect(collected.artifacts.has(report.id)).toBe(true);
    expect(collected.schedules.size).toBe(1);
    expect(collected.monitors.size).toBe(1);
    expect(collected.observers.length).toBe(1);
    expect(collected.providers.has("vercel")).toBe(true);
    expect(collected.poolForDefinition(build)).toBe("fast");
  });

  it("infers names from exports, keeps sequential synthetic scopes distinct, and handles module namespaces", () => {
    const one = workflow().do(() => 1);
    const base = agent({ prompt: "Review." });
    const fast = base.extend({ provider: "codex" });

    const ns = Object.freeze({
      fast,
      kind: "step",
      name: "phantom",
      one,
      reviewer: base,
      [Symbol.toStringTag]: "Module",
    });

    const collected = collectCatalog({ exports: ns });
    expect([...collected.definitions.keys()]).toEqual(["one"]);
    expect([...collected.agents.keys()]).toEqual(["reviewer"]);
    expect(collected.agentIdOf(fast)).toBe("reviewer");

    const namedOne = step("one").do(() => 1);
    const namedTwo = step("two").do(() => 2);
    const sequential = new Catalog();
    sequential.collect(
      defineWorkspace({
        config: defineConfig({ pool: "fast", pools: { fast: 1 } }),
        definitions: [namedOne],
      })
    );
    sequential.collect(
      defineWorkspace({
        config: defineConfig({ pool: "slow", pools: { slow: 2 } }),
        definitions: [namedTwo],
      })
    );
    sequential.validate();
    expect(sequential.poolForDefinition(namedOne)).toBe("fast");
    expect(sequential.poolForDefinition(namedTwo)).toBe("slow");
  });

  it("exposes only the finalized authoring exports, folds skills.define, and accepts providers in defineConfig", async () => {
    const authoring = await import("@foundry.sh/marbles");
    expect(
      Object.keys(authoring).sort(),
      "top-level authoring exports"
    ).toEqual([
      "CommandError",
      "PromptError",
      "TaskError",
      "UsageError",
      "agent",
      "artifact",
      "bail",
      "budget",
      "budgetAccount",
      "defineConfig",
      "durable",
      "feed",
      "git",
      "isBudgetAccount",
      "isBudgetDeclaration",
      "models",
      "monitor",
      "observe",
      "parseGatewayBudget",
      "prompt",
      "run",
      "sandbox",
      "schedule",
      "skills",
      "step",
      "tasks",
      "usage",
      "workflow",
      "workspace",
      "worktree",
    ]);

    const review = skills.define({
      files: { "notes.md": "Check edge cases." },
      manifest:
        "---\nname: review\ndescription: Review diffs\n---\nBe concise.",
    });
    expect(review.name).toBe("review");
    expect(prompt`Use ${review}.`.text).toContain("review");

    const fromDefined = skills.load().add(review).pick("review");
    const fromSource = skills.none().add({
      manifest: "---\nname: inline\ndescription: Inline\n---\nCheck types.",
    });
    expect(fromDefined.ops[1]).toEqual({ kind: "skill", skill: review });
    expect(fromSource.ops[0]).toMatchObject({
      kind: "skill",
      skill: { description: "Inline", name: "inline" },
    });

    const shared = defineConfig({
      pool: "review",
      pools: { review: 2 },
      providers: [vercel, gateway, claudeCode],
    });
    const collected = Catalog.collect([
      { exports: { default: shared }, file: ".foundry/marbles/index.ts" },
      { exports: { default: shared }, file: ".foundry/marbles/other.ts" },
    ]);
    expect([...collected.providers.keys()].sort(), "config providers").toEqual([
      "gateway",
      "vercel",
    ]);

    const wrapped = defineProvider(vercel);
    const withWrapped = Catalog.collect([
      {
        exports: { default: defineConfig({ providers: [wrapped] }) },
        file: ".foundry/marbles/index.ts",
      },
    ]);
    expect(withWrapped.providers.has("vercel")).toBe(true);
    expect(withWrapped.hasCollected(wrapped)).toBe(true);

    expect(() =>
      Catalog.collect([
        {
          exports: { default: defineConfig({ providers: [vercel] }) },
          file: "a.ts",
        },
        {
          exports: { default: defineConfig({ providers: [vercel] }) },
          file: "b.ts",
        },
      ])
    ).toThrow('provider "vercel" already defined');

    expect(() =>
      Catalog.collect([
        {
          exports: {
            default: defineConfig({ providers: [{} as never] }),
          },
          file: ".foundry/marbles/index.ts",
        },
      ])
    ).toThrow("invalid Marbles config");
  });

  it("loads .foundry/marbles/index.ts first and filters workspace modules with include and exclude", async () => {
    const root = mkdtempSync(join(tmpdir(), "marbles-index-config-"));
    try {
      const marblesDir = join(root, ".foundry", "marbles");
      mkdirSync(join(marblesDir, "workflows", "drafts"), { recursive: true });

      writeFileSync(
        join(marblesDir, "index.ts"),
        `import { defineConfig, step } from "@foundry.sh/marbles";
import { vercel } from "@foundry.sh/marbles/providers/vercel";

export default defineConfig({
  exclude: ["workflows/drafts/", "workflows/skip.ts"],
  include: ["./workflows/**/*.ts", "daily.ts"],
  pools: { release: 1 },
  providers: [vercel],
});

export const indexStep = step("from-index").do(() => "index");
`
      );
      writeFileSync(
        join(marblesDir, "daily.ts"),
        `import { step } from "@foundry.sh/marbles";
export const daily = step("daily").do(() => "daily");
`
      );
      writeFileSync(
        join(marblesDir, "workflows", "release.ts"),
        `import { defineConfig, step } from "@foundry.sh/marbles";
export default defineConfig({ pool: "release" });
export const release = step("release").do(() => "release");
`
      );
      for (const skipped of [
        join(marblesDir, "ignored.ts"),
        join(marblesDir, "workflows", "skip.ts"),
        join(marblesDir, "workflows", "drafts", "wip.ts"),
      ]) {
        writeFileSync(
          skipped,
          `throw new Error("should not have loaded ${skipped}");\n`
        );
      }

      const home = testHome({ providers: false });
      const opened = await openWorkspace(
        {
          artifacts: home.layout.artifacts,
          config: marblesDir,
          marblesDir: home.layout.marblesDir,
        },
        { print: () => undefined }
      );

      expect(
        [...opened.catalog.definitions.keys()].sort(),
        "included definitions"
      ).toEqual(["daily", "from-index", "release"]);
      expect(opened.catalog.providers.has("vercel"), "index provider").toBe(
        true
      );
      expect(opened.catalog.poolForDefinition("release"), "sibling pool").toBe(
        "release"
      );

      writeFileSync(
        join(marblesDir, "index.ts"),
        `import { defineConfig, step } from "@foundry.sh/marbles";
export default defineConfig({ include: [] });
export const onlyIndex = step("only-index").do(() => "only");
`
      );
      const onlyIndexOpened = await openWorkspace(
        {
          artifacts: home.layout.artifacts,
          config: marblesDir,
          marblesDir: home.layout.marblesDir,
        },
        { print: () => undefined }
      );
      expect(
        [...onlyIndexOpened.catalog.definitions.keys()],
        "empty include keeps index.ts"
      ).toEqual(["only-index"]);

      writeFileSync(
        join(marblesDir, "index.ts"),
        `import { defineConfig } from "@foundry.sh/marbles";
export default defineConfig({ include: ["daily.ts"] });
`
      );
      writeFileSync(
        join(marblesDir, "daily.ts"),
        `import { defineConfig } from "@foundry.sh/marbles";
export default defineConfig({ exclude: ["ignored.ts"] });
`
      );
      await expect(
        openWorkspace(
          {
            artifacts: home.layout.artifacts,
            config: marblesDir,
            marblesDir: home.layout.marblesDir,
          },
          { print: () => undefined }
        )
      ).rejects.toThrow(
        `workspace-level options; configure them in ${join(marblesDir, "index.ts")}`
      );

      const standaloneFile = join(root, "standalone.ts");
      writeFileSync(
        standaloneFile,
        `import { defineConfig } from "@foundry.sh/marbles";
export default defineConfig({ include: ["daily.ts"] });
`
      );
      await expect(
        openWorkspace(
          {
            artifacts: home.layout.artifacts,
            config: standaloneFile,
            marblesDir: home.layout.marblesDir,
          },
          { print: () => undefined }
        )
      ).rejects.toThrow(
        "workspace-level options; move this configuration into a source directory with an index.ts file"
      );
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("isolates load scope from unrelated steps and routes post-load callbacks once hosted", async () => {
    let release!: () => void;
    const paused = new Promise<void>((done) => {
      release = done;
    });
    let ping!: ReturnType<ReturnType<typeof step>["do"]>;
    let scheduled!: Promise<unknown>;

    const loadPromise = runLoadScope({ workspaceId: "alpha" }, async () => {
      ping = step("ping").do(() => "pong");
      scheduled = new Promise<unknown>((done, fail) => {
        setTimeout(() => {
          run.invoke(ping).then(done, fail);
        }, 25);
      });
      await paused;
    });

    const unrelated = step("unrelated").do(() => "ok");
    release();
    await loadPromise;

    const alpha = stubRuntime("alpha");
    const beta = stubRuntime("beta");
    setHost(alpha);
    setHost(beta);
    cleanup.push(() => {
      alpha.disposed = true;
      beta.disposed = true;
      releaseEngine(alpha);
      releaseEngine(beta);
    });

    await expect(run.invoke(unrelated)).rejects.toThrow(AMBIGUOUS_WORKSPACE);
    await expect(scheduled).resolves.toBe("ran:alpha");
    expect(alpha.executed).toEqual(["ping"]);
    expect(beta.executed).toEqual([]);
  });

  it("keeps dist/index.js 100% portable and preserves CommandError and scope bridge across bundles", () => {
    const distDir = resolve(MARBLES_DIR, "dist");
    const visited = new Set<string>();
    const queue = [resolve(distDir, "index.js")];
    const imports: string[] = [];

    while (queue.length > 0) {
      const file = queue.pop();
      if (file === undefined || visited.has(file)) {
        continue;
      }
      visited.add(file);
      const content = readFileSync(file, "utf8");
      DIST_IMPORT.lastIndex = 0;
      let match = DIST_IMPORT.exec(content);
      while (match !== null) {
        const [, spec] = match;
        if (spec !== undefined) {
          if (spec.startsWith(".")) {
            queue.push(resolve(dirname(file), spec));
          } else {
            imports.push(spec);
          }
        }
        match = DIST_IMPORT.exec(content);
      }
    }

    expect(imports).not.toContain("effect");
    expect(imports).not.toContain("croner");
    expect(imports.some((spec) => spec.startsWith("node:"))).toBe(false);
    expect(imports.some((spec) => spec.includes("async_hooks"))).toBe(false);

    const root = mkdtempSync(join(tmpdir(), "marbles-dist-probe-"));
    try {
      const distLib = pathToFileURL(resolve(distDir, "lib.js")).href;
      const dir = join(root, ".foundry", "marbles");
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "main.ts"),
        `import { run, step } from "@foundry.sh/marbles";
import { CommandError } from "@foundry.sh/marbles/lib";
const boom = step("boom").exec("false");
const inner = step("inner").do(() => run.id);
export const check = step("check").do(async () => {
  await import(${JSON.stringify(`${distLib}?copy=2`)});
  const nestedRunId = await run.invoke(inner);
  let instanceofOk = false;
  try {
    await run.invoke(boom);
  } catch (error) {
    instanceofOk = error instanceof CommandError;
  }
  return {
    hasRunId: typeof run.id === "string" && run.id.length > 0,
    instanceofOk,
    nestedHasRunId: typeof nestedRunId === "string" && nestedRunId.length > 0,
  };
});
`
      );
      const home = testHome({ providers: false });
      const output = execFileSync(
        "node",
        [resolve(MARBLES_DIR, "dist/cli.js"), "trigger", "check"],
        { cwd: root, encoding: "utf8", env: home.env, timeout: 30_000 }
      );
      expect(output).toContain('"hasRunId": true');
      expect(output).toContain('"instanceofOk": true');
      expect(output).toContain('"nestedHasRunId": true');
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  }, 45_000);

  it("loads .ts workspaces on Node and Bun, handles symlinked CJS siblings, refuses local CJS, and detects loader adapters", async () => {
    expect(detectLoaderAdapter({ registerHooks: () => undefined })).toBe(
      "node"
    );
    expect(detectLoaderAdapter({ bunPlugin: () => undefined })).toBe("bun");
    expect(() => detectLoaderAdapter({})).toThrow(
      UnsupportedLoaderRuntimeError
    );

    const root = mkdtempSync(join(tmpdir(), "marbles-cross-runtime-"));
    try {
      const siblingDir = join(root, "packages", "sibling");
      const appDir = join(root, "app");
      const marblesDir = join(appDir, ".foundry", "marbles");
      const nodeModulesDir = join(appDir, "node_modules");
      mkdirSync(siblingDir, { recursive: true });
      mkdirSync(marblesDir, { recursive: true });
      mkdirSync(nodeModulesDir, { recursive: true });

      writeFileSync(
        join(siblingDir, "package.json"),
        JSON.stringify({
          main: "./index.js",
          name: "sibling",
          version: "1.0.0",
        })
      );
      writeFileSync(
        join(siblingDir, "index.js"),
        'module.exports = { label: "from-sibling" };\n'
      );
      symlinkSync(siblingDir, join(nodeModulesDir, "sibling"), "dir");

      writeFileSync(
        join(marblesDir, "_helper.ts"),
        "export const prefix = 'ok';\n"
      );
      writeFileSync(
        join(marblesDir, "main.ts"),
        `import { run, step } from "@foundry.sh/marbles";
import sibling from "sibling";
import { prefix } from "./_helper";
const privateHelper = step("private-helper").do(() => prefix);
export const check = step("check").do(async () => \`\${await run.invoke(privateHelper)}:\${sibling.label}\`);
`
      );

      const cjsFile = join(root, "bad.cjs");
      writeFileSync(cjsFile, "module.exports = {};\n");
      const commentedEntry = join(root, "commented.ts");
      writeFileSync(
        commentedEntry,
        `// import bad from "./bad.cjs";
/* import "./bad.cjs";
   import("./bad.cjs"); */
export const ok = "commented-cjs-ignored";
`
      );
      const regexEsmEntry = join(root, "regex-esm.js");
      writeFileSync(
        regexEsmEntry,
        `const require = createRequire(import.meta.url);
const fs = require("node:fs");
if (true) /[/*]/.test("x");
import { createRequire } from "node:module";
export const ok = Boolean(fs);
`
      );
      const session = await openLoadSession();
      try {
        await expect(session.importModule(cjsFile)).rejects.toThrow(
          CommonJsModuleError
        );
        const loaded = await session.importModule(commentedEntry);
        expect(loaded.ok).toBe("commented-cjs-ignored");
        const regexLoaded = await session.importModule(regexEsmEntry);
        expect(regexLoaded.ok).toBe(true);
      } finally {
        session.dispose();
      }

      const unrelatedImporter = join(root, "unrelated-importer.mjs");
      const unrelatedTarget = join(root, "unrelated-target.cjs");
      writeFileSync(
        unrelatedTarget,
        'module.exports = { source: "unrelated-cjs" };\n'
      );
      writeFileSync(
        unrelatedImporter,
        'import target from "./unrelated-target.cjs"; export const source = target.source;\n'
      );
      const unrelated = (await import(
        `${unrelatedImporter}?t=${String(Date.now())}`
      )) as { readonly source: string };
      expect(unrelated.source).toBe("unrelated-cjs");

      const printed: string[] = [];
      const home = testHome({ providers: false });
      await openWorkspace(
        {
          artifacts: home.layout.artifacts,
          config: marblesDir,
          marblesDir: home.layout.marblesDir,
        },
        { print: (line) => printed.push(line) }
      );
      expect(printed.some((line) => line.includes("unexported"))).toBe(false);

      const distCli = resolve(MARBLES_DIR, "dist/cli.js");
      for (const runtime of ["node", "bun"] as const) {
        const runHome = testHome();
        const output = execFileSync(runtime, [distCli, "trigger", "check"], {
          cwd: appDir,
          encoding: "utf8",
          env: runHome.env,
          timeout: 30_000,
        });
        expect(output).toContain("ok:from-sibling");
      }
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  }, 60_000);
});
