import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { HarnessTurnDriver } from "@foundry/agents/harness";
import { defineSkill } from "@foundry/agents/skills";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import { Artifacts } from "@foundry/artifacts";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { Models, type Provider } from "@foundry/models";
import { type Dialect, PromptError, ref } from "@foundry/prompts";
import { claudeCode as claudeCodeDialect } from "@foundry/prompts/providers/claude-code";
import { codex as codexDialect } from "@foundry/prompts/providers/codex";
import { pi as piDialect } from "@foundry/prompts/providers/pi";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { step } from "~/authoring/builder";
import { prompt } from "~/authoring/index";
import { agent, sandbox, skills } from "~/authoring/resources";
import { dispose, setHost } from "~/authoring/runtime";
import { Engine } from "~/lib/engine";
import type { TurnExecutorRef } from "~/lib/managers/cli-harnesses";
import { ProviderConfiguration } from "~/lib/providers";
import type { ProviderPlugin } from "~/lib/providers/plugins";
import { MemoryProviderStore } from "~/lib/providers/store";
import { testEngine } from "../helpers/engine";
import { CLAUDE_CODE, CODEX, PI } from "../helpers/harnesses";
import { mockModels } from "../helpers/mock";

const engines: Engine[] = [];
const tempDirs: string[] = [];

function createDir(
  prefix: string,
  files: Readonly<Record<string, string>> = {}
) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  for (const [relativePath, content] of Object.entries(files)) {
    const full = join(dir, relativePath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

async function setupProviders(
  harnesses: readonly TurnExecutorRef[] = [CLAUDE_CODE, CODEX, PI]
): Promise<{
  readonly models: Models;
  readonly providers: ProviderConfiguration;
}> {
  const echo = mockModels(
    [...harnesses],
    ({ executor, prompt: system }) => `${executor.provider}||${system}`
  );
  const dialectById = new Map<string, Dialect>([
    ["claude-code", claudeCodeDialect],
    ["codex", codexDialect],
    ["pi", piDialect],
  ]);
  const plugins: ProviderPlugin<Record<string, never>>[] = echo.providers.map(
    (provider) => ({
      catalog: () => provider.models,
      create: () => ({
        dialect: dialectById.get(provider.id) ?? claudeCodeDialect,
        provider: provider as Provider,
      }),
      id: provider.id,
      label: provider.id,
      settings: z.object({}),
    })
  );
  const models = new Models();
  const providers = new ProviderConfiguration({
    environment: {},
    models,
    plugins,
    store: new MemoryProviderStore(),
  });
  await providers.initialize(
    plugins.map((plugin) => ({
      enabled: true,
      id: plugin.id,
      plugin: plugin.id,
    }))
  );
  return { models, providers };
}

afterEach(async () => {
  await Promise.all(engines.splice(0).map((engine) => engine.dispose()));
  await dispose();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

describe("workspace-scoped prompt resolution", () => {
  it("resolves workspace and home skills out of the box without manual scoping", async () => {
    const home = createDir("marbles-prompt-home-", {
      ".foundry/skills/global-helper/SKILL.md":
        "---\nname: global-helper\ndescription: Global helper\n---\nHelp globally.",
    });
    const root = createDir("marbles-prompt-ws-", {
      ".agents/skills/tdd/SKILL.md":
        "---\nname: tdd\ndescription: Test-driven development\n---\nWrite tests first.",
      ".claude/skills/custom-dir/SKILL.md":
        "---\nname: review-diff\ndescription: Review diffs\n---\nReview.",
      "AGENTS.md": "# Workspace",
    });
    const { models, providers } = await setupProviders();
    const engine = testEngine({
      home,
      models,
      print: () => undefined,
      providers,
      root,
    });
    engines.push(engine);
    setHost(engine);

    const claude = agent({
      model: "claude-code/opus",
      prompt: prompt`Use $tdd and $review-diff with $global-helper on @AGENTS.md.`,
    });
    const reply = await claude.generate("Start.");
    expect(reply.text).toContain(
      "Use /tdd and /review-diff with /global-helper on @AGENTS.md."
    );

    const missing = agent({
      model: "claude-code/opus",
      prompt: prompt`Use $does-not-exist.`,
    });
    await expect(missing.generate("Start.")).rejects.toThrow(PromptError);
  });

  it("respects explicit agent skill sets (pick, none, and inline defineSkill)", async () => {
    const root = createDir("marbles-prompt-explicit-skills-", {
      ".agents/skills/tdd/SKILL.md":
        "---\nname: tdd\ndescription: TDD\n---\nTDD.",
      ".agents/skills/ultracite/SKILL.md":
        "---\nname: ultracite\ndescription: Lint\n---\nLint.",
    });
    const { models, providers } = await setupProviders();
    const engine = testEngine({
      models,
      print: () => undefined,
      providers,
      root,
    });
    engines.push(engine);
    setHost(engine);

    const picked = agent({
      model: "claude-code/opus",
      prompt: prompt`Use $tdd.`,
      skills: skills.load().pick("tdd"),
    });
    expect((await picked.generate("Go.")).text).toContain("Use /tdd.");

    const unpicked = agent({
      model: "claude-code/opus",
      prompt: prompt`Use $ultracite.`,
      skills: skills.load().pick("tdd"),
    });
    await expect(unpicked.generate("Go.")).rejects.toThrow(PromptError);

    const noneAgent = agent({
      model: "claude-code/opus",
      prompt: prompt`Use $tdd.`,
      skills: skills.none(),
    });
    await expect(noneAgent.generate("Go.")).rejects.toThrow(PromptError);

    const inline = defineSkill({
      manifest: "---\nname: inline-only\ndescription: Inline\n---\nInline.",
    });
    const inlineAgent = agent({
      model: "codex/gpt-5.5",
      prompt: prompt`Use ${inline}.`,
      skills: skills.none().add(inline),
    });
    expect((await inlineAgent.generate("Go.")).text).toContain(
      "Use $inline-only."
    );
  });

  it("resolves files live against the active workspace and session cwd", async () => {
    const root = createDir("marbles-prompt-files-", {
      "src/app.ts": "export const app = 1;",
    });
    const alt = createDir("marbles-prompt-alt-", {
      ".agents/skills/alt-skill/SKILL.md":
        "---\nname: alt-skill\ndescription: Alt\n---\nAlt.",
      "alt-only.txt": "alt",
    });
    const { models, providers } = await setupProviders();
    const engine = testEngine({
      models,
      print: () => undefined,
      providers,
      root,
    });
    engines.push(engine);
    setHost(engine);

    const worker = agent({
      model: "claude-code/opus",
      prompt: prompt`Inspect @src/app.ts and @src/.`,
    });
    const session = await engine.agents.session(worker);
    await expect(
      session.generate(prompt`Now check @src/created-later.ts.`)
    ).rejects.toThrow(PromptError);

    writeFileSync(
      join(root, "src/created-later.ts"),
      "export const ok = true;"
    );
    const turn2 = await session.generate(
      prompt`Now check @src/created-later.ts.`
    );
    expect(turn2.text).toContain("Now check @src/created-later.ts.");

    const altAgent = agent({
      model: "claude-code/opus",
      prompt: prompt`Use $alt-skill on @alt-only.txt.`,
    });
    await expect(altAgent.generate("Go.")).rejects.toThrow(PromptError);

    const altSession = await engine.agents.session(altAgent, { cwd: alt });
    const altReply = await altSession.generate("Go.");
    expect(altReply.text).toContain("Use /alt-skill on @alt-only.txt.");
  });

  it("resolves catalog agents, file-based agents, .mcp.json servers, custom commands, and templates", async () => {
    const root = createDir("marbles-prompt-all-kinds-", {
      ".claude/agents/auditor.md":
        "---\nname: security-auditor\n---\nAudit security.",
      ".claude/commands/git/commit.md": "Commit staged changes.",
      ".codex/prompts/release.md": "Prepare a release.",
      ".mcp.json": JSON.stringify({
        mcpServers: {
          github: { command: "github-mcp" },
        },
      }),
    });
    const { models, providers } = await setupProviders();
    const reviewer = agent({
      model: "claude-code/opus",
      name: "reviewer",
      prompt: "Review changes.",
    });
    const engine = testEngine({
      collect: [reviewer],
      models,
      print: () => undefined,
      providers,
      root,
    });
    engines.push(engine);
    setHost(engine);

    const coordinator = agent({
      model: "claude-code/opus",
      prompt: prompt`/git:commit and ask ${reviewer} and @"security-auditor (agent)" using ${ref.mcp("github")}.`,
    });
    const reply = await coordinator.generate("Go.");
    expect(reply.text).toContain('/git:commit and ask @"reviewer (agent)"');
    expect(reply.text).toContain('@"security-auditor (agent)"');
    expect(reply.text).toContain('MCP server "github"');

    const unknownAgent = agent({
      model: "claude-code/opus",
      prompt: prompt`Ask @"ghost (agent)".`,
    });
    await expect(unknownAgent.generate("Go.")).rejects.toThrow(PromptError);

    const unknownMcp = agent({
      model: "claude-code/opus",
      prompt: prompt`Use ${ref.mcp("missing")}.`,
    });
    await expect(unknownMcp.generate("Go.")).rejects.toThrow(PromptError);

    const codexTemplate = agent({
      model: "codex/gpt-5.5",
      prompt: prompt`${ref.template("release")}`,
    });
    expect((await codexTemplate.generate("Go.")).text).toContain(
      "/prompts:release"
    );

    const missingTemplate = agent({
      model: "codex/gpt-5.5",
      prompt: prompt`${ref.template("nope")}`,
    });
    await expect(missingTemplate.generate("Go.")).rejects.toThrow(PromptError);
  });

  it("resolves workspace skills in sandbox sessions without falsely rejecting container-only files", async () => {
    const root = createDir("marbles-prompt-sandbox-", {
      ".agents/skills/tdd/SKILL.md":
        "---\nname: tdd\ndescription: TDD\n---\nTDD.",
    });
    const { models, providers } = await setupProviders([CLAUDE_CODE]);
    const engine = testEngine({
      models,
      print: () => undefined,
      providers,
      root,
    });
    engines.push(engine);
    setHost(engine);

    const box = sandbox({
      files: { "container-only.ts": "export const x = 1;" },
    });
    const worker = agent({
      model: "claude-code/opus",
      prompt: prompt`Use $tdd on @container-only.ts.`,
    });
    const inSandbox = step("in-sandbox").do(async () => {
      const started = await sandbox.start(box);
      const session = await worker.session({ sandbox: started });
      return (await session.generate("Go.")).text;
    });
    engine.define(inSandbox);
    await engine.start();
    const out = await engine.run("in-sandbox", undefined);
    expect(out).toContain("Use /tdd on @container-only.ts.");
  });

  it("works in a portable Engine without Node host promptSources", async () => {
    const { models, providers } = await setupProviders([CLAUDE_CODE]);
    const portable = new Engine({
      artifacts: new Artifacts({ store: new MemoryArtifactStore() }),
      containers: () => Promise.reject(new Error("no containers")),
      models,
      print: () => undefined,
      providers,
      root: "/virtual/workspace",
      sessions: new MemorySessionStore(),
      workspaceId: "portable-ws",
    });
    engines.push(portable);

    const worker = agent({
      model: "claude-code/opus",
      prompt: prompt`Use $anything on @virtual/file.ts.`,
    });
    const session = await portable.agents.session(worker);
    const reply = await session.generate("Go.");
    expect(reply.text).toContain("Use /anything on @virtual/file.ts.");
  });

  it("compiles prompt.skill definitions in each session's target harness dialect", async () => {
    const root = createDir("marbles-prompt-skill-dialect-", {
      "AGENTS.md": "# Workspace",
    });
    const captured = new Map<string, Record<string, string>>();
    const makeDriver = (id: string): HarnessTurnDriver => ({
      capabilities: {
        deferredApprovals: false,
        interruption: false,
        nativeAutoReview: false,
        nativeCodingTools: true,
        nativeQuestions: false,
        resume: false,
        steering: false,
        supportedRuntimeModes: ["auto"],
      },
      id,
      async run(run) {
        const loadSkill = run.tools?.load_skill?.execute;
        const loaded: Record<string, string> = {};
        if (loadSkill) {
          for (const name of ["review", "inline-skill"]) {
            const out = await loadSkill(
              { name },
              { context: {}, messages: [], toolCallId: `load-${name}` }
            );
            loaded[name] = String(out);
          }
        }
        captured.set(id, loaded);
        return {
          async *[Symbol.asyncIterator]() {
            yield { id: "t1", type: "text-start" as const };
            yield { id: "t1", text: `ok:${id}`, type: "text-delta" as const };
            yield { id: "t1", type: "text-end" as const };
            yield {
              finishReason: "stop" as const,
              rawFinishReason: undefined,
              totalUsage: {
                inputTokenDetails: {
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                  noCacheTokens: 1,
                },
                inputTokens: 1,
                outputTokenDetails: {
                  reasoningTokens: 0,
                  textTokens: 1,
                },
                outputTokens: 1,
                totalTokens: 2,
              },
              type: "finish" as const,
            };
          },
        };
      },
    });

    const echo = mockModels([CLAUDE_CODE, CODEX, PI], () => "ok");
    const dialectById = new Map<string, Dialect>([
      ["claude-code", claudeCodeDialect],
      ["codex", codexDialect],
      ["pi", piDialect],
    ]);
    const plugins: ProviderPlugin<Record<string, never>>[] = echo.providers.map(
      (provider) => ({
        catalog: () => provider.models,
        create: () => ({
          dialect: dialectById.get(provider.id) ?? claudeCodeDialect,
          execution: {
            env: {},
            harness: provider.id,
            localDriver: () => makeDriver(provider.id),
          },
          provider: provider as Provider,
        }),
        id: provider.id,
        label: provider.id,
        settings: z.object({}),
      })
    );
    const models = new Models();
    const providers = new ProviderConfiguration({
      environment: {},
      models,
      plugins,
      store: new MemoryProviderStore(),
    });
    await providers.initialize(
      plugins.map((plugin) => ({
        enabled: true,
        id: plugin.id,
        plugin: plugin.id,
      }))
    );

    const engine = testEngine({
      models,
      print: () => undefined,
      providers,
      root,
    });
    engines.push(engine);
    setHost(engine);

    const helperSkill = skills.define(
      prompt.skill`
---
name: helper
description: Helper skill
---
Help with @AGENTS.md.
`
    );
    const reviewSkill = skills.define({
      manifest: prompt.skill`
---
name: review
description: Review changes
---
${helperSkill} $ARGUMENTS
Read @AGENTS.md and run !\`git diff\`.
`,
    });
    const directEntrySkill = prompt.skill`
---
name: inline-skill
description: Passed directly to skills array
---
Run ${helperSkill} with $ARGUMENTS.
`;

    for (const executor of [CLAUDE_CODE, CODEX, PI]) {
      const worker = agent({
        model: `${executor.provider}/${executor.model}`,
        prompt: prompt`Use ${reviewSkill}.`,
        skills: [helperSkill, reviewSkill, directEntrySkill],
      });
      await worker.generate("Go.");
    }

    expect(captured.get("claude-code")?.review).toContain(
      "/helper $ARGUMENTS\nRead @AGENTS.md and run !`git diff`."
    );
    expect(captured.get("claude-code")?.["inline-skill"]).toContain(
      "Run /helper with $ARGUMENTS."
    );
    expect(captured.get("codex")?.review).toContain(
      "$helper $ARGUMENTS\nRead @AGENTS.md and run `git diff`."
    );
    expect(captured.get("pi")?.review).toContain(
      "/skill:helper $@\nRead @AGENTS.md and run `git diff`."
    );

    const brokenSkill = skills.define(
      prompt.skill`
---
name: broken
description: Skill with unknown reference
---
Use $does-not-exist here.
`
    );
    const brokenWorker = agent({
      model: `${CLAUDE_CODE.provider}/${CLAUDE_CODE.model}`,
      prompt: "Go.",
      skills: [brokenSkill],
    });
    await expect(brokenWorker.generate("Go.")).rejects.toThrow(
      'Skill "broken":'
    );
  });
});
