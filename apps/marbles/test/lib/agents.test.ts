import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import {
  agentPrincipalMatcher,
  createMemoryAuthorization,
} from "@foundry/agents/authorization";
import type {
  ApprovalHook,
  HarnessTurnDriver,
  RuntimeMode,
} from "@foundry/agents/harness";
import type { McpClient } from "@foundry/agents/mcp";
import type { SessionEvent } from "@foundry/agents/session";
import { Sessions } from "@foundry/agents/session";
import { defineSkill } from "@foundry/agents/skills";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import { Models } from "@foundry/models";
import {
  NoObjectGeneratedError,
  Output,
  simulateReadableStream,
  tool,
} from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ManagerArgs } from "~/lib/definitions/bindings";
import type { AgentDefinition, SandboxHandle } from "~/lib/definitions/types";
import type { AgentsDeps } from "~/lib/managers/agents";
import { AgentsManager } from "~/lib/managers/agents";
import type { Execution, LocalDriverInput } from "~/lib/providers/plugins";
import { RunScope } from "~/lib/runs/scope";
import { testEngine } from "../helpers/engine";
import { CLAUDE_CODE, CODEX, PI } from "../helpers/harnesses";
import { mockModels } from "../helpers/mock";

const NO_TURN_PATTERN = /no agent turn is running/;
const AMBIGUOUS = /2 agent turns are running/;

function args(): ManagerArgs & { readonly written: string[] } {
  const scope = new RunScope(`run-${Math.random()}`, "/tmp/project");
  const frame = scope.frame(["root", "review"]);
  const written: string[] = [];
  return {
    frame,
    scope,
    write: (value) => written.push(String(value)),
    written,
  };
}

const host = testEngine();

function deps(warnings: string[] = []): AgentsDeps {
  const models = mockModels(
    [CLAUDE_CODE, CODEX],
    ({ executor, prompt, cwd }) => `${executor.provider}@${cwd}: ${prompt}`
  );
  return {
    activities: host.activities,
    authorization: host.authorization,
    automations: host.automations,
    containerOf: (): never => {
      throw new Error("no sandbox in these tests");
    },
    cwd: process.cwd(),
    defaultExecutor: () => CLAUDE_CODE,
    interactions: host.interactions,
    models,
    sessions: new MemorySessionStore(),
    skills: () => Promise.resolve([]),
    warn: (message: string) => {
      warnings.push(message);
    },
  };
}

const reviewer: AgentDefinition = {
  id: "agent#1",
  kind: "agent",
  prompt: "Review without editing.",
};

describe("agents.session", () => {
  it("rejects sandbox-only credential options on a host session", async () => {
    const agents = new AgentsManager(deps()).scoped(args());
    for (const options of [
      { apiKey: "explicit-key" },
      { oauthToken: "explicit-token" },
    ]) {
      // @ts-expect-error Exercise invalid JavaScript callers at the boundary.
      await expect(agents.session(reviewer, options)).rejects.toThrow(
        "Explicit credentials require a sandbox session."
      );
    }
  });

  it("refuses an explicitly selected unavailable provider rather than routing elsewhere", async () => {
    const d = deps();
    const models = new Models({
      providers: d.models.providers
        .filter((provider) => provider.id === CLAUDE_CODE.provider)
        .map((provider) => ({ ...provider, available: false })),
    });
    const manager = new AgentsManager({ ...d, models });
    const definition = {
      ...reviewer,
      model: CLAUDE_CODE.model,
      provider: CLAUDE_CODE.provider,
    };
    try {
      await expect(manager.session(definition)).rejects.toThrow(
        `Provider "${CLAUDE_CODE.provider}" is unavailable`
      );
      await expect(manager.scoped(args()).session(definition)).rejects.toThrow(
        `Provider "${CLAUDE_CODE.provider}" is unavailable`
      );
    } finally {
      await manager.close();
    }
  });

  it("rejects widened sandbox options with maxTurns", async () => {
    const manager = new AgentsManager(deps());
    const sandbox = { id: "sandbox-turn-limit" } as unknown as SandboxHandle;
    const widened = { maxTurns: 3, sandbox };
    try {
      // @ts-expect-error Exercise widened options from JavaScript callers.
      await expect(manager.session(reviewer, widened)).rejects.toThrow(
        "maxTurns is not supported for sandbox sessions"
      );
      // @ts-expect-error The scoped entry must reject the same invalid options.
      const scoped = manager.scoped(args()).session(reviewer, widened);
      await expect(scoped).rejects.toThrow(
        "maxTurns is not supported for sandbox sessions"
      );
    } finally {
      await manager.close();
    }
  });

  it("opens a session on the default provider in the frame's directory and streams text", async () => {
    const a = args();
    const agents = new AgentsManager(deps()).scoped(a);
    const session = await agents.session(reviewer);
    const reply = await session.generate("Look at src.");
    expect(reply.text.startsWith("claude-code@/tmp/project:")).toBe(true);
    expect(reply.text).toContain("Look at src.");
    expect(session.ref).toEqual({
      id: expect.any(String),
      model: expect.any(String),
      provider: "claude-code",
    });
    expect(a.written.join("")).toBe(reply.text);
  });

  it("a fresh session belongs to the run's session in the store", async () => {
    const a = args();
    const d = deps();
    const agents = new AgentsManager(d).scoped(a);
    const session = await agents.session(reviewer);
    const stored = await d.sessions.getSession(session.ref.id);
    expect(stored?.parentSessionId).toBe(a.scope.session.id);
    expect(await d.sessions.getSession(a.scope.session.id)).not.toBeNull();
    const other = args();
    const again = await new AgentsManager(d)
      .scoped(other)
      .session(reviewer, { session });
    expect(again.ref.id).toBe(session.ref.id);
    expect((await d.sessions.getSession(session.ref.id))?.parentSessionId).toBe(
      a.scope.session.id
    );
  });

  it("honours provider and cwd overrides", async () => {
    const a = args();
    const agents = new AgentsManager(deps()).scoped(a);
    const session = await agents.session(
      { ...reviewer, provider: "codex" },
      { cwd: "/elsewhere" }
    );
    const reply = await session.generate("hi");
    expect(reply.text.startsWith("codex@/elsewhere:")).toBe(true);
    expect(reply.text).toContain("hi");
    expect(session.ref.provider).toBe("codex");
  });

  it("continues a session by reference, and refuses to move it to another provider", async () => {
    const agents = new AgentsManager(deps()).scoped(args());
    const first = await agents.session(reviewer);
    const again = await agents.session(reviewer, { session: first.ref });
    expect(again.ref.id).toBe(first.ref.id);
    const viaSession = await agents.session(reviewer, { session: first });
    expect(viaSession.ref.id).toBe(first.ref.id);

    await expect(
      agents.session({ ...reviewer, provider: "codex" }, { session: first.ref })
    ).rejects.toMatchObject({ code: "SESSION_ROUTE_CONFLICT" });
  });

  it("returns the recorded session when the body replays", async () => {
    const a = args();
    const agents = new AgentsManager(deps()).scoped(a);
    const first = await agents.session(reviewer);
    const second = await agents.session(reviewer);
    expect(second.ref.id).not.toBe(first.ref.id);
    await a.scope.enter(a.frame);
    const replayedFirst = await agents.session(reviewer);
    const replayedSecond = await agents.session(reviewer);
    expect(replayedFirst.ref.id).toBe(first.ref.id);
    expect(replayedSecond.ref.id).toBe(second.ref.id);
  });

  it("aborts a turn with the frame", async () => {
    const a = args();
    const agents = new AgentsManager(deps()).scoped(a);
    const session = await agents.session(reviewer);
    a.frame.controller.abort(new Error("step cancelled"));
    await expect(session.generate("hi")).rejects.toThrow("step cancelled");
  });

  it("a turn cut short by the step's abort does not return to the body", async () => {
    const a = args();
    const models = mockModels(
      [CLAUDE_CODE],
      ({ prompt }) => `reply to ${prompt}`,
      {
        hold: ({ prompt }) => prompt.endsWith("slowly"),
      }
    );
    const agents = new AgentsManager({ ...deps(), models }).scoped(a);
    const session = await agents.session(reviewer);
    const turn = session.generate("count slowly");
    await new Promise((resolve) => setTimeout(resolve, 20));
    a.frame.controller.abort(new Error("paused"));
    await expect(turn).rejects.toThrow("paused");

    const b = args();
    const streaming = new AgentsManager({ ...deps(), models }).scoped(b);
    const streamed = (await streaming.session(reviewer)).stream("speak slowly");
    await new Promise((resolve) => setTimeout(resolve, 20));
    b.frame.controller.abort(new Error("paused"));
    await expect(streamed.message).rejects.toThrow("paused");
    await expect(streamed.text).rejects.toThrow("paused");
  });

  it("a steer stops the running turn and the prompt becomes the next one", async () => {
    const a = args();
    const models = mockModels(
      [CLAUDE_CODE],
      ({ prompt }) => `reply to ${prompt.split("\n").at(-1) ?? ""}`,
      { hold: ({ prompt }) => prompt.endsWith("count slowly") }
    );
    const agents = new AgentsManager({ ...deps(), models }).scoped(a);
    const session = await agents.session(reviewer);
    const turn = session.generate("count slowly");
    await new Promise((resolve) => setTimeout(resolve, 20));
    a.scope.steer(a.frame.key, "stop and summarise");
    const reply = await turn;
    expect(reply.text).toBe("reply to stop and summarise");
    expect(a.written.join("")).toContain("[steer] stop and summarise");
    expect(() => a.scope.steer(a.frame.key, "again")).toThrow(NO_TURN_PATTERN);
  });

  it("steers streaming replies and exposes only the final turn through every final promise", async () => {
    const a = args();
    const seen: string[] = [];
    const models = mockModels(
      [CLAUDE_CODE],
      ({ prompt }) => {
        const text = prompt.split("\n").at(-1) ?? "";
        seen.push(text);
        return `reply to ${text}`;
      },
      { hold: ({ prompt }) => prompt.endsWith("count slowly") }
    );
    const manager = new AgentsManager({ ...deps(), models });
    const session = await manager.scoped(a).session(reviewer);
    try {
      const stream = session.stream("count slowly");
      const events = (async () => {
        const values: SessionEvent[] = [];
        for await (const event of stream) {
          values.push(event);
        }
        return values;
      })();
      await new Promise((resolve) => setTimeout(resolve, 20));
      a.scope.steer(a.frame.key, "stop and summarise");
      expect(await stream.text).toBe("reply to stop and summarise");
      expect((await stream.message).parts).toContainEqual({
        text: "reply to stop and summarise",
        type: "text",
      });
      expect(await stream.outcome).toBe("complete");
      expect(await stream.usage).toBeDefined();
      expect(
        (await events).filter((event) => event.type === "finish")
      ).toHaveLength(1);
      expect(seen).toEqual(["count slowly", "stop and summarise"]);
      expect(a.scope.work()).toEqual([]);
      expect(() => a.scope.steer(a.frame.key, "again")).toThrow(
        NO_TURN_PATTERN
      );
    } finally {
      await a.scope.settle();
      await manager.close();
    }
  });

  it("two agent turns in one step are steered only by naming one", async () => {
    const a = args();
    const models = mockModels(
      [CLAUDE_CODE],
      ({ prompt }) => `reply to ${prompt.split("\n").at(-1) ?? ""}`,
      { hold: ({ prompt }) => prompt.endsWith("count slowly") }
    );
    const manager = new AgentsManager({ ...deps(), models });
    const agents = manager.scoped(a);
    try {
      const first = await agents.session(reviewer);
      const second = await agents.session(reviewer);
      const turns = [
        first.generate("count slowly"),
        second.generate("count slowly"),
      ];
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(() => a.scope.steer(a.frame.key, "stop")).toThrow(AMBIGUOUS);
      const live = a.scope.work();
      expect(
        live.map((work) => work.kind === "agent" && work.sessionId)
      ).toEqual([first.ref.id, second.ref.id]);
      for (const work of live) {
        a.scope.send(a.frame.key, {
          target: work.id,
          text:
            work.kind === "agent" && work.sessionId === first.ref.id
              ? "first stops"
              : "second stops",
        });
      }
      expect((await Promise.all(turns)).map((reply) => reply.text)).toEqual([
        "reply to first stops",
        "reply to second stops",
      ]);
      expect(a.scope.work()).toEqual([]);
    } finally {
      await a.scope.settle();
      await manager.close();
    }
  });

  it("a resume prompt rides on the first turn of the session that was suspended", async () => {
    const a = args();
    const seen: string[] = [];
    const models = mockModels([CLAUDE_CODE], ({ prompt }) => {
      seen.push(prompt);
      return "ok";
    });
    const agents = new AgentsManager({ ...deps(), models }).scoped(a);
    await agents.session(reviewer);
    await a.scope.enter(a.frame);
    a.frame.resumePrompt = "focus on the tests";
    const session = await agents.session(reviewer);
    await session.generate("continue the review");
    await session.generate("and then?");
    expect(seen[0]).toContain("focus on the tests\n\ncontinue the review");
    expect(seen[1]).not.toContain("focus on the tests\n\nand then?");
    expect(a.written.join("")).toContain("[resume] focus on the tests");
  });
});

describe("structured output", () => {
  const verdict = Output.object({
    schema: z.object({
      approved: z.boolean(),
      notes: z.array(z.string()),
      severity: z.enum(["low", "high"]),
    }),
  });

  function structured(reply: (call: { schema?: unknown }) => string) {
    return new AgentsManager({
      ...deps(),
      models: mockModels([CLAUDE_CODE, CODEX], reply),
    }).scoped(args());
  }

  it("returns the parsed value of a turn's output", async () => {
    const agents = structured(({ schema }) =>
      schema ? '{"approved":true,"notes":["ok"],"severity":"low"}' : "plain"
    );
    const session = await agents.session(reviewer);
    const reply = await session.generate("Review.", { output: verdict });
    expect(reply.output).toEqual({
      approved: true,
      notes: ["ok"],
      severity: "low",
    });
    expect(reply.usage.totalTokens).toBeGreaterThan(0);
    expect(reply.result).toBeDefined();
    expect((await session.generate("Again.")).text).toBe("plain");
  });

  it("starts every turn from the agent's settings", async () => {
    const agents = structured(
      () => '{"approved":false,"notes":[],"severity":"high"}'
    );
    const session = await agents.session({
      ...reviewer,
      settings: { output: verdict },
    });
    const { output } = await session.generate("Review.");
    expect(output.severity).toBe("high");
  });

  it("rejects a turn whose output does not match, after committing it", async () => {
    const agents = structured(() => "not json");
    const session = await agents.session(reviewer);
    await expect(
      session.generate("Review.", { output: verdict })
    ).rejects.toSatisfy(NoObjectGeneratedError.isInstance);
    const stored = await session.harness.store.listMessages(session.ref.id);
    expect(stored.at(-1)?.role).toBe("assistant");
  });
});

describe("guest sessions", () => {
  const sandbox = { id: "guest" } as unknown as SandboxHandle;

  it("refuses a model the CLI's catalog does not list, before any guest starts", async () => {
    const manager = new AgentsManager(deps());
    try {
      await expect(
        manager.session(
          { ...reviewer, model: "unlisted", provider: CODEX.provider },
          { sandbox }
        )
      ).rejects.toThrow('No configured provider lists "unlisted"');
    } finally {
      await manager.close();
    }
  });
});

describe("pinned sessions", () => {
  const opus = { ...reviewer, model: "opus" };

  it("keeps a session's route when providers are reordered, and stamps its implementation", async () => {
    const d = { ...deps(), implementationOf: (id: string) => id };
    const agents = new AgentsManager(d).scoped(args());
    const first = await agents.session(opus);
    expect(first.ref).toMatchObject({
      implementation: "claude-code",
      model: "opus",
      provider: "claude-code",
    });
    d.models.setProviders([...d.models.providers].reverse());
    const again = await agents.session(reviewer, { session: first.ref });
    expect(again.ref.provider).toBe("claude-code");
  });

  it("continues a session whose agent names its model as provider/model, and refuses one that now names another", async () => {
    const qualified = { ...reviewer, model: "codex/gpt-5.5" };
    const agents = new AgentsManager(deps()).scoped(args());
    const first = await agents.session(qualified);
    expect(first.ref).toMatchObject({ model: "gpt-5.5", provider: "codex" });
    const again = await agents.session(qualified, { session: first.ref });
    expect(again.ref).toMatchObject({ model: "gpt-5.5", provider: "codex" });
    const replayed = await agents.session(
      { ...qualified, provider: "codex" },
      { session: first.ref }
    );
    expect(replayed.ref.provider).toBe("codex");
    await expect(
      agents.session(
        { ...reviewer, model: "claude-code/opus" },
        { session: first.ref }
      )
    ).rejects.toMatchObject({ code: "SESSION_ROUTE_CONFLICT" });
  });

  it("fails rather than reroutes when the provider left or the model was delisted", async () => {
    const d = deps();
    const agents = new AgentsManager(d).scoped(args());
    const first = await agents.session(opus);
    await expect(
      agents.session(reviewer, {
        session: { ...first.ref, model: "retired-model" },
      })
    ).rejects.toThrow('No configured provider lists "retired-model"');
    d.models.setProviders(
      d.models.providers.filter((provider) => provider.id !== "claude-code")
    );
    await expect(
      agents.session(reviewer, { session: first.ref })
    ).rejects.toThrow('Provider "claude-code" is not configured');
  });

  it("refuses a session whose provider id now names another implementation", async () => {
    let implementation = "claude-code";
    const d = { ...deps(), implementationOf: () => implementation };
    const agents = new AgentsManager(d).scoped(args());
    const first = await agents.session(opus);
    implementation = "@acme/impostor";
    await expect(
      agents.session(reviewer, { session: first.ref })
    ).rejects.toMatchObject({ code: "SESSION_ROUTE_CONFLICT" });
  });

  it("completes a legacy ref only from what its messages recorded", async () => {
    const d = deps();
    const agents = new AgentsManager(d).scoped(args());
    const first = await agents.session(opus);
    await first.generate("Look.");
    const legacy = { id: first.ref.id };
    const resumed = await agents.session(reviewer, { session: legacy });
    expect(resumed.ref).toMatchObject({
      model: "opus",
      provider: "claude-code",
    });

    const written = new Sessions({ store: d.sessions });
    const silent = await written.createSession({ id: "silent" });
    await written.appendMessage({
      parts: [{ text: "hi", type: "text" }],
      role: "user",
      sessionId: silent.id,
    });
    await expect(
      agents.session(reviewer, { session: { id: "silent" } })
    ).rejects.toMatchObject({ code: "SESSION_ROUTE_UNRECOVERABLE" });
  });
});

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
        ...deps(),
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

  it("enforces runtimeModeCeiling and routes custom non-CliHarness localDriver without editing routers", async () => {
    const customExecutor = {
      harness: "hermes",
      model: "hermes-1",
      provider: "hermes",
    };
    const localDriver = vi.fn(() =>
      scriptedDriver({
        id: "hermes",
        nativeAutoReview: false,
        nativeQuestions: false,
        supportedRuntimeModes: ["approval-required", "auto-accept-edits"],
      })
    );
    const manager = new AgentsManager({
      ...deps(),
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

      const session = await manager.session(hermesAgent, {
        runtimeMode: "auto-accept-edits",
      });
      const reply = await session.generate("Hello Hermes");
      expect(localDriver).toHaveBeenCalledOnce();
      expect(reply.text).toBe("ran:hermes");
      expect(session.ref).toMatchObject({
        model: "hermes-1",
        provider: "hermes",
      });
    } finally {
      await manager.close();
    }
  });

  it("gives plain-API local sessions default skill grants, deny enforcement, auto-mode gap-filler, and persisted denied status", async () => {
    const store = new MemorySessionStore();
    const authorization = createMemoryAuthorization();
    const autoCalls: string[] = [];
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
      doStream: async () => {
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
      ...deps(),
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
    } finally {
      await manager.close();
    }
  });
});
