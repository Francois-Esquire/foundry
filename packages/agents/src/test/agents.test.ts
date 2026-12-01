import { fileURLToPath } from "node:url";
import {
  AgentHarness,
  type AgentModel,
  type AgentSpec,
  composeTools,
  createAgentPreset,
  type ObserveTurn,
  resolveAgent,
  type SessionEvent,
  SessionHarness,
  type SessionMessage,
  type SessionPart,
  type SessionStore,
  Sessions,
} from "@foundry/agents";
import {
  AGENT_SUBJECT_NAMESPACE,
  agentPrincipal,
  agentPrincipalMatcher,
  agentSubject,
  agentSubjectSchema,
  agentSubjectToPrincipal,
  type Capability,
  capabilitySchema,
  capabilityToAccessRequest,
  capabilityToScope,
  classifyCommandCapability,
  createMemoryAuthorization,
  describeCapability,
  explainCapability,
  extractCommandInput,
  HOST_APPROVER,
  matchesPrincipal,
} from "@foundry/agents/authorization";
import {
  CODING_INSTRUCTIONS,
  compileTools,
  createBuiltinCodingHarness,
  createDriverSession,
  createEventQueue,
  createHarnessActivityRecorder,
  createHarnessPermission,
  createHarnessQuestionTool,
  type DeferredQuestionRequest,
  deriveInvocationId,
  isPolicyDeniedOutput,
  metaOf,
  registerToolCall,
  resolveHarnessApproval,
  resolveHarnessQuestion,
  type StreamPart,
  TOOL_META,
  tagTool,
  tagTools,
  toolAccessRequest,
  transformStream,
} from "@foundry/agents/harness";
import type { McpClient } from "@foundry/agents/mcp";
import { createNodeMcpClient } from "@foundry/agents/node";
import {
  compact,
  createModelSummarizer,
  maybeCompact,
  normalizeMessageMetadata,
  renderTranscript,
  type SessionChangeEvent,
  type SessionRole,
  selectMarker,
  toModelMessages,
} from "@foundry/agents/session";
import {
  createSkillRegistry,
  defineSkill,
  parseFrontmatter,
  parseYamlBlock,
} from "@foundry/agents/skills";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import {
  type SessionDatabase,
  SqliteSessionStore,
  type SqliteSessionStoreOptions,
} from "@foundry/agents/store/sqlite";
import { describeSessionStore } from "@foundry/agents/testing";
import { Output, type ToolSet, tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { asc, sql } from "drizzle-orm";
import { integer, sqliteTable, text as text_ } from "drizzle-orm/sqlite-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createPermissiveAuthorization,
  grantCapability,
} from "./helpers/authorizer";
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
import {
  finish,
  reasoningDelta,
  textDelta,
  toolCall,
  toolResult,
  usage,
} from "./helpers/stream-parts";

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
        session: { compaction: { keepTokens: 40 } },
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
          toolCallId: "c-progress",
          type: "tool_result",
        },
        {
          isError: true,
          output: "upstream timeout",
          toolCallId: "c-flaky",
          type: "tool_result",
        },
        {
          output: { approved: false, reason: "Not in this project." },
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

describe("a session whose context fills up", () => {
  it("folds older turns before a turn, survives a failing summarizer, and never folds an open approval", async () => {
    const store = new MemorySessionStore();
    let failures = 1;
    const seen: string[][] = [];
    const summarizer = {
      summarize: (messages: SessionMessage[]) => {
        seen.push(messages.map(text));
        if (failures > 0) {
          failures -= 1;
          return Promise.reject(new Error("summarizer down"));
        }
        return Promise.resolve("RECAP");
      },
    };
    const model = scriptedModel(
      [
        reply([say("ok")], { input: 200 }),
        reply([say("still ok")], { input: 200 }),
        reply([say("folded")]),
      ],
      []
    );
    const harness = new SessionHarness({
      compaction: {
        keepTokens: 1,
        model: { contextWindow: 100, id: "small" },
        summarizer,
        window: { highWaterRatio: 1, reservedOutput: 0, safetyMarginRatio: 0 },
      },
      instructions: "x",
      model,
      sessionId: "s",
      store,
    });
    await harness.generate("first");
    const survived = await harness.generate("second");
    expect(survived.status, "turn survives a failing summarizer").toBe(
      "complete"
    );
    const folded = await harness.generate("third");
    expect(text(folded), "turn after folding").toBe("folded");
    expect(seen, "summarizer saw whole turns").toEqual([
      ["first", "ok"],
      ["first", "ok", "second", "still ok"],
    ]);
    expect(
      (model.doStreamCalls[2]?.prompt ?? []).map((m) => m.role),
      "folded prompt"
    ).toEqual(["system", "system", "user"]);

    const sessions = new Sessions({ store });
    const history = await sessions.listMessages("s");
    expect(
      await maybeCompact(store, summarizer, "s", {
        counter: { count: () => 1 },
        keepTokens: 1,
        limit: 1000,
      }),
      "under the limit"
    ).toBeNull();
    const short = new MemorySessionStore();
    await seed(new Sessions({ store: short }), "short", [
      ["user", "hi"],
      ["assistant", "hello"],
    ]);
    expect(
      await maybeCompact(short, summarizer, "short", {
        counter: { count: () => 1 },
        keepTokens: 1e9,
        limit: -1,
      }),
      "over the limit with nothing to fold"
    ).toBeNull();
    expect(
      await compact(store, summarizer, "s", history[0]?.id ?? ""),
      "nothing before the first message"
    ).toBeNull();

    const capability = {
      kind: "mcp.tool",
      serverId: "s",
      tool: "danger",
    } as const;
    const message = (
      id: string,
      role: SessionRole,
      parts: SessionPart[] = []
    ): SessionMessage => ({
      createdAt: 0,
      id,
      parts,
      role,
      sessionId: "s",
      status: "complete",
      updatedAt: 0,
    });
    const request: SessionPart = {
      approvalId: "a1",
      capability,
      input: {},
      name: "danger",
      toolCallId: "c1",
      type: "tool_approval_request",
    };
    const one = { count: () => 1 };
    const turns = [
      message("u1", "user"),
      message("a1", "assistant", [request]),
      message("u2", "user"),
      message("a2", "assistant"),
      message("u3", "user"),
      message("a3", "assistant"),
    ];
    expect(selectMarker(turns, 2, one), "open approval held back").toBe("a1");
    expect(
      selectMarker(
        [
          ...turns.slice(0, 2),
          message("t1", "tool", [
            {
              approvalId: "a1",
              approved: true,
              type: "tool_approval_response",
            },
          ]),
          ...turns.slice(2),
        ],
        2,
        one
      ),
      "answered approval folds"
    ).toBe("u3");
    expect(
      selectMarker(turns.slice(0, 2), 99, one),
      "nothing to fold"
    ).toBeUndefined();
    expect(
      selectMarker([message("a0", "assistant")], 0, one),
      "no user turn"
    ).toBeUndefined();

    const transcript = await renderTranscript([
      message("u", "user", [{ text: "hello", type: "text" }]),
      message("a", "assistant", [
        { text: "thinking", type: "reasoning" },
        {
          input: { q: "x" },
          name: "search",
          toolCallId: "c1",
          type: "tool_call",
        },
      ]),
      message("t", "tool", [
        { output: { ok: true }, toolCallId: "c1", type: "tool_result" },
      ]),
    ]);
    expect(transcript, "rendered transcript").toBe(
      '[user]\nhello\n\n[assistant]\n(tool_call search) {"q":"x"}\n\n[tool]\n(tool_result) {"type":"json","value":{"ok":true}}'
    );
    const rich = new MemorySessionStore();
    const richSessions = new Sessions({ store: rich });
    await richSessions.createSession({ id: "rich" });
    for (const [role, parts] of [
      [
        "user",
        [
          { text: "look", type: "text" },
          { type: "image", url: "https://example.com/a.png" },
        ],
      ],
      [
        "assistant",
        [
          { name: "noop", toolCallId: "n1", type: "tool_call" },
          { toolCallId: "n1", type: "tool_result" },
          { message: "it broke", type: "error" },
          {
            approvalId: "ap",
            capability,
            input: {},
            name: "danger",
            toolCallId: "d1",
            type: "tool_approval_request",
          },
        ],
      ],
      [
        "system",
        [{ harness: "codex", nativeSessionId: "n", type: "harness_session" }],
      ],
      [
        "tool",
        [
          {
            approvalId: "ap",
            approved: false,
            reason: "not now",
            type: "tool_approval_response",
          },
          { approvalId: "zz", approved: true, type: "tool_approval_response" },
        ],
      ],
      ["user", [{ text: "and now?", type: "text" }]],
    ] as [SessionRole, SessionPart[]][]) {
      await richSessions.appendMessage({ parts, role, sessionId: "rich" });
    }
    const counted = await new SessionHarness({
      compaction: {
        keepTokens: 1,
        model: { contextWindow: 100, id: "small" },
        summarizer: { summarize: () => Promise.resolve("RICH RECAP") },
        window: { highWaterRatio: 1, reservedOutput: 0, safetyMarginRatio: 0 },
      },
      instructions: "x",
      model: scriptedModel([reply([say("compact")])], []),
      sessionId: "rich",
      store: rich,
    }).generate("continue");
    expect(text(counted), "estimated history folded").toBe("compact");
    expect(
      (await richSessions.activeMessages("rich")).map((m) => m.role),
      "rich history folded"
    ).toEqual(["summary", "system", "user", "assistant"]);
    const recapper = scriptedModel([], ["  Recap.  "]);
    expect(
      await createModelSummarizer({
        maxOutputTokens: 64,
        model: recapper,
      }).summarize(history),
      "model summarizer trims"
    ).toBe("Recap.");
    expect(recapper.doGenerateCalls[0]?.maxOutputTokens, "summary budget").toBe(
      64
    );
  });
});

function unfinished(signal?: AbortSignal): StreamResult {
  return {
    stream: new ReadableStream({
      start: (controller) => {
        controller.enqueue({ id: "t", type: "text-start" });
        controller.enqueue({ delta: "partial\n", id: "t", type: "text-delta" });
        signal?.addEventListener("abort", () => controller.close(), {
          once: true,
        });
      },
    }),
  };
}

describe("a turn cut short", () => {
  it("settles every turn that is aborted, abandoned, disconnected, or fails, once", async () => {
    const { observe, settled } = recordingObserver();
    const cancelled = [{ error: undefined, outcome: "cancelled" }];
    const store = new MemorySessionStore();
    const aborting = new AbortController();
    const session = new SessionHarness({
      instructions: "x",
      model: new MockLanguageModelV4({
        doStream: ({ abortSignal }) => Promise.resolve(unfinished(abortSignal)),
      }),
      observe,
      sessionId: "cut",
      store,
    });
    expect(session.activity, "idle before turn").toBe("idle");
    const aborted = session.stream("go", { signal: aborting.signal });
    expect(session.activity, "running during turn").toBe("running");
    for await (const event of aborted) {
      if (event.type === "text-delta") {
        aborting.abort();
      }
    }
    expect((await aborted.message).status, "aborted turn").toBe("error");
    await vi.waitFor(() =>
      expect(session.activity, "idle after aborted turn").toBe("idle")
    );
    expect(await aborted.outcome, "aborted outcome").toBe("complete");
    expect(settled[0], "aborted turn settled").toEqual(cancelled);

    const throwing = await session.generate("again", {
      onText: () => {
        throw new Error("handler failed");
      },
    });
    expect(throwing.status, "throwing handler fails the turn").toBe("error");
    expect(throwing.parts.at(-1), "handler error kept").toEqual({
      message: "handler failed",
      type: "error",
    });
    expect(settled[1], "throwing handler settled").toEqual(cancelled);
    expect(
      (await store.listMessages("cut")).map((m) => [m.role, m.status]),
      "cut turns kept as errors"
    ).toEqual([
      ["user", "complete"],
      ["assistant", "error"],
      ["user", "complete"],
      ["assistant", "error"],
    ]);

    const direct = new AgentHarness({
      instructions: "x",
      model: scriptedModel([unfinished(), unfinished()], []),
      observe,
    });
    const { parts } = await direct.stream({ prompt: "go" });
    for await (const part of parts) {
      if (part.type === "text-delta") {
        break;
      }
    }
    expect(settled[2], "abandoned stream settled").toEqual(cancelled);

    const ui = (await direct.agent.stream({ prompt: "go" }))
      .toUIMessageStream()
      .getReader();
    let chunk = await ui.read();
    while (!chunk.done && chunk.value.type !== "text-delta") {
      chunk = await ui.read();
    }
    await ui.cancel();
    await vi.waitFor(() =>
      expect(settled[3], "disconnected client settled").toEqual(cancelled)
    );

    const failure = new Error("model down");
    const down = new AgentHarness({
      instructions: "x",
      model: new MockLanguageModelV4({
        doGenerate: () => Promise.reject(failure),
        doStream: () => Promise.reject(failure),
      }),
      observe,
    });
    await expect(
      down.generate({ prompt: "go" }),
      "failed generate"
    ).rejects.toThrow("model down");
    expect(settled[4], "failed generate settled").toEqual([{ error: failure }]);
    const failedTurn = await new SessionHarness({
      instructions: "x",
      model: new MockLanguageModelV4({
        doStream: () => Promise.reject(failure),
      }),
      observe,
    }).generate("go");
    expect(failedTurn.parts.at(-1), "failed stream kept").toEqual({
      message: "model down",
      type: "error",
    });
    expect(settled.length, "every turn observed").toBe(6);
  });
});

describe("a driver's stream, transformed into a turn", () => {
  it("assembles parts, settles finals, and reports outcomes for every kind of chunk", async () => {
    const flat = usage({ inputTokens: 10, outputTokens: 5, totalTokens: 15 });
    const capability = {
      kind: "mcp.tool",
      serverId: "s",
      tool: "danger",
    } as const;
    const activity = {
      agentId: "agent-1",
      harness: "codex",
      id: "activity-1",
      kind: "subagent" as const,
      lifetime: "session" as const,
      revision: 1,
      sessionId: "s1",
      status: "running" as const,
      title: "Child",
    };
    const provenance = {
      effectLocation: "host" as const,
      invocationId: "w:s:call-1",
      source: "mcp" as const,
    };
    async function* failingAfter(part: StreamPart): AsyncGenerator<StreamPart> {
      await Promise.resolve();
      yield part;
      throw new Error("stream boom");
    }
    const cases: {
      label: string;
      source: AsyncIterable<StreamPart>;
      commit?: (m: SessionMessage) => Promise<SessionMessage>;
      parts: unknown[];
      status: string;
      outcome: string;
      events: string[];
      usage?: object;
    }[] = [
      {
        events: [
          "reasoning-delta",
          "text-delta",
          "text-delta",
          "harness-activity",
          "text-delta",
          "finish",
        ],
        label: "reasoning, text, and an activity update",
        outcome: "complete",
        parts: [
          { text: "thinking", type: "reasoning" },
          { text: "a b c", type: "text" },
        ],
        source: from([
          reasoningDelta("thinking"),
          textDelta("a "),
          { id: "reasoning-1", type: "reasoning-end" },
          textDelta("b "),
          { event: activity, type: "harness-activity" },
          textDelta("c"),
          { id: "text-1", type: "text-end" },
          textDelta(""),
          finish(
            usage({
              cacheReadTokens: 80,
              cacheWriteTokens: 20,
              inputTokens: 100,
              outputTokens: 10,
              reasoningTokens: 4,
            })
          ),
        ]),
        status: "complete",
        usage: {
          cachedInputTokens: 80,
          cacheWriteTokens: 20,
          inputTokens: 100,
          outputTokens: 10,
          reasoningTokens: 4,
          totalTokens: 110,
        },
      },
      {
        events: [
          "text-delta",
          "tool-call",
          "tool-result",
          "tool-result",
          "text-delta",
          "tool-call",
          "tool-result",
          "text-delta",
          "finish",
        ],
        label: "tools that report progress and fail",
        outcome: "complete",
        parts: [
          { text: "before", type: "text" },
          {
            input: { q: "x" },
            name: "search",
            provenance,
            toolCallId: "call-1",
            type: "tool_call",
          },
          { output: { hits: 2 }, toolCallId: "call-1", type: "tool_result" },
          { text: "middle", type: "text" },
          { input: {}, name: "fetch", toolCallId: "call-2", type: "tool_call" },
          {
            isError: true,
            output: "fetch failed",
            toolCallId: "call-2",
            type: "tool_result",
          },
          { text: "after", type: "text" },
        ],
        source: from([
          textDelta("before"),
          { ...toolCall("call-1", "search", { q: "x" }), provenance },
          toolResult("call-1", { partial: true }, true),
          toolResult("call-1", { hits: 2 }),
          textDelta("middle"),
          toolCall("call-2", "fetch", {}),
          {
            error: "fetch failed",
            input: {},
            toolCallId: "call-2",
            toolName: "fetch",
            type: "tool-error",
          },
          textDelta("after"),
          finish(flat),
        ]),
        status: "complete",
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      },
      {
        events: ["tool-approval-request", "tool-approval-request", "finish"],
        label: "a model approval and a driver approval",
        outcome: "awaiting-approval",
        parts: [
          {
            approvalId: "appr-1",
            capability,
            input: { x: 1 },
            name: "danger",
            signature: "sig",
            toolCallId: "call-1",
            type: "tool_approval_request",
          },
        ],
        source: from([
          {
            agentGeneration: 2,
            agentId: "agent-1",
            approvalId: "appr-1",
            capability,
            signature: "sig",
            toolCall: toolCall("call-1", "danger", { x: 1 }),
            type: "tool-approval-request",
          },
          {
            approvalId: "appr-2",
            capability,
            input: "fields: command",
            toolCallId: "call-2",
            toolName: "Bash",
            type: "harness-approval-request",
          },
          finish(flat),
        ]),
        status: "complete",
      },
      {
        events: ["text-delta", "error", "finish"],
        label: "an error chunk the stream survives",
        outcome: "complete",
        parts: [
          { text: "partial", type: "text" },
          { message: "chunk boom", type: "error" },
        ],
        source: from([
          textDelta("partial"),
          { error: new Error("chunk boom"), type: "error" },
          finish(flat),
        ]),
        status: "complete",
      },
      {
        events: ["text-delta", "error"],
        label: "an abort chunk",
        outcome: "complete",
        parts: [
          { text: "partial", type: "text" },
          { message: "Question interrupted.", type: "error" },
        ],
        source: from([
          textDelta("partial"),
          { reason: "Question interrupted.", type: "abort" },
        ]),
        status: "error",
      },
      {
        events: ["tool-call", "tool-result", "error"],
        label: "a tool result with no JSON form",
        outcome: "complete",
        parts: [
          { input: {}, name: "tool", toolCallId: "call-9", type: "tool_call" },
          {
            isError: true,
            output:
              'Tool "tool" (call call-9) returned a value with no JSON form, so the session cannot keep it: value.n has no JSON form: Do not know how to serialize a BigInt',
            toolCallId: "call-9",
            type: "tool_result",
          },
          {
            message:
              'Tool "tool" (call call-9) returned a value with no JSON form, so the session cannot keep it: value.n has no JSON form: Do not know how to serialize a BigInt',
            type: "error",
          },
        ],
        source: from([
          toolCall("call-9", "tool", {}),
          toolResult("call-9", { n: 1n }),
          finish(flat),
        ]),
        status: "error",
      },
      {
        events: ["error"],
        label: "an abort chunk with no reason",
        outcome: "complete",
        parts: [{ message: "Harness turn interrupted.", type: "error" }],
        source: from([{ type: "abort" }]),
        status: "error",
      },
      {
        events: ["error"],
        label: "an approval with no registered capability",
        outcome: "complete",
        parts: [
          {
            message:
              'Approval request for "unknown" carries no registered capability.',
            type: "error",
          },
        ],
        source: from([
          {
            approvalId: "appr-1",
            toolCall: toolCall("call-1", "unknown", {}),
            type: "tool-approval-request",
          },
        ]),
        status: "error",
      },
      {
        commit: () => Promise.reject(new Error("db down")),
        events: ["text-delta", "error", "error"],
        label: "a stream that throws, then a commit that fails",
        outcome: "failed",
        parts: [
          { text: "partial", type: "text" },
          { message: "stream boom", type: "error" },
          {
            message: "The session could not keep the turn's reply: db down",
            type: "error",
          },
        ],
        source: failingAfter(textDelta("partial")),
        status: "error",
      },
      {
        events: ["error"],
        label: "a thrown value that is no error",
        outcome: "complete",
        parts: [{ message: '{"code":7}', type: "error" }],
        source: (async function* (): AsyncGenerator<StreamPart> {
          await Promise.resolve();
          yield* [];
          // biome-ignore lint/style/useThrowOnlyError: a driver may throw a value that is no Error.
          throw { code: 7 };
        })(),
        status: "error",
      },
      {
        events: ["error"],
        label: "a thrown value with no JSON form",
        outcome: "complete",
        parts: [{ message: "[object Object]", type: "error" }],
        source: (async function* (): AsyncGenerator<StreamPart> {
          await Promise.resolve();
          yield* [];
          const cyclic: Record<string, unknown> = {};
          cyclic.self = cyclic;
          throw cyclic;
        })(),
        status: "error",
      },
    ];
    for (const item of cases) {
      const seenErrors: string[] = [];
      const turn = transformStream(item.source, {
        ...(item.commit ? { commit: item.commit } : {}),
        handlers: {
          onApprovalRequest: () => undefined,
          onError: (error) => seenErrors.push(error.message),
          onFinish: () => undefined,
          onHarnessActivity: () => undefined,
          onReasoning: () => undefined,
          onToolCall: () => undefined,
          onToolResult: () => undefined,
        },
        model: { harness: "native", id: "opus-x", provider: "gateway" },
        sessionId: "s",
      });
      const events = await drain(turn);
      const message = await turn.message;
      expect(
        events.map((e) => e.type),
        `${item.label}: events`
      ).toEqual(item.events);
      expect(message.parts, `${item.label}: parts`).toEqual(item.parts);
      expect(message.status, `${item.label}: status`).toBe(item.status);
      expect(await turn.outcome, `${item.label}: outcome`).toBe(item.outcome);
      expect(message.metadata?.model, `${item.label}: model`).toEqual({
        id: "opus-x",
        provider: "gateway",
      });
      expect(seenErrors.length, `${item.label}: errors reported`).toBe(
        events.filter((e) => e.type === "error").length
      );
      if (item.usage) {
        expect(await turn.usage, `${item.label}: usage`).toEqual(item.usage);
      }
    }

    const committed = transformStream(
      from([textDelta("hello"), finish(flat)]),
      {
        commit: (message) => Promise.resolve({ ...message, id: "kept-id" }),
        output: Output.text(),
      }
    );
    expect(await committed.text, "finals settle without iterating").toBe(
      "hello"
    );
    expect((await committed.message).id, "commit's message").toBe("kept-id");
    expect(await committed.output, "plain text output").toBe("hello");
    expect(await committed.result, "no SDK result").toBeUndefined();
    const refusedOutput = transformStream(
      from([textDelta("hello"), finish(flat)]),
      {
        commit: () => Promise.reject(new Error("db down")),
        output: Output.text(),
      }
    );
    await expect(
      refusedOutput.output,
      "output refused with the reply"
    ).rejects.toThrow("The session could not keep the turn's reply: db down");
    const failedOutput = transformStream(from([{ type: "abort" }]), {
      output: Output.text(),
    });
    await expect(
      failedOutput.output,
      "output of a failed turn"
    ).rejects.toThrow("Harness turn interrupted.");
    const steps = transformStream(
      from([
        textDelta("Let me look."),
        toolCall("c1", "lookup", {}),
        { request: {}, type: "start-step", warnings: [] },
        textDelta('{"age":3,'),
        textDelta('"name":"Ada"}', "text-2"),
        finish(usage({})),
      ]),
      {
        output: Output.object({
          schema: z.object({ age: z.number(), name: z.string() }),
        }),
      }
    );
    const partials: unknown[] = [];
    for await (const partial of steps.partialOutputStream) {
      partials.push(partial);
    }
    expect(await steps.output, "only the last step parsed").toEqual({
      age: 3,
      name: "Ada",
    });
    expect(partials.at(-1), "partials stream").toEqual({ age: 3, name: "Ada" });
  });
});

async function seed(
  sessions: Sessions,
  sessionId: string,
  turns: [SessionRole, string][]
) {
  await sessions.createSession({ id: sessionId });
  for (const [role, said] of turns) {
    await sessions.appendMessage({
      parts: [{ text: said, type: "text" }],
      role,
      sessionId,
    });
  }
}

function from(parts: StreamPart[]): AsyncIterable<StreamPart> {
  return (async function* () {
    await Promise.resolve();
    yield* parts;
  })();
}

function stored(
  role: SessionRole,
  parts: SessionPart[],
  id: string = role
): SessionMessage {
  return {
    createdAt: 0,
    id,
    parts,
    role,
    sessionId: "s",
    status: "complete",
    updatedAt: 0,
  };
}

describe("history replayed to a model", () => {
  it("projects every kind of kept part, approval state included", async () => {
    const capability = {
      kind: "mcp.tool",
      serverId: "s",
      tool: "danger",
    } as const;
    const requestFor = (
      toolCallId: string,
      approvalId: string,
      extra: object = {}
    ): SessionPart => ({
      approvalId,
      capability,
      input: { target: "prod" },
      name: "danger",
      toolCallId,
      type: "tool_approval_request",
      ...extra,
    });
    const danger = (toolCallId: string): SessionPart => ({
      input: { target: "prod" },
      name: "danger",
      toolCallId,
      type: "tool_call",
    });
    const out = await toModelMessages([
      stored("summary", [{ text: "Earlier, they met.", type: "text" }], "m0"),
      stored(
        "user",
        [
          { text: "look", type: "text" },
          {
            mediaType: "image/png",
            type: "image",
            url: "https://example.com/a.png",
          },
          { type: "image", url: "https://example.com/b" },
        ],
        "m1"
      ),
      stored(
        "assistant",
        [
          { text: "thinking", type: "reasoning" },
          {
            input: { q: "x" },
            name: "search",
            providerOptions: { google: { thoughtSignature: "sig" } },
            toolCallId: "c1",
            type: "tool_call",
          },
          { output: { hits: 2 }, toolCallId: "c1", type: "tool_result" },
          { input: {}, name: "fetch", toolCallId: "c2", type: "tool_call" },
          {
            isError: true,
            output: { reason: "404" },
            toolCallId: "c2",
            type: "tool_result",
          },
          { input: {}, name: "lost", toolCallId: "c3", type: "tool_call" },
          danger("c4"),
          requestFor("c4", "a4", { signature: "s4" }),
          danger("c5"),
          requestFor("c5", "a5"),
          danger("c6"),
          requestFor("c6", "a6"),
          danger("c7"),
          requestFor("c7", "a7"),
          requestFor("c8", "a8", { approvalMode: "deferred" }),
          { message: "kept error", type: "error" },
        ],
        "m2"
      ),
      stored(
        "tool",
        [
          { approvalId: "a5", approved: true, type: "tool_approval_response" },
          {
            approvalId: "a6",
            approved: false,
            reason: "not now",
            type: "tool_approval_response",
          },
          {
            approvalId: "a7",
            approved: true,
            reason: "fine",
            type: "tool_approval_response",
          },
          { output: "done", toolCallId: "c7", type: "tool_result" },
        ],
        "m3"
      ),
      stored("assistant", [{ message: "only an error", type: "error" }], "m4"),
    ]);
    expect(
      out.map((m) => m.role),
      "roles"
    ).toEqual(["system", "user", "assistant", "tool"]);
    expect(out[0], "summary as system").toEqual({
      content: "Earlier, they met.",
      role: "system",
    });
    expect(
      ((out[1]?.content ?? []) as { mediaType?: string; type: string }[]).map(
        (part) => [part.type, part.mediaType]
      ),
      "user images"
    ).toEqual([
      ["text", undefined],
      ["file", "image/png"],
      ["file", "image/*"],
    ]);
    const assistant = out[2]?.content as {
      type: string;
      toolCallId?: string;
      approvalId?: string;
    }[];
    expect(
      assistant.map((p) => [p.type, p.approvalId ?? p.toolCallId]),
      "assistant parts"
    ).toEqual([
      ["reasoning", undefined],
      ["tool-call", "c1"],
      ["tool-call", "c2"],
      ["tool-call", "c3"],
      ["tool-call", "c4"],
      ["tool-approval-request", "a4"],
      ["tool-call", "c5"],
      ["tool-approval-request", "a5"],
      ["tool-call", "c6"],
      ["tool-approval-request", "a6"],
      ["tool-call", "c7"],
      ["tool-approval-request", "a7"],
    ]);
    expect(assistant[1], "provider options replayed").toMatchObject({
      providerOptions: { google: { thoughtSignature: "sig" } },
    });
    const results = (out[3]?.content ?? []) as object[];
    expect(results, "tool results and approvals").toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          output: { type: "json", value: { hits: 2 } },
          toolCallId: "c1",
        }),
        expect.objectContaining({
          output: { type: "error-text", value: '{"reason":"404"}' },
          toolCallId: "c2",
        }),
        expect.objectContaining({
          approvalId: "a5",
          approved: true,
          type: "tool-approval-response",
        }),
        expect.objectContaining({
          output: { type: "error-text", value: "not now" },
          toolCallId: "c6",
        }),
        expect.objectContaining({
          output: { type: "text", value: "done" },
          toolCallId: "c7",
        }),
      ])
    );
  });
});

describe("tools compiled under a host's authorization", () => {
  it("gates, tags, and identifies every call the way a host embeds them", async () => {
    const authorization = createMemoryAuthorization();
    const double = tool({
      execute: ({ x }: { x: number }) => x * 2,
      inputSchema: z.object({ x: z.number() }),
    });
    let release!: () => void;
    const holding = new Promise<void>((resolve) => {
      release = resolve;
    });
    let signal: AbortSignal | undefined;
    const compiled = compileTools(
      {
        client: tool({ inputSchema: z.object({}) }),
        double,
        hold: tool({
          execute: async (_input, options) => {
            signal = options.abortSignal;
            await holding;
            return signal?.aborted ? "aborted" : "ok";
          },
          inputSchema: z.object({}),
        }),
        stream: tool({
          async *execute() {
            yield 1;
            yield 2;
          },
          inputSchema: z.object({}),
        }),
        tagged: tagTool(double, {
          capability: (input) => ({
            domain: `${(input as { x: number }).x}.example.com`,
            kind: "web.fetch",
          }),
          effectLocation: "executor",
          source: "builtin",
        }),
        ...tagTools(
          { already: tagTool(double, { source: "mesh" }), skillful: double },
          "skill"
        ),
      },
      { agentGeneration: 2, agentId: "a1", authorization, sessionId: "s1" }
    );
    const callOptions = (toolCallId: string, messages: unknown[] = []) =>
      ({ context: undefined, messages, toolCallId }) as never;
    const run = (
      name: string,
      input: unknown,
      toolCallId: string,
      messages: unknown[] = []
    ) =>
      compiled.tools[name]?.execute?.(input, callOptions(toolCallId, messages));
    const needs = (
      name: string,
      input: unknown,
      toolCallId: string,
      messages: unknown[] = []
    ) =>
      (
        (compiled.tools[name]?.needsApproval ?? false) as (
          i: unknown,
          o: unknown
        ) => Promise<boolean>
      )(input, callOptions(toolCallId, messages));

    expect(
      compiled.tools.client,
      "a host-run tool passes through"
    ).toBeDefined();
    expect(compiled.tools.client?.execute, "nothing to gate").toBeUndefined();
    expect(await needs("double", { x: 1 }, "c1"), "asks without a grant").toBe(
      true
    );
    const unanswered = await run("double", { x: 1 }, "c1");
    expect(unanswered, "denied until answered").toEqual({
      approved: false,
      reason: "Approval required but not yet resolved.",
    });
    expect(isPolicyDeniedOutput(unanswered), "a policy denial").toBe(true);
    expect(
      isPolicyDeniedOutput(structuredClone(unanswered)),
      "a copy is not"
    ).toBe(false);
    const replay = [
      {
        content: [
          {
            approvalId: "ap1",
            toolCallId: "c2",
            type: "tool-approval-request",
          },
        ],
        role: "assistant",
      },
      {
        content: [
          { approvalId: "ap1", approved: true, type: "tool-approval-response" },
        ],
        role: "tool",
      },
    ];
    expect(
      await needs("double", { x: 1 }, "c2", replay),
      "a requested approval stays asked"
    ).toBe(true);
    expect(
      await run("double", { x: 2 }, "c2", replay),
      "approved replay runs"
    ).toBe(4);
    expect(
      await run("double", { x: 2 }, "c2", replay),
      "the same invocation runs once"
    ).toMatchObject({
      approved: false,
    });

    const grant = await grantCapability(
      authorization,
      "a1",
      {
        kind: "tool.call",
        source: "declared",
        tool: "hold",
      },
      { agentGeneration: 2 }
    );
    for (const name of ["stream", "double"]) {
      await grantCapability(
        authorization,
        "a1",
        { kind: "tool.call", source: "declared", tool: name },
        {
          agentGeneration: 2,
        }
      );
    }
    expect(
      await needs("double", { x: 1 }, "c3"),
      "granted needs no approval"
    ).toBe(false);
    const streamed: unknown[] = [];
    for await (const item of (await run(
      "stream",
      {},
      "c4"
    )) as AsyncIterable<unknown>) {
      streamed.push(item);
    }
    expect(streamed, "a streaming tool yields from one run").toEqual([1, 2]);
    const holdingRun = run("hold", {}, "c5");
    await vi.waitFor(() => expect(signal, "hold started").toBeDefined());
    await authorization.revoke({ grantId: grant.id, kind: "grant" }, "revoked");
    release();
    expect(await holdingRun, "revocation aborts the running tool").toBe(
      "aborted"
    );
    expect(await run("hold", {}, "c6"), "revoked tool denied").toMatchObject({
      approved: false,
    });

    await authorization.restrict({
      kind: "deny",
      reason: "nope",
      scope: { action: "tool.call", target: { kind: "any" } },
    });
    const denied: unknown[] = [];
    for await (const item of (await run(
      "stream",
      {},
      "c7"
    )) as AsyncIterable<unknown>) {
      denied.push(item);
    }
    expect(denied, "a denied stream yields the denial once").toEqual([
      { approved: false, reason: "nope" },
    ]);

    const context = { messages: [], toolCallId: "c9" };
    expect(
      compiled.registrationFor("tagged", { x: 7 }, context),
      "a tagged tool's own capability"
    ).toEqual({
      agentGeneration: 2,
      agentId: "a1",
      capability: { domain: "7.example.com", kind: "web.fetch" },
      effectLocation: "executor",
      input: { x: 7 },
      invocationId: "a1:s1:c9",
      sessionId: "s1",
      source: "builtin",
      toolCallId: "c9",
      toolName: "tagged",
    });
    expect(
      compiled.registrationFor("client", {}, context)?.effectLocation,
      "host effect"
    ).toBe("host");
    expect(
      compiled.registrationFor("skillful", {}, context)?.source,
      "tagged as skill"
    ).toBe("skill");
    expect(
      compiled.registrationFor("already", {}, context)?.source,
      "existing tag kept"
    ).toBe("mesh");
    expect(
      compiled.registrationFor("missing", {}, context),
      "unknown tool"
    ).toBeUndefined();
    expect(
      metaOf(compiled.tools.tagged ?? double).source,
      "meta survives compiling"
    ).toBe("builtin");
    expect(TOOL_META, "meta key").toBe(Symbol.for("foundry.tool-meta"));
    expect(
      registerToolCall({
        agentId: "a",
        capability: { kind: "tool.call", source: "declared", tool: "t" },
        effectLocation: "runtime",
        input: {},
        sessionId: "s",
        source: "declared",
        toolCallId: "c",
        toolName: "t",
      }).invocationId,
      "registered invocation id"
    ).toBe(deriveInvocationId({ agentId: "a", sessionId: "s" }, "c"));
    expect(
      toolAccessRequest({
        agentGeneration: 2,
        agentId: "a1",
        authoritySessionId: "parent",
        capability: { kind: "tool.call", source: "declared", tool: "bash" },
        input: { command: "ls -la" },
        sessionId: "s1",
        tool: { name: "bash", source: "declared" },
        toolCallId: "c1",
      }),
      "an access request as a host asks it"
    ).toEqual({
      action: "tool.call",
      attributes: { command: "ls -la", source: "declared" },
      invocationId: "a1:s1:c1",
      principal: {
        attributes: { agentGeneration: 2, agentId: "a1", sessionId: "parent" },
        id: "a1",
        kind: "agent",
        version: "2",
      },
      sessionId: "parent",
      target: "bash",
    });
  });

  it("hands tools the caller's own context, and asks a live permission callback", async () => {
    const contexts: unknown[] = [];
    const probe = tool({
      execute: (_input, options) => {
        contexts.push(options.context);
        return "ok";
      },
      inputSchema: z.object({}),
    });
    const branded = new WeakSet<object>();
    const callerContext = Object.freeze({ db: "the-db" });
    branded.add(callerContext);
    const authorization = createMemoryAuthorization();
    await grantCapability(authorization, "agent", {
      kind: "tool.call",
      source: "declared",
      tool: "probe",
    });
    const plain = new AgentHarness({
      authorization,
      instructions: "x",
      model: scriptedModel(
        [reply([call("c1", "probe", {})]), reply([say("done")])],
        []
      ),
      tools: { probe },
    });
    await Array.fromAsync((await plain.stream({ prompt: "go" })).parts);
    const shared = new AgentHarness({
      authorization,
      instructions: "x",
      model: scriptedModel(
        [reply([call("c2", "probe", {})]), reply([say("done")])],
        []
      ),
      tools: { probe },
      toolsContext: callerContext,
    });
    await Array.fromAsync((await shared.stream({ prompt: "go" })).parts);
    expect(contexts[0], "no caller context").toEqual({});
    expect(contexts[1], "the caller's own object").toBe(callerContext);
    expect(branded.has(contexts[1] as object), "brand kept").toBe(true);
    expect(
      await new AgentHarness({
        instructions: "x",
        model: scriptedModel([], []),
      }).authorization.check(
        toolAccessRequest({
          agentId: "agent",
          capability: { kind: "tool.call", source: "declared", tool: "probe" },
          input: {},
          sessionId: "s",
          tool: { name: "probe", source: "declared" },
          toolCallId: "c",
        })
      ),
      "default authorization asks"
    ).toMatchObject({ kind: "ask" });

    const asked: string[] = [];
    const live = new AgentHarness({
      authorization,
      instructions: "x",
      model: scriptedModel(
        [
          reply([call("c3", "probe", {}), call("c4", "guarded", {})]),
          reply([say("done")]),
        ],
        []
      ),
      permission: (request) => {
        asked.push(request.toolName);
        return Promise.resolve(
          request.toolName === "probe"
            ? { behavior: "allow" }
            : { behavior: "deny", message: "not this one" }
        );
      },
      sessionId: "live",
      tools: { guarded: probe, probe },
    });
    const outputs: Record<string, unknown> = {};
    for await (const part of (await live.stream({ prompt: "go" })).parts) {
      if (part.type === "tool-result") {
        outputs[part.toolCallId] = part.output;
      }
    }
    expect(asked.sort(), "live permission asked").toEqual(["guarded", "probe"]);
    expect(outputs, "live permission decides").toEqual({
      c3: "ok",
      c4: { approved: false, reason: "not this one" },
    });
  });
});

describe("capabilities named for people and policy", () => {
  it("scopes, describes, explains, and classifies every kind", async () => {
    const command = {
      command: { id: "analysis.execute", version: 1 },
      domain: "analysis",
      effect: "compute",
      kind: "domain.command",
      target: { projectId: "p1", scope: "code:p1" },
    } as const;
    const kinds: [Capability, string, string, string][] = [
      [
        { domain: "example.com", kind: "web.fetch" },
        "web.fetch::example.com",
        "The agent",
        "fetch example.com",
      ],
      [
        { kind: "mcp.tool", serverId: "gh", tool: "search" },
        "mcp.tool::gh::search",
        "gh",
        "run tool search",
      ],
      [
        { kind: "fs.read", projectId: "p1", root: "/repo" },
        "fs.read::p1::/repo",
        "The agent",
        "read files in p1 (/repo)",
      ],
      [
        command,
        'domain.command::["analysis","analysis.execute",1,"compute","p1","code:p1"]',
        "The agent",
        "run analysis.execute@1 (compute) on code:p1 for p1",
      ],
      [
        { kind: "tool.call", source: "skill", tool: "Notify" },
        "tool.call::skill::Notify",
        "The agent",
        "run tool Notify (skill)",
      ],
    ];
    const scopes = kinds.map(([capability, described, subject, action]) => {
      expect(
        describeCapability(capability),
        `${capability.kind}: described`
      ).toBe(described);
      expect(
        explainCapability(capability),
        `${capability.kind}: explained`
      ).toEqual({ action, subject });
      expect(
        capabilitySchema.parse(capability),
        `${capability.kind}: schema`
      ).toEqual(capability);
      return capabilityToScope(capability);
    });
    expect(
      new Set(scopes.map((s) => s.action)).size,
      "one action per kind"
    ).toBe(kinds.length);
    expect(scopes[4]?.target, "tool names compare lowercased").toEqual({
      kind: "exact",
      value: "notify",
    });
    expect(
      capabilityToScope({
        ...command,
        command: { id: "x", version: 1 },
        domain: "runs/start",
      }).target,
      "a slash cannot collide"
    ).not.toEqual(
      capabilityToScope({
        ...command,
        command: { id: "start/x", version: 1 },
        domain: "runs",
      }).target
    );

    const known = [
      { command: command.command, domain: "analysis", effects: ["compute"] },
    ] as const;
    const fallback = { source: "declared", tool: "analyze" } as const;
    expect(
      classifyCommandCapability(command, known, fallback),
      "recognized"
    ).toEqual(command);
    for (const authority of [
      null,
      [],
      { ...command, kind: "tool.call" },
      { ...command, command: { id: "analysis.execute", version: 2 } },
      { ...command, command: { id: "analysis.execute", version: 0 } },
      { ...command, command: { id: "", version: 1 } },
      { ...command, domain: "" },
      { ...command, effect: "write" },
      { ...command, effect: "delete" },
      { ...command, target: undefined },
      { ...command, target: { projectId: "", scope: "s" } },
    ]) {
      expect(
        classifyCommandCapability(authority, known, fallback),
        JSON.stringify(authority)
      ).toEqual({
        kind: "tool.call",
        ...fallback,
      });
    }
    expect(
      capabilitySchema.safeParse({ ...command, extra: 1 }).success,
      "unknown key refused"
    ).toBe(false);
    expect(
      capabilitySchema.safeParse({
        kind: "tool.call",
        source: "elsewhere",
        tool: "t",
      }).success,
      "unknown source refused"
    ).toBe(false);

    expect(
      agentSubjectToPrincipal(agentSubject("chat", 2), { team: "red" }),
      "subject with generation"
    ).toEqual({
      attributes: { team: "red" },
      id: "chat",
      kind: "agent",
      version: "2",
    });
    expect(
      agentSubjectSchema.parse(
        JSON.parse(JSON.stringify(agentSubject("chat")))
      ),
      "subject read back"
    ).toEqual({
      id: "chat",
      namespace: AGENT_SUBJECT_NAMESPACE,
    });
    expect(
      agentSubjectSchema.safeParse({ id: "x", namespace: "user" }).success,
      "other namespace"
    ).toBe(false);
    expect(extractCommandInput({ command: "ls" }), "command input").toBe("ls");
    expect(
      [
        extractCommandInput({ command: 1 }),
        extractCommandInput("ls"),
        extractCommandInput(null),
      ],
      "no command"
    ).toEqual([undefined, undefined, undefined]);

    const authorization = createMemoryAuthorization();
    const web = { domain: "example.com", kind: "web.fetch" } as const;
    await grantCapability(authorization, "chat", web, { agentGeneration: 1 });
    const ask = (agentGeneration: number) =>
      authorization.check(
        capabilityToAccessRequest({
          agentGeneration,
          agentId: "chat",
          capability: web,
        })
      );
    expect((await ask(1)).kind, "the generation granted").toBe("allow");
    expect((await ask(2)).kind, "another generation").toBe("ask");
    expect(
      matchesPrincipal(
        agentPrincipalMatcher("chat", 1),
        agentPrincipal("chat", 1, { x: 1 })
      ),
      "matcher matches its agent"
    ).toBe(true);
    expect(HOST_APPROVER, "the host approves").toEqual({
      id: "host",
      kind: "human",
    });
  });
});

describe("skills authored as files", () => {
  it("parses manifests, registers skills, and serves them to an agent", async () => {
    expect(
      parseFrontmatter("---\nname: a\r\n---\r\nbody"),
      "CRLF frontmatter"
    ).toEqual({
      body: "body",
      data: { name: "a" },
    });
    expect(parseFrontmatter("no frontmatter"), "plain text").toEqual({
      body: "no frontmatter",
      data: {},
    });
    expect(parseFrontmatter("---\nname: open"), "unclosed").toEqual({
      body: "---\nname: open",
      data: {},
    });
    expect(parseFrontmatter("---\nname: a\n---"), "no body").toEqual({
      body: "",
      data: { name: "a" },
    });
    expect(
      parseYamlBlock(
        [
          "# comment",
          "",
          "single: 'quoted'",
          'double: "quoted"',
          "odd: 'half",
          "not a field",
          "literal: |",
          "  line one",
          "",
          "  line two",
          "folded: >-",
          "  a",
          "  b",
          "next: x",
        ].join("\n")
      ),
      "yaml block"
    ).toEqual({
      double: "quoted",
      folded: "a b",
      literal: "line one\n\nline two",
      next: "x",
      odd: "'half",
      single: "quoted",
    });

    const unnamed = defineSkill({
      fallbackName: "fallback",
      manifest: "---\ndescription: d\n---\n",
    });
    expect(unnamed, "fallback name, nothing else").toEqual({
      description: "d",
      name: "fallback",
    });
    expect(defineSkill({ manifest: "" }), "empty manifest").toEqual({
      description: "",
      name: "",
    });

    const registry = createSkillRegistry();
    expect(registry.instructions, "no skills, no instructions").toBe("");
    const audit = defineSkill({
      files: {
        "notes.md": new TextEncoder().encode("Use the logo."),
        "refs/guide.md": "the guide",
      },
      manifest:
        "---\nname: audit\ndescription: Review   code\n---\nApply judgment.",
    });
    const bare = { description: " ", name: "bare" };
    expect(registry.add(), "adding nothing").toBe(registry);
    registry.add(audit, bare);
    const first = registry.instructions;
    expect(registry.instructions, "memoized").toBe(first);
    expect(first, "catalog").toContain("- audit: Review code\n- bare: ");
    const load = registry.tools.load_skill;
    const list = registry.tools.list_skills;
    const opts = { messages: [], toolCallId: "c" } as never;
    expect(await list?.execute?.({}, opts), "catalog tool").toEqual([
      { description: "Review   code", name: "audit" },
      { description: " ", name: "bare" },
    ]);
    expect(
      await load?.execute?.({ name: "audit" }, opts),
      "skill with files"
    ).toBe(
      '# Skill: audit\n\nReview   code\n\nApply judgment.\n\n## Files\nThis skill bundles these files. Request one with `load_skill({ name: "audit", file })`:\n- notes.md\n- refs/guide.md'
    );
    expect(
      await load?.execute?.({ file: " ", name: "bare" }, opts),
      "blank file is no file"
    ).toBe("# Skill: bare");
    expect(
      await load?.execute?.({ file: "notes.md", name: "audit" }, opts),
      "UTF-8 bytes"
    ).toBe("# File: notes.md\n\nUse the logo.");
    expect(
      await load?.execute?.({ file: "x", name: "audit" }, opts),
      "unknown file"
    ).toBe('Skill "audit" has no file "x". Files: notes.md, refs/guide.md.');
    expect(
      await load?.execute?.({ file: "x", name: "bare" }, opts),
      "no files"
    ).toBe('Skill "bare" has no file "x". Files: (none).');
    expect(
      await load?.execute?.({ name: "ghost" }, opts),
      "unknown skill"
    ).toBe('No skill named "ghost". Available: audit, bare.');
    registry.add({ ...bare, description: "replaced" });
    expect(registry.get("bare")?.description, "re-adding replaces").toBe(
      "replaced"
    );
    expect(
      registry.list().map((s) => s.name),
      "re-added goes last"
    ).toEqual(["audit", "bare"]);
    expect(registry.instructions, "instructions recomputed").not.toBe(first);
    expect(
      registry.remove("ghost").remove("audit").remove("bare").list(),
      "removed"
    ).toEqual([]);
    expect(
      await load?.execute?.({ name: "ghost" }, opts),
      "nothing available"
    ).toBe('No skill named "ghost". Available: (none).');
    expect(registry.tools.load_skill, "tools stay stable").toBe(load);
  });
});

describe("prompt caching per provider", () => {
  it("marks breakpoints or keys requests for the families that cache, and leaves the rest alone", async () => {
    const cases: [string, object, unknown, unknown, object?][] = [
      [
        "anthropic",
        { id: "m", provider: "anthropic" },
        undefined,
        { anthropic: { cacheControl: { type: "ephemeral" } } },
      ],
      [
        "claude via a gateway",
        { id: "anthropic/claude-x", provider: "gateway" },
        undefined,
        { anthropic: { cacheControl: { type: "ephemeral" } } },
      ],
      [
        "openai",
        { id: "m", provider: "openai" },
        { openai: { promptCacheKey: "cache" } },
        undefined,
      ],
      [
        "openai over its own options",
        { id: "o3", provider: "azure" },
        { openai: { promptCacheKey: "cache", reasoningSummary: "auto" } },
        undefined,
        { openai: { reasoningSummary: "auto" } },
      ],
      ["google", { id: "gemini-2", provider: "vertex" }, undefined, undefined],
      [
        "unknown with options",
        { id: "m", provider: "gateway" },
        { gateway: { order: ["a"] } },
        undefined,
        { gateway: { order: ["a"] } },
      ],
      ["unknown", { id: "mystery" }, undefined, undefined],
    ];
    for (const [label, route, request, breakpoint, providerOptions] of cases) {
      const model = scriptedModel([reply([say("ok")])], []);
      await new SessionHarness({
        instructions: "x",
        model: routed(model, route as never) as AgentModel,
        sessionId: "cache",
        ...(providerOptions
          ? { providerOptions: providerOptions as never }
          : {}),
      }).generate("hi");
      const [sent] = model.doStreamCalls;
      expect(sent?.providerOptions, `${label}: request`).toEqual(request);
      expect(
        sent?.prompt.at(-1)?.providerOptions,
        `${label}: breakpoint`
      ).toEqual(breakpoint);
    }
    const turn = scriptedModel([reply([say("ok")])], []);
    await new SessionHarness({
      instructions: "x",
      model: routed(turn, { id: "m", provider: "openai" }) as AgentModel,
      providerOptions: { openai: { store: false } },
      sessionId: "cache",
    }).generate("hi", { providerOptions: { openai: { user: "u1" } }, seed: 7 });
    expect(
      turn.doStreamCalls[0]?.providerOptions,
      "turn options merge"
    ).toEqual({
      openai: { promptCacheKey: "cache", store: false, user: "u1" },
    });
    expect(turn.doStreamCalls[0]?.seed, "turn settings pass through").toBe(7);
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

function spyStore(inner: MemorySessionStore) {
  const calls = {
    listActiveMessages: 0,
    listMessages: 0,
    listMessagesPage: 0,
  };
  const wrap = (target: SessionStore): SessionStore => ({
    commit: (write) => target.commit(write),
    getMessage: (id) => target.getMessage(id),
    ...(target.getMessages
      ? {
          getMessages: (ids) =>
            target.getMessages?.(ids) ?? Promise.resolve([]),
        }
      : {}),
    getSession: (id) => target.getSession(id),
    ...(target.listActiveMessages
      ? {
          listActiveMessages: (sessionId) => {
            calls.listActiveMessages += 1;
            return (
              target.listActiveMessages?.(sessionId) ?? Promise.resolve([])
            );
          },
        }
      : {}),
    listMessages: (sessionId) => {
      calls.listMessages += 1;
      return target.listMessages(sessionId);
    },
    ...(target.listMessagesPage
      ? {
          listMessagesPage: (sessionId, query) => {
            calls.listMessagesPage += 1;
            return (
              target.listMessagesPage?.(sessionId, query) ??
              Promise.resolve({ items: [] })
            );
          },
        }
      : {}),
    ...(target.transaction
      ? {
          transaction: <T>(work: (view: SessionStore) => Promise<T>) =>
            target.transaction?.((view) => work(wrap(view))) as Promise<T>,
        }
      : {}),
  });
  return { calls, store: wrap(inner) };
}

describe("hot-path query pushdown", () => {
  it("avoids full-history listMessages on activeMessages, compact, activity, and resolveHarnessApproval", async () => {
    const inner = new MemorySessionStore();
    const { calls, store } = spyStore(inner);
    const sessions = new Sessions({ store });
    await sessions.createSession({ id: "s1" });
    const m1 = await sessions.appendMessage({
      parts: [{ text: "one", type: "text" }],
      role: "user",
      sessionId: "s1",
    });
    const m2 = await sessions.appendMessage({
      parts: [{ text: "two", type: "text" }],
      role: "assistant",
      sessionId: "s1",
    });
    const m3 = await sessions.appendMessage({
      parts: [{ text: "three", type: "text" }],
      role: "user",
      sessionId: "s1",
    });
    expect(m1.id, "m1 created").toBeTruthy();
    expect(m2.id, "m2 created").toBeTruthy();

    await compact(store, { summarize: async () => "summary" }, "s1", m3.id);
    const active = await sessions.activeMessages("s1");
    expect(
      active.map((m) => m.role),
      "active after compact"
    ).toEqual(["summary", "user"]);
    expect(calls.listMessages, "no full listMessages after compact").toBe(0);
    expect(calls.listActiveMessages, "used listActiveMessages").toBeGreaterThan(
      0
    );

    const recordActivity = createHarnessActivityRecorder({
      agentId: "coder",
      harness: "native",
      sessionId: "s1",
      store,
    });
    await recordActivity({
      id: "act-1",
      kind: "task",
      lifetime: "sandbox",
      status: "running",
      title: "Build",
    });
    expect(calls.listMessages, "no full listMessages after activity").toBe(0);
    expect(calls.listMessagesPage, "used listMessagesPage").toBeGreaterThan(0);

    const authorization = createMemoryAuthorization();
    const permission = createHarnessPermission({
      agentId: "coder",
      authorization,
      profile: {
        allowedTools: [],
        disallowedTools: [],
        maxSteps: 10,
        mode: "scheduled",
        unresolved: "ask",
      },
      store,
    });
    await permission({
      input: {},
      sessionId: "s1",
      signal: new AbortController().signal,
      toolCallId: "tc-1",
      toolName: "Bash",
    });
    const [grant] = await authorization.listGrants({ state: "pending" });
    if (!grant) {
      throw new Error("Expected pending grant");
    }
    await resolveHarnessApproval(
      { agentId: "coder", authorization, store },
      "s1",
      grant.id,
      { approved: true, lifetime: "session" }
    );
    expect(calls.listMessages, "no full listMessages after approval").toBe(0);
  });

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

  it("scans zero summarized messages across 500 summarized system messages on activity, permission, and driver-session hot paths", async () => {
    const inner = new MemorySessionStore();
    const sessions = new Sessions({ store: inner });
    await sessions.createSession({ id: "s-500" });
    for (let i = 0; i < 500; i += 1) {
      await sessions.appendMessage({
        parts: [
          {
            event: {
              agentId: "coder",
              harness: "native",
              id: `old-act-${i}`,
              kind: "task",
              lifetime: "session",
              revision: 1,
              sessionId: "s-500",
              status: "complete",
              title: `Old ${i}`,
            },
            type: "harness_activity",
          },
        ],
        role: "system",
        sessionId: "s-500",
        summarized: true,
      });
    }
    await sessions.appendMessage({
      parts: [
        {
          harness: "native",
          nativeSessionId: "active-native-1",
          type: "harness_session",
        },
      ],
      role: "system",
      sessionId: "s-500",
    });

    let summarizedScanned = 0;
    let fullListCalls = 0;
    const wrapAudited = (target: SessionStore): SessionStore => ({
      commit: (write) => target.commit(write),
      getMessage: (id) => target.getMessage(id),
      ...(target.getMessages
        ? {
            getMessages: (ids) =>
              target.getMessages?.(ids) ?? Promise.resolve([]),
          }
        : {}),
      getSession: (id) => target.getSession(id),
      ...(target.listActiveMessages
        ? {
            listActiveMessages: async (sessionId) => {
              const rows = (await target.listActiveMessages?.(sessionId)) ?? [];
              summarizedScanned += rows.filter(
                (m) => m.summarized === true
              ).length;
              return rows;
            },
          }
        : {}),
      listMessages: async (sessionId) => {
        fullListCalls += 1;
        const rows = await target.listMessages(sessionId);
        summarizedScanned += rows.filter((m) => m.summarized === true).length;
        return rows;
      },
      ...(target.listMessagesPage
        ? {
            listMessagesPage: async (sessionId, query) => {
              const page = (await target.listMessagesPage?.(
                sessionId,
                query
              )) ?? { items: [] };
              summarizedScanned += page.items.filter(
                (m) => m.summarized === true
              ).length;
              return page;
            },
          }
        : {}),
      ...(target.transaction
        ? {
            transaction: <T>(work: (view: SessionStore) => Promise<T>) =>
              target.transaction?.((view) =>
                work(wrapAudited(view))
              ) as Promise<T>,
          }
        : {}),
    });
    const auditedStore = wrapAudited(inner);

    const recordActivity = createHarnessActivityRecorder({
      agentId: "coder",
      harness: "native",
      sessionId: "s-500",
      store: auditedStore,
    });
    await recordActivity({
      id: "live-act",
      kind: "task",
      lifetime: "session",
      status: "running",
      title: "Live",
    });

    const authorization = createMemoryAuthorization();
    const permission = createHarnessPermission({
      agentId: "coder",
      authorization,
      profile: {
        allowedTools: [],
        disallowedTools: [],
        maxSteps: 10,
        mode: "scheduled",
        unresolved: "ask",
      },
      store: auditedStore,
    });
    await permission({
      input: {},
      sessionId: "s-500",
      signal: new AbortController().signal,
      toolCallId: "tc-500",
      toolName: "Bash",
    });
    const [grant] = await authorization.listGrants({ state: "pending" });
    if (!grant) {
      throw new Error("Expected pending grant");
    }
    await resolveHarnessApproval(
      { agentId: "coder", authorization, store: auditedStore },
      "s-500",
      grant.id,
      { approved: true, lifetime: "session" }
    );

    const seenNativeIds: (string | undefined)[] = [];
    const driverSession = createDriverSession(
      {
        agentId: "coder",
        authorization,
        model: { harness: "native", id: "model" },
        profile: {
          allowedTools: [],
          disallowedTools: [],
          maxSteps: 10,
          mode: "scheduled",
          unresolved: "deny",
        },
        sessionId: "s-500",
        store: auditedStore,
      },
      {
        capabilities: { detach: true, interruption: true, steering: false },
        id: "native",
        async run(options) {
          seenNativeIds.push(options.nativeSessionId);
          return {
            async *[Symbol.asyncIterator]() {
              yield textDelta("ok");
            },
          };
        },
      }
    );
    await driverSession.generate("ping");
    await driverSession.detach?.();

    expect(seenNativeIds, "resumed active native id").toEqual([
      "active-native-1",
    ]);
    expect(fullListCalls, "zero full listMessages calls").toBe(0);
    expect(summarizedScanned, "zero summarized messages scanned").toBe(0);
  });
});

describe("streaming backpressure, checkpointing, budget yield, and part policy", () => {
  it("enforces maxBuffer backpressure without drops, handles cancellation, and stops blocked upstreams", async () => {
    const onQueueCancel = vi.fn();
    const queue = createEventQueue<number>({
      maxBuffer: 2,
      onCancel: onQueueCancel,
    });

    expect(await queue.enqueue(1), "slot 1").toBe(true);
    expect(await queue.enqueue(2), "slot 2").toBe(true);
    let thirdAccepted: boolean | undefined;
    const third = queue.enqueue(3).then((ok) => {
      thirdAccepted = ok;
      return ok;
    });
    await Promise.resolve();
    expect(thirdAccepted, "third waits on full buffer").toBeUndefined();

    const iter = queue.iterator();
    expect(await iter.next(), "drains first").toEqual({
      done: false,
      value: 1,
    });
    expect(await third, "third unblocked").toBe(true);
    expect(await iter.return?.(), "return cancels queue").toEqual({
      done: true,
      value: undefined,
    });
    expect(onQueueCancel, "onCancel once").toHaveBeenCalledOnce();
    expect(queue.cancelled, "cancelled flag").toBe(true);
    expect(await queue.enqueue(5), "refuses after cancel").toBe(false);

    const source: AsyncIterable<
      | ReturnType<typeof textDelta>
      | {
          input: { q: string };
          toolCallId: string;
          toolName: string;
          type: "tool-call";
        }
    > = {
      async *[Symbol.asyncIterator]() {
        for (let i = 1; i <= 5; i += 1) {
          yield textDelta(`d${i}`);
        }
        yield {
          input: { q: "keep" },
          toolCallId: "tc-1",
          toolName: "lookup",
          type: "tool-call",
        };
      },
    };
    const stream = transformStream(source, { maxBuffer: 1 });
    const received: string[] = [];
    for await (const event of stream) {
      await Promise.resolve();
      if (event.type === "text-delta") {
        received.push(event.delta);
      } else if (event.type === "tool-call") {
        received.push(`tool:${event.name}`);
      }
    }
    expect(received, "zero drops at maxBuffer 1").toEqual([
      "d1",
      "d2",
      "d3",
      "d4",
      "d5",
      "tool:lookup",
    ]);
    expect((await stream.message).status, "stream complete").toBe("complete");

    const harness = new SessionHarness({
      maxBuffer: 1,
      model: createScriptedMockModel({
        stream: [textStreamResult("backpressured-generate")],
      }),
      sessionId: "s-gen-maxbuf",
      store: new MemorySessionStore(),
    });
    const generated = await harness.generate("hello");
    expect(generated.status, "harness generate complete").toBe("complete");
    expect(generated.parts, "harness generate text").toContainEqual({
      text: "backpressured-generate",
      type: "text",
    });

    const driverSession = createDriverSession(
      {
        agentId: "coder",
        authorization: createMemoryAuthorization(),
        maxBuffer: 1,
        model: { harness: "bp", id: "model" },
        profile: {
          allowedTools: [],
          disallowedTools: [],
          maxSteps: 10,
          mode: "scheduled",
          unresolved: "deny",
        },
        sessionId: "s-driver-maxbuf",
        store: new MemorySessionStore(),
      },
      {
        capabilities: { detach: true, interruption: true, steering: false },
        id: "bp",
        async run() {
          return {
            async *[Symbol.asyncIterator]() {
              for (let i = 1; i <= 5; i += 1) {
                yield textDelta(`p${i}`);
              }
            },
          };
        },
      }
    );
    const driverReply = await driverSession.generate("go");
    expect(driverReply.status, "driver generate complete").toBe("complete");
    expect(driverReply.parts, "driver generate text").toContainEqual({
      text: "p1p2p3p4p5",
      type: "text",
    });

    let upstreamClosed = false;
    let secondNextStarted!: () => void;
    const waitingOnSecondNext = new Promise<void>((resolve) => {
      secondNextStarted = resolve;
    });
    const onTransformCancel = vi.fn();
    const blockedSource: AsyncIterable<ReturnType<typeof textDelta>> = {
      [Symbol.asyncIterator]() {
        let count = 0;
        return {
          next() {
            count += 1;
            if (count === 1) {
              return Promise.resolve({ done: false, value: textDelta("a") });
            }
            secondNextStarted();
            return new Promise(() => undefined);
          },
          return() {
            upstreamClosed = true;
            return Promise.resolve({ done: true, value: undefined });
          },
        };
      },
    };
    const cancelledStream = transformStream(blockedSource, {
      onCancel: onTransformCancel,
    });
    const cancelledIter = cancelledStream[Symbol.asyncIterator]();
    expect((await cancelledIter.next()).done, "reads first chunk").toBe(false);
    await waitingOnSecondNext;
    await cancelledIter.return?.();
    expect(
      onTransformCancel,
      "transform onCancel called"
    ).toHaveBeenCalledOnce();
    expect(upstreamClosed, "upstream return called").toBe(true);
    expect((await cancelledStream.message).status, "cancelled status").toBe(
      "error"
    );
  });

  it("checkpoints each step in place, yields on turnBudgetMs, and applies redactToolPart, externalizePart, and maxPartBytes", async () => {
    const store = new MemorySessionStore();
    let now = 1000;
    const clock = () => now;
    const externalized: { bytes: number; sessionId: string }[] = [];

    const echo = tool({
      description: "echo",
      execute: async () => {
        now += 500;
        return { payload: "x".repeat(400), secret: "sk-live-secret" };
      },
      inputSchema: z.object({ q: z.string() }),
    });

    const model = createScriptedMockModel({
      stream: [
        toolCallStreamResult(
          "call-1",
          "echo",
          { q: "step1" },
          {
            inputTokens: {
              cacheRead: 0,
              cacheWrite: 0,
              noCache: 11,
              total: 11,
            },
            outputTokens: { reasoning: 0, text: 7, total: 7 },
          }
        ),
        toolCallStreamResult("call-2", "echo", { q: "step2" }),
        textStreamResult("never reached due to budget"),
      ],
    });

    const { store: recordedStore, writes } = recordingStore(store);
    const harness = new SessionHarness({
      authorization: await createPermissiveAuthorization(),
      checkpointSteps: true,
      clock,
      externalizePart: ({ byteLength, part, sessionId }) => {
        externalized.push({ bytes: byteLength, sessionId });
        return part.type === "tool_result"
          ? {
              output: { artifactRef: "blob://part-1", bytes: byteLength },
              toolCallId: part.toolCallId,
              type: "tool_result",
            }
          : part;
      },
      maxPartBytes: 350,
      model,
      redactToolPart: (part) => {
        if (
          part.type === "tool_result" &&
          typeof part.output === "object" &&
          part.output !== null &&
          "secret" in part.output
        ) {
          return {
            ...part,
            output: {
              ...(part.output as Record<string, unknown>),
              secret: "[redacted]",
            },
          };
        }
        return part;
      },
      sessionId: "s-step",
      store: recordedStore,
      tools: { echo },
      turnBudgetMs: 400,
    });

    const turn = harness.stream("run");
    const message = await turn.message;
    const outcome = await turn.outcome;

    const streamingCheckpoints = writes
      .flatMap((write) => write.putMessages ?? [])
      .filter((m) => m.role === "assistant" && m.status === "streaming");
    expect(
      streamingCheckpoints.length,
      "persisted streaming checkpoint row"
    ).toBeGreaterThanOrEqual(1);
    expect(streamingCheckpoints[0]?.id, "checkpoint updated in place").toBe(
      message.id
    );

    expect(outcome, "budget yield outcome").toBe("yielded");
    expect(message.status, "yielded turn complete").toBe("complete");
    expect(await turn.usage, "stream usage").toMatchObject({
      inputTokens: 11,
      outputTokens: 7,
      totalTokens: 18,
    });
    expect(message.metadata?.usage, "message usage").toMatchObject({
      inputTokens: 11,
      outputTokens: 7,
      totalTokens: 18,
    });
    expect(model.doStreamCalls, "stopped after step 1").toHaveLength(1);
    expect(externalized, "externalized once").toHaveLength(1);
    expect(externalized[0]?.sessionId, "externalized sessionId").toBe("s-step");

    const persisted = await store.listMessages("s-step");
    const assistants = persisted.filter((m) => m.role === "assistant");
    expect(assistants, "checkpointed in place").toHaveLength(1);
    expect(assistants[0]?.id, "same assistant id").toBe(message.id);
    expect(JSON.stringify(persisted), "secret redacted").not.toContain(
      "sk-live-secret"
    );
    expect(JSON.stringify(persisted), "externalized ref persisted").toContain(
      "blob://part-1"
    );

    const big = tool({
      description: "big",
      execute: async () => "z".repeat(2000),
      inputSchema: z.object({}),
    });
    const truncatedReply = await new SessionHarness({
      authorization: await createPermissiveAuthorization(),
      maxPartBytes: 300,
      model: createScriptedMockModel({
        stream: [
          toolCallStreamResult("c1", "big", {}),
          textStreamResult("done"),
        ],
      }),
      sessionId: "s-trunc",
      store: new MemorySessionStore(),
      tools: { big },
    }).generate("go");
    const resultPart = truncatedReply.parts.find(
      (part): part is Extract<SessionPart, { type: "tool_result" }> =>
        part.type === "tool_result"
    );
    expect(resultPart?.output, "truncated without externalizer").toEqual(
      expect.objectContaining({ truncated: true })
    );

    const encoder = new TextEncoder();
    const emitted: unknown[] = [];
    const redactToolPart = (
      part: Extract<SessionPart, { type: "tool_call" | "tool_result" }>
    ) => {
      if (part.type === "tool_call") {
        return {
          ...part,
          input: JSON.parse(
            JSON.stringify(part.input).replaceAll("sk-secret", "[redacted]")
          ),
        };
      }
      return {
        ...part,
        output: JSON.parse(
          JSON.stringify(part.output).replaceAll("sk-secret", "[redacted]")
        ),
      };
    };
    const redactedStream = transformStream(
      {
        async *[Symbol.asyncIterator]() {
          yield {
            approvalId: "ap-1",
            capability: { kind: "tool.call", source: "declared", tool: "run" },
            toolCall: {
              input: { token: "sk-secret" },
              toolCallId: "tc-ap",
              toolName: "run",
              type: "tool-call",
            },
            type: "tool-approval-request",
          };
          yield {
            input: {},
            output: { partial: "sk-secret" },
            preliminary: true,
            toolCallId: "tc-pre",
            toolName: "run",
            type: "tool-result",
          };
        },
      },
      { partPolicy: { redactToolPart } }
    );
    for await (const event of redactedStream) {
      emitted.push(event);
    }
    const redactedMsg = await redactedStream.message;
    expect(JSON.stringify(emitted), "emitted redacted").not.toContain(
      "sk-secret"
    );
    expect(JSON.stringify(redactedMsg), "persisted redacted").not.toContain(
      "sk-secret"
    );
    expect(emitted, "approval input redacted").toContainEqual(
      expect.objectContaining({
        input: { token: "[redacted]" },
        type: "tool-approval-request",
      })
    );
    expect(emitted, "preliminary output redacted").toContainEqual(
      expect.objectContaining({
        output: { partial: "[redacted]" },
        preliminary: true,
        type: "tool-result",
      })
    );

    const quoteStream = transformStream(
      {
        async *[Symbol.asyncIterator]() {
          yield textDelta('"'.repeat(40));
        },
      },
      { partPolicy: { maxPartBytes: 64 } }
    );
    for await (const _ of quoteStream) {
      // drain
    }
    const [quotePart] = (await quoteStream.message).parts;
    expect(
      encoder.encode(JSON.stringify(quotePart)).byteLength,
      "quote-heavy JSON stays within maxPartBytes"
    ).toBeLessThanOrEqual(64);

    const unshrinkableStream = transformStream(
      {
        async *[Symbol.asyncIterator]() {
          yield {
            input: {},
            output: "z".repeat(200),
            toolCallId: "very-long-tool-call-id",
            toolName: "big",
            type: "tool-result",
          };
        },
      },
      { partPolicy: { maxPartBytes: 64 } }
    );
    for await (const _ of unshrinkableStream) {
      // drain
    }
    const unshrinkableMsg = await unshrinkableStream.message;
    expect(unshrinkableMsg.status, "unshrinkable part errors").toBe("error");
    expect(unshrinkableMsg.parts, "mentions maxPartBytes").toContainEqual(
      expect.objectContaining({
        message: expect.stringContaining("maxPartBytes"),
        type: "error",
      })
    );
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
});

describeSessionStore(
  "MemorySessionStore",
  () => {
    const scopes = new Map<string, SessionStore>();
    return (scope) => {
      const store = scopes.get(scope) ?? new MemorySessionStore();
      scopes.set(scope, store);
      return store;
    };
  },
  { hooked: false }
);

const recordedEvents = sqliteTable("recorded_events", {
  payload: text_("payload", { mode: "json" })
    .$type<SessionChangeEvent>()
    .notNull(),
  seq: integer("seq").primaryKey({ autoIncrement: true }),
});

for (const location of ["memory", "file"] as const) {
  const databases = libsqlDatabases(location);
  const scoped = (
    database: SessionDatabase,
    onCommit?: SqliteSessionStoreOptions["onCommit"]
  ) => {
    const scopes = new Map<string, SessionStore>();
    return (scope: string) => {
      const store =
        scopes.get(scope) ??
        new SqliteSessionStore({
          database,
          scope,
          ...(onCommit ? { onCommit } : {}),
        });
      scopes.set(scope, store);
      return store;
    };
  };
  describeSessionStore(
    `SqliteSessionStore on libSQL (${location})`,
    async () => scoped(await databases.open()),
    {
      hooked: true,
      recording: async () => {
        const database = await databases.open();
        await database.run(
          sql`CREATE TABLE "recorded_events" ("seq" integer PRIMARY KEY AUTOINCREMENT, "payload" text NOT NULL)`
        );
        let failNext = false;
        return {
          failNextCommit: () => {
            failNext = true;
          },
          recorded: async () =>
            (
              await database
                .select()
                .from(recordedEvents)
                .orderBy(asc(recordedEvents.seq))
            ).map((row) => row.payload),
          storage: scoped(database, async (transaction, write) => {
            for (const payload of write.events ?? []) {
              await transaction.insert(recordedEvents).values({ payload });
            }
            if (failNext) {
              failNext = false;
              throw new Error("host refused the commit");
            }
          }),
        };
      },
    }
  );
}
