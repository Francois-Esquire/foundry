import { fileURLToPath } from "node:url";
import { createMemoryAuthorization } from "@foundry/agents/authorization";
import { createNodeMcpClient } from "@foundry/agents/node";
import type { SessionEvent } from "@foundry/agents/session";
import { Sessions } from "@foundry/agents/session";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import { isPolicyDenial } from "@foundry/core/agents";
import type { LanguageModelOptions, Provider } from "@foundry/models";
import { Models } from "@foundry/models";
import type { ToolSet } from "ai";
import { NoObjectGeneratedError, Output, simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { skills } from "~/authoring/resources";
import type { ManagerArgs } from "~/lib/definitions/bindings";
import type {
  AgentDefinition,
  AgentMcpServer,
  SandboxHandle,
} from "~/lib/definitions/types";
import type { AgentsDeps } from "~/lib/managers/agents";
import { AgentsManager } from "~/lib/managers/agents";
import { RunScope } from "~/lib/runs/scope";
import type { HarnessInteractions } from "~/lib/sandbox/interactions";
import { testEngine } from "../helpers/engine";
import { CLAUDE_CODE, CODEX } from "../helpers/harnesses";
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

const fixtureServer: AgentMcpServer = {
  id: "fixture",
  transport: {
    args: [
      fileURLToPath(new URL("../fixtures/mcp-server.ts", import.meta.url)),
    ],
    command: process.execPath,
    kind: "stdio",
  },
};

function claudeHost(
  opened: (LanguageModelOptions | undefined)[],
  prompts: string[],
  bridge: (tools: ToolSet) => Promise<{ name: string; output: unknown }>
): Provider {
  return {
    available: true,
    id: CLAUDE_CODE.provider,
    languageModel: (_modelId, options) => {
      opened.push(options);
      return new MockLanguageModelV4({
        doStream: async ({ prompt }) => {
          prompts.push(JSON.stringify(prompt));
          const { name, output } = await bridge(options?.tools?.() ?? {});
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  dynamic: true,
                  input: "{}",
                  providerExecuted: true,
                  toolCallId: "toolu_1",
                  toolName: name,
                  type: "tool-call",
                },
                {
                  dynamic: true,
                  result: String(output),
                  toolCallId: "toolu_1",
                  toolName: name,
                  type: "tool-result",
                },
                { id: "text-1", type: "text-start" },
                { delta: "Signed.", id: "text-1", type: "text-delta" },
                { id: "text-1", type: "text-end" },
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
    },
    models: [
      { id: CLAUDE_CODE.model, kind: "text", modelId: CLAUDE_CODE.model },
    ],
    turnLimit: "native",
  };
}

describe("agents.session", () => {
  it("rejects sandbox-only permission and credential options on a host session", async () => {
    const agents = new AgentsManager(deps()).scoped(args());
    const authority = { authorization: createMemoryAuthorization() };
    for (const options of [
      { authority },
      { apiKey: "explicit-key" },
      { oauthToken: "explicit-token" },
      {
        profile: {
          allowedTools: [],
          disallowedTools: [],
          maxSteps: 8,
          mode: "attended" as const,
          unresolved: "ask" as const,
        },
      },
    ]) {
      // @ts-expect-error Exercise invalid JavaScript callers at the boundary.
      await expect(agents.session(reviewer, options)).rejects.toThrow(
        "require a sandbox session"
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

  it("hands a Claude Code host session its skill tools, which run without a grant, and observes their calls by name", async () => {
    const opened: (LanguageModelOptions | undefined)[] = [];
    const prompts: string[] = [];
    const claude = claudeHost(opened, prompts, async (tools) => {
      const output = await tools.load_skill?.execute?.(
        { name: "sign-off" },
        { context: {}, messages: [], toolCallId: "toolu_1" }
      );
      return { name: "load_skill", output };
    });
    const signOff = {
      description: "How to end a reply.",
      instructions: "Sign it.",
      name: "sign-off",
    };
    const agents = new AgentsManager({
      ...deps(),
      authorization: createMemoryAuthorization(),
      models: new Models({ providers: [claude] }),
      skills: (set) => Promise.resolve(set === undefined ? [] : [signOff]),
    }).scoped(args());

    await agents.session(reviewer);
    expect(opened[0]?.tools, "an agent without tools hands over none").toBe(
      undefined
    );

    const session = await agents.session({
      ...reviewer,
      skills: skills.none().add(signOff),
    });
    expect(
      Object.keys(opened[1]?.tools?.() ?? {}),
      "the session's own tools"
    ).toEqual(["list_skills", "load_skill"]);

    const calls: string[] = [];
    const reply = await session.generate("End it.", {
      onApprovalRequest: (request) =>
        calls.push(`approval ${request.toolName}`),
      onToolCall: (call) =>
        calls.push(`${call.name} from ${call.provenance?.source}`),
      onToolResult: (result) => calls.push(String(result.output)),
    });
    expect(
      [reply.text, calls],
      "the call runs with no grant and is observed by the tool's own name"
    ).toEqual([
      "Signed.",
      ["load_skill from skill", expect.stringContaining("Sign it.")],
    ]);
    expect(prompts[0], "the prompt names the tools the CLI sees").toContain(
      "mcp__foundry__load_skill"
    );
  });

  it("holds a Claude Code host session's ask-gated MCP calls for approval, and refuses them with no one to approve", async () => {
    const a = args();
    const answers = [true, false];
    const approvals: string[] = [];
    const approve = (request: { sessionId: string; toolName: string }) => {
      approvals.push(
        `${request.toolName} while ${a.scope.sessions.get(request.sessionId)?.status}`
      );
      return Promise.resolve({ approved: answers.shift() ?? false });
    };
    const attended: Pick<HarnessInteractions, "authority"> = {
      authority: (source, override) =>
        host.interactions.authority(source, { ...override, approve }),
    };
    const outputs: unknown[] = [];
    const prompts: string[] = [];
    const claude = claudeHost([], prompts, async (tools) => {
      const echo = tools.fixture__echo;
      const options = { context: {}, messages: [], toolCallId: "toolu_1" };
      const gate = echo?.needsApproval;
      const needs =
        typeof gate === "function"
          ? await gate({ text: "ping" }, options)
          : gate === true;
      if (needs) {
        return {
          name: "mcp__foundry__fixture__echo",
          output: "needs approval",
        };
      }
      const output = await echo?.execute?.({ text: "ping" }, options);
      outputs.push(output);
      return { name: "fixture__echo", output: JSON.stringify(output) };
    });
    const echoing = { ...reviewer, mcp: [fixtureServer] };
    const opened = (interactions: Pick<HarnessInteractions, "authority">) =>
      new AgentsManager({
        ...deps(),
        authorization: createMemoryAuthorization(),
        createMcpClient: createNodeMcpClient,
        interactions: interactions as HarnessInteractions,
        models: new Models({ providers: [claude] }),
      })
        .scoped(a)
        .session(echoing);
    const turn = async (
      held: Awaited<ReturnType<typeof opened>>,
      prompt: string
    ) => {
      const seen: string[] = [];
      const reply = await held.generate(prompt, {
        onApprovalRequest: (request) =>
          seen.push(`approval ${request.toolName}`),
        onToolCall: (call) => seen.push(call.name),
      });
      return [reply.text, seen];
    };

    const session = await opened(attended);
    expect(
      await turn(session, "Echo."),
      "an approved call runs under its own name, with no approval from the AI SDK"
    ).toEqual(["Signed.", ["fixture__echo"]]);
    expect(
      await turn(session, "Echo again."),
      "a rejected call is refused the same way"
    ).toEqual(["Signed.", ["fixture__echo"]]);
    expect(approvals, "each call waited for its approver").toEqual([
      "fixture__echo while waiting",
      "fixture__echo while waiting",
    ]);
    expect(
      a.scope.sessions.get(session.ref.id)?.status,
      "no longer waiting once answered"
    ).toBe("idle");
    expect(outputs[0], "the approved call ran").toMatchObject({
      content: [{ text: "ping", type: "text" }],
    });
    expect(isPolicyDenial(outputs[1]), "the rejected call was refused").toBe(
      true
    );
    expect(
      (JSON.parse(prompts[1] ?? "[]") as { role: string }[]).map(
        (message) => message.role
      ),
      "the next turn replays the call, not its approval"
    ).toEqual(["system", "user", "assistant", "tool", "user"]);

    const unattended = await opened(host.interactions);
    expect(
      await turn(unattended, "Echo."),
      "with no approver the bridge refuses the call under its served name"
    ).toEqual(["Signed.", ["mcp__foundry__fixture__echo"]]);
    expect(outputs, "nothing more ran").toHaveLength(2);
  }, 30_000);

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
