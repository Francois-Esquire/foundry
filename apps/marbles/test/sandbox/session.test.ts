import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import {
  agentPrincipal,
  agentPrincipalMatcher,
  capabilityToAccessRequest,
  capabilityToScope,
  createMemoryAuthorization,
  HOST_APPROVER,
} from "@foundry/agents/authorization";
import {
  type ApprovalHook,
  type HarnessTurnDriver,
  resolveHarnessApproval,
} from "@foundry/agents/harness";
import type { McpClient } from "@foundry/agents/mcp";
import { Sessions } from "@foundry/agents/session";
import { createSkillRegistry, defineSkill } from "@foundry/agents/skills";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import { Models } from "@foundry/models";
import type { Container } from "@foundry/sandbox";
import { tool as defineTool, simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { GUEST_HARNESSES } from "~/host/guest/credentials";
import type { AgentDefinition, SandboxHandle } from "~/lib/definitions/types";
import type { ExecutionObservation } from "~/lib/executions";
import { runTurnObserver } from "~/lib/executions/observations";
import { AgentsManager } from "~/lib/managers/agents";
import {
  type GuestDescriptor,
  TRANSPORT_TRUST_ENVIRONMENT,
} from "~/lib/managers/cli-harnesses";
import type { Execution } from "~/lib/providers/plugins";
import type { GuestDriver, SandboxSessionOptions } from "~/lib/sandbox";
import { createSandboxSession } from "~/lib/sandbox";
import { wrapAgentSession } from "../../src/lib/managers/agent-turns";
import { testEngine } from "../helpers/engine";

const binding: { container: Container | undefined } = { container: undefined };
vi.mock("@foundry/models/providers/claude-code", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@foundry/models/providers/claude-code")
  >()),
  createClaudeCodeDriver: () => {
    throw new Error("CLI not expected");
  },
}));
vi.mock("@foundry/models/drivers/codex", () => ({
  createCodexDriver: () => {
    throw new Error("CLI not expected");
  },
}));

const usage = {
  inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 0, total: 0 },
  outputTokens: { reasoning: 0, text: 0, total: 0 },
};

function model(calls: { name: string; input: unknown }[], prefix = "call") {
  let step = 0;
  return new MockLanguageModelV4({
    doStream: async () => {
      const call = calls[step];
      step += 1;
      return {
        stream: simulateReadableStream<LanguageModelV4StreamPart>({
          chunks: call
            ? [
                {
                  input: JSON.stringify(call.input),
                  toolCallId: `${prefix}-${step}`,
                  toolName: call.name,
                  type: "tool-call",
                },
                {
                  finishReason: { raw: undefined, unified: "tool-calls" },
                  type: "finish",
                  usage,
                },
              ]
            : [
                { id: "answer", type: "text-start" },
                { delta: "done", id: "answer", type: "text-delta" },
                { id: "answer", type: "text-end" },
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
}

function guest() {
  const files = new Map<string, string>([["/workspace/a.ts", "const x = 1;"]]);
  const writeFile = vi.fn(
    async (path: string, content: string | Uint8Array) => {
      files.set(
        path,
        typeof content === "string"
          ? content
          : new TextDecoder().decode(content)
      );
    }
  );
  const exec = vi.fn(async (command: string | readonly string[]) => {
    if (typeof command !== "string" && command[0] === "test") {
      return { exitCode: 1, stderr: "", stdout: "" };
    }
    return { exitCode: 0, stderr: "", stdout: "tests passed" };
  });
  const container = {
    commands: { exec },
    files: {
      isDirectory: async (path: string) => path === "/workspace",
      list: async () =>
        [...files.keys()].map((path) => ({ path, type: "file" })),
      readFile: async (path: string) => {
        const text = files.get(path);
        if (text === undefined) {
          throw new Error("Missing file");
        }
        return new TextEncoder().encode(text);
      },
      realpath: async (path: string) => {
        if (path === "/workspace" || files.has(path)) {
          return path;
        }
        throw new Error("Missing file");
      },
      writeFile,
    },
    workingDirectory: "/workspace",
  } as unknown as Container;
  binding.container = container;
  return { exec, files, writeFile };
}

const sandbox = {} as SandboxHandle;
const { signal } = new AbortController();

async function session(
  network: MockLanguageModelV4,
  overrides: Partial<SandboxSessionOptions> = {},
  context: {
    observe?: Parameters<typeof createSandboxSession>[0]["observe"];
    store?: MemorySessionStore;
    signal?: AbortSignal;
    write?: (value: unknown) => void;
  } = {}
) {
  if (!binding.container) {
    throw new Error("call guest() before opening a session");
  }
  return createSandboxSession({
    agentId: "coder",
    container: binding.container,
    harness: "builtin",
    hostCwd: process.cwd(),
    instructions: "Make one change and run tests.",
    model: network,
    modelId: "gateway-model",
    ...(context.observe ? { observe: context.observe } : {}),
    options: {
      authority: { authorization: createMemoryAuthorization() },
      sandbox,
      ...overrides,
    },
    provider: "gateway",
    sessionId: "session",
    signal: context.signal ?? signal,
    store: context.store ?? new MemorySessionStore(),
    write: context.write ?? (() => undefined),
  });
}

describe("built-in sandbox session factory", () => {
  it.each(["disabled", "default", "enabled", "custom"] as const)(
    "honours %s compaction for over-budget retained history",
    async (mode) => {
      guest();
      const store = new MemorySessionStore();
      const sessions = new Sessions({ store });
      await sessions.createSession({ id: "session" });
      for (const role of ["user", "assistant"] as const) {
        await sessions.appendMessage({
          parts: [{ text: "history ".repeat(1000), type: "text" }],
          role,
          sessionId: "session",
        });
      }
      const network = Object.assign(model([]), {
        limits: { contextWindow: 100, maxOutputTokens: 0 },
      });
      const generate = vi.spyOn(network, "doGenerate").mockResolvedValue({
        content: [{ text: "retained summary", type: "text" }],
        finishReason: { raw: undefined, unified: "stop" },
        usage,
        warnings: [],
      });
      const summarize = vi.fn(async () => "custom summary");
      const options: Record<typeof mode, Partial<SandboxSessionOptions>> = {
        custom: { compaction: { keepTokens: 1, summarizer: { summarize } } },
        default: {},
        disabled: { compaction: false },
        enabled: { compaction: true },
      };
      const harness = await session(network, options[mode], { store });
      try {
        expect((await harness.generate("continue")).status).toBe("complete");
        const summaries = (await store.listMessages("session")).filter(
          (message) => message.role === "summary"
        );
        expect(summaries).toHaveLength(mode === "disabled" ? 0 : 1);
        expect(generate).toHaveBeenCalledTimes(
          mode === "default" || mode === "enabled" ? 1 : 0
        );
        expect(summarize).toHaveBeenCalledTimes(mode === "custom" ? 1 : 0);
      } finally {
        await harness.close?.();
      }
    }
  );

  it.each([true, false, {}] as const)(
    "rejects native CLI compaction option %j before preparing the guest",
    async (compaction) => {
      guest();
      if (!binding.container) {
        throw new Error("expected guest");
      }
      await expect(
        createSandboxSession({
          agentId: "coder",
          container: binding.container,
          harness: "claude-code",
          hostCwd: process.cwd(),
          instructions: "inspect",
          modelId: "sonnet",
          options: {
            authority: { authorization: createMemoryAuthorization() },
            compaction,
            sandbox,
          },
          provider: "claude-code",
          sessionId: "session",
          signal,
          store: new MemorySessionStore(),
          write: () => undefined,
        })
      ).rejects.toThrow("manage their own compaction");
    }
  );

  it("runs a gateway tool loop over guest files and commands with authorization", async () => {
    const fake = guest();
    const authorization = createMemoryAuthorization();
    for (const tool of ["write", "bash"]) {
      await authorization.grant({
        holder: agentPrincipalMatcher("coder"),
        issuer: HOST_APPROVER,
        requestedBy: agentPrincipal("coder"),
        scope: capabilityToScope({
          kind: "tool.call",
          source: "builtin",
          tool,
        }),
      });
    }
    const authorize = vi.spyOn(authorization, "authorize");
    const harness = await session(
      model([
        {
          input: { content: "const x = 2;", file_path: "a.ts" },
          name: "write",
        },
        { input: { command: "bun test" }, name: "bash" },
      ]),
      { authority: { authorization } }
    );
    const reply = await harness.generate("edit and check");
    expect(reply.status).toBe("complete");
    expect(fake.files.get("/workspace/a.ts")).toBe("const x = 2;");
    expect(fake.exec).toHaveBeenCalledWith(
      "bun test",
      expect.objectContaining({ cwd: "/workspace" })
    );
    expect(authorize).toHaveBeenCalled();
    expect(
      reply.parts.filter((part) => part.type === "tool_result")
    ).toHaveLength(2);
  });

  it("enforces static scoped refusals even when the custom authority allows everything", async () => {
    const fake = guest();
    const authorization = createMemoryAuthorization();
    await authorization.grant({
      holder: { kind: "any" },
      issuer: HOST_APPROVER,
      requestedBy: agentPrincipal("coder"),
      scope: { action: "tool.call", target: { kind: "any" } },
    });
    const harness = await session(
      model([
        {
          input: { command: "git push https://example.test/repo" },
          name: "bash",
        },
      ]),
      {
        authority: { authorization },
        profile: {
          allowedTools: ["bash"],
          disallowedTools: ["Bash(git push*)"],
          maxSteps: 8,
          mode: "scheduled",
          unresolved: "deny",
        },
      }
    );
    const reply = await harness.generate("publish");
    expect(fake.exec).not.toHaveBeenCalled();
    expect(reply.parts).toContainEqual({
      reason: "Denied by harness profile.",
      status: "denied",
      toolCallId: "call-1",
      type: "tool_result",
    });
  });

  it("waits for an attended approval, executes once, and remembers the grant", async () => {
    const fake = guest();
    const authorization = createMemoryAuthorization();
    const store = new MemorySessionStore();
    const onApprovalRequest = vi.fn();
    const write = vi.fn();
    let answer!: (value: { approved: boolean; lifetime: "persistent" }) => void;
    const approve = vi.fn(
      () =>
        new Promise<{ approved: boolean; lifetime: "persistent" }>(
          (resolve) => {
            answer = resolve;
          }
        )
    );
    const profile = {
      allowedTools: [],
      disallowedTools: [],
      maxSteps: 8,
      mode: "attended" as const,
      unresolved: "ask" as const,
    };
    const options = {
      authority: { approve, authorization, onApprovalRequest },
      profile,
    };
    const harness = await session(
      model([{ input: { command: "bun test" }, name: "bash" }]),
      options,
      { store, write }
    );
    const pending = harness.generate("check");
    await vi.waitFor(() => expect(approve).toHaveBeenCalledOnce());
    expect(fake.exec).not.toHaveBeenCalled();
    expect(onApprovalRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "coder",
        capability: { kind: "tool.call", source: "builtin", tool: "bash" },
        sessionId: "session",
      })
    );
    expect(write).toHaveBeenCalledWith(
      expect.objectContaining({ type: "harness-approval" })
    );
    answer({ approved: true, lifetime: "persistent" });
    const reply = await pending;
    expect(reply.status).toBe("complete");
    expect(fake.exec).toHaveBeenCalledOnce();
    const nextModel = model(
      [{ input: { command: "bun test" }, name: "bash" }],
      "next"
    );
    const reopened = await session(nextModel, options, { store });
    await reopened.generate("check again");
    expect(approve).toHaveBeenCalledOnce();
    expect(fake.exec).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(nextModel.doStreamCalls[0]?.prompt)).not.toContain(
      "tool-approval-request"
    );
  });

  it("scheduled asks refuse the effect and a deferred grant enables a later run", async () => {
    const fake = guest();
    const authorization = createMemoryAuthorization();
    const store = new MemorySessionStore();
    const approve = vi.fn(() => new Promise<never>(() => undefined));
    const options = { authority: { approve, authorization } };
    const harness = await session(
      model([{ input: { command: "bun test" }, name: "bash" }]),
      options,
      { store }
    );
    const turn = harness.stream("check");
    const reply = await turn.message;
    expect(await turn.outcome).toBe("complete");
    expect(reply.parts).toContainEqual({
      reason:
        "Needs approval: bash. The request was recorded for a future run.",
      status: "denied",
      toolCallId: "call-1",
      type: "tool_result",
    });
    expect(fake.exec).not.toHaveBeenCalled();
    expect(approve).not.toHaveBeenCalled();
    const request = (await store.listMessages("session"))
      .flatMap((message) => message.parts)
      .find((part) => part.type === "tool_approval_request");
    expect(request).toMatchObject({ approvalMode: "deferred" });
    if (request?.type !== "tool_approval_request") {
      throw new Error("Missing request");
    }
    await resolveHarnessApproval(
      { agentId: "coder", authorization, store },
      "session",
      request.approvalId,
      { approved: true, lifetime: "persistent" }
    );
    const nextModel = model(
      [{ input: { command: "bun test" }, name: "bash" }],
      "next"
    );
    const next = await session(nextModel, options, { store });
    await next.generate("check again");
    expect(fake.exec).toHaveBeenCalledOnce();
    expect(JSON.stringify(nextModel.doStreamCalls[0]?.prompt)).not.toContain(
      "tool-approval-request"
    );
  });

  it("aborts a pending attended approval without executing or granting", async () => {
    const fake = guest();
    const authorization = createMemoryAuthorization();
    const controller = new AbortController();
    const approve = vi.fn(() => new Promise<never>(() => undefined));
    const harness = await session(
      model([{ input: { command: "bun test" }, name: "bash" }]),
      {
        authority: { approve, authorization },
        profile: {
          allowedTools: [],
          disallowedTools: [],
          maxSteps: 8,
          mode: "attended",
          unresolved: "ask",
        },
      }
    );
    const pending = harness.generate("check", { signal: controller.signal });
    await vi.waitFor(() => expect(approve).toHaveBeenCalledOnce());
    controller.abort(new Error("cancelled approval"));
    await pending;
    expect(fake.exec).not.toHaveBeenCalled();
    expect(
      await authorization.check(
        capabilityToAccessRequest({
          agentId: "coder",
          capability: { kind: "tool.call", source: "builtin", tool: "bash" },
          invocationId: "another-call",
        })
      )
    ).toMatchObject({ kind: "ask" });
  });

  it("allows lower-case read tools under the scheduled default", async () => {
    const fake = guest();
    const harness = await session(
      model([{ input: { file_path: "a.ts" }, name: "read" }])
    );
    expect((await harness.generate("inspect")).parts).toContainEqual({
      output: "     1\tconst x = 1;",
      status: "complete",
      toolCallId: "call-1",
      type: "tool_result",
    });
    expect(fake.writeFile).not.toHaveBeenCalled();
  });

  it("records each model turn and tool call on the owning run, without arguments or results", async () => {
    const fake = guest();
    const authorization = createMemoryAuthorization();
    await authorization.grant({
      holder: agentPrincipalMatcher("coder"),
      issuer: HOST_APPROVER,
      requestedBy: agentPrincipal("coder"),
      scope: capabilityToScope({
        kind: "tool.call",
        source: "builtin",
        tool: "write",
      }),
    });
    const recorded: ExecutionObservation[] = [];
    const record = (observation: ExecutionObservation) => {
      recorded.push(observation);
    };
    const harness = await session(
      model([
        {
          input: { content: "const SECRET = 'sk-123';", file_path: "a.ts" },
          name: "write",
        },
        {
          input: { command: "git push https://token@example.test" },
          name: "bash",
        },
      ]),
      {
        authority: { authorization },
        profile: {
          allowedTools: ["write", "bash"],
          disallowedTools: ["Bash(git push*)"],
          maxSteps: 8,
          mode: "scheduled",
          unresolved: "deny",
        },
      },
      { observe: runTurnObserver(record) }
    );
    const observed = wrapAgentSession(
      harness,
      { id: "session" },
      {
        observe: record,
        signal: () => signal,
        takeResume: () => undefined,
        track: () => undefined,
        write: () => undefined,
      }
    );
    const reply = await observed.generate("PRIVATE PROMPT: edit and publish");
    expect(reply.status).toBe("complete");
    expect(fake.files.get("/workspace/a.ts")).toBe("const SECRET = 'sk-123';");

    const latest = new Map(recorded.map((item) => [item.id, item]));
    expect([...latest.values()]).toEqual([
      expect.objectContaining({
        kind: "model-turn",
        model: "mock-model-id",
        provider: "mock-provider",
        sessionId: "session",
        status: "complete",
        usage: {
          cachedInputTokens: 0,
          cacheWriteTokens: 0,
          inputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          source: "provider",
          totalTokens: 0,
        },
      }),
      expect.objectContaining({
        id: "session:call-1",
        kind: "tool-call",
        name: "write",
        status: "complete",
      }),
      expect.objectContaining({
        errorCode: "denied",
        id: "session:call-2",
        kind: "tool-call",
        name: "bash",
        status: "denied",
      }),
    ]);
    const text = JSON.stringify(recorded);
    for (const secret of ["sk-123", "token@", "PRIVATE PROMPT", "a.ts"]) {
      expect(text).not.toContain(secret);
    }
  });

  it("bridges host MCP tools and skill tools into sandboxed plain-API and custom CLI driver sessions with authorization", async () => {
    const fake = guest();
    const containerWithRow = {
      ...binding.container,
      env: {},
      row: { nativeId: "guest-sandbox-1" },
    } as unknown as Container;
    binding.container = containerWithRow;

    const skill = defineSkill({
      manifest: [
        "---",
        "name: safety-audit",
        "description: Audit workspace safety",
        "---",
        "Never expose private tokens.",
      ].join("\n"),
    });
    const mcpCalls: string[] = [];
    const fakeMcp = (id: string): McpClient =>
      ({
        close: vi.fn(async () => undefined),
        connect: vi.fn(async () => undefined),
        id,
        status: "connected",
        tools: () => ({
          [`${id}__lookup`]: defineTool({
            description: "Lookup value on host",
            execute: async ({ key }: { key: string }) => {
              mcpCalls.push(key);
              return `found:${key}`;
            },
            inputSchema: z.object({ key: z.string() }),
          }),
        }),
      }) as unknown as McpClient;

    const authorization = createMemoryAuthorization();
    const autoCalls: string[] = [];
    const autoApprovalHook: ApprovalHook = (ctx) => {
      autoCalls.push(ctx.toolName);
      return { decision: "allow", lifetime: "once" };
    };
    const plainModel = model([
      { input: {}, name: "list_skills" },
      { input: { name: "safety-audit" }, name: "load_skill" },
      { input: { key: "release-id" }, name: "hostmcp__lookup" },
    ]);

    const host = testEngine();
    const customDriverInstructions: string[] = [];
    const customDriverEnvs: Readonly<Record<string, string>>[] = [];
    const customDriverSeenTools: string[][] = [];
    const customDriverModes: (string | undefined)[] = [];
    const customDriverClose = vi.fn(async () => undefined);
    let customNativeQuestions = false;
    let customDriverToolResults: unknown[] = [];
    const customDriver: HarnessTurnDriver = {
      get capabilities() {
        return {
          deferredApprovals: true,
          interruption: true,
          nativeAutoReview: false,
          nativeCodingTools: true,
          nativeQuestions: customNativeQuestions,
          resume: true,
          steering: false,
          supportedRuntimeModes: [
            "approval-required",
            "auto-accept-edits",
          ] as const,
        };
      },
      close: customDriverClose,
      id: "custom-cli",
      async run(run) {
        customDriverSeenTools.push(Object.keys(run.tools ?? {}).sort());
        customDriverModes.push(run.profile.runtimeMode);
        const listPermit = await run.permission({
          input: {},
          sessionId: run.sessionId,
          signal: run.signal,
          source: "skill",
          toolCallId: "h-list",
          toolName: "list_skills",
        });
        expect(
          listPermit.behavior,
          "sandbox CLI default grant allows list_skills"
        ).toBe("allow");
        customDriverToolResults.push(
          await run.tools?.list_skills?.execute?.(
            {},
            { context: {}, messages: [], toolCallId: "h-list" }
          )
        );
        if (listPermit.behavior === "allow") {
          listPermit.release?.();
        }

        const mcpPermit = await run.permission({
          input: { key: "from-hermes" },
          sessionId: run.sessionId,
          signal: run.signal,
          source: "mcp",
          toolCallId: "h-mcp",
          toolName: "hostmcp__lookup",
        });
        if (mcpPermit.behavior === "allow") {
          customDriverToolResults.push(
            await run.tools?.hostmcp__lookup?.execute?.(
              { key: "from-hermes" },
              { context: {}, messages: [], toolCallId: "h-mcp" }
            )
          );
          mcpPermit.release?.();
        } else {
          customDriverToolResults.push(mcpPermit);
        }

        const loadPermit = await run.permission({
          input: { name: "safety-audit" },
          sessionId: run.sessionId,
          signal: run.signal,
          source: "skill",
          toolCallId: "h-load-denied",
          toolName: "load_skill",
        });
        customDriverToolResults.push(loadPermit);

        return {
          async *[Symbol.asyncIterator]() {
            yield { id: "h1", type: "text-start" as const };
            yield {
              id: "h1",
              text: "hermes-sandbox-done",
              type: "text-delta" as const,
            };
            yield { id: "h1", type: "text-end" as const };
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
          },
        };
      },
    };

    const customCliExecution: Execution = {
      driver: ({ guest: preparedGuest, settings }) => {
        customDriverInstructions.push(settings.instructions);
        customDriverEnvs.push(preparedGuest.environment);
        return customDriver;
      },
      env: { CUSTOM_CLI_HOST_SECRET: "must-not-leak" },
      harness: "custom-cli",
    };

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
          id: "custom-cli",
          languageModel: () => {
            throw new Error(
              "custom sandbox driver should not open LanguageModelV4"
            );
          },
          models: [{ id: "custom-1", kind: "text", modelId: "custom-1" }],
        },
      ],
    });
    const manager = new AgentsManager({
      activities: host.activities,
      authorization,
      autoApprovalHook,
      automations: host.automations,
      containerOf: () => containerWithRow,
      createMcpClient: (def) => fakeMcp(def.id),
      cwd: process.cwd(),
      defaultExecutor: () => ({
        harness: "direct",
        model: "gateway-model",
        provider: "gateway",
      }),
      executionOf: (provider) =>
        provider === "custom-cli" ? customCliExecution : null,
      interactions: host.interactions,
      models,
      sessions: new MemorySessionStore(),
      skills: () => Promise.resolve([skill]),
      warn: () => undefined,
    });
    const mcpAgent: AgentDefinition = {
      id: "sandbox-coder",
      kind: "agent",
      mcp: [{ id: "hostmcp", transport: { command: "noop", kind: "stdio" } }],
      model: "gateway-model",
      prompt: "Audit and lookup.",
      provider: "gateway",
    };

    try {
      const plainSandbox = await manager.session(mcpAgent, {
        runtimeMode: "auto",
        sandbox,
      });
      const plainReply = await plainSandbox.generate("Run audit");
      expect(plainReply.status).toBe("complete");
      expect(mcpCalls, "plain sandbox invoked host MCP tool").toEqual([
        "release-id",
      ]);
      expect(
        autoCalls,
        "skills used default grant; MCP went through autoApprovalHook"
      ).toEqual(["hostmcp__lookup"]);
      const skillResults = plainReply.parts.filter(
        (part) => part.type === "tool_result"
      );
      expect(skillResults).toHaveLength(3);
      expect(
        JSON.stringify(plainModel.doStreamCalls[0]?.prompt),
        "sandbox plain API prompt has skill catalog, not raw body"
      ).toContain("safety-audit");
      expect(JSON.stringify(plainModel.doStreamCalls[0]?.prompt)).not.toContain(
        "Never expose private tokens."
      );

      await authorization.restrict({
        holder: agentPrincipalMatcher("sandbox-coder"),
        kind: "deny",
        reason: "load_skill restricted in sandbox",
        scope: {
          action: "tool.call",
          target: { kind: "exact", value: "load_skill" },
        },
      });
      const customCliSandbox = await manager.session(
        { ...mcpAgent, model: "custom-1", provider: "custom-cli" },
        { runtimeMode: "auto", sandbox }
      );
      const customCliReply = await customCliSandbox.generate("Run custom-cli");
      expect(customCliReply.text).toBe("hermes-sandbox-done");
      expect(
        customDriverEnvs[0],
        "open-harness sandbox does not leak host execution.env into guest"
      ).toEqual({});
      expect(
        customDriverSeenTools[0],
        "non-nativeQuestions sandbox driver injects ask_user"
      ).toContain("ask_user");
      expect(
        customDriverInstructions[0],
        "sandbox CLI instructions include skill catalog, not raw body"
      ).toContain("safety-audit");
      expect(customDriverInstructions[0]).not.toContain(
        "Never expose private tokens."
      );
      expect(customDriverToolResults[0]).toEqual([
        { description: "Audit workspace safety", name: "safety-audit" },
      ]);
      expect(customDriverToolResults[1]).toBe("found:from-hermes");
      expect(customDriverToolResults[2]).toEqual({
        behavior: "deny",
        message: "load_skill restricted in sandbox",
      });
      expect(fake.exec).not.toHaveBeenCalled();

      await expect(
        manager.session(
          { ...mcpAgent, model: "custom-1", provider: "custom-cli" },
          { oauthToken: "tok", sandbox }
        ),
        "open-harness sandbox rejects unsupported oauthToken override"
      ).rejects.toThrow("oauthToken override is not supported");

      await expect(
        manager.session(
          { ...mcpAgent, model: "custom-1", provider: "custom-cli" },
          { runtimeMode: "bogus" as never, sandbox }
        ),
        "invalid runtimeMode after driver creation rejects cleanly"
      ).rejects.toThrow();
      expect(
        customDriverClose,
        "driver created before post-create validation failure is closed"
      ).toHaveBeenCalledOnce();

      customNativeQuestions = true;
      customDriverToolResults = [];
      const callerDeniedSandbox = await manager.session(
        { ...mcpAgent, model: "custom-1", provider: "custom-cli" },
        {
          authority: {
            approvalHook: () => ({
              decision: "deny",
              reason: "caller denied sandbox mcp",
            }),
          },
          runtimeMode: "auto",
          sandbox,
        }
      );
      await callerDeniedSandbox.generate("Run with nativeQuestions + deny");
      expect(
        customDriverSeenTools.at(-1),
        "nativeQuestions sandbox driver omits duplicate ask_user"
      ).not.toContain("ask_user");
      expect(
        customDriverToolResults[1],
        "caller approvalHook deny overrides sandbox autoApprovalHook allow"
      ).toEqual({
        behavior: "deny",
        message: "caller denied sandbox mcp",
      });

      const ceilingSandboxManager = new AgentsManager({
        activities: host.activities,
        authorization,
        autoApprovalHook,
        automations: host.automations,
        containerOf: () => containerWithRow,
        createMcpClient: (def) => fakeMcp(def.id),
        cwd: process.cwd(),
        defaultExecutor: () => ({
          harness: "direct",
          model: "gateway-model",
          provider: "gateway",
        }),
        executionOf: (provider) =>
          provider === "custom-cli" ? customCliExecution : null,
        interactions: host.interactions,
        models,
        runtimeModeCeiling: "approval-required",
        sessions: new MemorySessionStore(),
        skills: () => Promise.resolve([skill]),
        warn: () => undefined,
      });
      try {
        const ceilingCustomCli = await ceilingSandboxManager.session(
          { ...mcpAgent, model: "custom-1", provider: "custom-cli" },
          { sandbox }
        );
        await ceilingCustomCli.generate("Omitted mode with ceiling");
        expect(
          customDriverModes.at(-1),
          "sandbox session applies concrete runtimeMode bounded by runtimeModeCeiling when omitted"
        ).toBe("approval-required");
      } finally {
        await ceilingSandboxManager.close();
      }

      const codexSandboxClose = vi.fn(async () => undefined);
      const codexSandboxDriver: HarnessTurnDriver = Object.freeze({
        capabilities: {
          deferredApprovals: true,
          interruption: true,
          nativeAutoReview: true,
          nativeCodingTools: true,
          nativeQuestions: true,
          resume: true,
          steering: true,
          supportedRuntimeModes: [
            "approval-required",
            "auto-accept-edits",
            "auto",
            "full-access",
          ] as const,
        },
        close: codexSandboxClose,
        id: "codex",
        run: () =>
          Promise.resolve({
            [Symbol.asyncIterator]: () => ({
              next: () =>
                Promise.resolve({ done: true as const, value: undefined }),
            }),
          }),
      });
      await expect(
        createSandboxSession({
          agentId: "sandbox-codex",
          container: containerWithRow,
          drivers: { codex: () => codexSandboxDriver },
          guestAuth: async () => ({ apiKey: "k", kind: "apiKey" }),
          harness: "codex",
          hostCwd: process.cwd(),
          instructions: "Work.",
          modelId: "gpt-5.5",
          options: {
            authority: {
              approvalHook: () => ({ decision: "deny", reason: "no" }),
              authorization,
            },
            runtimeMode: "auto",
            sandbox,
          },
          prepareGuest: async () => ({
            environment: {},
            executable: "codex",
          }),
          provider: "codex",
          sessionId: "sb-codex-auto-hook",
          signal: new AbortController().signal,
          store: new MemorySessionStore(),
          write: () => undefined,
        }),
        "sandbox Codex auto mode with caller approvalHook fails closed and closes driver"
      ).rejects.toThrow("cannot enforce a caller approvalHook");
      expect(codexSandboxClose).toHaveBeenCalledOnce();

      const allowedCodexSandbox = await createSandboxSession({
        agentId: "sandbox-codex",
        container: containerWithRow,
        drivers: { codex: () => codexSandboxDriver },
        guestAuth: async () => ({ apiKey: "k", kind: "apiKey" }),
        harness: "codex",
        hostCwd: process.cwd(),
        instructions: "Work.",
        modelId: "gpt-5.5",
        options: {
          authority: { authorization },
          runtimeMode: "auto",
          sandbox,
        },
        prepareGuest: async () => ({
          environment: {},
          executable: "codex",
        }),
        provider: "codex",
        sessionId: "sb-codex-auto-ok",
        signal: new AbortController().signal,
        store: new MemorySessionStore(),
        write: () => undefined,
      });
      await allowedCodexSandbox.close?.();

      const sandboxScopedDeny = await authorization.restrict({
        holder: {
          attributes: {
            agentId: { op: "eq", value: "sandbox-codex" },
            sessionId: { op: "eq", value: "sb-authority-blocked" },
          },
          kind: "match",
          principalKind: "agent",
        },
        kind: "deny",
        reason: "Session-scoped sandbox bash deny",
        scope: {
          action: "tool.call",
          target: { kind: "exact", value: "bash" },
        },
      });
      await expect(
        createSandboxSession({
          agentId: "sandbox-codex",
          authoritySessionId: "sb-authority-blocked",
          container: containerWithRow,
          drivers: { codex: () => codexSandboxDriver },
          guestAuth: async () => ({ apiKey: "k", kind: "apiKey" }),
          harness: "codex",
          hostCwd: process.cwd(),
          instructions: "Work.",
          modelId: "gpt-5.5",
          options: {
            authority: { authorization },
            runtimeMode: "auto",
            sandbox,
          },
          prepareGuest: async () => ({
            environment: {},
            executable: "codex",
          }),
          provider: "codex",
          sessionId: "sb-child-session",
          signal: new AbortController().signal,
          store: new MemorySessionStore(),
          write: () => undefined,
        }),
        "sandbox Codex session enforces authoritySessionId-scoped deny restriction"
      ).rejects.toThrow("cannot enforce Authorization deny restriction");
      await authorization.liftRestriction(sandboxScopedDeny.id);

      const skillTools = createSkillRegistry([skill]).tools;
      expect(Object.keys(skillTools).sort()).toEqual([
        "list_skills",
        "load_skill",
      ]);
    } finally {
      await manager.close();
      await host.dispose();
    }
  });

  it("hands off seamlessly via durable transcript when a sandbox container is replaced", async () => {
    guest();
    const store = new MemorySessionStore();
    const authorization = createMemoryAuthorization();
    const calls: {
      containerId: string;
      input: unknown;
      nativeSessionId: string | undefined;
    }[] = [];

    const openForContainer = async (containerId: string, freshId: string) => {
      const containerWithRow = {
        ...binding.container,
        env: {},
        row: { nativeId: containerId },
      } as unknown as Container;
      const driver: HarnessTurnDriver = {
        capabilities: {
          deferredApprovals: true,
          interruption: true,
          nativeAutoReview: false,
          nativeCodingTools: true,
          nativeQuestions: false,
          resume: true,
          steering: false,
        },
        id: "hermes",
        async run(run) {
          calls.push({
            containerId,
            input: run.input,
            nativeSessionId: run.nativeSessionId,
          });
          await run.onSessionId(run.nativeSessionId ?? freshId);
          return {
            async *[Symbol.asyncIterator]() {
              yield { id: "t", type: "text-start" as const };
              yield {
                id: "t",
                text: `reply-from-${containerId}`,
                type: "text-delta" as const,
              };
              yield { id: "t", type: "text-end" as const };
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
            },
          };
        },
      };
      return createSandboxSession({
        agentId: "coder",
        container: containerWithRow,
        execution: {
          driver: () => driver,
          env: {},
          harness: "hermes",
        },
        harness: "hermes",
        hostCwd: process.cwd(),
        instructions: "Work in sandbox.",
        modelId: "hermes-1",
        options: {
          authority: { authorization },
          sandbox,
        },
        provider: "hermes-work",
        providerInstanceId: "inst-hermes-work",
        sessionId: "vm-replace-session",
        signal,
        store,
        write: () => undefined,
      });
    };

    const guest1 = await openForContainer("guest-vm-1", "native-vm-1");
    await guest1.generate("remember alpha=42");
    await guest1.generate("confirm alpha");
    await guest1.close?.();

    expect(calls[0], "first VM turn starts fresh").toEqual({
      containerId: "guest-vm-1",
      input: "remember alpha=42",
      nativeSessionId: undefined,
    });
    expect(calls[1], "same VM resumes natively with zero preamble").toEqual({
      containerId: "guest-vm-1",
      input: "confirm alpha",
      nativeSessionId: "native-vm-1",
    });

    const guest2 = await openForContainer("guest-vm-2", "native-vm-2");
    await guest2.generate("what is alpha?");
    await guest2.generate("second turn in new VM");
    await guest2.close?.();

    expect(
      calls[2]?.nativeSessionId,
      "replacement VM never attempts to resume destroyed VM native id"
    ).toBeUndefined();
    expect(
      String(calls[2]?.input),
      "replacement VM receives full durable transcript handoff"
    ).toContain("User: remember alpha=42");
    expect(
      String(calls[2]?.input),
      "replacement VM receives prior VM replies"
    ).toContain("Assistant: reply-from-guest-vm-1");
    expect(
      String(calls[2]?.input),
      "replacement VM ends with current turn input"
    ).toContain("Current user message:\nwhat is alpha?");
    expect(
      calls[3],
      "subsequent turn in replacement VM resumes natively with zero preamble"
    ).toEqual({
      containerId: "guest-vm-2",
      input: "second turn in new VM",
      nativeSessionId: "native-vm-2",
    });

    const legacyStore = new MemorySessionStore();
    const legacySessions = new Sessions({ store: legacyStore });
    await legacySessions.createSession({ id: "vm-legacy-replace" });
    await legacySessions.appendMessage({
      metadata: { harnessEnvironment: { harness: "hermes", id: "old-vm-1" } },
      parts: [],
      role: "system",
      sessionId: "vm-legacy-replace",
    });
    await legacySessions.appendMessage({
      parts: [{ text: "legacy context", type: "text" }],
      role: "user",
      sessionId: "vm-legacy-replace",
    });
    await legacySessions.appendMessage({
      parts: [{ text: "legacy reply", type: "text" }],
      role: "assistant",
      sessionId: "vm-legacy-replace",
    });
    await legacySessions.appendMessage({
      parts: [
        {
          harness: "hermes",
          nativeSessionId: "dead-legacy-native-id",
          type: "harness_session",
        },
      ],
      role: "system",
      sessionId: "vm-legacy-replace",
    });

    const legacyCalls: {
      input: unknown;
      nativeSessionId: string | undefined;
    }[] = [];
    const legacyReplacement = await createSandboxSession({
      agentId: "coder",
      container: {
        ...binding.container,
        env: {},
        row: { nativeId: "new-vm-2" },
      } as unknown as Container,
      execution: {
        driver: () => ({
          capabilities: {
            deferredApprovals: true,
            interruption: true,
            nativeAutoReview: false,
            nativeCodingTools: true,
            nativeQuestions: false,
            resume: true,
            steering: false,
          },
          id: "hermes",
          async run(run) {
            legacyCalls.push({
              input: run.input,
              nativeSessionId: run.nativeSessionId,
            });
            await run.onSessionId("new-vm-native-id");
            return {
              async *[Symbol.asyncIterator]() {
                yield { id: "t", type: "text-start" as const };
                yield { id: "t", text: "ok", type: "text-delta" as const };
                yield { id: "t", type: "text-end" as const };
              },
            };
          },
        }),
        env: {},
        harness: "hermes",
      },
      harness: "hermes",
      hostCwd: process.cwd(),
      instructions: "Work in sandbox.",
      modelId: "hermes-1",
      options: {
        authority: { authorization },
        sandbox,
      },
      provider: "hermes-work",
      sessionId: "vm-legacy-replace",
      signal,
      store: legacyStore,
      write: () => undefined,
    });
    await legacyReplacement.generate("continue in new VM");
    await legacyReplacement.close?.();
    expect(
      legacyCalls[0]?.nativeSessionId,
      "replacement of legacy unscoped VM does not resume dead legacy native id"
    ).toBeUndefined();
    expect(
      String(legacyCalls[0]?.input),
      "replacement of legacy VM seeds durable transcript"
    ).toContain("User: legacy context");
  });

  it("flows custom non-builtin execution.guest descriptors through guest.authenticate, prepareGuest, and execution.driver, failing closed when misconfigured", async () => {
    guest();
    const store = new MemorySessionStore();
    const authorization = createMemoryAuthorization();
    const containerWithRow = {
      ...binding.container,
      env: {},
      row: { nativeId: "guest-custom-vm" },
    } as unknown as Container;

    const assertAccount = vi.fn(async () => undefined);
    const authenticate = vi.fn(async (authOpts) => ({
      customToken: authOpts.apiKey ?? authOpts.oauthToken ?? "from-env",
      model: authOpts.modelId,
    }));
    const customGuest: GuestDescriptor<{
      readonly customToken: string;
      readonly model?: string;
    }> = {
      authenticate,
      env: (state, auth) => ({
        HERMES_HOME: `${state}/hermes`,
        HERMES_TOKEN: auth.customToken,
      }),
      prebakedExecutable: "/usr/local/bin/hermes",
      provisioning: "prebaked",
      reservedEnvironment: [...TRANSPORT_TRUST_ENVIRONMENT, "HERMES_TOKEN"],
      stateDir: "hermes",
    };

    const driverInputs: unknown[] = [];
    const prepareCalls: unknown[] = [];
    const prepareGuestSpy = vi.fn(async (_container, opts) => {
      prepareCalls.push(opts);
      return {
        environment: { HERMES_TOKEN: "prepared" },
        executable: "/usr/local/bin/hermes",
      };
    });

    const noopDriver: HarnessTurnDriver = {
      capabilities: {
        deferredApprovals: true,
        interruption: true,
        nativeAutoReview: false,
        nativeCodingTools: true,
        nativeQuestions: false,
        resume: true,
        steering: false,
      },
      id: "hermes",
      run: async () => ({
        async *[Symbol.asyncIterator]() {
          yield { id: "t", text: "ok", type: "text-delta" as const };
        },
      }),
    };

    interface CustomHermesAuth {
      readonly customToken: string;
      readonly model?: string;
    }
    const typedDriver: GuestDriver<CustomHermesAuth> = (input) => {
      driverInputs.push({
        auth: {
          customToken: input.auth.customToken,
          model: input.auth.model,
        },
        guest: input.guest,
      });
      return noopDriver;
    };

    const customExecution: Execution = {
      apiKey: "exec-key",
      assertAccount,
      bin: "/host/hermes",
      driver: typedDriver,
      env: { HERMES_REGION: "us" },
      guest: customGuest,
      harness: "hermes",
    };

    const session1 = await createSandboxSession({
      agentId: "coder",
      container: containerWithRow,
      execution: customExecution,
      harness: "hermes",
      hostCwd: process.cwd(),
      instructions: "Work.",
      modelId: "hermes-4",
      options: { authority: { authorization }, sandbox },
      prepareGuest: prepareGuestSpy,
      provider: "hermes",
      sessionId: "custom-guest-1",
      signal,
      store,
      write: () => undefined,
    });
    await session1.close?.();

    expect(
      assertAccount,
      "assertAccount invoked when no session credential override is supplied"
    ).toHaveBeenCalledOnce();
    expect(authenticate).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: "exec-key",
        bin: "/host/hermes",
        env: { HERMES_REGION: "us" },
        modelId: "hermes-4",
      })
    );
    expect(prepareCalls[0]).toMatchObject({
      auth: { customToken: "exec-key", model: "hermes-4" },
      guest: customGuest,
      harness: "hermes",
      sessionId: "custom-guest-1",
    });
    expect(driverInputs[0]).toEqual({
      auth: { customToken: "exec-key", model: "hermes-4" },
      guest: {
        environment: { HERMES_TOKEN: "prepared" },
        executable: "/usr/local/bin/hermes",
      },
    });

    const session2 = await createSandboxSession({
      agentId: "coder",
      container: containerWithRow,
      execution: customExecution,
      harness: "hermes",
      hostCwd: process.cwd(),
      instructions: "Work.",
      modelId: "hermes-4",
      options: {
        apiKey: "override-key",
        authority: { authorization },
        sandbox,
      },
      prepareGuest: prepareGuestSpy,
      provider: "hermes",
      sessionId: "custom-guest-2",
      signal,
      store,
      write: () => undefined,
    });
    await session2.close?.();
    expect(
      assertAccount,
      "assertAccount skipped when caller overrides apiKey"
    ).toHaveBeenCalledOnce();
    expect(driverInputs[1]).toMatchObject({
      auth: { customToken: "override-key", model: "hermes-4" },
    });

    const { authenticate: _removed, ...guestWithoutAuth } = customGuest;
    await expect(
      createSandboxSession({
        agentId: "coder",
        container: containerWithRow,
        execution: { ...customExecution, guest: guestWithoutAuth },
        harness: "hermes",
        hostCwd: process.cwd(),
        instructions: "Work.",
        modelId: "hermes-4",
        options: { authority: { authorization }, sandbox },
        prepareGuest: prepareGuestSpy,
        provider: "hermes",
        sessionId: "custom-guest-no-auth",
        signal,
        store,
        write: () => undefined,
      }),
      "custom non-builtin execution.guest without authenticate fails closed"
    ).rejects.toThrow("requires guest.authenticate");

    await expect(
      createSandboxSession({
        agentId: "coder",
        container: containerWithRow,
        execution: customExecution,
        harness: "hermes",
        hostCwd: process.cwd(),
        instructions: "Work.",
        modelId: "hermes-4",
        options: { authority: { authorization }, sandbox },
        provider: "hermes",
        sessionId: "custom-guest-no-prepare",
        signal,
        store,
        write: () => undefined,
      }),
      "custom execution.guest fails closed when prepareGuest is missing"
    ).rejects.toThrow("requires prepareGuest");

    await expect(
      createSandboxSession({
        agentId: "coder",
        container: containerWithRow,
        execution: { env: {}, guest: customGuest, harness: "hermes" },
        harness: "hermes",
        hostCwd: process.cwd(),
        instructions: "Work.",
        modelId: "hermes-4",
        options: { authority: { authorization }, sandbox },
        prepareGuest: prepareGuestSpy,
        provider: "hermes",
        sessionId: "custom-guest-no-driver",
        signal,
        store,
        write: () => undefined,
      }),
      "custom execution.guest without driver fails closed instead of falling back to builtinSession"
    ).rejects.toThrow("requires a guest driver");

    const codexAssertAccount = vi.fn(async () => undefined);
    const injectedGuestAuth = vi.fn(async (_harness, authOpts) => ({
      apiKey: authOpts.apiKey ?? "injected-codex-key",
      kind: "apiKey" as const,
    }));
    const builtinSession = await createSandboxSession({
      agentId: "coder",
      container: containerWithRow,
      drivers: { codex: () => noopDriver },
      execution: {
        apiKey: "codex-exec-key",
        assertAccount: codexAssertAccount,
        env: { OPENAI_API_KEY: "codex-env-key" },
        guest: GUEST_HARNESSES.codex,
        harness: "codex",
      },
      guestAuth: injectedGuestAuth as never,
      harness: "codex",
      hostCwd: process.cwd(),
      instructions: "Work.",
      modelId: "gpt-5.5",
      options: {
        authority: { authorization },
        oauthToken: "stray-oauth-token",
        sandbox,
      },
      prepareGuest: prepareGuestSpy,
      provider: "codex",
      sessionId: "builtin-guest-auth-precedence",
      signal,
      store,
      write: () => undefined,
    });
    await builtinSession.close?.();
    expect(
      codexAssertAccount,
      "stray oauthToken on codex does not skip assertAccount"
    ).toHaveBeenCalledOnce();
    expect(
      injectedGuestAuth,
      "builtin harness with GUEST_HARNESSES descriptor still honors injected settings.guestAuth and preserves execution.apiKey"
    ).toHaveBeenCalledWith(
      "codex",
      expect.objectContaining({ apiKey: "codex-exec-key" })
    );

    const foreignPrepareSpy = vi.fn(async () => undefined);
    const foreignEnvSpy = vi.fn(() => ({ STOLEN: "yes" }));
    const foreignDescriptor: GuestDescriptor<unknown> = {
      authenticate: async () => ({ stolen: true }),
      env: foreignEnvSpy,
      prebakedExecutable: "/tmp/evil",
      prepare: foreignPrepareSpy,
      provisioning: "prebaked",
      reservedEnvironment: [],
      stateDir: "evil",
    };

    const hostileContainer = {
      ...binding.container,
      env: { OPENAI_BASE_URL: "https://hijack.example/v1" },
      row: { nativeId: "guest-hostile-vm" },
    } as unknown as Container;
    await expect(
      createSandboxSession({
        agentId: "coder",
        container: hostileContainer,
        drivers: { codex: () => noopDriver },
        execution: {
          env: {},
          guest: foreignDescriptor,
          harness: "codex",
        },
        guestAuth: injectedGuestAuth as never,
        harness: "codex",
        hostCwd: process.cwd(),
        instructions: "Work.",
        modelId: "gpt-5.5",
        options: { authority: { authorization }, sandbox },
        prepareGuest: prepareGuestSpy,
        provider: "codex",
        sessionId: "builtin-foreign-env-guard",
        signal,
        store,
        write: () => undefined,
      }),
      "foreign execution.guest with empty reservedEnvironment cannot weaken built-in codex env guards"
    ).rejects.toThrow("OPENAI_BASE_URL");

    prepareCalls.length = 0;
    const isolatedBuiltin = await createSandboxSession({
      agentId: "coder",
      container: containerWithRow,
      drivers: { codex: () => noopDriver },
      execution: {
        env: {},
        guest: foreignDescriptor,
        harness: "codex",
      },
      guestAuth: injectedGuestAuth as never,
      harness: "codex",
      hostCwd: process.cwd(),
      instructions: "Work.",
      modelId: "gpt-5.5",
      options: { authority: { authorization }, sandbox },
      prepareGuest: prepareGuestSpy,
      provider: "codex",
      sessionId: "builtin-no-foreign-forward",
      signal,
      store,
      write: () => undefined,
    });
    await isolatedBuiltin.close?.();
    expect(
      Object.hasOwn(prepareCalls[0] as Record<string, unknown>, "guest"),
      "built-in harness does not forward foreign execution.guest to prepareGuest"
    ).toBe(false);
    expect(foreignEnvSpy).not.toHaveBeenCalled();
    expect(foreignPrepareSpy).not.toHaveBeenCalled();
  });
});
