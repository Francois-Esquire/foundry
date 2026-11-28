import type { LanguageModelV4, LanguageModelV4Usage } from "@ai-sdk/provider";
import { generateText } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  enrichFromModelsDev,
  indexModelsDev,
  type ModelsDevCatalog,
} from "../catalog/models-dev";
import {
  fetchModelsDevCatalog,
  loadedModelsDev,
} from "../catalog/models-dev-source";
import { deferredLanguageModel } from "../deferred-language-model";
import { createCodexDriver } from "../drivers/codex";
import { createPiDriver } from "../drivers/pi";
import { Models } from "../models";
import {
  beginTurnObservation,
  configureModelObservability,
} from "../observability";
import type { Provider } from "../provider";
import { gatewayModels, gatewayProvider } from "../providers/gateway";
import {
  CliLineChannel,
  type CliLineChannelCloseReason,
  type CliProcess,
} from "../providers/harness/cli-process";
import { vercelModels, vercelProvider } from "../providers/vercel";
import { collect, FakeAppServer, runOptions } from "./helpers/fake-app-server";
import { FakePi } from "./helpers/fake-pi";

const USAGE: LanguageModelV4Usage = {
  inputTokens: {
    cacheRead: undefined,
    cacheWrite: undefined,
    noCache: 1_000_000,
    total: 1_000_000,
  },
  outputTokens: { reasoning: undefined, text: 1_000_000, total: 1_000_000 },
};

function mockModel(modelId: string): LanguageModelV4 {
  return new MockLanguageModelV4({
    doGenerate: () =>
      Promise.resolve({
        content: [{ text: "ok", type: "text" }],
        finishReason: { raw: undefined, unified: "stop" },
        usage: USAGE,
        warnings: [],
      }),
    modelId,
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  configureModelObservability({ enabled: true });
});

describe("deferredLanguageModel retry semantics", () => {
  it("resets cached rejection so a subsequent call retries and succeeds", async () => {
    let attempts = 0;
    const underlying = mockModel("deferred/m");
    const deferred = deferredLanguageModel("test", "deferred/m", async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("transient init failure");
      }
      return underlying;
    });

    await expect(deferred.doGenerate({ prompt: [] })).rejects.toThrow(
      "transient init failure"
    );
    const second = await deferred.doGenerate({ prompt: [] });
    expect(second.content).toEqual([{ text: "ok", type: "text" }]);
    await deferred.doGenerate({ prompt: [] });
    expect(attempts).toBe(2);
  });

  it("handles synchronous throws from open() and still recovers on retry", async () => {
    let attempts = 0;
    const deferred = deferredLanguageModel("test", "deferred/sync", () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("sync boom");
      }
      return Promise.resolve(mockModel("deferred/sync"));
    });

    await expect(deferred.doGenerate({ prompt: [] })).rejects.toThrow(
      "sync boom"
    );
    await expect(deferred.doGenerate({ prompt: [] })).resolves.toMatchObject({
      content: [{ text: "ok", type: "text" }],
    });
    expect(attempts).toBe(2);
  });
});

describe("per-instance Models observability isolation", () => {
  it("keeps per-instance cost tables isolated without mutating module globals", async () => {
    const events: {
      ai?: { estimatedCost?: number; model?: string };
      tenant?: string;
    }[] = [];
    configureModelObservability({
      enabled: true,
      logger: {
        drain: (ctx) => {
          events.push(
            ctx.event as {
              ai?: { estimatedCost?: number; model?: string };
              tenant?: string;
            }
          );
        },
      },
    });

    const providerFor = (input: number, output: number): Provider => ({
      available: true,
      id: "custom",
      languageModel: (modelId) => mockModel(modelId),
      models: [
        {
          costs: { input, output },
          id: "shared-model",
          kind: "text",
          modelId: "shared-model",
        },
      ],
    });

    const tenantA = new Models({ providers: [providerFor(1, 2)] });
    const tenantB = new Models({ providers: [providerFor(10, 20)] });

    const obsA = tenantA.beginTurnObservation({ tenant: "a" });
    const obsB = tenantB.beginTurnObservation({ tenant: "b" });
    const obsGlobal = beginTurnObservation({ tenant: "global" });

    if (!(obsA && obsB && obsGlobal)) {
      throw new Error("expected observations");
    }

    await generateText({
      experimental_telemetry: obsA.telemetry,
      model: obsA.wrap(mockModel("shared-model")),
      prompt: "a",
    });
    obsA.emit();

    await generateText({
      experimental_telemetry: obsB.telemetry,
      model: obsB.wrap(mockModel("shared-model")),
      prompt: "b",
    });
    obsB.emit();

    await generateText({
      experimental_telemetry: obsGlobal.telemetry,
      model: obsGlobal.wrap(mockModel("shared-model")),
      prompt: "global",
    });
    obsGlobal.emit();

    expect(events[0]?.ai?.estimatedCost).toBe(3);
    expect(events[1]?.ai?.estimatedCost).toBe(30);
    expect(events[2]?.ai?.estimatedCost).toBeUndefined();
  });

  it("keeps default Models instances isolated from module-global enabled state", () => {
    configureModelObservability({ enabled: false });
    const defaultModels = new Models();
    const enabledModels = new Models({ observability: { enabled: true } });
    const disabledModels = new Models({ observability: { enabled: false } });

    expect(beginTurnObservation()).toBeNull();
    expect(beginTurnObservation({}, { enabled: true })).not.toBeNull();
    expect(defaultModels.beginTurnObservation()).not.toBeNull();
    expect(enabledModels.beginTurnObservation()).not.toBeNull();
    expect(
      enabledModels.observeAgentTurn({
        model: { id: "m", provider: "p" },
        sessionId: "s",
      })
    ).not.toBeNull();
    expect(disabledModels.beginTurnObservation()).toBeNull();
    expect(
      disabledModels.beginTurnObservation({}, { enabled: true })
    ).not.toBeNull();
  });
});

describe("stateless fetchModelsDevCatalog & pre-indexed enrichFromModelsDev", () => {
  it("fetches with injected fetch without mutating singleton state or scheduling retry timers", async () => {
    vi.useFakeTimers();
    const seenUrls: string[] = [];
    const failingFetch = vi.fn(async (input: RequestInfo | URL) => {
      seenUrls.push(String(input));
      throw new Error("network down");
    });

    const failed = await fetchModelsDevCatalog({
      fetch: failingFetch,
      timeoutMs: 1000,
      url: "https://mirror.example/catalog.json",
    });
    expect(failed).toBeUndefined();
    expect(seenUrls).toEqual(["https://mirror.example/catalog.json"]);
    expect(vi.getTimerCount()).toBe(0);
    expect(loadedModelsDev()).toBeUndefined();

    const okFetch = vi.fn(async () =>
      Response.json({
        models: { "openai/gpt-5-mini": { name: "GPT-5 mini" } },
        providers: {
          openai: {
            models: { "gpt-5-mini": { cost: { input: 0.25, output: 2 } } },
          },
        },
      })
    );
    const catalog = await fetchModelsDevCatalog({
      fetch: okFetch,
      timeoutMs: 1000,
    });
    expect(catalog?.["openai/gpt-5-mini"]?.cost).toEqual({
      input: 0.25,
      output: 2,
    });
    expect(loadedModelsDev()).toBeUndefined();
  });

  it("enriches from a pre-built ModelsDevIndex without re-indexing", () => {
    const catalog: ModelsDevCatalog = {
      "openai/gpt-5-mini": {
        cost: { input: 0.25, output: 2 },
        name: "GPT-5 mini",
        reasoning: true,
      },
    };
    const index = indexModelsDev(catalog);
    const [enriched] = enrichFromModelsDev(
      [{ id: "gpt-5-mini", kind: "text", modelId: "openai/gpt-5-mini" }],
      index
    );
    expect(enriched).toEqual({
      capabilities: { reasoning: true },
      costs: { input: 0.25, output: 2 },
      id: "gpt-5-mini",
      kind: "text",
      label: "GPT-5 mini",
      modelId: "openai/gpt-5-mini",
    });
  });
});

describe("cloud-ready HTTP providers", () => {
  const models = [{ id: "m", kind: "text" as const, modelId: "m" }];

  it("treats header-only, dynamic-header, and explicit VPC gateway configs as available", () => {
    expect(
      gatewayProvider({
        config: {
          baseURL: "https://vpc.internal/v1",
          headers: { "x-tok": "1" },
        },
        models,
      }).available
    ).toBe(true);
    expect(
      gatewayProvider({
        config: {
          baseURL: "https://vpc.internal/v1",
          headers: async () => ({ Authorization: "Bearer dynamic" }),
        },
        models,
      }).available
    ).toBe(true);
    expect(
      gatewayProvider({
        config: { available: true, baseURL: "https://vpc.internal/v1" },
        models,
      }).available
    ).toBe(true);
    expect(
      gatewayProvider({
        config: { available: true, baseURL: "   " },
        models,
      }).available
    ).toBe(false);
    expect(
      gatewayProvider({
        config: { apiKey: "k", available: false, baseURL: "https://gw/v1" },
        models,
      }).available
    ).toBe(false);
    expect(
      gatewayProvider({
        config: { baseURL: "https://gw/v1", headers: { "x-empty": "   " } },
        models,
      }).available
    ).toBe(false);
  });

  it("supports injectable fetch, async headers, and timeoutMs in gatewayModels and vercelModels", async () => {
    let gwSignal: AbortSignal | undefined;
    let gwHeaders: HeadersInit | undefined;
    const gwFetch = vi.fn(
      async (_url: RequestInfo | URL, init?: RequestInit) => {
        gwSignal = init?.signal ?? undefined;
        gwHeaders = init?.headers;
        return Response.json({ data: [{ id: "m1" }] });
      }
    );

    const gwRows = await gatewayModels(
      {
        baseURL: "https://gw.test/v1",
        fetch: gwFetch,
        headers: async () => ({ "x-dynamic": "token-1" }),
      },
      { timeoutMs: 2500 }
    );
    expect(gwRows).toEqual([{ id: "m1", kind: "text", modelId: "m1" }]);
    expect(gwHeaders).toEqual({ "x-dynamic": "token-1" });
    expect(gwSignal).toBeInstanceOf(AbortSignal);

    let vcSignal: AbortSignal | undefined;
    let vcHeaders: HeadersInit | undefined;
    const vcFetch = vi.fn(
      async (_url: RequestInfo | URL, init?: RequestInit) => {
        vcSignal = init?.signal ?? undefined;
        vcHeaders = init?.headers;
        return Response.json({
          data: [{ id: "openai/gpt-5", type: "language" }],
        });
      }
    );

    const vcRows = await vercelModels({
      baseURL: "https://vc.test/v1",
      fetch: vcFetch,
      headers: async () => ({ "x-oidc": "oidc-1" }),
      timeoutMs: 2500,
    });
    expect(vcRows).toEqual([
      { id: "openai/gpt-5", kind: "text", modelId: "openai/gpt-5" },
    ]);
    expect(vcHeaders).toEqual({ "x-oidc": "oidc-1" });
    expect(vcSignal).toBeInstanceOf(AbortSignal);
  });

  it("injects dynamic async headers on vercelProvider requests via wrapped fetch", async () => {
    const seenAuth: string[] = [];
    let tokenIndex = 0;
    const customFetch = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        seenAuth.push(headers.get("x-tenant-auth") ?? "");
        return new Response(
          JSON.stringify({
            content: [{ text: "hi", type: "text" }],
            finishReason: { raw: "stop", unified: "stop" },
            usage: {
              inputTokens: { noCache: 1, total: 1 },
              outputTokens: { text: 1, total: 1 },
            },
          }),
          { headers: { "content-type": "application/json" }, status: 200 }
        );
      }
    );

    const provider = vercelProvider({
      config: {
        apiKey: "placeholder",
        baseURL: "https://vc.test/v1",
        fetch: customFetch,
        headers: async () => {
          tokenIndex += 1;
          return { "x-tenant-auth": `tok-${tokenIndex}` };
        },
      },
      models: [
        { id: "openai/gpt-5-mini", kind: "text", modelId: "openai/gpt-5-mini" },
      ],
    });
    expect(provider.available).toBe(true);
    expect(
      vercelProvider({
        config: {
          headers: async () => ({ "x-tenant-auth": "tok" }),
        },
      }).available
    ).toBe(true);
    expect(vercelProvider({ config: { available: true } }).available).toBe(
      true
    );

    const model = provider.languageModel("openai/gpt-5-mini");
    await model.doGenerate({
      prompt: [{ content: [{ text: "hello", type: "text" }], role: "user" }],
    });
    await model.doGenerate({
      prompt: [{ content: [{ text: "again", type: "text" }], role: "user" }],
    });
    expect(seenAuth).toEqual(["tok-1", "tok-2"]);
  });

  it("executes vercelProvider doGenerate with dynamic header-only auth and no apiKey or env vars", async () => {
    vi.stubEnv("AI_GATEWAY_API_KEY", "");
    vi.stubEnv("VERCEL_OIDC_TOKEN", "");
    const seenHeaders: Headers[] = [];
    const customFetch = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        seenHeaders.push(new Headers(init?.headers));
        return new Response(
          JSON.stringify({
            content: [{ text: "tenant-ok", type: "text" }],
            finishReason: { raw: "stop", unified: "stop" },
            usage: {
              inputTokens: { noCache: 1, total: 1 },
              outputTokens: { text: 1, total: 1 },
            },
          }),
          { headers: { "content-type": "application/json" }, status: 200 }
        );
      }
    );

    const dynamicProvider = vercelProvider({
      config: {
        baseURL: "https://vc.test/v1",
        fetch: customFetch,
        headers: async () => ({ Authorization: "Bearer tenant-secret" }),
      },
      models: [
        { id: "openai/gpt-5-mini", kind: "text", modelId: "openai/gpt-5-mini" },
      ],
    });
    expect(dynamicProvider.available).toBe(true);
    const dynamicResult = await dynamicProvider
      .languageModel("openai/gpt-5-mini")
      .doGenerate({
        prompt: [{ content: [{ text: "hello", type: "text" }], role: "user" }],
      });
    expect(dynamicResult.content).toEqual([
      { text: "tenant-ok", type: "text" },
    ]);
    expect(seenHeaders[0]?.get("authorization")).toBe("Bearer tenant-secret");

    const vpcProvider = vercelProvider({
      config: {
        available: true,
        baseURL: "https://vpc.internal/v1",
        fetch: customFetch,
      },
      models: [
        { id: "openai/gpt-5-mini", kind: "text", modelId: "openai/gpt-5-mini" },
      ],
    });
    expect(vpcProvider.available).toBe(true);
    await vpcProvider.languageModel("openai/gpt-5-mini").doGenerate({
      prompt: [{ content: [{ text: "vpc", type: "text" }], role: "user" }],
    });
    expect(seenHeaders[1]?.get("authorization")).toBeNull();
    expect(seenHeaders[1]?.get("ai-gateway-auth-method")).toBeNull();
  });

  it("merges Authorization headers case-insensitively without concatenation in gateway and vercel", async () => {
    const gatewayDiscoverySeen: Headers[] = [];
    await gatewayModels({
      apiKey: "old",
      baseURL: "https://gw.test/v1",
      fetch: async (_url, init) => {
        gatewayDiscoverySeen.push(new Headers(init?.headers));
        return Response.json({ data: [{ id: "m1" }] });
      },
      headers: async () => ({ authorization: "Bearer fresh" }),
    });
    expect(gatewayDiscoverySeen[0]?.get("authorization")).toBe("Bearer fresh");

    const vercelDiscoverySeen: Headers[] = [];
    await vercelModels({
      apiKey: "old",
      baseURL: "https://vc.test/v1",
      fetch: async (_url, init) => {
        vercelDiscoverySeen.push(new Headers(init?.headers));
        return Response.json({ data: [{ id: "m1", type: "language" }] });
      },
      headers: { authorization: "Bearer fresh" },
    });
    expect(vercelDiscoverySeen[0]?.get("authorization")).toBe("Bearer fresh");

    const gatewayGenerateSeen: Headers[] = [];
    const gwProvider = gatewayProvider({
      config: {
        apiKey: "old",
        baseURL: "https://gw.test/v1",
        fetch: async (_url, init) => {
          gatewayGenerateSeen.push(new Headers(init?.headers));
          return Response.json({
            choices: [
              {
                finish_reason: "stop",
                index: 0,
                message: { content: "ok", role: "assistant" },
              },
            ],
            id: "c1",
            model: "m",
            object: "chat.completion",
            usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 },
          });
        },
        headers: async () => ({ authorization: "Bearer fresh" }),
      },
      models,
    });
    await gwProvider.languageModel("m").doGenerate({
      prompt: [{ content: [{ text: "hi", type: "text" }], role: "user" }],
    });
    expect(gatewayGenerateSeen[0]?.get("authorization")).toBe("Bearer fresh");

    const vercelGenerateSeen: Headers[] = [];
    const vcProvider = vercelProvider({
      config: {
        apiKey: "old",
        baseURL: "https://vc.test/v1",
        fetch: async (_url, init) => {
          vercelGenerateSeen.push(new Headers(init?.headers));
          return Response.json({
            content: [{ text: "ok", type: "text" }],
            finishReason: { raw: "stop", unified: "stop" },
            usage: {
              inputTokens: { noCache: 1, total: 1 },
              outputTokens: { text: 1, total: 1 },
            },
          });
        },
        headers: { authorization: "Bearer fresh" },
      },
      models,
    });
    await vcProvider.languageModel("m").doGenerate({
      prompt: [{ content: [{ text: "hi", type: "text" }], role: "user" }],
    });
    expect(vercelGenerateSeen[0]?.get("authorization")).toBe("Bearer fresh");
  });

  it("aborts hung async headers() within timeoutMs for gateway and vercel", async () => {
    const neverHeaders = () =>
      new Promise<Record<string, string>>(() => undefined);
    const unusedFetch = vi.fn(async () => Response.json({ data: [] }));

    await expect(
      gatewayModels(
        {
          baseURL: "https://gw.test/v1",
          fetch: unusedFetch,
          headers: neverHeaders,
        },
        { timeoutMs: 40 }
      )
    ).rejects.toThrow();

    await expect(
      vercelModels(
        {
          baseURL: "https://vc.test/v1",
          fetch: unusedFetch,
          headers: neverHeaders,
        },
        { timeoutMs: 40 }
      )
    ).rejects.toThrow();

    const gwProvider = gatewayProvider({
      config: {
        baseURL: "https://gw.test/v1",
        fetch: unusedFetch,
        headers: neverHeaders,
        timeoutMs: 40,
      },
      models,
    });
    await expect(
      gwProvider.languageModel("m").doGenerate({
        prompt: [{ content: [{ text: "hi", type: "text" }], role: "user" }],
      })
    ).rejects.toThrow();

    const vcProvider = vercelProvider({
      config: {
        baseURL: "https://vc.test/v1",
        fetch: unusedFetch,
        headers: neverHeaders,
        timeoutMs: 40,
      },
      models,
    });
    await expect(
      vcProvider.languageModel("m").doGenerate({
        prompt: [{ content: [{ text: "hi", type: "text" }], role: "user" }],
      })
    ).rejects.toThrow();

    expect(unusedFetch).not.toHaveBeenCalled();
  });
});

describe("portable Web-stream CLI drivers", () => {
  it("decodes multi-byte UTF-8 frames split across Web stream chunks for Codex and Pi", async () => {
    const encoder = new TextEncoder();

    const codexChild = new FakeAppServer();
    const codexDriver = createCodexDriver({
      agentId: "agent-1",
      binPath: "/opt/codex",
      cwd: "/workspace",
      modelId: "gpt-5",
      spawn: async () => codexChild,
    });
    const codexStream = await codexDriver.run(
      runOptions({
        profile: {
          allowedTools: ["Read"],
          disallowedTools: [],
          maxSteps: 4,
          mode: "scheduled",
          unresolved: "deny",
        },
      })
    );
    const codexCollected = collect(codexStream);
    const codexFrame = encoder.encode(
      `${JSON.stringify({
        method: "item/agentMessage/delta",
        params: { delta: "héllo 🚀", itemId: "m1" },
      })}\n`
    );
    const splitAt = codexFrame.indexOf(0xf0) + 2;
    codexChild.sendBytes(codexFrame.slice(0, splitAt));
    codexChild.sendBytes(codexFrame.slice(splitAt));
    codexChild.send({
      method: "turn/completed",
      params: { turn: { id: "turn-1", status: "completed" } },
    });
    expect(await codexCollected).toContainEqual({
      id: "m1",
      text: "héllo 🚀",
      type: "text-delta",
    });

    const piChild = new FakePi();
    const piDriver = createPiDriver({
      agentId: "agent-1",
      binPath: "/opt/pi",
      cwd: "/workspace",
      modelId: "anthropic/test",
      spawn: async () => piChild,
      writeExtension: async () => "/tmp/ext.mjs",
    });
    const piStream = await piDriver.run(runOptions());
    const piCollected = collect(piStream);
    const piFrame = encoder.encode(
      `${JSON.stringify({
        assistantMessageEvent: {
          contentIndex: 0,
          delta: "pi 🌍",
          type: "text_delta",
        },
        type: "message_update",
      })}\n`
    );
    const piSplit = piFrame.indexOf(0xf0) + 2;
    piChild.sendBytes(piFrame.slice(0, piSplit));
    piChild.sendBytes(piFrame.slice(piSplit));
    piChild.send({
      message: { role: "assistant", stopReason: "stop" },
      type: "message_end",
    });
    piChild.send({ type: "agent_settled" });
    expect(await piCollected).toContainEqual({
      id: "0:0",
      text: "pi 🌍",
      type: "text-delta",
    });
  });

  it("drains queued stdout lines when the process exits before stdout EOF", async () => {
    const encoder = new TextEncoder();
    const lines: string[] = [];
    const closedReasons: (CliLineChannelCloseReason | undefined)[] = [];
    const exitDeferred = Promise.withResolvers<{
      readonly exitCode: number | null;
    }>();
    let stdoutController!: ReadableStreamDefaultController<Uint8Array>;
    let stderrCanceled = false;
    const child: CliProcess = {
      exited: exitDeferred.promise,
      kill: vi.fn(),
      stderr: new ReadableStream<Uint8Array>({
        cancel: () => {
          stderrCanceled = true;
        },
        start: () => undefined,
      }),
      stdin: new WritableStream<Uint8Array>(),
      stdout: new ReadableStream<Uint8Array>({
        start: (controller) => {
          stdoutController = controller;
        },
      }),
    };

    const channel = new CliLineChannel(child, {
      exitDrainTimeoutMs: 500,
      label: "Test CLI",
      maxLineBytes: 1024,
      onClose: (_error, reason) => {
        closedReasons.push(reason);
      },
      onLine: (line) => {
        lines.push(line);
      },
      signal: new AbortController().signal,
    });

    stdoutController.enqueue(encoder.encode('{"n":1}\n{"n":2}\n{"n":3}\n'));
    exitDeferred.resolve({ exitCode: 0 });
    stdoutController.close();

    await channel.settled;
    expect(lines).toEqual(['{"n":1}', '{"n":2}', '{"n":3}']);
    expect(closedReasons).toEqual(["exited"]);
    expect(stderrCanceled).toBe(true);
    expect(child.stdout.locked).toBe(false);
    expect(child.stdin.locked).toBe(false);
    expect(child.stderr?.locked).toBe(false);
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("force-closes after exitDrainTimeoutMs if stdout stays open after exit and releases all stream locks", async () => {
    let stderrCanceled = false;
    const child: CliProcess = {
      exited: Promise.resolve({ exitCode: 0 }),
      kill: vi.fn(),
      stderr: new ReadableStream<Uint8Array>({
        cancel: () => {
          stderrCanceled = true;
        },
        start: () => undefined,
      }),
      stdin: new WritableStream<Uint8Array>(),
      stdout: new ReadableStream<Uint8Array>({
        start: () => undefined,
      }),
    };
    const closed = Promise.withResolvers<
      CliLineChannelCloseReason | undefined
    >();
    const channel = new CliLineChannel(child, {
      exitDrainTimeoutMs: 30,
      label: "Hung stdout CLI",
      maxLineBytes: 1024,
      onClose: (_error, reason) => {
        closed.resolve(reason);
      },
      onLine: () => undefined,
      signal: new AbortController().signal,
    });

    expect(await closed.promise).toBe("exited");
    await channel.settled;
    expect(stderrCanceled).toBe(true);
    expect(child.stdout.locked).toBe(false);
    expect(child.stdin.locked).toBe(false);
    expect(child.stderr?.locked).toBe(false);
  });

  it("delivers queued Codex and Pi frames when process exits before stdout EOF", async () => {
    const codexChild = new FakeAppServer();
    const codexDriver = createCodexDriver({
      agentId: "agent-1",
      binPath: "/opt/codex",
      cwd: "/workspace",
      modelId: "gpt-5",
      spawn: async () => codexChild,
    });
    const codexStream = await codexDriver.run(
      runOptions({
        profile: {
          allowedTools: ["Read"],
          disallowedTools: [],
          maxSteps: 4,
          mode: "scheduled",
          unresolved: "deny",
        },
      })
    );
    const codexCollected = collect(codexStream);
    codexChild.send({
      method: "item/agentMessage/delta",
      params: { delta: "final ", itemId: "m1" },
    });
    codexChild.send({
      method: "item/agentMessage/delta",
      params: { delta: "answer", itemId: "m1" },
    });
    codexChild.send({
      method: "turn/completed",
      params: { turn: { id: "turn-1", status: "completed" } },
    });
    codexChild.emitExit(0, null);
    codexChild.closeStdout();
    expect(await codexCollected).toEqual([
      { id: "m1", text: "final ", type: "text-delta" },
      { id: "m1", text: "answer", type: "text-delta" },
    ]);

    const piChild = new FakePi();
    const piDriver = createPiDriver({
      agentId: "agent-1",
      binPath: "/opt/pi",
      cwd: "/workspace",
      modelId: "anthropic/test",
      spawn: async () => piChild,
      writeExtension: async () => "/tmp/ext.mjs",
    });
    const piStream = await piDriver.run(runOptions());
    const piCollected = collect(piStream);
    piChild.send({
      assistantMessageEvent: {
        contentIndex: 0,
        delta: "final pi",
        type: "text_delta",
      },
      type: "message_update",
    });
    piChild.send({
      message: { role: "assistant", stopReason: "stop" },
      type: "message_end",
    });
    piChild.send({ type: "agent_settled" });
    piChild.emitExit(0, null);
    piChild.closeStdout();
    const piParts = await piCollected;
    expect(piParts).toContainEqual({
      id: "0:0",
      text: "final pi",
      type: "text-delta",
    });
    expect(piParts).toContainEqual(expect.objectContaining({ type: "finish" }));
    expect(piParts).not.toContainEqual(
      expect.objectContaining({ type: "error" })
    );
  });

  it("enforces maxLineBytes per line rather than per chunk for coalesced and split chunks", async () => {
    const encoder = new TextEncoder();
    const runChunks = async (
      chunks: readonly string[],
      maxLineBytes: number
    ) => {
      const lines: string[] = [];
      let closeReason: CliLineChannelCloseReason | undefined;
      const child: CliProcess = {
        exited: Promise.resolve({ exitCode: 0 }),
        kill: vi.fn(),
        stdin: new WritableStream<Uint8Array>(),
        stdout: new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of chunks) {
              controller.enqueue(encoder.encode(chunk));
            }
            controller.close();
          },
        }),
      };
      const channel = new CliLineChannel(child, {
        label: "Boundary CLI",
        maxLineBytes,
        onClose: (_error, reason) => {
          closeReason = reason;
        },
        onLine: (line) => {
          lines.push(line);
        },
        signal: new AbortController().signal,
      });
      await channel.settled;
      return { closeReason, lines };
    };

    const coalesced = await runChunks(["aa\nbb\ncc\n"], 2);
    const split = await runChunks(["a", "a\nb", "b\nc", "c\n"], 2);
    expect(coalesced).toEqual({
      closeReason: "exited",
      lines: ["aa", "bb", "cc"],
    });
    expect(split).toEqual(coalesced);

    const oversizedLine = await runChunks(["aa\nbbb\n"], 2);
    expect(oversizedLine).toEqual({
      closeReason: "oversized",
      lines: ["aa"],
    });

    const oversizedTail = await runChunks(["aa\nbbb"], 2);
    expect(oversizedTail).toEqual({
      closeReason: "oversized",
      lines: ["aa"],
    });
  });
});
