import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentPrincipal,
  agentPrincipalMatcher,
  HOST_APPROVER,
} from "@foundry/agents/authorization";
import {
  assertDriverEnforceable,
  type HarnessCapabilities,
  type HarnessPermissionProfile,
  type HarnessTurnDriver,
} from "@foundry/agents/harness";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import { Authorization } from "@foundry/authorization";
import { MemoryAuthorizationStore } from "@foundry/authorization/store/memory";
import { Models } from "@foundry/models";
import { createCodexDriver } from "@foundry/models/drivers/codex";
import {
  agent,
  defineConfig,
  skills,
  step,
  workflow,
} from "@foundry.sh/marbles";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Catalog } from "~/authoring/catalog";
import { configOf } from "~/authoring/config";
import type { Engine } from "~/lib/engine";
import {
  isPermissionProfile,
  resolvePermissionProfile,
  withUnresolvedDeny,
} from "~/lib/managers/permission-profiles";
import type { LocalDriverInput } from "~/lib/providers/plugins";
import { createSandboxSession } from "~/lib/sandbox";
import { operationSummary } from "~/lib/sandbox/interaction-prompts";
import { HarnessInteractions } from "~/lib/sandbox/interactions";
import { resources } from "~/mcp/resources";
import { createMcpServer } from "~/mcp/server";
import { BackgroundRuns } from "~/workspace/background-runs";
import { type TestEngineOptions, testEngine } from "./helpers/engine";

const engines: Engine[] = [];
const tempDirs: string[] = [];
const APPROVAL_BYPASS_PATTERN = /approv|deny|grant|answer/i;

afterEach(async () => {
  for (const engine of engines.splice(0)) {
    await engine.dispose();
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { force: true, recursive: true });
  }
});

const DRIVER_CAPS: HarnessCapabilities = {
  deferredApprovals: true,
  deferredQuestions: false,
  detach: false,
  enforcesApprovalHook: true,
  interruption: true,
  nativeAutoReview: false,
  nativeCodingTools: true,
  nativeQuestions: false,
  resume: true,
  steering: false,
  structuredOutput: false,
  supportedRuntimeModes: [
    "approval-required",
    "auto-accept-edits",
    "full-access",
  ],
};

interface RecordedDriverCall {
  readonly input: LocalDriverInput;
  readonly profile: HarnessPermissionProfile;
  readonly toolDecision: {
    readonly behavior: "allow" | "deny";
    readonly message?: string;
  };
}

function createFakeLocalDriverEngine(options: {
  readonly askable?: boolean;
  readonly collect?: TestEngineOptions["collect"];
  readonly defaults?: TestEngineOptions["defaults"];
  readonly harness: string;
  readonly onToolRequest?: {
    readonly input: Record<string, unknown>;
    readonly toolName: string;
  };
  readonly provider?: string;
  readonly root?: string;
}) {
  const calls: RecordedDriverCall[] = [];
  const providerId = options.provider ?? options.harness;
  const models = new Models({
    providers: [
      {
        available: true,
        id: providerId,
        languageModel: () => {
          throw new Error("should use localDriver");
        },
        models: [
          { id: "test-model", kind: "text" as const, modelId: "test-model" },
        ],
      },
    ],
  });
  const engine = testEngine({
    askable: options.askable ?? true,
    ...(options.collect === undefined ? {} : { collect: options.collect }),
    ...(options.defaults === undefined ? {} : { defaults: options.defaults }),
    models,
    providers: {
      billingOf: () => undefined,
      close: () => Promise.resolve(),
      dialectOf: () => undefined,
      dialects: () => [],
      dispose: () => Promise.resolve(),
      executionOf: (id: string) =>
        id === providerId
          ? {
              env: {},
              harness: options.harness,
              localDriver: (input: LocalDriverInput): HarnessTurnDriver => ({
                capabilities: DRIVER_CAPS,
                id: options.harness,
                run(run) {
                  return Promise.resolve(
                    (async function* () {
                      const tool = options.onToolRequest ?? {
                        input: { file_path: "README.md" },
                        toolName: "Read",
                      };
                      const decision = await run.permission({
                        input: tool.input,
                        sessionId: run.sessionId,
                        signal: run.signal,
                        toolCallId: `tc-${calls.length + 1}`,
                        toolName: tool.toolName,
                      });
                      calls.push({
                        input,
                        profile: run.profile,
                        toolDecision:
                          decision.behavior === "allow"
                            ? { behavior: "allow" }
                            : { behavior: "deny", message: decision.message },
                      });
                      if (decision.behavior === "allow") {
                        decision.release?.();
                        yield { id: "t-1", type: "text-start" as const };
                        yield {
                          id: "t-1",
                          text: `allowed:${tool.toolName}`,
                          type: "text-delta" as const,
                        };
                        yield { id: "t-1", type: "text-end" as const };
                      } else {
                        yield { id: "t-1", type: "text-start" as const };
                        yield {
                          id: "t-1",
                          text: `denied:${tool.toolName}`,
                          type: "text-delta" as const,
                        };
                        yield { id: "t-1", type: "text-end" as const };
                      }
                      yield {
                        finishReason: "stop" as const,
                        rawFinishReason: "stop",
                        totalUsage: {
                          inputTokenDetails: {
                            cacheReadTokens: undefined,
                            cacheWriteTokens: undefined,
                            noCacheTokens: undefined,
                          },
                          inputTokens: 1,
                          outputTokenDetails: {
                            reasoningTokens: undefined,
                            textTokens: undefined,
                          },
                          outputTokens: 1,
                          totalTokens: 2,
                        },
                        type: "finish" as const,
                      };
                    })()
                  );
                },
              }),
            }
          : undefined,
      identityOf: (id: string) => id,
      implementationOf: () => undefined,
      instanceOf: () => undefined,
      list: () => [],
      reasonFor: () => undefined,
      require: () => undefined,
      undefinedProvider: () => undefined,
      usageOf: () => undefined,
      watch: () => () => undefined,
    } as never,
    ...(options.root === undefined ? {} : { root: options.root }),
    sessions: new MemorySessionStore(),
  });
  engines.push(engine);
  return { calls, engine };
}

describe("PR 2: permissions, approvals, and skill isolation", () => {
  it("resolves portable capability profiles and named presets across harnesses while keeping allowedTools as an escape hatch", () => {
    const claudeReadOnly = resolvePermissionProfile("read-only", {
      harness: "claude-code",
    });
    expect(claudeReadOnly.allowedTools, "claude-code read-only").toEqual(
      expect.arrayContaining(["Read", "Glob", "Grep"])
    );
    expect(
      claudeReadOnly.allowedTools,
      "claude-code read-only excludes shell"
    ).not.toContain("Bash");
    expect(
      claudeReadOnly.unresolved,
      "read-only fails fast on unresolved"
    ).toBe("deny");

    const antigravityReadOnly = resolvePermissionProfile("read-only", {
      harness: "antigravity",
    });
    expect(antigravityReadOnly.allowedTools, "antigravity read-only").toEqual(
      expect.arrayContaining([
        "read_file",
        "list_dir",
        "find_by_name",
        "grep_search",
      ])
    );
    expect(antigravityReadOnly.allowedTools).not.toContain("run_command");

    const codexEdit = resolvePermissionProfile(
      {
        allow: ["read", "edit", "shell"],
        allowedTools: ["custom_escape_tool"],
      },
      { harness: "codex" }
    );
    expect(codexEdit.allowedTools, "codex capabilities + escape hatch").toEqual(
      expect.arrayContaining([
        "Read",
        "Edit",
        "Write",
        "fileChange",
        "Bash",
        "shell",
        "custom_escape_tool",
      ])
    );

    const cursorRead = resolvePermissionProfile(
      { allow: ["read", "search"] },
      { harness: "cursor" }
    );
    expect(cursorRead.allowedTools, "cursor read+search").toEqual(
      expect.arrayContaining(["Read", "Glob", "Grep", "read", "glob", "grep"])
    );

    expect(
      configOf("marbles.config.ts", defineConfig({ profile: "read-only" }))
        ?.profile,
      "defineConfig accepts preset string"
    ).toBe("read-only");
    expect(
      configOf(
        "marbles.config.ts",
        defineConfig({
          profile: { allow: ["read", "search"], unresolved: "deny" },
        })
      )?.profile,
      "defineConfig accepts portable capability profile"
    ).toEqual({ allow: ["read", "search"], unresolved: "deny" });

    expect(withUnresolvedDeny("edit")).toEqual({
      preset: "edit",
      unresolved: "deny",
    });
  });

  it("propagates step and workflow .config({ profile }) into both agent.generate() and agent.session() without sandboxes", async () => {
    const reader = agent({
      name: "reader",
      prompt: "Inspect files.",
      provider: "claude-code",
    });

    const inspectGenerate = step("inspect-generate")
      .config({ profile: "read-only" })
      .do(async () => {
        const reply = await reader.generate("Read README");
        return reply.text;
      });

    const inspectSession = step("inspect-session")
      .config({
        profile: {
          allow: ["read", "shell"],
          unresolved: "deny",
        },
      })
      .do(async () => {
        const session = await reader.session();
        const reply = await session.generate("Run command");
        return reply.text;
      });

    const overrideSession = step("override-session")
      .config({ profile: "read-only" })
      .do(async () => {
        const session = await reader.session({
          profile: { allow: ["shell"], unresolved: "deny" },
        });
        const reply = await session.generate("Run command with override");
        return reply.text;
      });

    const inheritedWorkflow = workflow("inherited-workflow")
      .config({ profile: "read-only" })
      .build(async () => {
        const child = step("child-read").do(async () => {
          const reply = await reader.generate("Inherited read");
          return reply.text;
        });
        return await child();
      });

    // 1. Read tool allowed by step .config({ profile: "read-only" }) in agent.generate() and workflow inheritance
    const readRun = createFakeLocalDriverEngine({
      askable: true,
      collect: [inspectGenerate, inheritedWorkflow],
      harness: "claude-code",
      onToolRequest: { input: { file_path: "README.md" }, toolName: "Read" },
    });
    await readRun.engine.start();
    const genResult = await readRun.engine.run("inspect-generate", {});
    expect(
      genResult,
      "step .config({ profile }) reaches agent.generate()"
    ).toBe("allowed:Read");
    expect(readRun.calls[0]?.profile.allowedTools).toContain("Read");
    expect(readRun.calls[0]?.profile.unresolved).toBe("deny");

    const wfResult = await readRun.engine.run("inherited-workflow", {});
    expect(
      wfResult,
      "workflow .config({ profile }) inherits into child step"
    ).toBe("allowed:Read");

    // 2. Bash tool allowed by step .config({ profile: { allow: ["read", "shell"] } }) in agent.session()
    //    and explicit agent.session({ profile }) overrides step .config({ profile })
    const shellRun = createFakeLocalDriverEngine({
      askable: true,
      collect: [inspectSession, overrideSession],
      harness: "claude-code",
      onToolRequest: { input: { command: "git status" }, toolName: "Bash" },
    });
    await shellRun.engine.start();
    const sessionResult = await shellRun.engine.run("inspect-session", {});
    expect(
      sessionResult,
      "step .config({ profile }) reaches agent.session()"
    ).toBe("allowed:Bash");

    const overrideResult = await shellRun.engine.run("override-session", {});
    expect(
      overrideResult,
      "explicit agent.session({ profile }) overrides step profile"
    ).toBe("allowed:Bash");

    // 3. Antigravity read_file allowed by portable "read-only" preset without stalling
    const agyReader = agent({
      name: "agy-reader",
      prompt: "Inspect files.",
      provider: "antigravity",
    });
    const agyStep = step("agy-read")
      .config({ profile: "read-only" })
      .do(async () => (await agyReader.generate("Read file")).text);
    const agyRun = createFakeLocalDriverEngine({
      askable: true,
      collect: [agyStep],
      harness: "antigravity",
      onToolRequest: { input: { path: "README.md" }, toolName: "read_file" },
    });
    await agyRun.engine.start();
    expect(
      await agyRun.engine.run("agy-read", {}),
      "portable read-only maps to antigravity read_file"
    ).toBe("allowed:read_file");
  });

  it("surfaces blocked approval state over MCP (read-only) and fails fast on unattended non-interactive dispatches", async () => {
    // 1. Verify MCP server exposes no approve/deny bypass tool
    const server = createMcpServer({
      connect: () => Promise.reject(new Error("unused")),
    });
    const registeredToolNames = Object.keys(
      (server as unknown as { _registeredTools: Record<string, unknown> })
        ._registeredTools
    );
    expect(
      registeredToolNames.filter((name) => APPROVAL_BYPASS_PATTERN.test(name)),
      "MCP exposes no approval/deny bypass tools"
    ).toEqual([]);

    // 2. Interactive daemon (askable: true): dispatched agent stalls on Bash approval,
    //    MCP get & list report status: "awaiting_approval" + pendingApproval summary,
    //    and human approval via engine.answer() unblocks the run.
    const interactive = createFakeLocalDriverEngine({
      askable: true,
      harness: "claude-code",
      onToolRequest: {
        input: { command: "rm -rf build", key: "SYNTHETIC_PRIVATE_KEY" },
        toolName: "Bash",
      },
    });
    const catalog = new Catalog();
    catalog.agents.set("worker", {
      id: "worker",
      kind: "agent",
      prompt: "Run tasks.",
      provider: "claude-code",
    });
    const jobs = new BackgroundRuns(interactive.engine, catalog);
    await interactive.engine.start();

    const started = await jobs.start({
      agent: "worker",
      prompt: "Clean build",
    });

    // Wait for the agent to hit the live approval prompt
    await vi.waitFor(async () => {
      const info = await jobs.get(started.runId);
      expect(info.status).toBe("awaiting_approval");
    });

    // Read through the real MCP resources projection layer
    const mcpRead = resources(
      async () => ({
        close: () => undefined,
        command: (async (method: string, input: Record<string, unknown>) => {
          if (method === "runs.get") {
            return {
              item: {
                ...(await jobs.get(String(input.id))),
                workspaceId: "ws-1",
              },
            };
          }
          if (method === "runs.list") {
            const page = await jobs.list(
              input.query as Parameters<BackgroundRuns["list"]>[0]
            );
            return {
              ...page,
              items: page.items.map((item) => ({
                ...item,
                workspaceId: "ws-1",
              })),
            };
          }
          if (method === "workspaces.resolve") {
            return {
              workspace: {
                entry: { id: "ws-1" },
                kind: "recorded",
              },
            };
          }
          if (method === "workspaces.list") {
            return {
              items: [
                {
                  config: null,
                  id: "ws-1",
                  root: process.cwd(),
                  state: "ready",
                },
              ],
              total: 1,
            };
          }
          throw new Error(`unexpected command ${method}`);
        }) as never,
      }),
      {}
    );

    const got = await mcpRead.get({
      id: started.runId,
      resource: "run",
      workspace: "ws-1",
    });
    expect(
      got.item,
      "mcp get reports awaiting_approval + redacted pendingApproval"
    ).toMatchObject({
      id: started.runId,
      pendingApproval: {
        agentId: "worker",
        inputSummary: expect.stringContaining("rm -rf build"),
        requestId: expect.any(String),
        sessionId: started.session?.id,
        toolName: "Bash",
      },
      status: "awaiting_approval",
    });
    const pendingSummary = (
      got.item as {
        readonly pendingApproval?: { readonly inputSummary?: string };
      }
    ).pendingApproval?.inputSummary;
    expect(pendingSummary, "secret key value is redacted").toContain(
      "key: [redacted]"
    );
    expect(pendingSummary, "raw secret never leaks").not.toContain(
      "SYNTHETIC_PRIVATE_KEY"
    );
    expect(
      pendingSummary?.length ?? 0,
      "inputSummary is capped at 200 chars"
    ).toBeLessThanOrEqual(200);

    const listedAll = await mcpRead.list({
      resource: "runs",
      workspace: "ws-1",
    });
    expect(
      listedAll.items,
      "mcp list reports awaiting_approval"
    ).toContainEqual(
      expect.objectContaining({
        id: started.runId,
        pendingApproval: expect.objectContaining({ toolName: "Bash" }),
        status: "awaiting_approval",
      })
    );

    const listedRunning = await mcpRead.list({
      filter: { status: "running" },
      resource: "runs",
      workspace: "ws-1",
    });
    expect(
      listedRunning.items,
      "mcp list with status: running also matches awaiting_approval"
    ).toContainEqual(
      expect.objectContaining({
        id: started.runId,
        status: "awaiting_approval",
      })
    );

    const listedFiltered = await mcpRead.list({
      filter: { status: "awaiting_approval" },
      resource: "runs",
      workspace: "ws-1",
    });
    expect(
      listedFiltered.items,
      "mcp list filters by status: awaiting_approval"
    ).toHaveLength(1);

    // Human approves via feed (TUI/CLI path)
    const feedEntries = await interactive.engine.feed();
    const approvalEntry = feedEntries.find(
      (entry) =>
        entry.input?.mode === "approval" && entry.input.status === "open"
    );
    expect(approvalEntry, "open approval entry in feed").toBeDefined();
    if (!approvalEntry) {
      throw new Error("expected open approval entry in feed");
    }
    await interactive.engine.answer(approvalEntry.id, {
      choice: "Approve once",
    });

    await vi.waitFor(async () => {
      const done = await jobs.get(started.runId);
      expect(done.status, done.error ?? "run status").toBe("completed");
    });
    const completed = await mcpRead.get({
      id: started.runId,
      resource: "run",
      workspace: "ws-1",
    });
    expect(
      completed.item,
      "completed run clears pendingApproval"
    ).toMatchObject({
      id: started.runId,
      status: "completed",
      text: "allowed:Bash",
    });
    expect(completed.item).not.toHaveProperty("pendingApproval");

    // 3. Unattended / non-interactive dispatch (askable: false): fails fast with unresolved: "deny"
    const unattended = createFakeLocalDriverEngine({
      askable: false,
      harness: "claude-code",
      onToolRequest: { input: { command: "echo hi" }, toolName: "Bash" },
    });
    const unattendedJobs = new BackgroundRuns(unattended.engine, catalog);
    await unattended.engine.start();
    const unattendedRun = await unattendedJobs.start({
      agent: "worker",
      prompt: "Try bash unattended",
    });
    await vi.waitFor(async () => {
      const done = await unattendedJobs.get(unattendedRun.runId);
      expect(done.status).toBe("completed");
    });
    expect(
      unattended.calls[0]?.profile.unresolved,
      "unattended dispatch enforces unresolved: deny"
    ).toBe("deny");
    expect(
      unattended.calls[0]?.toolDecision.behavior,
      "unattended dispatch denies unapproved tool immediately"
    ).toBe("deny");
  });

  it("propagates explicitSkills isolation flag for skills.load().pick(...) into Codex and Antigravity local drivers", async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "marbles-skills-iso-"));
    tempDirs.push(workspaceRoot);
    await mkdir(join(workspaceRoot, ".agents", "skills", "alpha"), {
      recursive: true,
    });
    await mkdir(join(workspaceRoot, ".agents", "skills", "beta"), {
      recursive: true,
    });
    await writeFile(
      join(workspaceRoot, ".agents", "skills", "alpha", "SKILL.md"),
      "---\nname: alpha\ndescription: Alpha skill\n---\nAlpha body\n"
    );
    await writeFile(
      join(workspaceRoot, ".agents", "skills", "beta", "SKILL.md"),
      "---\nname: beta\ndescription: Beta skill\n---\nBeta body\n"
    );

    const codexPicked = agent({
      name: "codex-picked",
      prompt: "Use picked skills.",
      provider: "codex",
      skills: skills.load().pick("alpha"),
    });
    const codexUnscoped = agent({
      name: "codex-unscoped",
      prompt: "No explicit skills.",
      provider: "codex",
    });
    const codexStep = step("codex-skills-check")
      .config({ profile: "read-only" })
      .do(async () => {
        await codexPicked.generate("Go");
        await codexUnscoped.generate("Go");
        return "ok";
      });

    const codexRun = createFakeLocalDriverEngine({
      askable: false,
      collect: [codexStep],
      harness: "codex",
      onToolRequest: { input: { file_path: "README.md" }, toolName: "Read" },
      root: workspaceRoot,
    });
    await codexRun.engine.start();
    await codexRun.engine.run("codex-skills-check", {});

    expect(
      codexRun.calls[0]?.input.explicitSkills,
      "picked skills sets explicitSkills: true on codex driver"
    ).toBe(true);
    expect(
      codexRun.calls[0]?.input.instructions,
      "only picked skill alpha is in instructions"
    ).toContain("alpha");
    expect(
      codexRun.calls[0]?.input.instructions,
      "unpicked skill beta is excluded from instructions"
    ).not.toContain("beta");
    expect(
      codexRun.calls[1]?.input.explicitSkills,
      "unscoped agent omits explicitSkills"
    ).toBeUndefined();

    // Same check for Antigravity
    const agyPicked = agent({
      name: "agy-picked",
      prompt: "Use picked skills.",
      provider: "antigravity",
      skills: skills.load().pick("alpha"),
    });
    const agyStep = step("agy-skills-check")
      .config({ profile: "read-only" })
      .do(async () => {
        await agyPicked.generate("Go");
        return "ok";
      });

    const agyRun = createFakeLocalDriverEngine({
      askable: false,
      collect: [agyStep],
      harness: "antigravity",
      onToolRequest: { input: { path: "README.md" }, toolName: "read_file" },
      root: workspaceRoot,
    });
    await agyRun.engine.start();
    await agyRun.engine.run("agy-skills-check", {});

    expect(
      agyRun.calls[0]?.input.explicitSkills,
      "picked skills sets explicitSkills: true on antigravity driver"
    ).toBe(true);
    expect(agyRun.calls[0]?.input.instructions).toContain("alpha");
    expect(agyRun.calls[0]?.input.instructions).not.toContain("beta");
  });

  it("enforces read-only security boundary against pre-existing grants, native-routing modes, Codex preflight, and typos", async () => {
    // 1. Strict validation rejects typo keys loudly
    expect(
      isPermissionProfile({ dissallowedTools: ["Bash"] }),
      "typo key dissallowedTools rejected"
    ).toBe(false);
    expect(
      isPermissionProfile({ alow: ["read"] }),
      "typo key alow rejected"
    ).toBe(false);
    expect(() =>
      configOf("marbles.config.ts", {
        profile: { dissallowedTools: ["Bash"] },
      })
    ).toThrow("invalid Marbles config");
    expect(() => resolvePermissionProfile({ alow: ["read"] } as never)).toThrow(
      'unknown permission profile key "alow"'
    );

    // 2. Reject combining read-only / unresolved: deny with native-routing modes
    expect(() =>
      resolvePermissionProfile("read-only", {
        harness: "claude-code",
        requestedRuntimeMode: "full-access",
      })
    ).toThrow('cannot be combined with runtimeMode "full-access"');
    expect(() =>
      resolvePermissionProfile(
        { preset: "read-only", runtimeMode: "auto" },
        { harness: "claude-code" }
      )
    ).toThrow('cannot be combined with runtimeMode "auto"');
    expect(() =>
      resolvePermissionProfile(
        { deny: ["shell"], runtimeMode: "full-access" },
        { harness: "codex" }
      )
    ).toThrow('cannot be combined with runtimeMode "full-access"');

    // 3. Pre-existing persistent Bash grant does NOT bypass "read-only"
    const reader = agent({
      name: "reader",
      prompt: "Read only.",
      provider: "claude-code",
    });
    const readOnlyStep = step("ro-vs-grant")
      .config({ profile: "read-only" })
      .do(async () => (await reader.generate("Try Bash")).text);
    const readOnlySessionFullAccess = step("ro-vs-full-access")
      .config({ profile: "read-only" })
      .do(async () => {
        await reader.session({ runtimeMode: "full-access" });
        return "unreachable";
      });
    const run = createFakeLocalDriverEngine({
      askable: true,
      collect: [readOnlyStep, readOnlySessionFullAccess],
      harness: "claude-code",
      onToolRequest: { input: { command: "rm -rf /" }, toolName: "Bash" },
    });
    await run.engine.start();
    // Pre-grant persistent Bash (simulating earlier "Allow future runs")
    await run.engine.authorization.grant({
      canDelegate: true,
      holder: agentPrincipalMatcher("reader"),
      issuer: HOST_APPROVER,
      reason: "Earlier allow future runs",
      requestedBy: agentPrincipal("reader"),
      scope: {
        action: "tool.call",
        target: { kind: "exact", value: "bash" },
      },
    });
    const outcome = await run.engine.run("ro-vs-grant", {});
    expect(
      outcome,
      "read-only hard restriction overrides pre-existing persistent Bash grant"
    ).toBe("denied:Bash");
    expect(run.calls[0]?.profile.disallowedTools).toContain("Bash");

    await expect(
      run.engine.run("ro-vs-full-access", {}),
      "step read-only + agent.session({ runtimeMode: full-access }) is rejected"
    ).rejects.toThrow('cannot be combined with runtimeMode "full-access"');

    // 4. Codex read-only and deny: ["shell"] pass real assertDriverEnforceable without crashing
    const codexAuth = new Authorization({
      store: new MemoryAuthorizationStore(),
    });
    const codexDriver = createCodexDriver({
      agentId: "codex-ro",
      binPath: "codex",
      cwd: "/tmp",
      modelId: "gpt-5.3-codex",
      spawn: () => Promise.reject(new Error("unused")),
    });
    const codexReadOnly = resolvePermissionProfile("read-only", {
      harness: "codex",
    });
    expect(codexReadOnly.runtimeMode).toBe("approval-required");
    expect(codexReadOnly.unresolved).toBe("deny");
    expect(codexReadOnly.disallowedTools).toEqual([
      "Edit",
      "Write",
      "fileChange",
    ]);
    await expect(
      assertDriverEnforceable(codexDriver, {
        agentId: "codex-ro",
        attachedHostTools: [],
        authorization: codexAuth,
        hasCallerApprovalHook: false,
        profile: codexReadOnly,
        sessionId: "sess-codex-ro",
      }),
      "Codex read-only passes preflight without crashing"
    ).resolves.toBeUndefined();

    const codexDenyShell = resolvePermissionProfile(
      { allow: ["read"], deny: ["shell"] },
      { harness: "codex" }
    );
    expect(codexDenyShell.runtimeMode).toBe("approval-required");
    expect(codexDenyShell.unresolved).toBe("deny");
    expect(codexDenyShell.disallowedTools).toEqual([]);
    await expect(
      assertDriverEnforceable(codexDriver, {
        agentId: "codex-ro",
        attachedHostTools: [],
        authorization: codexAuth,
        hasCallerApprovalHook: false,
        profile: codexDenyShell,
        sessionId: "sess-codex-no-shell",
      }),
      "Codex deny: [shell] passes preflight without crashing"
    ).resolves.toBeUndefined();
  });

  it("caps/redacts restored deferred approvals and delegates using the parent session's resolved profile", async () => {
    // 1. Length cap and secret redaction on operationSummary
    const longCmd = `echo ${"a".repeat(300)}`;
    const capped = operationSummary({ command: longCmd }, 200);
    expect(capped.length, "operationSummary respects 200-char cap").toBe(200);
    expect(
      operationSummary({ key: "SYNTHETIC_PRIVATE_KEY" }, 200),
      "operationSummary redacts key field"
    ).toBe("key: [redacted]");

    // 2. HarnessInteractions.restore() surfaces restored pending approvals
    const authorization = new Authorization({
      store: new MemoryAuthorizationStore(),
    });
    const sessions = new MemorySessionStore();
    await authorization.request({
      holder: agentPrincipalMatcher("restored-agent"),
      reason: "Needs Bash",
      requestedBy: {
        ...agentPrincipal("restored-agent"),
        attributes: {
          approvalMode: "deferred",
          inputSummary: `key: SYNTHETIC_PRIVATE_KEY ${"x".repeat(300)}`,
          marblesSource: {
            definition: "worker",
            path: ["worker"],
            runId: "rn-restored-1",
          },
          recordSessionId: "sess-restored-1",
          toolCallId: "tc-restored-1",
          toolName: "Bash",
          toolSource: "harness",
        },
      },
      scope: {
        action: "tool.call",
        target: { kind: "exact", value: "bash" },
      },
      sessionId: "sess-restored-1",
    });
    const interactions = new HarnessInteractions({
      askable: true,
      authorization,
      feed: {
        publish: () => Promise.resolve("feed-1"),
        publishInput: () => Promise.resolve("feed-input-1"),
      } as never,
      sessions,
    });
    await interactions.restore();
    const restored = interactions.pendingApprovalFor({
      runId: "rn-restored-1",
    });
    expect(
      restored,
      "restored deferred approval is visible via pendingApprovalFor"
    ).toMatchObject({
      agentId: "restored-agent",
      sessionId: "sess-restored-1",
      toolName: "Bash",
    });
    expect(restored?.inputSummary).not.toContain("SYNTHETIC_PRIVATE_KEY");
    expect(restored?.inputSummary?.length ?? 0).toBeLessThanOrEqual(200);

    // 3. Sandbox delegation uses the parent session's resolved profile (preserving SCHEDULED_PROFILE base grants)
    const sandboxAuth = new Authorization({
      store: new MemoryAuthorizationStore(),
    });
    const sandboxSessions = new MemorySessionStore();
    let delegatedReadAllowed = false;
    const session = await createSandboxSession({
      agentId: "parent-agent",
      container: { env: {}, row: { nativeId: "native-1" } } as never,
      execution: {
        driver: ({ settings }) => ({
          capabilities: DRIVER_CAPS,
          id: "claude-code",
          run(run) {
            return Promise.resolve(
              (async function* () {
                if (settings.agentId === "parent-agent") {
                  const delegateTool = run.tools?.delegate;
                  if (delegateTool?.execute) {
                    await delegateTool.execute(
                      { task: "Read file", title: "child" },
                      {
                        abortSignal: run.signal,
                        context: undefined,
                        messages: [],
                        toolCallId: "tc-del",
                      }
                    );
                  }
                } else {
                  const decision = await run.permission({
                    input: { file_path: "README.md" },
                    sessionId: run.sessionId,
                    signal: run.signal,
                    toolCallId: "tc-child-read",
                    toolName: "Read",
                  });
                  delegatedReadAllowed = decision.behavior === "allow";
                  if (decision.behavior === "allow") {
                    decision.release?.();
                  }
                }
                yield { id: "t-1", type: "text-start" as const };
                yield { id: "t-1", text: "done", type: "text-delta" as const };
                yield { id: "t-1", type: "text-end" as const };
                yield {
                  finishReason: "stop" as const,
                  rawFinishReason: "stop",
                  totalUsage: {
                    inputTokenDetails: {
                      cacheReadTokens: undefined,
                      cacheWriteTokens: undefined,
                      noCacheTokens: undefined,
                    },
                    inputTokens: 1,
                    outputTokenDetails: {
                      reasoningTokens: undefined,
                      textTokens: undefined,
                    },
                    outputTokens: 1,
                    totalTokens: 2,
                  },
                  type: "finish" as const,
                };
              })()
            );
          },
        }),
        env: {},
        harness: "claude-code",
      },
      guests: {
        "claude-code": {
          authenticate: () => Promise.resolve({ apiKey: "k", kind: "apiKey" }),
          env: () => ({}),
          provisioning: "prebaked",
        } as never,
      },
      harness: "claude-code",
      hostCwd: process.cwd(),
      instructions: "Parent instructions",
      modelId: "claude-sonnet-4-6",
      options: {
        authority: { authorization: sandboxAuth },
        // Partial portable profile with no explicit allow/allowedTools: inherits Read/Glob/Grep from SCHEDULED_PROFILE
        profile: { mode: "scheduled" },
        sandbox: {} as never,
      },
      prepareGuest: () =>
        Promise.resolve({ environment: {}, executable: "claude" }),
      provider: "claude-code",
      sessionId: "sb-parent-1",
      signal: new AbortController().signal,
      store: sandboxSessions,
      write: () => undefined,
    });
    await session.stream("Delegate read").message;
    expect(
      delegatedReadAllowed,
      "delegated child inherits Read grant from parent's resolved SCHEDULED_PROFILE"
    ).toBe(true);
    await session.close?.();
  });
});
