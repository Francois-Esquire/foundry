import { fileURLToPath } from "node:url";
import {
  type AgentModel,
  type AgentSpec,
  composeTools,
  createAgentPreset,
  type ObserveTurn,
  resolveAgent,
  type SessionEvent,
  SessionHarness,
  type SessionPart,
  type SessionStore,
  Sessions,
} from "@foundry/agents";
import {
  capabilityToScope,
  createMemoryAuthorization,
} from "@foundry/agents/authorization";
import {
  CODING_INSTRUCTIONS,
  createBuiltinCodingHarness,
  createHarnessQuestionTool,
  type DeferredQuestionRequest,
  resolveHarnessQuestion,
} from "@foundry/agents/harness";
import type { McpClient } from "@foundry/agents/mcp";
import { createNodeMcpClient } from "@foundry/agents/node";
import {
  compact,
  normalizeMessageMetadata,
  toModelMessages,
} from "@foundry/agents/session";
import {
  defineSkill,
  parseFrontmatter,
  SKILL_PROMPT,
  skillPromptOf,
} from "@foundry/agents/skills";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import { SqliteSessionStore } from "@foundry/agents/store/sqlite";
import { Output, type ToolSet, tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { grantCapability } from "./helpers/authorizer";
import {
  call,
  createScriptedMockModel,
  reply,
  routed,
  type StreamResult,
  say,
  textGenerateResult,
  textStreamResult,
  think,
  toolCallStreamResult,
} from "./helpers/mock-language-model";
import { recordingStore } from "./helpers/recording-store";
import { libsqlDatabases } from "./helpers/sqlite";

const CANNOT_KEEP = /cannot keep message/;

const sqlite = libsqlDatabases("memory");

const stores: readonly (readonly [string, () => Promise<SessionStore>])[] = [
  ["memory", () => Promise.resolve(new MemorySessionStore())],
  [
    "sqlite",
    async () =>
      new SqliteSessionStore({
        database: await sqlite.open(),
        scope: "agents",
      }),
  ],
];

const ECHO_SERVER = {
  id: "echo",
  transport: {
    args: [
      fileURLToPath(new URL("./fixtures/echo-mcp-server.ts", import.meta.url)),
    ],
    command: process.execPath,
    kind: "stdio" as const,
  },
};

const clients: McpClient[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) {
    await client.close();
  }
});

async function drain(stream: AsyncIterable<SessionEvent>) {
  const events: SessionEvent[] = [];
  for await (const event of stream) {
    events.push(event);
  }
  return events;
}

function scriptedModel(
  streams: StreamResult[],
  generations: string[]
): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    doGenerate: () => {
      const next = generations.shift();
      if (next === undefined) {
        throw new Error("no generation scripted");
      }
      return Promise.resolve(textGenerateResult(next));
    },
    doStream: () => {
      const next = streams.shift();
      if (next === undefined) {
        throw new Error("no stream scripted");
      }
      return Promise.resolve(next);
    },
  });
}

function recordingObserver() {
  const settled: { error: unknown; outcome?: string }[][] = [];
  const observe: ObserveTurn = () => {
    const outcomes: { error: unknown; outcome?: string }[] = [];
    settled.push(outcomes);
    return {
      emit: (error, outcome) => {
        if (outcomes.length === 0) {
          outcomes.push({ error, ...(outcome ? { outcome } : {}) });
        }
      },
      telemetry: { isEnabled: true },
      wrap: (model) => model,
    };
  };
  return { observe, settled };
}

const citing = defineSkill({
  files: {
    "guide.md": "Cite the primary source.",
    "logo.png": new Uint8Array([0xff, 0xfe, 0x00]),
    "SKILL.md": "ignored",
  },
  manifest: [
    "---",
    'name: "citing"',
    "description: >",
    "  Cite sources",
    "  for every claim.",
    "---",
    "Always cite.",
  ].join("\n"),
});

function domainTools(seen: unknown[]): ToolSet {
  return {
    blocked: tool({
      execute: () => "never",
      inputSchema: z.object({}),
    }),
    deploy: tool({
      execute: ({ target }: { target: string }) => ({ deployed: target }),
      inputSchema: z.object({ target: z.string() }),
    }),
    flaky: tool({
      execute: (): string => {
        throw new Error("upstream timeout");
      },
      inputSchema: z.object({}),
    }),
    probe: tool({
      execute: (_input, options) => {
        seen.push(options.context);
        return { at: new Date(0), hits: 2 };
      },
      inputSchema: z.object({ q: z.string() }),
    }),
    progress: tool({
      async *execute() {
        yield { pct: 50 };
        yield { done: true, pct: 100 };
      },
      inputSchema: z.object({}),
    }),
  };
}

const text = (message: { parts: { type: string; text?: string }[] }) =>
  message.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("");

describe.each(stores)("a research agent on the %s store", (_, open) => {
  it("talks, uses skills, MCP and domain tools, waits for approval, compacts, and resumes", async () => {
    const store = await open();
    const authorization = createMemoryAuthorization();
    for (const capability of [
      { kind: "tool.call", source: "skill", tool: "list_skills" },
      { kind: "tool.call", source: "skill", tool: "load_skill" },
      { kind: "mcp.tool", serverId: "echo", tool: "echo" },
      { kind: "tool.call", source: "declared", tool: "probe" },
      { kind: "tool.call", source: "declared", tool: "progress" },
      { kind: "tool.call", source: "declared", tool: "flaky" },
    ] as const) {
      await grantCapability(authorization, "researcher", capability);
    }
    await authorization.restrict({
      kind: "deny",
      reason: "Not in this project.",
      scope: capabilityToScope({
        kind: "tool.call",
        source: "declared",
        tool: "blocked",
      }),
    });
    const streams: StreamResult[] = [
      reply([think("planning"), say("Hi there")], {
        cached: 8,
        input: 20,
        output: 5,
      }),
      reply([
        call("c-list", "list_skills", {}),
        call("c-load", "load_skill", { file: "guide.md", name: "citing" }),
        call("c-logo", "load_skill", { file: "logo.png", name: "citing" }),
        call("c-echo", "echo__echo", { text: "ping" }),
        call("c-probe", "probe", { q: "rates" }, { google: { sig: "s1" } }),
      ]),
      reply([say("Gathered")]),
      reply([call("c-deploy", "deploy", { target: "prod" })]),
      reply([say("Deployed")]),
      reply([
        call("c-progress", "progress", {}),
        call("c-flaky", "flaky", {}),
        call("c-blocked", "blocked", {}),
      ]),
      reply([say("Mixed results")], { input: 900, output: 10 }),
      reply([say('{"verdict":"ship"}')]),
      reply([say("Continuing")]),
    ];
    const generations = ["One-off answer", "Recap of the research"];
    const model = scriptedModel(streams, generations);
    const routes: (string | undefined)[] = [];
    const seen: unknown[] = [];
    const { observe, settled } = recordingObserver();
    const preset = createAgentPreset(
      {
        id: "researcher",
        mcp: ["echo"],
        model: "claude-test",
        prompt: "Research carefully.",
        session: { compaction: { keepTokens: 30 } },
        settings: { temperature: 0.2 },
        skills: ["citing"],
        tools: ["probe", "deploy", "progress", "flaky", "blocked"],
      } satisfies AgentSpec,
      {
        authorization,
        mcp: async () => {
          const client = createNodeMcpClient(ECHO_SERVER);
          clients.push(client);
          await client.connect();
          return client.tools();
        },
        model: (selection) => {
          routes.push(selection.model);
          return routed(
            model,
            { id: selection.model ?? "none", provider: "anthropic" },
            { contextWindow: 1000, maxOutputTokens: 100 }
          ) as AgentModel;
        },
        observe,
        skills: (names) =>
          Promise.resolve([citing].filter((s) => names.includes(s.name))),
        store,
        tools: (names) => {
          const all = domainTools(seen);
          return Promise.resolve(
            Object.fromEntries(
              names.flatMap((name) => {
                const bound = all[name];
                return bound ? [[name, bound] as const] : [];
              })
            )
          );
        },
        toolsContext: { team: "red" },
      }
    );
    const sessions = new Sessions({ store });

    const oneOff = await preset.createAgent({});
    const answer = await oneOff.generate({ prompt: "Quick question" });
    expect(answer.text, "one-off answer").toBe("One-off answer");
    expect(
      await store.getSession(oneOff.sessionId),
      "one-off kept nothing"
    ).toBeNull();

    const agent = await preset.createSession({ sessionId: "research" });
    expect(routes, "model resolved from the spec").toEqual([
      "claude-test",
      "claude-test",
    ]);

    const reasoning: string[] = [];
    const greeting = agent.stream("Hello", {
      onReasoning: (delta) => reasoning.push(delta),
    });
    const greetingEvents = await drain(greeting);
    expect(await greeting.text, "greeting text").toBe("Hi there");
    expect(reasoning, "reasoning streamed").toEqual(["planning"]);
    expect(greetingEvents.at(-1)?.type, "greeting finished").toBe("finish");
    expect(await greeting.outcome, "greeting outcome").toBe("complete");
    expect(
      (await greeting.message).metadata,
      "greeting metadata"
    ).toMatchObject({
      model: { id: "claude-test", provider: "anthropic" },
      usage: {
        cachedInputTokens: 8,
        inputTokens: 20,
        outputTokens: 5,
        totalTokens: 25,
      },
    });
    const firstPrompt = model.doStreamCalls[0]?.prompt ?? [];
    expect(
      firstPrompt[0],
      "instructions carry the skill catalog"
    ).toMatchObject({
      content: expect.stringContaining(
        "- citing: Cite sources for every claim."
      ),
      role: "system",
    });
    expect(firstPrompt.at(-1)?.providerOptions, "anthropic breakpoint").toEqual(
      {
        anthropic: { cacheControl: { type: "ephemeral" } },
      }
    );
    expect(model.doStreamCalls[0]?.temperature, "spec settings").toBe(0.2);

    const calls: string[] = [];
    const results: { toolCallId: string; output: unknown }[] = [];
    const gather = await agent.generate("Gather sources", {
      onToolCall: (event) => calls.push(event.name),
      onToolResult: (event) => results.push(event),
    });
    expect(text(gather), "gather reply").toBe("Gathered");
    expect(calls, "tools called").toEqual([
      "list_skills",
      "load_skill",
      "load_skill",
      "echo__echo",
      "probe",
    ]);
    expect(
      Object.fromEntries(results.map((r) => [r.toolCallId, r.output])),
      "tool results"
    ).toMatchObject({
      "c-echo": { content: [{ text: "ping", type: "text" }] },
      "c-list": [
        { description: "Cite sources for every claim.", name: "citing" },
      ],
      "c-load": "# File: guide.md\n\nCite the primary source.",
      "c-logo": "# File: logo.png\n\n(binary, 3 bytes; not shown)",
    });
    expect(seen, "probe saw the bound context").toEqual([
      { sessionId: "research", team: "red" },
    ]);
    const gatherCall = gather.parts.find(
      (part) => part.type === "tool_call" && part.toolCallId === "c-probe"
    );
    expect(gatherCall, "probe call kept with provenance").toMatchObject({
      input: { q: "rates" },
      provenance: {
        agentId: "researcher",
        capability: { kind: "tool.call", source: "declared", tool: "probe" },
        effectLocation: "runtime",
        invocationId: "researcher:research:c-probe",
        sessionId: "research",
        source: "declared",
      },
      providerOptions: { google: { sig: "s1" } },
    });
    expect(
      gather.parts.find(
        (part) => part.type === "tool_result" && part.toolCallId === "c-probe"
      ),
      "probe output kept as JSON"
    ).toEqual({
      output: { at: "1970-01-01T00:00:00.000Z", hits: 2 },
      status: "complete",
      toolCallId: "c-probe",
      type: "tool_result",
    });

    const asked: string[] = [];
    const deploy = agent.stream("Deploy it", {
      onApprovalRequest: (request) => asked.push(request.toolName),
    });
    await drain(deploy);
    expect(await deploy.outcome, "deploy waits").toBe("awaiting-approval");
    expect(asked, "approval asked").toEqual(["deploy"]);
    const pending = (await deploy.message).parts.find(
      (part) => part.type === "tool_approval_request"
    );
    if (pending?.type !== "tool_approval_request") {
      throw new Error("deploy asked for no approval");
    }
    expect(pending.capability, "approval names the capability").toEqual({
      kind: "tool.call",
      source: "declared",
      tool: "deploy",
    });

    const approved = await agent.generate({
      parts: [
        {
          approvalId: pending.approvalId,
          approved: true,
          type: "tool_approval_response",
        },
      ],
    });
    expect(text(approved), "deploy ran").toBe("Deployed");
    expect(approved.parts, "deploy result").toContainEqual({
      output: { deployed: "prod" },
      status: "complete",
      toolCallId: "c-deploy",
      type: "tool_result",
    });

    const progress: unknown[] = [];
    const mixed = await agent.generate("Try the rest", {
      onToolResult: (event) => {
        if (event.preliminary) {
          progress.push(event.output);
        }
      },
    });
    expect(progress, "preliminary progress streamed").toEqual([
      { pct: 50 },
      { done: true, pct: 100 },
    ]);
    expect(
      mixed.parts.filter((part) => part.type === "tool_result"),
      "mixed results"
    ).toEqual(
      expect.arrayContaining([
        {
          output: { done: true, pct: 100 },
          status: "complete",
          toolCallId: "c-progress",
          type: "tool_result",
        },
        {
          isError: true,
          output: "upstream timeout",
          status: "failed",
          toolCallId: "c-flaky",
          type: "tool_result",
        },
        {
          reason: "Not in this project.",
          status: "denied",
          toolCallId: "c-blocked",
          type: "tool_result",
        },
      ])
    );

    const roles = (await sessions.listMessages("research")).map((m) => m.role);
    expect(roles, "history before compaction").toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
      "assistant",
      "tool",
      "assistant",
      "user",
      "assistant",
    ]);

    const verdict = agent.stream("Decide", {
      output: Output.object({ schema: z.object({ verdict: z.string() }) }),
    });
    await drain(verdict);
    expect(await verdict.output, "structured verdict").toEqual({
      verdict: "ship",
    });
    expect((await verdict.message).metadata?.output, "verdict kept").toEqual({
      verdict: "ship",
    });
    const compactedPrompt = model.doStreamCalls.at(-1)?.prompt ?? [];
    expect(
      compactedPrompt.map((m) => m.role),
      "compacted prompt"
    ).toEqual(["system", "system", "user"]);
    expect(compactedPrompt[1], "summary replaces history").toMatchObject({
      content: "Recap of the research",
    });
    const active = await sessions.activeMessages("research");
    expect(
      active.map((m) => m.role),
      "active after compaction"
    ).toEqual(["summary", "user", "assistant"]);

    const resumed = await preset.createSession({ sessionId: "research" });
    const later = await resumed.generate("Continue");
    expect(text(later), "resumed reply").toBe("Continuing");
    expect(
      (model.doStreamCalls.at(-1)?.prompt ?? []).map((m) => m.role),
      "resumed prompt carries the summary and the verdict"
    ).toEqual(["system", "system", "user", "assistant", "user"]);

    const summarizedUsers = await sessions.listMessagesPage("research", {
      limit: 2,
      role: "user",
      summarized: true,
    });
    const nextUsers = await sessions.listMessagesPage("research", {
      cursor: summarizedUsers.nextCursor,
      limit: 2,
      role: "user",
      summarized: true,
    });
    expect(
      [...summarizedUsers.items, ...nextUsers.items].map(text),
      "summarized user turns, paged"
    ).toEqual(["Hello", "Gather sources", "Deploy it", "Try the rest"]);
    expect(nextUsers.nextCursor, "last page").toBeUndefined();

    const archived = await sessions.updateSession("research", {
      status: "archived",
      title: "Rates research",
    });
    expect(archived, "archived").toMatchObject({
      status: "archived",
      title: "Rates research",
    });
    const noted = await sessions.updateMessage(later.id, {
      metadata: {
        notification: { kind: "completion", taskId: "t1" },
        timing: null,
      },
    });
    expect(noted.metadata, "metadata patched").toEqual({
      model: { id: "claude-test", provider: "anthropic" },
      notification: { kind: "completion", taskId: "t1" },
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    });
    expect(await sessions.getMessage(later.id), "patch kept").toEqual(noted);

    expect(streams, "every scripted stream used").toEqual([]);
    expect(generations, "every scripted generation used").toEqual([]);
    expect(settled.length, "every turn observed").toBe(8);
    expect(
      settled.every((outcomes) => outcomes.length === 1 && !outcomes[0]?.error),
      "every turn settled, without error"
    ).toBe(true);
  });
});

describe("an agent refused what it cannot honor", () => {
  it("refuses each request at once, and keeps nothing for it", async () => {
    const store = new MemorySessionStore();
    const sessions = new Sessions({ store });
    await sessions.createSession({ id: "s" });
    const kept = await sessions.appendMessage({
      metadata: { model: { id: "m" }, output: { ok: true } },
      parts: [{ text: "kept", type: "text" }],
      role: "user",
      sessionId: "s",
    });
    const self: Record<string, unknown> = {};
    self.again = { self };
    const unreadable = Object.defineProperty({}, "broken", {
      enumerable: true,
      get: () => {
        throw new Error("unreadable");
      },
    });
    let getterRead = false;
    const sneaky = Object.defineProperty({}, "output", {
      enumerable: true,
      get: () => {
        getterRead = true;
        return 1;
      },
    });
    const probe = (input: unknown): SessionPart[] => [
      { input, name: "probe", toolCallId: "c", type: "tool_call" },
    ];
    const harness = new SessionHarness({
      instructions: "x",
      model: scriptedModel([], []),
      sessionId: "s",
      store,
    });
    const answer = (approvalId: string) =>
      harness.generate({
        parts: [{ approvalId, approved: true, type: "tool_approval_response" }],
      });
    const surface = { model: () => scriptedModel([], []) as AgentModel };
    const presetFor = (spec: Partial<AgentSpec>, more: object = {}) =>
      createAgentPreset(
        { id: "refused", prompt: "", ...spec },
        { ...surface, ...more }
      ).createAgent({});
    const probeTool = tool({ execute: () => "ok", inputSchema: z.object({}) });

    const refusals: [string, () => Promise<unknown>, string | RegExp][] = [
      [
        "append to an unknown session",
        () =>
          sessions.appendMessage({
            parts: [],
            role: "user",
            sessionId: "ghost",
          }),
        "[sessions] unknown session: ghost",
      ],
      [
        "update an unknown session",
        () => sessions.updateSession("ghost", { title: "t" }),
        "[sessions] unknown session: ghost",
      ],
      [
        "update an unknown message",
        () => sessions.updateMessage("ghost", { status: "error" }),
        "[sessions] unknown message: ghost",
      ],
      [
        "a bigint",
        () =>
          sessions.appendMessage({
            parts: probe({ n: 1n }),
            role: "user",
            sessionId: "s",
          }),
        "parts[0].input.n has no JSON form",
      ],
      [
        "a value that contains itself",
        () =>
          sessions.appendMessage({
            parts: probe(self),
            role: "user",
            sessionId: "s",
          }),
        "parts[0].input.again.self has no JSON form",
      ],
      [
        "a getter that throws",
        () =>
          sessions.appendMessage({
            parts: probe(unreadable),
            role: "user",
            sessionId: "s",
          }),
        "parts[0].input.broken has no JSON form: unreadable",
      ],
      [
        "a part that is a function",
        () =>
          sessions.appendMessage({
            parts: [() => 1] as unknown as SessionPart[],
            role: "user",
            sessionId: "s",
          }),
        "parts[0] holds null, not a part",
      ],
      [
        "a token count that is NaN",
        () =>
          sessions.appendMessage({
            metadata: {
              usage: {
                inputTokens: Number.NaN,
                outputTokens: 0,
                totalTokens: 0,
              },
            },
            parts: [],
            role: "user",
            sessionId: "s",
          }),
        "metadata.usage.inputTokens holds null, not an integer of at least 0",
      ],
      [
        "a text part with no text",
        () =>
          sessions.appendMessage({
            parts: [{ type: "text" }] as unknown as SessionPart[],
            role: "user",
            sessionId: "s",
          }),
        "parts[0].text is missing",
      ],
      [
        "a summary that is no message",
        () =>
          sessions.summarize({
            messageId: kept.id,
            sessionId: "s",
            summary: { parts: [{ type: "nope" }] as unknown as SessionPart[] },
          }),
        'parts[0].type holds "nope", which is no part type',
      ],
      [
        "a conditional append that is no message",
        () =>
          sessions.appendMessageIf(
            { parts: probe(1n), role: "user", sessionId: "s" },
            () => true
          ),
        "has no JSON form",
      ],
      [
        "metadata patched with NaN",
        () =>
          sessions.updateMessage(kept.id, { metadata: { output: Number.NaN } }),
        CANNOT_KEEP,
      ],
      [
        "metadata patched through a getter",
        () => sessions.updateMessage(kept.id, { metadata: sneaky }),
        CANNOT_KEEP,
      ],
      [
        "parts updated to something with no JSON form",
        () =>
          sessions.updateMessage(kept.id, {
            parts: Object.assign([{ text: "new", type: "text" }], {
              toJSON: () => undefined,
            }) as unknown as SessionPart[],
          }),
        CANNOT_KEEP,
      ],
      [
        "parts updated to no message",
        () =>
          sessions.updateMessage(kept.id, {
            parts: [{ type: "legacy" }] as unknown as SessionPart[],
          }),
        'parts[0].type holds "legacy", which is no part type',
      ],
      [
        "two tools under one name",
        async () => composeTools({ probe: probeTool }, { probe: probeTool }),
        "Duplicate tool binding: probe",
      ],
      [
        "a tool with no resolver",
        () => presetFor({ tools: ["probe"] }),
        'Agent "refused" has no tool resolver',
      ],
      [
        "a tool the resolver lacks",
        () =>
          presetFor({ tools: ["probe"] }, { tools: () => Promise.resolve({}) }),
        'Agent "refused" has no binding for tool "probe"',
      ],
      [
        "a skill with no resolver",
        () => presetFor({ skills: ["citing"] }),
        'Agent "refused" has no skill resolver',
      ],
      [
        "a skill the resolver lacks",
        () =>
          presetFor(
            { skills: ["citing"] },
            { skills: () => Promise.resolve([]) }
          ),
        'Agent "refused" has no skill "citing"',
      ],
      [
        "an MCP server with no resolver",
        () => presetFor({ mcp: ["echo"] }),
        'Agent "refused" has no MCP resolver',
      ],
      [
        "append if to an unknown session",
        () =>
          sessions.appendMessageIf(
            { parts: [], role: "user", sessionId: "ghost" },
            () => true
          ),
        "[sessions] unknown session: ghost",
      ],
      [
        "metadata usage that is a list",
        () =>
          sessions.appendMessage({
            metadata: { usage: [] } as never,
            parts: [],
            role: "user",
            sessionId: "s",
          }),
        "metadata.usage holds an array, not an object",
      ],
      [
        "provider options that are text",
        () =>
          sessions.appendMessage({
            parts: [
              {
                name: "p",
                providerOptions: "x" as never,
                toolCallId: "c",
                type: "tool_call",
              },
            ],
            role: "user",
            sessionId: "s",
          }),
        'parts[0].providerOptions holds "x", not an object',
      ],
      [
        "a capability with a field it lacks",
        () =>
          sessions.appendMessage({
            parts: [
              {
                approvalId: "a",
                capability: {
                  domain: "x",
                  extra: 1,
                  kind: "web.fetch",
                } as never,
                name: "p",
                toolCallId: "c",
                type: "tool_approval_request",
              },
            ],
            role: "user",
            sessionId: "s",
          }),
        "parts[0].capability.extra is no field of it",
      ],
      [
        "a spec naming one tool twice",
        () =>
          presetFor(
            { tools: ["probe", "probe"] },
            { tools: () => Promise.resolve({ probe: probeTool }) }
          ),
        "Duplicate tool binding: probe",
      ],
      [
        "a context tool the spec already binds",
        () =>
          createAgentPreset(
            { id: "refused", prompt: "", tools: ["probe"] },
            { ...surface, tools: () => Promise.resolve({ probe: probeTool }) }
          ).createAgent({ tools: { probe: probeTool } }),
        "Duplicate tool binding: probe",
      ],
    ];
    for (const [label, act, why] of refusals) {
      await expect(act(), label).rejects.toThrow(why);
    }

    expect(
      await sessions.summarize({
        messageId: "nowhere",
        sessionId: "s",
        summary: { parts: [] },
      }),
      "a summary before no marker"
    ).toBeNull();
    expect(
      await resolveAgent({ id: "plain", prompt: "" }, surface, {
        sessionId: "resolved",
      }),
      "resolved straight to a session"
    ).toBeInstanceOf(SessionHarness);
    const unanswered = await answer("missing");
    expect(
      [unanswered.status, unanswered.parts],
      "an answer to no request"
    ).toEqual([
      "error",
      [
        {
          message: 'No pending approval request for approvalId "missing"',
          type: "error",
        },
      ],
    ]);
    expect(getterRead, "patch getter never read").toBe(false);
    expect(
      await sessions.getMessage(kept.id),
      "kept message untouched"
    ).toEqual(kept);
    expect(
      (await sessions.listMessages("s")).map((m) => m.id),
      "nothing else kept"
    ).toEqual([kept.id]);
    expect(await sessions.getSession("ghost"), "no ghost session").toBeNull();
    expect(
      await sessions.summarize({
        messageId: kept.id,
        sessionId: "s",
        summary: { parts: [] },
      }),
      "nothing precedes the first message"
    ).toBeNull();
    expect(
      await sessions.appendMessageIf(
        { parts: [], role: "user", sessionId: "s" },
        (history) => history.length === 0
      ),
      "conditional append refused"
    ).toBeNull();
  });
});

describe.each(stores)("two Sessions over one %s store", (_, open) => {
  it("keeps both writers' changes, files a session once, and serializes without transactions", async () => {
    const inner = await open();
    const { store, writes } = recordingStore(inner);
    const [first, second] = await Promise.all([
      new Sessions({ store }).createSession({ id: "s", title: "first" }),
      new Sessions({ store }).createSession({ id: "s", title: "second" }),
    ]);
    expect(second, "one session filed").toEqual(first);
    expect(writes.length, "one write").toBe(1);

    await Promise.all([
      new Sessions({ store }).updateSession("s", { title: "renamed" }),
      new Sessions({ store }).updateSession("s", { status: "archived" }),
    ]);
    expect(await inner.getSession("s"), "both updates kept").toMatchObject({
      status: "archived",
      title: "renamed",
    });

    const bare: SessionStore = {
      commit: (write) => inner.commit(write),
      getMessage: (id) => inner.getMessage(id),
      getSession: (id) => inner.getSession(id),
      listMessages: (sessionId) => inner.listMessages(sessionId),
    };
    let tick = 1000;
    let seq = 0;
    const plain = new Sessions({
      clock: () => {
        tick += 10;
        return tick;
      },
      id: () => {
        seq += 1;
        return `id-${seq}`;
      },
      store: bare,
    });
    await plain.createSession({ id: "b" });
    await Promise.all([
      plain.updateSession("b", { title: "renamed" }),
      plain.updateSession("b", { status: "error" }),
    ]);
    expect(
      await bare.getSession("b"),
      "serialized over a bare store"
    ).toMatchObject({
      status: "error",
      title: "renamed",
    });
    const appended = await Promise.all(
      ["one", "two", "three"].map((label, index) =>
        plain.appendMessage({
          parts: [{ text: label, type: "text" }],
          role: index === 1 ? "assistant" : "user",
          sessionId: "b",
        })
      )
    );
    const page = await plain.listMessagesPage("b", { limit: 1, role: "user" });
    const rest = await plain.listMessagesPage("b", {
      cursor: page.nextCursor,
      role: "user",
      summarized: false,
    });
    expect(
      [...page.items, ...rest.items].map((m) => m.id),
      "paged without store paging"
    ).toEqual([appended[0]?.id, appended[2]?.id]);
    expect(
      appended.map((m) => m.createdAt),
      "injected clock"
    ).toEqual([1040, 1050, 1060]);
    expect(
      (await plain.listMessagesPage("b", { summarized: true })).items,
      "nothing summarized"
    ).toEqual([]);

    const failing = recordingStore(inner, (write) => {
      if (write.putMessages?.some((m) => m.role === "summary")) {
        throw new Error("disk full");
      }
    });
    const folding = new Sessions({ store: failing.store });
    const before = await folding.listMessages("b");
    await expect(
      folding.summarize({
        messageId: appended[2]?.id ?? "",
        sessionId: "b",
        summary: { parts: [{ text: "S", type: "text" }] },
      }),
      "summary write fails"
    ).rejects.toThrow("disk full");
    expect(await folding.listMessages("b"), "history unfolded").toEqual(before);
  });
});

describe("a coding agent", () => {
  it("runs tools within its step limit, refuses steering, and gates its turns", async () => {
    const authorization = createMemoryAuthorization();
    await grantCapability(authorization, "coder", {
      kind: "tool.call",
      source: "declared",
      tool: "bash",
    });
    const ran: string[] = [];
    const model = scriptedModel(
      [
        reply([call("c1", "bash", { command: "bun test" })]),
        reply([say("tests passed")]),
        reply([call("c2", "bash", { command: "ls" })]),
      ],
      []
    );
    const coder = createBuiltinCodingHarness(
      {
        agentId: "coder",
        authorization,
        instructions: [{ content: "Be brief.", role: "system" }],
        maxSteps: 2,
        model,
        tools: {
          bash: tool({
            execute: ({ command }: { command: string }) => {
              ran.push(command);
              return "checked";
            },
            inputSchema: z.object({ command: z.string() }),
          }),
        },
      },
      { sessionId: "coding" }
    );
    expect(coder.capabilities, "capabilities").toEqual({
      detach: true,
      interruption: true,
      steering: false,
    });
    expect(coder.sessionId, "session").toBe("coding");
    const passed = await coder.generate("run tests");
    expect(text(passed), "reply").toBe("tests passed");
    expect(
      model.doStreamCalls[0]?.prompt.slice(0, 2),
      "coding instructions first"
    ).toEqual([
      { content: CODING_INSTRUCTIONS, role: "system" },
      { content: "Be brief.", role: "system" },
    ]);
    await expect(coder.steer("change"), "no steering").rejects.toThrow(
      "does not support live steering"
    );
    const limited = createBuiltinCodingHarness(
      {
        agentId: "coder",
        authorization,
        instructions: "Stay small.",
        maxSteps: 1,
        model,
        store: coder.store,
        tools: {
          bash: tool({
            execute: () => "x",
            inputSchema: z.object({ command: z.string() }),
          }),
        },
      },
      { sessionId: "coding-2" }
    );
    const first = limited.stream("list");
    expect(() => limited.stream("again"), "one turn at a time").toThrow(
      "can run only one turn at a time"
    );
    await first.message;
    expect(model.doStreamCalls.length, "step limit").toBe(3);
    expect(
      model.doStreamCalls[2]?.prompt[0],
      "string instructions joined"
    ).toEqual({
      content: `${CODING_INSTRUCTIONS}\n\nStay small.`,
      role: "system",
    });
    await limited.interrupt();
    await limited.close?.();
    expect(() => limited.stream("after"), "closed").toThrow(
      "Coding session is closed."
    );
    expect(ran, "tools ran").toEqual(["bun test"]);
  });
});

describe("metadata read from older rows", () => {
  it("keeps only the fields a message carries today", () => {
    expect(normalizeMessageMetadata(null), "absent").toBeUndefined();
    expect(
      normalizeMessageMetadata({
        harnessEnvironment: { harness: "codex", id: "env" },
        model: { id: "m" },
        notification: { kind: "status", taskId: "t" },
        output: null,
        timing: { completedAt: 3, durationMs: 2, startedAt: 1 },
        usage: {
          cachedInputTokens: 8,
          cacheWriteTokens: 1,
          inputTokens: 1,
          outputTokens: 1,
          reasoningTokens: 2,
          somethingElse: 9,
          totalTokens: 2,
        } as never,
      }),
      "every section"
    ).toStrictEqual({
      harnessEnvironment: { harness: "codex", id: "env" },
      model: { id: "m" },
      notification: { kind: "status", taskId: "t" },
      output: null,
      timing: { completedAt: 3, durationMs: 2, startedAt: 1 },
      usage: {
        cachedInputTokens: 8,
        cacheWriteTokens: 1,
        inputTokens: 1,
        outputTokens: 1,
        reasoningTokens: 2,
        totalTokens: 2,
      },
    });
    expect(
      normalizeMessageMetadata({
        model: null,
        usage: { inputTokens: 1, outputTokens: 0, totalTokens: 1 },
      }),
      "sparse"
    ).toStrictEqual({
      usage: { inputTokens: 1, outputTokens: 0, totalTokens: 1 },
    });
  });
});

describe("optional store query fallback", () => {
  it("falls back cleanly when a custom store omits optional query methods", async () => {
    const inner = new MemorySessionStore();
    const minimal: SessionStore = {
      commit: (write) => inner.commit(write),
      getMessage: (id) => inner.getMessage(id),
      getSession: (id) => inner.getSession(id),
      listMessages: (sessionId) => inner.listMessages(sessionId),
    };
    const sessions = new Sessions({ store: minimal });
    await sessions.createSession({ id: "min" });
    await sessions.appendMessage({
      parts: [{ text: "first", type: "text" }],
      role: "user",
      sessionId: "min",
    });
    const m2 = await sessions.appendMessage({
      parts: [{ text: "second", type: "text" }],
      role: "user",
      sessionId: "min",
    });
    await compact(minimal, { summarize: async () => "sum" }, "min", m2.id);
    const active = await sessions.activeMessages("min");
    expect(
      active.map((m) => m.role),
      "fallback active view"
    ).toEqual(["summary", "user"]);
  });
});

describe("deferred questions across turns", () => {
  it("suspends on a deferred question in SessionHarness and resumes cleanly in a second turn", async () => {
    const store = new MemorySessionStore();
    const requested: DeferredQuestionRequest[] = [];
    const askTool = createHarnessQuestionTool({
      mode: "deferred",
      onQuestionRequest: (req) => {
        requested.push(req);
      },
      sessionId: "s-q",
    });

    const model1 = createScriptedMockModel({
      stream: [
        toolCallStreamResult("q-call-1", "ask_user", {
          questions: [{ id: "env", question: "Deploy to staging or prod?" }],
        }),
        textStreamResult("should not run in turn 1"),
      ],
    });
    const harness1 = new SessionHarness({
      model: model1,
      sessionId: "s-q",
      store,
      tools: { ask_user: askTool },
    });

    const turn1 = harness1.stream("deploy");
    expect(await turn1.outcome, "suspends awaiting question").toBe(
      "awaiting-question"
    );
    expect((await turn1.message).status, "turn 1 complete").toBe("complete");
    expect(model1.doStreamCalls, "stopped after question tool").toHaveLength(1);
    expect(requested, "question callback invoked").toHaveLength(1);
    expect(requested[0]?.questionId, "questionId matches toolCallId").toBe(
      "q-call-1"
    );
    await harness1.detach();

    await expect(
      resolveHarnessQuestion(
        { harness: "builtin", questions: requested[0]?.questions, store },
        "s-q",
        "unknown-question-id",
        { answers: { env: ["staging"] }, outcome: "answered" }
      ),
      "unknown question rejected"
    ).rejects.toThrow("No pending deferred question");

    await resolveHarnessQuestion(
      {
        harness: "builtin",
        questions: requested[0]?.questions,
        store,
      },
      "s-q",
      "q-call-1",
      { answers: { env: ["staging"] }, outcome: "answered" }
    );

    await expect(
      resolveHarnessQuestion(
        { harness: "builtin", questions: requested[0]?.questions, store },
        "s-q",
        "q-call-1",
        { answers: { env: ["prod"] }, outcome: "answered" }
      ),
      "duplicate resolution rejected"
    ).rejects.toThrow("already been resolved");

    const modelMessages = await toModelMessages(
      await new Sessions({ store }).activeMessages("s-q"),
      { ask_user: askTool }
    );
    expect(JSON.stringify(modelMessages), "answer in model history").toContain(
      '"staging"'
    );
    expect(JSON.stringify(modelMessages), "outcome in model history").toContain(
      '"answered"'
    );

    const model2 = createScriptedMockModel({
      stream: [textStreamResult("Deploying to staging now.")],
    });
    const harness2 = new SessionHarness({
      model: model2,
      sessionId: "s-q",
      store,
      tools: { ask_user: askTool },
    });
    const turn2 = await harness2.generate("Continue");
    expect(turn2.status, "turn 2 complete").toBe("complete");
    expect(turn2.parts, "turn 2 text").toContainEqual({
      text: "Deploying to staging now.",
      type: "text",
    });
    expect(
      JSON.stringify(model2.doStreamCalls[0]?.prompt),
      "turn 2 receives resolved answer"
    ).toContain('"staging"');
    await harness2.detach();
  });

  it("defineSkill accepts a prompt-like manifest directly or via source and preserves SKILL_PROMPT", () => {
    const manifest = {
      text: [
        "---",
        "name: audit",
        "description: Audit code",
        "---",
        "Run $lint on @AGENTS.md with $ARGUMENTS.",
      ].join("\n"),
    };
    const directSkill = defineSkill(manifest);
    const wrappedSkill = defineSkill({
      files: { "checklist.md": "- check" },
      manifest,
    });
    expect(directSkill.name).toBe("audit");
    expect(directSkill.description).toBe("Audit code");
    expect(directSkill.instructions).toBe(
      "Run $lint on @AGENTS.md with $ARGUMENTS."
    );
    expect(skillPromptOf(directSkill)).toBe(manifest);
    expect(Object.keys(directSkill)).not.toContain(SKILL_PROMPT);
    expect(skillPromptOf(wrappedSkill)).toBe(manifest);
    expect(wrappedSkill.files).toEqual({ "checklist.md": "- check" });

    expect(parseFrontmatter("\n\n--- \nname: x\n--- \nbody")).toEqual({
      body: "body",
      data: { name: "x" },
    });
    expect(parseFrontmatter("---\nname: x\n---oops\nbody")).toEqual({
      body: "---\nname: x\n---oops\nbody",
      data: {},
    });
    expect(parseFrontmatter("\n\nplain body")).toEqual({
      body: "\n\nplain body",
      data: {},
    });
    expect(parseFrontmatter("---\n---\n$one\n---\n$two")).toEqual({
      body: "$one\n---\n$two",
      data: {},
    });
  });
});
