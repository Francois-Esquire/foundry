import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import {
  agentPrincipal,
  agentPrincipalMatcher,
  createMemoryAuthorization,
  HOST_APPROVER,
} from "@foundry/agents/authorization";
import {
  type ApprovalHook,
  applyHarnessProfile,
  type HarnessTurnDriver,
  type RuntimeMode,
} from "@foundry/agents/harness";
import type { McpClient } from "@foundry/agents/mcp";
import { Sessions } from "@foundry/agents/session";
import { defineSkill } from "@foundry/agents/skills";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import { Models } from "@foundry/models";
import { simulateReadableStream, tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { AgentDefinition } from "~/lib/definitions/types";
import type { AgentsDeps } from "~/lib/managers/agents";
import { AgentsManager } from "~/lib/managers/agents";
import type { Execution, LocalDriverInput } from "~/lib/providers/plugins";
import { testEngine } from "../helpers/engine";
import { CLAUDE_CODE, CODEX, PI } from "../helpers/harnesses";
import { mockModels } from "../helpers/mock";

const host = testEngine();

function baseDeps(): AgentsDeps {
  return {
    activities: host.activities,
    authorization: host.authorization,
    automations: host.automations,
    containerOf: () => {
      throw new Error("no sandbox");
    },
    cwd: "/tmp/project",
    defaultExecutor: () => CLAUDE_CODE,
    interactions: host.interactions,
    models: mockModels([CLAUDE_CODE, CODEX], () => "unused"),
    sessions: new MemorySessionStore(),
    skills: () => Promise.resolve([]),
    warn: () => undefined,
  };
}

function fakeMcpClient(
  id: string,
  handler: (value: string) => Promise<string> | string
): McpClient {
  const mcpTool = tool({
    description: "Echo from MCP",
    execute: async ({ text }: { text: string }) => await handler(text),
    inputSchema: z.object({ text: z.string() }),
  });
  return {
    close: vi.fn(async () => undefined),
    connect: vi.fn(async () => undefined),
    id,
    status: "connected",
    tools: () => ({ [`${id}__echo`]: mcpTool }),
  } as unknown as McpClient;
}

describe("local driver and control-plane routing", () => {
  const skill = defineSkill({
    manifest: [
      "---",
      "name: release-check",
      "description: Verify release checklists",
      "---",
      "Check every release invariant.",
    ].join("\n"),
  });

  function scriptedDriver(options: {
    readonly close?: () => Promise<void>;
    readonly id: string;
    readonly nativeAutoReview: boolean;
    readonly nativeQuestions: boolean;
    readonly supportedRuntimeModes: readonly RuntimeMode[];
    readonly onRun?: (
      run: Parameters<HarnessTurnDriver["run"]>[0]
    ) => Promise<void> | void;
  }): HarnessTurnDriver {
    return {
      capabilities: {
        deferredApprovals: true,
        interruption: true,
        nativeAutoReview: options.nativeAutoReview,
        nativeCodingTools: true,
        nativeQuestions: options.nativeQuestions,
        resume: true,
        steering: false,
        supportedRuntimeModes: options.supportedRuntimeModes,
      },
      ...(options.close === undefined ? {} : { close: options.close }),
      id: options.id,
      async run(run) {
        await options.onRun?.(run);
        return {
          async *[Symbol.asyncIterator]() {
            yield { id: "t1", type: "text-start" as const };
            yield {
              id: "t1",
              text: `ran:${options.id}`,
              type: "text-delta" as const,
            };
            yield { id: "t1", type: "text-end" as const };
            yield {
              finishReason: "stop" as const,
              rawFinishReason: "stop",
              totalUsage: {
                inputTokenDetails: {
                  cacheReadTokens: undefined,
                  cacheWriteTokens: undefined,
                  noCacheTokens: undefined,
                },
                inputTokens: 10,
                outputTokenDetails: {
                  reasoningTokens: undefined,
                  textTokens: undefined,
                },
                outputTokens: 5,
                totalTokens: 15,
              },
              type: "finish" as const,
            };
          },
        };
      },
    };
  }

  it.each([
    {
      executor: CLAUDE_CODE,
      nativeAutoReview: true,
      nativeQuestions: true,
      supportedRuntimeModes: [
        "approval-required",
        "auto-accept-edits",
        "auto",
        "full-access",
      ] as const,
    },
    {
      executor: CODEX,
      nativeAutoReview: true,
      nativeQuestions: true,
      supportedRuntimeModes: [
        "approval-required",
        "auto-accept-edits",
        "auto",
        "full-access",
      ] as const,
    },
    {
      executor: PI,
      nativeAutoReview: false,
      nativeQuestions: false,
      supportedRuntimeModes: [
        "approval-required",
        "auto-accept-edits",
        "full-access",
      ] as const,
    },
  ])(
    "routes local $executor.provider through createDriverSession with authorization, skills, MCP, approvals, and denied persistence",
    async ({
      executor,
      nativeAutoReview,
      nativeQuestions,
      supportedRuntimeModes,
    }) => {
      const store = new MemorySessionStore();
      const authorization = createMemoryAuthorization();
      const assertAccount = vi.fn();
      const mcpCalls: string[] = [];
      const capturedInputs: LocalDriverInput[] = [];
      const seenTools: string[][] = [];
      const seenRuntimeModes: (RuntimeMode | undefined)[] = [];
      const autoHookCalls: string[] = [];
      let allowAuto = true;
      const autoApprovalHook: ApprovalHook = (ctx) => {
        autoHookCalls.push(ctx.toolName);
        return allowAuto
          ? { decision: "allow", lifetime: "once" }
          : { decision: "defer", reason: "needs human review" };
      };

      let turnAction:
        | "skills-and-mcp"
        | "denied-skill"
        | "builtin-gate"
        | "defer-turn" = "skills-and-mcp";
      let skillListResult: unknown;
      let skillLoadResult: unknown;
      let mcpResult: unknown;
      let deniedSkillDecision: unknown;
      let builtinDecision: unknown;
      let deferredDecision: unknown;

      const execution: Execution = {
        assertAccount,
        env: { SCOPED_KEY: "isolated-value" },
        harness: executor.harness,
        localDriver: (input) => {
          capturedInputs.push(input);
          return scriptedDriver({
            id: executor.harness,
            nativeAutoReview,
            nativeQuestions,
            onRun: async (run) => {
              seenTools.push(Object.keys(run.tools ?? {}).sort());
              seenRuntimeModes.push(run.profile.runtimeMode);
              if (turnAction === "skills-and-mcp") {
                const listPermit = await run.permission({
                  input: {},
                  sessionId: run.sessionId,
                  signal: run.signal,
                  source: "skill",
                  toolCallId: "tc-list",
                  toolName: "list_skills",
                });
                expect(
                  listPermit.behavior,
                  "list_skills allowed by default grant"
                ).toBe("allow");
                skillListResult = await run.tools?.list_skills?.execute?.(
                  {},
                  { context: {}, messages: [], toolCallId: "tc-list" }
                );
                if (listPermit.behavior === "allow") {
                  listPermit.release?.();
                }

                const loadPermit = await run.permission({
                  input: { name: "release-check" },
                  sessionId: run.sessionId,
                  signal: run.signal,
                  source: "skill",
                  toolCallId: "tc-load",
                  toolName: "load_skill",
                });
                expect(
                  loadPermit.behavior,
                  "load_skill allowed by default grant"
                ).toBe("allow");
                skillLoadResult = await run.tools?.load_skill?.execute?.(
                  { name: "release-check" },
                  { context: {}, messages: [], toolCallId: "tc-load" }
                );
                if (loadPermit.behavior === "allow") {
                  loadPermit.release?.();
                }

                const mcpPermit = await run.permission({
                  input: { text: "hello-mcp" },
                  sessionId: run.sessionId,
                  signal: run.signal,
                  source: "mcp",
                  toolCallId: "tc-mcp",
                  toolName: "fixture__echo",
                });
                expect(
                  mcpPermit.behavior,
                  "mcp tool allowed via hook/approve"
                ).toBe("allow");
                mcpResult = await run.tools?.fixture__echo?.execute?.(
                  { text: "hello-mcp" },
                  { context: {}, messages: [], toolCallId: "tc-mcp" }
                );
                if (mcpPermit.behavior === "allow") {
                  mcpPermit.release?.();
                }
              } else if (turnAction === "denied-skill") {
                deniedSkillDecision = await run.permission({
                  input: { name: "release-check" },
                  sessionId: run.sessionId,
                  signal: run.signal,
                  source: "skill",
                  toolCallId: "tc-denied-skill",
                  toolName: "load_skill",
                });
                await run.onToolEvent({
                  agentId: "local-agent",
                  harness: executor.harness,
                  inputSummary: "fields: name",
                  outcome: "denied",
                  reason: "Blocked skill",
                  sessionId: run.sessionId,
                  toolCallId: "tc-denied-skill",
                  toolName: "load_skill",
                });
              } else if (turnAction === "builtin-gate") {
                builtinDecision = await run.permission({
                  input: { command: "rm -rf /tmp/test" },
                  sessionId: run.sessionId,
                  signal: run.signal,
                  source: "harness",
                  toolCallId: "tc-bash",
                  toolName: "Bash",
                });
                if (
                  builtinDecision &&
                  (builtinDecision as { behavior: string }).behavior === "allow"
                ) {
                  (builtinDecision as { release?: () => void }).release?.();
                }
              } else if (turnAction === "defer-turn") {
                deferredDecision = await run.permission({
                  input: { command: "deploy" },
                  sessionId: run.sessionId,
                  signal: run.signal,
                  source: "harness",
                  toolCallId: "tc-defer",
                  toolName: "Bash",
                });
              }
            },
            supportedRuntimeModes,
          });
        },
      };

      const d: AgentsDeps = {
        ...baseDeps(),
        authorization,
        autoApprovalHook,
        createMcpClient: (def) =>
          fakeMcpClient(def.id, (text) => {
            mcpCalls.push(text);
            return `mcp:${text}`;
          }),
        executionOf: () => execution,
        models: mockModels([executor], () => "unused-language-model"),
        sessions: store,
        skills: () => Promise.resolve([skill]),
      };
      const manager = new AgentsManager(d);
      const definition: AgentDefinition = {
        id: "local-agent",
        kind: "agent",
        mcp: [{ id: "fixture", transport: { command: "noop", kind: "stdio" } }],
        model: executor.model,
        prompt: "Work carefully.",
        provider: executor.provider,
      };

      try {
        await expect(
          manager.session(definition, { compaction: true }),
          "native CLI local session rejects compaction"
        ).rejects.toThrow("manage their own compaction");

        const approve = vi.fn(async () => ({
          approved: true,
          lifetime: "once" as const,
        }));
        const first = await manager.session(definition, {
          authority: { approve },
          cwd: "/custom/local/cwd",
        });
        expect(
          assertAccount,
          "assertAccount checked on local driver"
        ).toHaveBeenCalledTimes(1);
        expect(
          capturedInputs[0],
          "localDriver received scoped env and cwd"
        ).toMatchObject({
          agentId: "local-agent",
          cwd: "/custom/local/cwd",
          env: { SCOPED_KEY: "isolated-value" },
          modelId: executor.model,
        });
        expect(
          capturedInputs[0]?.instructions,
          "instructions include skill catalog rather than raw body"
        ).toContain("release-check");
        expect(capturedInputs[0]?.instructions).not.toContain(
          "Check every release invariant."
        );

        const firstReply = await first.generate("Run tools");
        expect(firstReply.text, "driver stream produced reply").toBe(
          `ran:${executor.harness}`
        );
        expect(skillListResult, "list_skills returned catalog").toEqual([
          { description: "Verify release checklists", name: "release-check" },
        ]);
        expect(skillLoadResult, "load_skill returned instructions").toContain(
          "Check every release invariant."
        );
        expect(mcpResult, "MCP tool executed").toBe("mcp:hello-mcp");
        expect(mcpCalls).toEqual(["hello-mcp"]);
        expect(approve, "human approve gated MCP tool").toHaveBeenCalledOnce();
        if (nativeQuestions) {
          expect(
            seenTools[0],
            "nativeQuestions harness omits duplicate ask_user"
          ).not.toContain("ask_user");
        } else {
          expect(
            seenTools[0],
            "non-nativeQuestions harness injects ask_user"
          ).toContain("ask_user");
        }

        await authorization.restrict({
          holder: agentPrincipalMatcher("local-agent"),
          kind: "deny",
          reason: "Skill denied by policy",
          scope: {
            action: "tool.call",
            target: { kind: "exact", value: "load_skill" },
          },
        });
        turnAction = "denied-skill";
        await first.generate("Try denied skill");
        expect(
          deniedSkillDecision,
          "deny restriction blocks skill even with default grant"
        ).toEqual({
          behavior: "deny",
          message: "Skill denied by policy",
        });

        turnAction = "builtin-gate";
        const autoSession = await manager.session(definition, {
          runtimeMode: "auto",
        });
        await autoSession.generate("Run builtin in auto mode");
        if (nativeAutoReview) {
          expect(
            seenRuntimeModes.at(-1),
            "nativeAutoReview harness preserves auto runtimeMode"
          ).toBe("auto");
          expect(
            autoHookCalls,
            "nativeAutoReview harness does not run gap-filler auto hook"
          ).toEqual([]);
        } else {
          expect(
            seenRuntimeModes.at(-1),
            "non-nativeAutoReview harness downgrades runtimeMode cleanly"
          ).toBe("auto-accept-edits");
          expect(
            autoHookCalls,
            "non-nativeAutoReview harness invokes autoApprovalHook gap-filler"
          ).toEqual(["Bash"]);
          expect(
            builtinDecision,
            "autoApprovalHook allowed builtin call"
          ).toMatchObject({ behavior: "allow" });
        }

        if (executor.harness === "codex") {
          await expect(
            manager.session(definition, {
              authority: {
                approvalHook: () => ({
                  decision: "deny",
                  reason: "caller policy denied bash",
                }),
              },
              runtimeMode: "auto",
            }),
            "Codex auto mode with caller approvalHook fails closed"
          ).rejects.toThrow("cannot enforce a caller approvalHook");
        } else {
          const callerDenySession = await manager.session(definition, {
            authority: {
              approvalHook: () => ({
                decision: "deny",
                reason: "caller policy denied bash",
              }),
            },
            runtimeMode: "auto",
          });
          await callerDenySession.generate("Caller deny overrides auto allow");
          expect(
            builtinDecision,
            "caller approvalHook deny overrides autoApprovalHook allow"
          ).toEqual({
            behavior: "deny",
            message: "caller policy denied bash",
          });
        }

        allowAuto = false;
        turnAction = "defer-turn";
        const deferSession = await manager.session(definition, {
          profile: {
            allowedTools: [],
            disallowedTools: [],
            maxSteps: 5,
            mode: "scheduled",
            runtimeMode: "auto",
            unresolved: "ask",
          },
        });
        await deferSession.generate("Defer builtin");
        expect(
          deferredDecision,
          "deferred approval returns deny+deferred+interrupt"
        ).toMatchObject({
          behavior: "deny",
          deferred: true,
          interrupt: true,
        });
        const pendingGrants = await authorization.listGrants({
          state: "pending",
        });
        expect(
          pendingGrants.length,
          "deferred approval persisted pending grant"
        ).toBeGreaterThan(0);

        const reloaded = await store.listMessages(first.ref.id);
        expect(
          reloaded.some((message) =>
            message.parts.some(
              (part) =>
                part.type === "harness_tool" &&
                part.event.toolCallId === "tc-denied-skill" &&
                part.event.outcome === "denied"
            )
          ),
          "denied tool event persisted across reload"
        ).toBe(true);
      } finally {
        await manager.close();
      }
    }
  );

  it("enforces runtimeModeCeiling, routes custom non-CliHarness localDriver, and closes a late driver if shut down mid-open", async () => {
    const customExecutor = {
      harness: "hermes",
      model: "hermes-1",
      provider: "hermes",
    };
    const seenModes: (RuntimeMode | undefined)[] = [];
    const localDriver = vi.fn(() =>
      scriptedDriver({
        id: "hermes",
        nativeAutoReview: false,
        nativeQuestions: false,
        onRun: (run) => {
          seenModes.push(run.profile.runtimeMode);
        },
        supportedRuntimeModes: ["approval-required", "auto-accept-edits"],
      })
    );
    const manager = new AgentsManager({
      ...baseDeps(),
      executionOf: () => ({
        env: { HERMES_TOKEN: "tok" },
        harness: "hermes",
        localDriver,
      }),
      models: mockModels([customExecutor], () => "unused"),
      runtimeModeCeiling: "auto-accept-edits",
    });
    const hermesAgent: AgentDefinition = {
      id: "hermes-agent",
      kind: "agent",
      model: "hermes-1",
      prompt: "Run Hermes.",
      provider: "hermes",
    };
    try {
      await expect(
        manager.session(hermesAgent, { runtimeMode: "auto" }),
        "runtimeModeCeiling rejects higher requested mode"
      ).rejects.toThrow("exceeds ceiling");

      const defaultBounded = await manager.session(hermesAgent);
      await defaultBounded.generate("Default ceiling check");
      expect(
        seenModes[0],
        "omitted runtimeMode resolves concrete mode bounded by runtimeModeCeiling"
      ).toBe("approval-required");

      const session = await manager.session(hermesAgent, {
        runtimeMode: "auto-accept-edits",
      });
      const reply = await session.generate("Hello Hermes");
      expect(localDriver).toHaveBeenCalledTimes(2);
      expect(seenModes[1]).toBe("auto-accept-edits");
      expect(reply.text).toBe("ran:hermes");
      expect(session.ref).toMatchObject({
        model: "hermes-1",
        provider: "hermes",
      });
    } finally {
      await manager.close();
    }

    let releaseFactory: (() => void) | undefined;
    const lateClose = vi.fn(async () => undefined);
    const shuttingDownManager = new AgentsManager({
      ...baseDeps(),
      executionOf: () => ({
        env: {},
        harness: "hermes",
        localDriver: async () => {
          await new Promise<void>((resolve) => {
            releaseFactory = resolve;
          });
          return scriptedDriver({
            close: lateClose,
            id: "hermes",
            nativeAutoReview: false,
            nativeQuestions: false,
            supportedRuntimeModes: ["approval-required"],
          });
        },
      }),
      models: mockModels([customExecutor], () => "unused"),
    });
    const pendingOpen = shuttingDownManager.session(hermesAgent);
    await vi.waitFor(() => expect(releaseFactory).toBeDefined());
    await shuttingDownManager.close();
    releaseFactory?.();
    await expect(
      pendingOpen,
      "late driver resolution after close rejects cleanly"
    ).rejects.toThrow();
    expect(
      lateClose,
      "late driver is closed instead of leaking past shutdown"
    ).toHaveBeenCalledOnce();

    const codexAuth = createMemoryAuthorization();
    const codexStore = new MemorySessionStore();
    const codexRuns: {
      readonly input: unknown;
      readonly nativeSessionId?: string;
    }[] = [];
    const codexManager = new AgentsManager({
      ...baseDeps(),
      authorization: codexAuth,
      executionOf: () => ({
        env: {},
        harness: "codex",
        localDriver: () =>
          scriptedDriver({
            id: "codex",
            nativeAutoReview: true,
            nativeQuestions: true,
            onRun: async (run) => {
              codexRuns.push({
                input: run.input,
                ...(run.nativeSessionId === undefined
                  ? {}
                  : { nativeSessionId: run.nativeSessionId }),
              });
              await run.onSessionId("codex-native-1");
            },
            supportedRuntimeModes: [
              "approval-required",
              "auto-accept-edits",
              "auto",
              "full-access",
            ],
          }),
      }),
      models: mockModels([CODEX], () => "unused"),
      sessions: codexStore,
    });
    const codexAgent: AgentDefinition = {
      id: "codex-agent",
      kind: "agent",
      model: CODEX.model,
      prompt: "Run Codex.",
      provider: CODEX.provider,
    };
    try {
      const legacySessions = new Sessions({ store: codexStore });
      const legacy = await legacySessions.createSession({
        id: "legacy-unmapped",
      });
      await legacySessions.appendMessage({
        parts: [{ text: "Remember secret code ALPHA-9.", type: "text" }],
        role: "user",
        sessionId: legacy.id,
      });
      await legacySessions.appendMessage({
        parts: [{ text: "Understood, ALPHA-9 noted.", type: "text" }],
        role: "assistant",
        sessionId: legacy.id,
      });
      const reopened = await codexManager.session(codexAgent, {
        runtimeMode: "full-access",
        session: {
          id: legacy.id,
          model: CODEX.model,
          provider: CODEX.provider,
        },
      });
      await reopened.generate("What was the code?");
      expect(
        String(codexRuns[0]?.input),
        "reopened legacy unmapped CLI session carries prior transcript into first native turn"
      ).toContain("ALPHA-9");
      expect(codexRuns[0]?.nativeSessionId).toBeUndefined();
      await reopened.generate("Follow up");
      expect(
        codexRuns[1],
        "subsequent turn resumes natively without re-seeding transcript"
      ).toEqual({
        input: "Follow up",
        nativeSessionId: "codex-native-1",
      });
      const storedUserTexts = (await codexStore.listMessages(legacy.id))
        .filter((msg) => msg.role === "user")
        .flatMap((msg) =>
          msg.parts.flatMap((part) => (part.type === "text" ? [part.text] : []))
        );
      expect(
        storedUserTexts,
        "durable session store persists raw follow-up input without duplicating transcript preamble"
      ).toEqual([
        "Remember secret code ALPHA-9.",
        "What was the code?",
        "Follow up",
      ]);

      await expect(
        codexManager.session(codexAgent, {
          authority: {
            approvalHook: () => ({ decision: "deny", reason: "no bash" }),
          },
          runtimeMode: "full-access",
        }),
        "Codex full-access with caller approvalHook fails closed"
      ).rejects.toThrow("cannot enforce a caller approvalHook");

      await expect(
        codexManager.session(codexAgent, {
          profile: {
            allowedTools: [],
            disallowedTools: ["Edit"],
            maxSteps: 10,
            mode: "attended",
            runtimeMode: "auto",
            unresolved: "ask",
          },
        }),
        "Codex auto mode rejects disallowed write tools because native auto-review can escalate"
      ).rejects.toThrow("cannot enforce disallowed write tools");

      const unrelatedPrefix = await codexAuth.restrict({
        holder: agentPrincipalMatcher("codex-agent"),
        kind: "deny",
        reason: "Unrelated shellfish prefix",
        scope: {
          action: "tool.call",
          target: { kind: "prefix", value: "shellfish" },
        },
      });
      const declaredOnly = await codexAuth.restrict({
        holder: agentPrincipalMatcher("codex-agent"),
        kind: "deny",
        reason: "Declared bash only",
        scope: {
          action: "tool.call",
          constraints: { source: { op: "eq", value: "declared" } },
          target: { kind: "exact", value: "bash" },
        },
      });
      const unaffectedCodex = await codexManager.session(codexAgent, {
        runtimeMode: "full-access",
      });
      await unaffectedCodex.generate("Unrelated restrictions do not block");
      await unaffectedCodex.harness?.close?.();
      await codexAuth.liftRestriction(unrelatedPrefix.id);
      await codexAuth.liftRestriction(declaredOnly.id);

      const editSetDeny = await codexAuth.restrict({
        holder: agentPrincipalMatcher("codex-agent"),
        kind: "deny",
        reason: "Edit set denied",
        scope: {
          action: "tool.call",
          target: { kind: "in", values: ["read", "edit"] },
        },
      });
      await expect(
        codexManager.session(codexAgent, { runtimeMode: "auto" }),
        "Codex auto mode rejects lowercase set write deny"
      ).rejects.toThrow("cannot enforce Authorization deny restriction");
      await codexAuth.liftRestriction(editSetDeny.id);

      const directGrantShell = await codexAuth.restrict({
        holder: agentPrincipalMatcher("codex-agent"),
        kind: "require-direct-grant",
        reason: "Shell requires direct grant",
        scope: {
          action: "tool.call",
          target: { kind: "prefix", value: "sh" },
        },
      });
      await expect(
        codexManager.session(codexAgent, { runtimeMode: "full-access" }),
        "Codex full-access fails closed on require-direct-grant matching native command prefix"
      ).rejects.toThrow(
        "cannot enforce Authorization require-direct-grant restriction"
      );
      await codexAuth.liftRestriction(directGrantShell.id);

      await legacySessions.createSession({ id: "codex-sess-blocked" });
      await legacySessions.createSession({ id: "codex-sess-allowed" });
      const sessionScopedDeny = await codexAuth.restrict({
        holder: {
          attributes: {
            agentId: { op: "eq", value: "codex-agent" },
            sessionId: { op: "eq", value: "codex-sess-blocked" },
          },
          kind: "match",
          principalKind: "agent",
        },
        kind: "deny",
        reason: "Bash denied for one session",
        scope: {
          action: "tool.call",
          target: { kind: "exact", value: "bash" },
        },
      });
      await expect(
        codexManager.session(codexAgent, {
          runtimeMode: "full-access",
          session: {
            id: "codex-sess-blocked",
            model: CODEX.model,
            provider: CODEX.provider,
          },
        }),
        "session-scoped deny blocks its target Codex session"
      ).rejects.toThrow("cannot enforce Authorization deny restriction");
      const otherCodexSession = await codexManager.session(codexAgent, {
        runtimeMode: "full-access",
        session: {
          id: "codex-sess-allowed",
          model: CODEX.model,
          provider: CODEX.provider,
        },
      });
      await otherCodexSession.generate("Unblocked session runs");
      await otherCodexSession.harness?.close?.();
      await codexAuth.liftRestriction(sessionScopedDeny.id);

      const editGrant = await codexAuth.grant({
        holder: agentPrincipalMatcher("codex-agent"),
        issuer: HOST_APPROVER,
        reason: "Allow Edit in approval-required",
        requestedBy: agentPrincipal("codex-agent"),
        scope: {
          action: "tool.call",
          target: { kind: "exact", value: "edit" },
        },
      });
      const writeOnlyDeny = await codexAuth.restrict({
        holder: agentPrincipalMatcher("codex-agent"),
        kind: "deny",
        reason: "Write denied while Edit granted",
        scope: {
          action: "tool.call",
          target: { kind: "exact", value: "write" },
        },
      });
      await expect(
        codexManager.session(codexAgent, { runtimeMode: "approval-required" }),
        "Write deny with Edit grant in approval-required fails closed because Codex checks file changes as Edit"
      ).rejects.toThrow("cannot enforce Authorization deny restriction");
      await codexAuth.liftRestriction(writeOnlyDeny.id);
      await codexAuth.revoke({ grantId: editGrant.id, kind: "grant" });

      const editOnlyDeny = await codexAuth.restrict({
        holder: agentPrincipalMatcher("codex-agent"),
        kind: "deny",
        reason: "Edit denied in approval-required",
        scope: {
          action: "tool.call",
          target: { kind: "exact", value: "edit" },
        },
      });
      const editDeniedApprovalRequired = await codexManager.session(
        codexAgent,
        { runtimeMode: "approval-required" }
      );
      await editDeniedApprovalRequired.harness?.close?.();
      await codexAuth.liftRestriction(editOnlyDeny.id);

      await legacySessions.createSession({ id: "codex-reopen-stale" });
      await applyHarnessProfile(
        codexAuth,
        {
          allowedTools: [],
          disallowedTools: ["Edit"],
          maxSteps: 10,
          mode: "attended",
          runtimeMode: "approval-required",
          unresolved: "ask",
        },
        {
          agentId: "codex-agent",
          sessionId: "codex-reopen-stale",
        }
      );
      const staleBeforeFailedPreflight = (
        await codexAuth.listRestrictions()
      ).map((item) => item.id);
      await expect(
        codexManager.session(codexAgent, {
          profile: {
            allowedTools: [],
            disallowedTools: ["Edit"],
            maxSteps: 10,
            mode: "attended",
            runtimeMode: "full-access",
            unresolved: "ask",
          },
          session: {
            id: "codex-reopen-stale",
            model: CODEX.model,
            provider: CODEX.provider,
          },
        }),
        "failed preflight rejects disallowed Edit in full-access"
      ).rejects.toThrow("cannot enforce disallowed write tools");
      expect(
        (await codexAuth.listRestrictions()).map((item) => item.id),
        "failed preflight does not mutate persisted profile restrictions"
      ).toEqual(staleBeforeFailedPreflight);
      const reopenedWithoutEditDeny = await codexManager.session(codexAgent, {
        profile: {
          allowedTools: [],
          disallowedTools: [],
          maxSteps: 10,
          mode: "attended",
          runtimeMode: "full-access",
          unresolved: "ask",
        },
        session: {
          id: "codex-reopen-stale",
          model: CODEX.model,
          provider: CODEX.provider,
        },
      });
      await reopenedWithoutEditDeny.generate("Reopened after removing Edit");
      await reopenedWithoutEditDeny.harness?.close?.();

      await legacySessions.createSession({ id: "codex-grant-a" });
      await legacySessions.createSession({ id: "codex-grant-b" });
      const parentGrantA = await codexAuth.grant({
        canDelegate: true,
        holder: agentPrincipalMatcher("orchestrator"),
        issuer: HOST_APPROVER,
        reason: "Parent grant for session A",
        requestedBy: agentPrincipal("orchestrator"),
        scope: {
          action: "tool.call",
          target: { kind: "any" },
        },
        sessionId: "codex-grant-a",
      });
      const childGrantA = await codexAuth.grant({
        holder: agentPrincipalMatcher("codex-agent"),
        issuer: agentPrincipal("orchestrator"),
        parentIds: [parentGrantA.id],
        reason: "Delegated grant for session A",
        requestedBy: agentPrincipal("codex-agent"),
        scope: {
          action: "tool.call",
          target: { kind: "exact", value: "shell" },
        },
        sessionId: "codex-grant-a",
      });
      const grantPathRestriction = await codexAuth.restrict({
        appliesUnder: parentGrantA.id,
        kind: "require-direct-grant",
        reason: "Direct grant required under session A parent grant",
        scope: {
          action: "tool.call",
          target: { kind: "exact", value: "shell" },
        },
      });
      await expect(
        codexManager.session(codexAgent, {
          runtimeMode: "full-access",
          session: {
            id: "codex-grant-a",
            model: CODEX.model,
            provider: CODEX.provider,
          },
        }),
        "appliesUnder require-direct-grant blocks session A whose grant path includes parentGrantA"
      ).rejects.toThrow(
        "cannot enforce Authorization require-direct-grant restriction"
      );
      const sessionBUnaffected = await codexManager.session(codexAgent, {
        runtimeMode: "full-access",
        session: {
          id: "codex-grant-b",
          model: CODEX.model,
          provider: CODEX.provider,
        },
      });
      await sessionBUnaffected.generate("Session B unaffected by A grant path");
      await sessionBUnaffected.harness?.close?.();
      await codexAuth.liftRestriction(grantPathRestriction.id);
      await codexAuth.revoke({ grantId: childGrantA.id, kind: "grant" });
      await codexAuth.revoke({ grantId: parentGrantA.id, kind: "grant" });

      let clockNow = 1000;
      const fixedClockAuth = createMemoryAuthorization({
        clock: () => clockNow,
      });
      await legacySessions.createSession({ id: "codex-custom-clock" });
      const clockParentGrant = await fixedClockAuth.grant({
        canDelegate: true,
        expiresAt: 2000,
        holder: agentPrincipalMatcher("orchestrator"),
        issuer: HOST_APPROVER,
        reason: "Short-lived grant under custom clock",
        requestedBy: agentPrincipal("orchestrator"),
        scope: {
          action: "tool.call",
          target: { kind: "any" },
        },
        sessionId: "codex-custom-clock",
      });
      await fixedClockAuth.grant({
        expiresAt: 2000,
        holder: agentPrincipalMatcher("codex-agent"),
        issuer: agentPrincipal("orchestrator"),
        parentIds: [clockParentGrant.id],
        reason: "Child grant under custom clock",
        requestedBy: agentPrincipal("codex-agent"),
        scope: {
          action: "tool.call",
          target: { kind: "exact", value: "shell" },
        },
        sessionId: "codex-custom-clock",
      });
      await fixedClockAuth.restrict({
        appliesUnder: clockParentGrant.id,
        kind: "require-direct-grant",
        reason: "Direct grant required under custom-clock parent",
        scope: {
          action: "tool.call",
          target: { kind: "exact", value: "shell" },
        },
      });
      const customClockManager = new AgentsManager({
        ...baseDeps(),
        authorization: fixedClockAuth,
        executionOf: () => ({
          env: {},
          harness: "codex",
          localDriver: () =>
            scriptedDriver({
              id: "codex",
              nativeAutoReview: true,
              nativeQuestions: true,
              supportedRuntimeModes: [
                "approval-required",
                "auto-accept-edits",
                "auto",
                "full-access",
              ],
            }),
        }),
        models: mockModels([CODEX], () => "unused"),
        sessions: codexStore,
      });
      try {
        await expect(
          customClockManager.session(codexAgent, {
            runtimeMode: "full-access",
            session: {
              id: "codex-custom-clock",
              model: CODEX.model,
              provider: CODEX.provider,
            },
          }),
          "custom-clock Authorization active grant is not falsely expired against Date.now()"
        ).rejects.toThrow(
          "cannot enforce Authorization require-direct-grant restriction"
        );

        clockNow = 5000;
        await fixedClockAuth.grant({
          holder: agentPrincipalMatcher("codex-agent"),
          issuer: HOST_APPROVER,
          reason: "Independent valid direct grant after subtree expiry",
          requestedBy: agentPrincipal("codex-agent"),
          scope: {
            action: "tool.call",
            target: { kind: "exact", value: "shell" },
          },
          sessionId: "codex-custom-clock",
        });
        const afterExpirySession = await customClockManager.session(
          codexAgent,
          {
            runtimeMode: "full-access",
            session: {
              id: "codex-custom-clock",
              model: CODEX.model,
              provider: CODEX.provider,
            },
          }
        );
        await afterExpirySession.harness?.close?.();

        await legacySessions.createSession({ id: "codex-digest-expiry" });
        const digestNonExpiringRoot = await fixedClockAuth.grant({
          canDelegate: true,
          holder: agentPrincipalMatcher("orchestrator"),
          issuer: HOST_APPROVER,
          reason: "Non-expiring parent for expiring digest leaf",
          requestedBy: agentPrincipal("orchestrator"),
          scope: {
            action: "tool.call",
            target: { kind: "any" },
          },
          sessionId: "codex-digest-expiry",
        });
        await fixedClockAuth.grant({
          expiresAt: 5500,
          holder: agentPrincipalMatcher("codex-agent"),
          issuer: agentPrincipal("orchestrator"),
          parentIds: [digestNonExpiringRoot.id],
          reason: "Expiring digest-scoped leaf",
          requestedBy: agentPrincipal("codex-agent"),
          scope: {
            action: "tool.call",
            constraintsDigest: "sha256:digest-leaf",
            target: { kind: "exact", value: "shell" },
          },
          sessionId: "codex-digest-expiry",
        });
        await fixedClockAuth.restrict({
          appliesUnder: digestNonExpiringRoot.id,
          kind: "deny",
          reason: "Shell denied under expiring digest leaf root",
          scope: {
            action: "tool.call",
            target: { kind: "exact", value: "shell" },
          },
        });
        const digestParent = await fixedClockAuth.grant({
          canDelegate: true,
          expiresAt: 5800,
          holder: agentPrincipalMatcher("orchestrator"),
          issuer: HOST_APPROVER,
          reason: "Expiring ancestor for digest leaf",
          requestedBy: agentPrincipal("orchestrator"),
          scope: {
            action: "tool.call",
            target: { kind: "any" },
          },
          sessionId: "codex-digest-expiry",
        });
        await fixedClockAuth.grant({
          expiresAt: 5800,
          holder: agentPrincipalMatcher("codex-agent"),
          issuer: agentPrincipal("orchestrator"),
          parentIds: [digestParent.id],
          reason: "Digest leaf under expiring ancestor",
          requestedBy: agentPrincipal("codex-agent"),
          scope: {
            action: "tool.call",
            constraintsDigest: "sha256:digest-under-expiring-parent",
            target: { kind: "exact", value: "shell" },
          },
          sessionId: "codex-digest-expiry",
        });
        await fixedClockAuth.restrict({
          appliesUnder: digestParent.id,
          kind: "deny",
          reason: "Shell denied under expiring digest ancestor",
          scope: {
            action: "tool.call",
            target: { kind: "exact", value: "shell" },
          },
        });
        await expect(
          customClockManager.session(codexAgent, {
            runtimeMode: "full-access",
            session: {
              id: "codex-digest-expiry",
              model: CODEX.model,
              provider: CODEX.provider,
            },
          }),
          "live digest-scoped subtree still blocks Codex"
        ).rejects.toThrow("cannot enforce Authorization deny restriction");

        clockNow = 5600;
        await expect(
          customClockManager.session(codexAgent, {
            runtimeMode: "full-access",
            session: {
              id: "codex-digest-expiry",
              model: CODEX.model,
              provider: CODEX.provider,
            },
          }),
          "expiring digest ancestor still blocks Codex until its own expiry"
        ).rejects.toThrow("Shell denied under expiring digest ancestor");

        clockNow = 6000;
        const afterDigestExpiry = await customClockManager.session(codexAgent, {
          runtimeMode: "full-access",
          session: {
            id: "codex-digest-expiry",
            model: CODEX.model,
            provider: CODEX.provider,
          },
        });
        await afterDigestExpiry.harness?.close?.();

        await legacySessions.createSession({ id: "codex-narrow-deny" });
        await fixedClockAuth.grant({
          holder: agentPrincipalMatcher("codex-agent"),
          issuer: HOST_APPROVER,
          reason: "Alternate broad direct grant",
          requestedBy: agentPrincipal("codex-agent"),
          scope: {
            action: "tool.call",
            target: { kind: "any" },
          },
          sessionId: "codex-narrow-deny",
        });
        const narrowParent = await fixedClockAuth.grant({
          canDelegate: true,
          expiresAt: 9000,
          holder: agentPrincipalMatcher("orchestrator"),
          issuer: HOST_APPROVER,
          reason: "Live expiring parent with narrow deny",
          requestedBy: agentPrincipal("orchestrator"),
          scope: {
            action: "tool.call",
            target: { kind: "any" },
          },
          sessionId: "codex-narrow-deny",
        });
        await fixedClockAuth.grant({
          expiresAt: 9000,
          holder: agentPrincipalMatcher("codex-agent"),
          issuer: agentPrincipal("orchestrator"),
          parentIds: [narrowParent.id],
          reason: "Live expiring child grant",
          requestedBy: agentPrincipal("codex-agent"),
          scope: {
            action: "tool.call",
            target: { kind: "any" },
          },
          sessionId: "codex-narrow-deny",
        });
        await fixedClockAuth.restrict({
          appliesUnder: narrowParent.id,
          kind: "deny",
          reason: "Narrow Bash deny under live expiring parent",
          scope: {
            action: "tool.call",
            target: { kind: "exact", value: "bash" },
          },
        });
        await expect(
          customClockManager.session(codexAgent, {
            runtimeMode: "full-access",
            session: {
              id: "codex-narrow-deny",
              model: CODEX.model,
              provider: CODEX.provider,
            },
          }),
          "live expiring grant with narrowly scoped deny still blocks Codex even with alternate grant"
        ).rejects.toThrow("cannot enforce Authorization deny restriction");
      } finally {
        await customClockManager.close();
      }

      await codexAuth.restrict({
        holder: agentPrincipalMatcher("codex-agent"),
        kind: "deny",
        reason: "Bash denied by policy",
        scope: {
          action: "tool.call",
          target: { kind: "exact", value: "bash" },
        },
      });
      await expect(
        codexManager.session(codexAgent, { runtimeMode: "full-access" }),
        "Codex session fails closed when Authorization denies built-in bash"
      ).rejects.toThrow("cannot enforce Authorization deny restriction");
      const runsBeforeBlock = codexRuns.length;
      const blockedReply = await reopened.generate(
        "Run bash after restriction added"
      );
      expect(
        blockedReply.status,
        "already-open Codex session fails closed before next turn when Bash restriction is added"
      ).toBe("error");
      expect(blockedReply.parts).toContainEqual(
        expect.objectContaining({
          message: expect.stringContaining(
            "cannot enforce Authorization deny restriction"
          ),
          type: "error",
        })
      );
      expect(
        codexRuns.length,
        "blocked Codex turn never invoked underlying driver.run"
      ).toBe(runsBeforeBlock);
    } finally {
      await codexManager.close();
    }
  });

  it("gives plain-API local sessions default skill grants, ask_user, deny enforcement, auto-mode gap-filler, and non-askable default deferral", async () => {
    const store = new MemorySessionStore();
    const authorization = createMemoryAuthorization();
    const autoCalls: string[] = [];
    const seenToolNames: string[][] = [];
    const autoApprovalHook: ApprovalHook = (ctx) => {
      autoCalls.push(ctx.toolName);
      if (ctx.toolName === "fixture__echo") {
        return { decision: "deny", reason: "auto-denied mcp" };
      }
      return { decision: "allow", lifetime: "once" };
    };

    const usage = {
      inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 1, total: 1 },
      outputTokens: { reasoning: 0, text: 1, total: 1 },
    };
    const steps: { readonly name: string; readonly input: unknown }[] = [
      { input: {}, name: "list_skills" },
      { input: { text: "blocked" }, name: "fixture__echo" },
    ];
    let stepIndex = 0;
    const model = new MockLanguageModelV4({
      doStream: async (call) => {
        seenToolNames.push((call.tools ?? []).map((item) => item.name).sort());
        const next = steps[stepIndex];
        stepIndex += 1;
        return {
          stream: simulateReadableStream<LanguageModelV4StreamPart>({
            chunks: next
              ? [
                  {
                    input: JSON.stringify(next.input),
                    toolCallId: `plain-${stepIndex}`,
                    toolName: next.name,
                    type: "tool-call",
                  },
                  {
                    finishReason: { raw: undefined, unified: "tool-calls" },
                    type: "finish",
                    usage,
                  },
                ]
              : [
                  { id: "t", type: "text-start" },
                  { delta: "plain-complete", id: "t", type: "text-delta" },
                  { id: "t", type: "text-end" },
                  {
                    finishReason: { raw: undefined, unified: "stop" },
                    type: "finish",
                    usage,
                  },
                ],
          }),
        };
      },
    });
    const models = new Models({
      providers: [
        {
          available: true,
          id: "plain-api",
          languageModel: () => model,
          models: [{ id: "m1", kind: "text", modelId: "m1" }],
        },
      ],
    });
    const manager = new AgentsManager({
      ...baseDeps(),
      authorization,
      autoApprovalHook,
      createMcpClient: (def) => fakeMcpClient(def.id, (text) => `echo:${text}`),
      models,
      sessions: store,
      skills: () => Promise.resolve([skill]),
    });
    const plainAgent: AgentDefinition = {
      id: "plain-local",
      kind: "agent",
      mcp: [{ id: "fixture", transport: { command: "noop", kind: "stdio" } }],
      model: "m1",
      prompt: "Assist.",
      provider: "plain-api",
    };

    try {
      const session = await manager.session(plainAgent, {
        runtimeMode: "auto",
      });
      const reply = await session.generate("List skills and echo");
      expect(reply.text).toBe("plain-complete");
      expect(
        seenToolNames[0],
        "plain-API local session injects ask_user consistently"
      ).toContain("ask_user");
      expect(
        autoCalls,
        "list_skills used default grant; MCP went to autoApprovalHook"
      ).toEqual(["fixture__echo"]);
      const reloaded = await store.listMessages(session.ref.id);
      const toolResults = reloaded.flatMap((message) =>
        message.parts.filter((part) => part.type === "tool_result")
      );
      expect(
        toolResults,
        "skill ran and denied MCP persisted status: denied"
      ).toContainEqual(
        expect.objectContaining({
          status: "complete",
          toolCallId: "plain-1",
        })
      );
      expect(toolResults).toContainEqual({
        reason: "auto-denied mcp",
        status: "denied",
        toolCallId: "plain-2",
        type: "tool_result",
      });

      await authorization.restrict({
        holder: agentPrincipalMatcher("plain-local"),
        kind: "deny",
        reason: "No skills allowed",
        scope: {
          action: "tool.call",
          target: { kind: "exact", value: "list_skills" },
        },
      });
      stepIndex = steps.length;
      steps.push({ input: {}, name: "list_skills" });
      const secondReply = await session.generate("Try skill again");
      expect(secondReply.parts).toContainEqual({
        reason: "No skills allowed",
        status: "denied",
        toolCallId: "plain-3",
        type: "tool_result",
      });

      const defaultGatedSession = await manager.session(plainAgent);
      stepIndex = steps.length;
      steps.push({ input: { text: "unguarded" }, name: "fixture__echo" });
      const deferredReply = await defaultGatedSession.generate("Call MCP");
      expect(
        deferredReply.parts,
        "non-askable default plain-API session defers ungated MCP tool through Authorization"
      ).toContainEqual(
        expect.objectContaining({
          name: "fixture__echo",
          toolCallId: "plain-4",
          type: "tool_approval_request",
        })
      );
      const pending = await authorization.listGrants({
        sessionId: defaultGatedSession.ref.id,
        state: "pending",
      });
      expect(
        pending.length,
        "non-askable default plain-API session records pending grant"
      ).toBeGreaterThan(0);

      const ceilingManager = new AgentsManager({
        ...baseDeps(),
        authorization,
        createMcpClient: (def) =>
          fakeMcpClient(def.id, (text) => `echo:${text}`),
        models,
        runtimeModeCeiling: "approval-required",
        sessions: store,
      });
      try {
        await expect(
          ceilingManager.session(plainAgent, { runtimeMode: "auto" }),
          "plain-API rejects requested mode above ceiling"
        ).rejects.toThrow("exceeds ceiling");
        const boundedPlain = await ceilingManager.session(plainAgent);
        stepIndex = steps.length;
        const boundedReply = await boundedPlain.generate("Bounded plain turn");
        expect(boundedReply.text).toBe("plain-complete");
      } finally {
        await ceilingManager.close();
      }
    } finally {
      await manager.close();
    }
  });

  it("hands off seamlessly across plain API, different local CLI harnesses, and different provider instances when allowHandoff is enabled", async () => {
    const store = new MemorySessionStore();
    const seenClaude: {
      input: unknown;
      nativeSessionId: string | undefined;
    }[] = [];
    const seenCodex: {
      input: unknown;
      nativeSessionId: string | undefined;
    }[] = [];
    let claudeInstance = "claude-inst-1";
    let claudeNativeCounter = 0;

    const claudeExecution: Execution = {
      env: {},
      harness: "claude-code",
      localDriver: () =>
        scriptedDriver({
          id: "claude-code",
          nativeAutoReview: true,
          nativeQuestions: true,
          onRun: async (run) => {
            seenClaude.push({
              input: run.input,
              nativeSessionId: run.nativeSessionId,
            });
            if (run.nativeSessionId === undefined) {
              claudeNativeCounter += 1;
            }
            await run.onSessionId(
              run.nativeSessionId ?? `claude-native-${claudeNativeCounter}`
            );
          },
          supportedRuntimeModes: ["approval-required"],
        }),
    };

    const codexExecution: Execution = {
      env: {},
      harness: "codex",
      localDriver: () =>
        scriptedDriver({
          id: "codex",
          nativeAutoReview: true,
          nativeQuestions: true,
          onRun: async (run) => {
            seenCodex.push({
              input: run.input,
              nativeSessionId: run.nativeSessionId,
            });
            await run.onSessionId(run.nativeSessionId ?? "codex-native-1");
          },
          supportedRuntimeModes: ["approval-required"],
        }),
    };

    const plainPrompts: string[] = [];
    const plainModel = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        plainPrompts.push(JSON.stringify(prompt));
        return {
          stream: simulateReadableStream<LanguageModelV4StreamPart>({
            chunks: [
              { id: "p", type: "text-start" },
              { delta: "plain-reply", id: "p", type: "text-delta" },
              { id: "p", type: "text-end" },
              {
                finishReason: { raw: undefined, unified: "stop" },
                type: "finish",
                usage: {
                  inputTokens: {
                    cacheRead: 0,
                    cacheWrite: 0,
                    noCache: 1,
                    total: 1,
                  },
                  outputTokens: { reasoning: 0, text: 1, total: 1 },
                },
              },
            ],
          }),
        };
      },
    });

    const models = new Models({
      providers: [
        {
          available: true,
          id: "gateway",
          languageModel: () => plainModel,
          models: [
            { id: "gateway-model", kind: "text", modelId: "gateway-model" },
          ],
        },
        {
          available: true,
          id: "claude-code",
          languageModel: () => {
            throw new Error("local claude driver expected");
          },
          models: [{ id: "opus", kind: "text", modelId: "opus" }],
        },
        {
          available: true,
          id: "codex",
          languageModel: () => {
            throw new Error("local codex driver expected");
          },
          models: [{ id: "gpt-5.5", kind: "text", modelId: "gpt-5.5" }],
        },
      ],
    });

    const manager = new AgentsManager({
      ...baseDeps(),
      executionOf: (provider) => {
        if (provider === "claude-code") {
          return claudeExecution;
        }
        if (provider === "codex") {
          return codexExecution;
        }
        return null;
      },
      implementationOf: (provider) => provider,
      instanceOf: (provider) =>
        provider === "claude-code" ? claudeInstance : `inst-${provider}`,
      models,
      sessions: store,
    });

    const plainAgent: AgentDefinition = {
      id: "handoff-agent",
      kind: "agent",
      model: "gateway-model",
      prompt: "Assist.",
      provider: "gateway",
    };
    const claudeAgent: AgentDefinition = {
      ...plainAgent,
      model: "opus",
      provider: "claude-code",
    };
    const codexAgent: AgentDefinition = {
      ...plainAgent,
      model: "gpt-5.5",
      provider: "codex",
    };

    try {
      const plainSession = await manager.session(plainAgent);
      await plainSession.generate("Turn 1 on plain API");

      await expect(
        manager.session(claudeAgent, { session: plainSession.ref }),
        "implicit cross-harness reopen still throws SESSION_ROUTE_CONFLICT"
      ).rejects.toMatchObject({ code: "SESSION_ROUTE_CONFLICT" });

      const claudeSession = await manager.session(claudeAgent, {
        allowHandoff: true,
        session: plainSession.ref,
      });
      await claudeSession.generate("Turn 2 on claude-code");
      expect(
        seenClaude[0]?.nativeSessionId,
        "first claude handoff starts a fresh native session"
      ).toBeUndefined();
      expect(
        String(seenClaude[0]?.input),
        "first claude handoff receives plain API user prompt"
      ).toContain("User: Turn 1 on plain API");
      expect(
        String(seenClaude[0]?.input),
        "first claude handoff receives plain API assistant reply"
      ).toContain("Assistant: plain-reply");

      const codexSession = await manager.session(codexAgent, {
        allowHandoff: true,
        session: claudeSession.ref,
      });
      await codexSession.generate("Turn 3 on codex");
      expect(
        seenCodex[0]?.nativeSessionId,
        "first codex handoff starts a fresh native session"
      ).toBeUndefined();
      expect(
        String(seenCodex[0]?.input),
        "first codex handoff receives claude user prompt"
      ).toContain("User: Turn 2 on claude-code");
      expect(
        String(seenCodex[0]?.input),
        "first codex handoff receives claude assistant reply"
      ).toContain("Assistant: ran:claude-code");

      const claudeReturned = await manager.session(claudeAgent, {
        allowHandoff: true,
        session: codexSession.ref,
      });
      await claudeReturned.generate("Turn 4 back on claude-code");
      expect(
        seenClaude[1]?.nativeSessionId,
        "returning to claude resumes original claude native session"
      ).toBe("claude-native-1");
      expect(
        String(seenClaude[1]?.input),
        "returning to claude uses delta handoff header"
      ).toContain("Conversation updates since your last turn:");
      expect(
        String(seenClaude[1]?.input),
        "returning to claude includes codex delta turn"
      ).toContain("User: Turn 3 on codex");
      expect(
        String(seenClaude[1]?.input),
        "returning to claude omits already-seen earlier turns"
      ).not.toContain("Turn 1 on plain API");

      claudeInstance = "claude-inst-2";
      await expect(
        manager.session(claudeAgent, { session: claudeReturned.ref }),
        "implicit instance change throws SESSION_ROUTE_CONFLICT"
      ).rejects.toMatchObject({ code: "SESSION_ROUTE_CONFLICT" });

      const claudeNewInstance = await manager.session(claudeAgent, {
        allowHandoff: true,
        session: claudeReturned.ref,
      });
      expect(
        claudeNewInstance.ref.instance,
        "new provider instance ref records updated instance id"
      ).toBe("claude-inst-2");
      await claudeNewInstance.generate("Turn 5 on new claude instance");
      expect(
        seenClaude[2]?.nativeSessionId,
        "new provider instance starts fresh native session instead of colliding"
      ).toBeUndefined();
      expect(
        String(seenClaude[2]?.input),
        "new provider instance receives full handoff"
      ).toContain("User: Turn 1 on plain API");
      expect(
        String(seenClaude[2]?.input),
        "new provider instance includes latest turn"
      ).toContain("User: Turn 4 back on claude-code");

      const legacySessions = new Sessions({ store });
      await legacySessions.createSession({ id: "s-legacy-account-boundary" });
      await legacySessions.appendMessage({
        parts: [{ text: "legacy work prompt", type: "text" }],
        role: "user",
        sessionId: "s-legacy-account-boundary",
      });
      await legacySessions.appendMessage({
        parts: [{ text: "legacy work answer", type: "text" }],
        role: "assistant",
        sessionId: "s-legacy-account-boundary",
      });
      await legacySessions.appendMessage({
        parts: [
          {
            harness: "claude-code",
            nativeSessionId: "legacy-work-native-id",
            type: "harness_session",
          },
        ],
        role: "system",
        sessionId: "s-legacy-account-boundary",
      });

      const handedOffLegacy = await manager.session(claudeAgent, {
        allowHandoff: true,
        session: {
          id: "s-legacy-account-boundary",
          instance: "claude-inst-1",
          model: "opus",
          provider: "claude-code",
        },
      });
      await handedOffLegacy.generate("continue under personal instance");
      expect(
        seenClaude[3]?.nativeSessionId,
        "allowHandoff never reuses legacy unscoped native id across account boundary"
      ).toBeUndefined();
      expect(
        String(seenClaude[3]?.input),
        "allowHandoff seeds legacy conversation via HarnessHandoff"
      ).toContain("User: legacy work prompt");

      await legacySessions.createSession({ id: "s-legacy-close-reopen" });
      await legacySessions.appendMessage({
        parts: [{ text: "legacy pre-close prompt", type: "text" }],
        role: "user",
        sessionId: "s-legacy-close-reopen",
      });
      await legacySessions.appendMessage({
        parts: [{ text: "legacy pre-close answer", type: "text" }],
        role: "assistant",
        sessionId: "s-legacy-close-reopen",
      });
      await legacySessions.appendMessage({
        parts: [
          {
            harness: "claude-code",
            nativeSessionId: "legacy-close-reopen-native-id",
            type: "harness_session",
          },
        ],
        role: "system",
        sessionId: "s-legacy-close-reopen",
      });

      const openedWithoutGenerate = await manager.session(claudeAgent, {
        allowHandoff: true,
        session: {
          id: "s-legacy-close-reopen",
          instance: "claude-inst-1",
          model: "opus",
          provider: "claude-code",
        },
      });
      const publishedDestinationRef = openedWithoutGenerate.ref;
      await openedWithoutGenerate.harness.close?.();

      const reopenedImplicitly = await manager.session(claudeAgent, {
        session: publishedDestinationRef,
      });
      await reopenedImplicitly.generate("first turn after close and reopen");
      expect(
        seenClaude[4]?.nativeSessionId,
        "implicit reopen from destination ref after close never adopts previous account legacy native id"
      ).toBeUndefined();
      expect(
        String(seenClaude[4]?.input),
        "implicit reopen after close seeds durable transcript via HarnessHandoff"
      ).toContain("User: legacy pre-close prompt");

      await legacySessions.createSession({ id: "s-legacy-handback" });
      await legacySessions.appendMessage({
        parts: [{ text: "legacy account A prompt", type: "text" }],
        role: "user",
        sessionId: "s-legacy-handback",
      });
      await legacySessions.appendMessage({
        parts: [{ text: "legacy account A answer", type: "text" }],
        role: "assistant",
        sessionId: "s-legacy-handback",
      });
      await legacySessions.appendMessage({
        parts: [
          {
            harness: "claude-code",
            nativeSessionId: "legacy-handback-native-id",
            type: "harness_session",
          },
        ],
        role: "system",
        sessionId: "s-legacy-handback",
      });

      claudeInstance = "claude-inst-2";
      const accountB = await manager.session(claudeAgent, {
        allowHandoff: true,
        session: {
          id: "s-legacy-handback",
          instance: "claude-inst-1",
          model: "opus",
          provider: "claude-code",
        },
      });
      await accountB.generate("intervening turn on account B");

      claudeInstance = "claude-inst-1";
      const accountAHandback = await manager.session(claudeAgent, {
        allowHandoff: true,
        session: accountB.ref,
      });
      await accountAHandback.generate("handback turn on account A");
      expect(
        seenClaude[6]?.nativeSessionId,
        "handback to original account does not resume quarantined legacy native id"
      ).toBeUndefined();
      expect(
        String(seenClaude[6]?.input),
        "handback to original account receives account B's intervening turn"
      ).toContain("User: intervening turn on account B");

      await legacySessions.createSession({ id: "s-legacy-guest-to-host" });
      await legacySessions.appendMessage({
        metadata: {
          harnessEnvironment: { harness: "claude-code", id: "guest-vm-legacy" },
        },
        parts: [],
        role: "system",
        sessionId: "s-legacy-guest-to-host",
      });
      await legacySessions.appendMessage({
        parts: [{ text: "legacy guest prompt", type: "text" }],
        role: "user",
        sessionId: "s-legacy-guest-to-host",
      });
      await legacySessions.appendMessage({
        parts: [{ text: "legacy guest answer", type: "text" }],
        role: "assistant",
        sessionId: "s-legacy-guest-to-host",
      });
      await legacySessions.appendMessage({
        parts: [
          {
            harness: "claude-code",
            nativeSessionId: "guest-legacy-native-id",
            type: "harness_session",
          },
        ],
        role: "system",
        sessionId: "s-legacy-guest-to-host",
      });

      claudeInstance = "claude-inst-2";
      const guestHandoffB = await manager.session(claudeAgent, {
        allowHandoff: true,
        session: {
          id: "s-legacy-guest-to-host",
          instance: "claude-inst-1",
          model: "opus",
          provider: "claude-code",
        },
      });
      await guestHandoffB.harness.close?.();

      claudeInstance = "claude-inst-1";
      const hostAccountA = await manager.session(claudeAgent, {
        allowHandoff: true,
        session: guestHandoffB.ref,
      });
      await hostAccountA.generate("continue guest session on host");
      expect(
        seenClaude[7]?.nativeSessionId,
        "host open never adopts quarantined guest legacy native id"
      ).toBeUndefined();
      expect(
        String(seenClaude[7]?.input),
        "host open receives durable transcript handoff from guest session"
      ).toContain("User: legacy guest prompt");
    } finally {
      await manager.close();
    }
  });
});
