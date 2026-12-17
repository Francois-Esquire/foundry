import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import type {
  Options,
  Query,
  SDKMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  createMemoryAuthorization,
  HOST_APPROVER,
} from "@foundry/agents/authorization";
import { SessionHarness } from "@foundry/agents/harness";
import type { SessionMessage, TurnCall } from "@foundry/agents/session";
import type { Provider, ProviderModelDefinition } from "@foundry/models";
import { Models } from "@foundry/models";
import { simulateReadableStream, stepCountIs, tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";

const PAYLOAD = {
  models: { "openai/gpt-5-mini": { name: "GPT-5 mini" } },
  providers: {
    openai: { models: { "gpt-5-mini": { cost: { input: 0.25, output: 2 } } } },
  },
};

const ROW: ProviderModelDefinition = {
  id: "gpt-5-mini",
  kind: "text",
  modelId: "gpt-5-mini",
  vendor: "openai",
};

function manager(row: ProviderModelDefinition): Models {
  const provider: Provider = {
    available: true,
    id: "codex",
    languageModel: () => {
      throw new Error("no turn runs here");
    },
    models: [row],
  };
  return new Models({ providers: [provider] });
}

const message: SessionMessage = {
  createdAt: 0,
  id: "m1",
  metadata: {
    model: { id: "gpt-5-mini", provider: "codex" },
    usage: {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      totalTokens: 2_000_000,
    },
  },
  parts: [],
  role: "assistant",
  sessionId: "s1",
  status: "complete",
  updatedAt: 0,
};

import { createModelsDevFeed, modelsDevCatalog } from "@foundry/usage/pricing";
import {
  catalogPrices,
  readReportedCost,
  reportedCostOf,
  usageFact,
} from "~/lib/usage";

beforeEach(() => {
  vi.stubEnv("FOUNDRY_MODELS_DEV_URL", "http://models-dev.test/catalog.json");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(PAYLOAD))
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("estimates a turn the catalog has no price for at the models.dev rate, once it has loaded", async () => {
  const feed = createModelsDevFeed({
    url: "http://models-dev.test/catalog.json",
  });
  const price = catalogPrices(manager(ROW), feed.current);
  const record = () =>
    usageFact(
      {
        message,
        route: { model: "gpt-5-mini", provider: "codex" },
        source: { agentId: "a" },
        workspaceId: "w",
      },
      price
    ).cost;

  expect(record()).toEqual({
    kind: "unknown",
    reason: "no list price for codex/gpt-5-mini",
  });

  await feed.loaded;
  expect(record()).toEqual({
    amount: 2.25,
    currency: "USD",
    kind: "estimated",
    pricing: {
      rates: { input: 0.25, output: 2 },
      reference: "models.dev codex/gpt-5-mini",
    },
  });
  feed.dispose();
});

it("keeps the catalog's own price over models.dev's", async () => {
  const feed = createModelsDevFeed({
    url: "http://models-dev.test/catalog.json",
  });
  await feed.loaded;
  const basis = catalogPrices(
    manager({ ...ROW, costs: { input: 1, output: 1 } }),
    feed.current
  )("codex", "gpt-5-mini");
  expect(basis).toEqual({
    rates: { input: 1, output: 1 },
    reference: "@foundry/models codex/gpt-5-mini",
  });
  feed.dispose();
});

it("prices nothing when models.dev cannot be read, and throws nothing", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.reject(new Error("offline")))
  );
  const feed = createModelsDevFeed({
    url: "http://models-dev.test/catalog.json",
  });
  await expect(feed.loaded).resolves.toBeUndefined();
  expect(
    catalogPrices(manager(ROW), feed.current)("codex", "gpt-5-mini")
  ).toBeUndefined();
  feed.dispose();
});

it("prices from a directly supplied catalog without creating a feed", () => {
  const fetchSpy = vi.fn();
  vi.stubGlobal("fetch", fetchSpy);
  const catalog = modelsDevCatalog(PAYLOAD);
  if (!catalog) {
    throw new Error("expected parsed catalog");
  }

  const fromCatalog = catalogPrices(manager(ROW), catalog)(
    "codex",
    "gpt-5-mini"
  );
  expect(fromCatalog).toEqual({
    rates: { input: 0.25, output: 2 },
    reference: "models.dev codex/gpt-5-mini",
  });
  expect(fetchSpy).not.toHaveBeenCalled();
});

function hangingFetch() {
  const fetch = vi.fn(
    (_url: string, init?: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new Error("aborted"))
        );
      })
  );
  vi.stubGlobal("fetch", fetch);
  const signal = (call: number) => fetch.mock.calls[call]?.[1]?.signal;
  return { fetch, signal };
}

it("an engine holds the models.dev load while it runs, and disposing it aborts a fetch still waiting", async () => {
  const { fetch, signal } = hangingFetch();
  vi.resetModules();
  const { testEngine } = await import("./helpers/engine");
  const engine = testEngine();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(signal(0)?.aborted).toBe(false);
  await engine.dispose();
  expect(signal(0)?.aborted).toBe(true);
});

async function claudeCodeSetup(
  costs: readonly number[],
  defaultSettings: Partial<Options> = {}
) {
  const { claudeCodeProvider, createClaudeCodeDriver } = await import(
    "@foundry/models/providers/claude-code"
  );
  let call = 0;
  const models = new Models({
    providers: [
      claudeCodeProvider({
        config: { available: true },
        env: {},
        models: [
          {
            capabilities: { functionCalling: true },
            id: "sonnet",
            kind: "text",
            modelId: "sonnet",
            vendor: "anthropic",
          },
        ],
      }),
    ],
  });
  const executionOf = (provider: string) =>
    provider === "claude-code"
      ? {
          env: {},
          harness: "claude-code" as const,
          localDriver: async (input: {
            readonly agentId: string;
            readonly cwd: string;
            readonly modelId: string;
          }) =>
            createClaudeCodeDriver({
              agentId: input.agentId,
              createQuery: () => {
                const costUsd = costs[call] ?? 0;
                call += 1;
                const messages: SDKMessage[] = [
                  {
                    event: {
                      delta: { text: "ok", type: "text_delta" },
                      index: 0,
                      type: "content_block_delta",
                    },
                    parent_tool_use_id: null,
                    session_id: "native-1",
                    type: "stream_event",
                  } as unknown as SDKMessage,
                  {
                    duration_api_ms: 1,
                    duration_ms: 1,
                    is_error: false,
                    modelUsage: {},
                    num_turns: 1,
                    permission_denials: [],
                    result: "ok",
                    session_id: "native-1",
                    stop_reason: "end_turn",
                    subtype: "success",
                    total_cost_usd: costUsd,
                    type: "result",
                    usage: {
                      cache_creation_input_tokens: 0,
                      cache_read_input_tokens: 0,
                      input_tokens: 10,
                      output_tokens: 2,
                    },
                    uuid: "00000000-0000-4000-8000-000000000001",
                  } as unknown as SDKMessage,
                ];
                let index = 0;
                const iterator = {
                  [Symbol.asyncIterator]() {
                    return this;
                  },
                  close: () => undefined,
                  interrupt: async () => undefined,
                  async next() {
                    if (index >= messages.length) {
                      return { done: true, value: undefined };
                    }
                    const value = messages[index];
                    index += 1;
                    return { done: false, value };
                  },
                  stopTask: async () => undefined,
                };
                return iterator as unknown as Query;
              },
              cwd: input.cwd,
              modelId: input.modelId,
              settings: defaultSettings,
              spawnClaudeCodeProcess: () => {
                throw new Error("unused");
              },
            }),
        }
      : undefined;
  return { executionOf, models };
}

async function twoTurns(
  setup: () => Promise<{
    readonly executionOf: (provider: string) => unknown;
    readonly models: Models;
  }>
) {
  vi.stubEnv("FOUNDRY_MODELS_DEV_URL", "");
  vi.resetModules();
  const { executionOf, models } = await setup();
  const { agent } = await import("~/authoring/resources");
  const { step } = await import("~/authoring/builder");
  const { startEngine } = await import("./helpers/engine");
  const { totalOf } = await import("~/workspace/usage");
  const { costCell } = await import("~/tui/state/usage-format");
  const reviewer = agent({ name: "reviewer", prompt: "Review." });
  const review = step("review").do(async () => {
    const session = await reviewer.session();
    await session.generate("first");
    await session.generate("second");
    return "done";
  });
  const engine = await startEngine({
    collect: [reviewer, review],
    models,
    print: () => undefined,
    providers: {
      dialectOf: () => undefined,
      dialects: () => [],
      dispose: async () => undefined,
      executionOf,
      identityOf: () => undefined,
      instance: () => undefined,
      list: () => [],
      require: () => undefined,
      undefinedProvider: () => undefined,
      watch: () => () => undefined,
    } as never,
  });
  try {
    await (await engine.launch("review", {})).result;
    const facts = (await engine.usage.read()).facts.toSorted(
      (a, b) => a.completedAt - b.completedAt
    );
    return {
      cell: costCell(totalOf(facts)),
      costs: facts.map((fact) => fact.cost),
    };
  } finally {
    await engine.dispose();
  }
}

it("records Claude Code's own estimate for a turn that resumed no session, and none for a turn that resumed one", async () => {
  const { cell, costs } = await twoTurns(() => claudeCodeSetup([0.12, 0.3]));
  expect(costs).toEqual([
    {
      amount: 0.12,
      currency: "USD",
      estimate: true,
      kind: "reported",
      reference: "claude-code total_cost_usd",
    },
    { kind: "unknown", reason: "no list price for claude-code/sonnet" },
  ]);
  expect(cell).toBe("~$0.1200+?");
});

it("records no Claude Code cost when the settings resume a session", async () => {
  const { costs } = await twoTurns(() =>
    claudeCodeSetup([0.12, 0.3], { resume: "earlier" })
  );
  expect(costs).toEqual([
    { kind: "unknown", reason: "no list price for claude-code/sonnet" },
    { kind: "unknown", reason: "no list price for claude-code/sonnet" },
  ]);
});

it("reads provider-reported cost from TurnEnding only for a single valid call", async () => {
  const report: NonNullable<Provider["reportedCallCost"]> = (metadata) => {
    if (!metadata) {
      throw new Error("The provider omitted its charge");
    }
    const amount = metadata.example?.charge;
    const reference =
      typeof metadata.example?.reference === "string"
        ? metadata.example.reference
        : "example charge";
    return typeof amount === "number" ? { amount, reference } : undefined;
  };
  const emptyUsage: TurnCall["usage"] = {
    inputTokenDetails: {
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      noCacheTokens: 1,
    },
    inputTokens: 1,
    outputTokenDetails: { reasoningTokens: 0, textTokens: 1 },
    outputTokens: 1,
    totalTokens: 2,
  };
  const v4Usage = {
    inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 1, total: 1 },
    outputTokens: { reasoning: 0, text: 1, total: 1 },
  };
  const ping = tool({
    execute: () => "pong",
    inputSchema: z.object({}),
  });

  // Multi-step turn (2 calls) -> rejected by single-call rule
  let multiStep = 0;
  const multiModel = new MockLanguageModelV4({
    doStream: () => {
      multiStep += 1;
      return Promise.resolve({
        stream: simulateReadableStream<LanguageModelV4StreamPart>({
          chunks:
            multiStep === 1
              ? [
                  {
                    input: "{}",
                    toolCallId: "c1",
                    toolName: "ping",
                    type: "tool-call",
                  },
                  {
                    finishReason: { raw: undefined, unified: "tool-calls" },
                    providerMetadata: { example: { charge: 0.12 } },
                    type: "finish",
                    usage: v4Usage,
                  },
                ]
              : [
                  { id: "t", type: "text-start" },
                  { delta: "done", id: "t", type: "text-delta" },
                  { id: "t", type: "text-end" },
                  {
                    finishReason: { raw: undefined, unified: "stop" },
                    providerMetadata: { example: { charge: 0.08 } },
                    type: "finish",
                    usage: v4Usage,
                  },
                ],
        }),
      });
    },
  });

  // Single-step turn (1 call) -> returns reported cost
  const singleModel = new MockLanguageModelV4({
    doStream: () =>
      Promise.resolve({
        stream: simulateReadableStream<LanguageModelV4StreamPart>({
          chunks: [
            { id: "t", type: "text-start" },
            { delta: "ok", id: "t", type: "text-delta" },
            { id: "t", type: "text-end" },
            {
              finishReason: { raw: undefined, unified: "stop" },
              providerMetadata: { example: { charge: 0.12 } },
              type: "finish",
              usage: v4Usage,
            },
          ],
        }),
      }),
  });

  const provider: Provider = {
    available: true,
    id: "example",
    languageModel: () => singleModel,
    models: [ROW],
    reportedCallCost: report,
  };
  const models = new Models({ providers: [provider] });
  using route = models.resolve("text");
  const reader = route.reportedCallCost;
  if (!reader) {
    throw new Error("Expected the selected provider's cost reader");
  }

  const authorization = createMemoryAuthorization();
  await authorization.grant({
    holder: { kind: "any" },
    issuer: HOST_APPROVER,
    requestedBy: HOST_APPROVER,
    scope: { action: "tool.call", target: { kind: "any" } },
  });

  const multiEnding = await new SessionHarness({
    authorization,
    instructions: "x",
    model: multiModel,
    stopWhen: stepCountIs(4),
    tools: { ping },
  }).stream("run").ending;
  expect(multiEnding.calls).toHaveLength(2);
  expect(reportedCostOf(reader, multiEnding)).toBeUndefined();

  const singleEnding = await new SessionHarness({
    instructions: "x",
    model: route.open(),
  }).stream("run").ending;
  expect(singleEnding.calls).toHaveLength(1);
  expect(reportedCostOf(reader, singleEnding)).toEqual({
    amount: 0.12,
    reference: "example charge",
  });

  // Zero calls, missing/throwing metadata, and invalid figures are ignored
  expect(reportedCostOf(reader, { calls: [] })).toBeUndefined();
  expect(
    reportedCostOf(reader, { calls: [{ usage: emptyUsage }] })
  ).toBeUndefined();
  expect(
    readReportedCost(reader, { example: { charge: Number.NaN } })
  ).toBeUndefined();
  expect(
    readReportedCost(reader, { example: { charge: -0.5 } })
  ).toBeUndefined();
  expect(
    readReportedCost(reader, { example: { charge: Number.POSITIVE_INFINITY } })
  ).toBeUndefined();
  expect(
    readReportedCost(reader, {
      example: { charge: 0.12, reference: "   " },
    })
  ).toBeUndefined();
});
