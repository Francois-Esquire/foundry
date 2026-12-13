import {
  type VercelProviderConfig,
  vercelModels,
  vercelProvider,
} from "@foundry/models/providers/vercel";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { openLanguageModel } from "./helpers/fake-provider";
import { type FakeApi, fakeApi, reply, vercelGateway } from "./helpers/http";

const MODELS = [{ id: "m", kind: "text" as const, modelId: "m" }];

let api: FakeApi;
beforeAll(async () => {
  api = await fakeApi(vercelGateway);
});
afterAll(() => api.close());
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  api.answer = vercelGateway;
});

describe("vercel discovery", () => {
  it("normalizes the listing into catalog rows of the kinds it serves", async () => {
    const rows = await vercelModels(
      { apiKey: "scoped-key", baseURL: `${api.url}/gateway/v1/` },
      { signal: new AbortController().signal }
    );
    expect(api.received.at(-1), "request").toMatchObject({
      headers: { authorization: "Bearer scoped-key" },
      path: "/gateway/v1/models",
    });
    expect(rows, "rows").toEqual([
      {
        capabilities: { functionCalling: true, reasoning: true },
        costs: {
          cachedInput: 0.24,
          input: 1.2,
          inputTiers: [
            { costPer1M: 1.2, maxTokens: 32_001, minTokens: 0 },
            { costPer1M: 2.4, maxTokens: 128_001, minTokens: 32_001 },
            { costPer1M: 3, minTokens: 128_001 },
          ],
          output: 6,
        },
        description: "Thinking-mode Qwen with tool support.",
        id: "alibaba/qwen3-max-thinking",
        kind: "text",
        label: "Qwen 3 Max Thinking",
        limits: { maxInputTokens: 256_000, maxOutputTokens: 65_536 },
        modelId: "alibaba/qwen3-max-thinking",
        vendor: "alibaba",
      },
      {
        capabilities: {
          fileInput: true,
          functionCalling: true,
          reasoning: true,
          vision: true,
          webSearch: true,
        },
        costs: {
          cachedInput: 0.001,
          cacheWrite: 0.125,
          input: expect.closeTo(0.1, 9),
          output: expect.closeTo(0.4, 9),
        },
        id: "alibaba/qwen3.5-flash",
        kind: "text",
        label: "Qwen 3.5 Flash",
        limits: { maxInputTokens: 1_000_000, maxOutputTokens: 64_000 },
        modelId: "alibaba/qwen3.5-flash",
      },
      {
        costs: { input: 0.02, output: 0 },
        id: "openai/text-embedding-3-small",
        kind: "embedding",
        label: "Text Embedding 3 Small",
        modelId: "openai/text-embedding-3-small",
      },
      {
        id: "openai/gpt-image-1",
        kind: "image",
        modelId: "openai/gpt-image-1",
      },
      {
        id: "some/unpriced-model",
        kind: "text",
        label: "Unpriced",
        modelId: "some/unpriced-model",
      },
      { id: "some/nan-model", kind: "text", modelId: "some/nan-model" },
      {
        id: "some/windowed-model",
        kind: "text",
        limits: { maxInputTokens: 8192 },
        modelId: "some/windowed-model",
      },
    ]);
  });

  it("reads the public listing without a credential and accepts a bare array", async () => {
    const fetch = vi.fn(() => Promise.resolve(Response.json([])));
    vi.stubGlobal("fetch", fetch);
    expect(await vercelModels(), "public").toEqual([]);
    expect(await vercelModels({ apiKey: "   " }), "blank key").toEqual([]);
    expect(fetch.mock.calls, "requests").toEqual([
      ["https://ai-gateway.vercel.sh/v1/models", { headers: {} }],
      ["https://ai-gateway.vercel.sh/v1/models", { headers: {} }],
    ]);
  });

  it("refuses failed or malformed listings", async () => {
    const rows: [number, string, string][] = [
      [403, "sensitive response", "GET /models answered 403"],
      [
        200,
        "invalid json",
        "GET /models answered without a valid Vercel model list",
      ],
      [
        200,
        '{"data":[{"id":"x","tags":42,"type":"language"}]}',
        "GET /models answered without a valid Vercel model list",
      ],
      [
        200,
        '{"data":[{"id":"","type":"language"}]}',
        "GET /models answered without a valid Vercel model list",
      ],
    ];
    const outcomes: string[] = [];
    for (const [status, body] of rows) {
      api.answer = (_, response) => reply(response, body, status);
      outcomes.push(
        await vercelModels({ baseURL: api.url }).then(
          () => "listed",
          (error: Error) => error.message
        )
      );
    }
    expect(outcomes).toEqual(rows.map(([, , message]) => message));
  });

  it("stops with the caller's reason when cancelled while the body arrives", async () => {
    const controller = new AbortController();
    const reason = new Error("listing cancelled");
    api.answer = (_, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.write('{"data":[');
      controller.abort(reason);
      setTimeout(() => response.end("]}"), 50);
    };
    await expect(
      vercelModels({ baseURL: api.url }, { signal: controller.signal })
    ).rejects.toBe(reason);
  });

  it("supports injectable fetch, dynamic headers, ambient env auth, case-insensitive Authorization, and header timeouts", async () => {
    const jsonReply = (text: string) =>
      Response.json({
        content: [{ text, type: "text" }],
        finishReason: { raw: "stop", unified: "stop" },
        usage: {
          inputTokens: { noCache: 1, total: 1 },
          outputTokens: { text: 1, total: 1 },
        },
      });
    const prompt = [
      {
        content: [{ text: "hello", type: "text" as const }],
        role: "user" as const,
      },
    ];

    let discoverySignal: AbortSignal | undefined;
    let discoveryHeaders: HeadersInit | undefined;
    const discoveryFetch = vi.fn(
      async (_url: RequestInfo | URL, init?: RequestInit) => {
        discoverySignal = init?.signal ?? undefined;
        discoveryHeaders = init?.headers;
        return Response.json({
          data: [{ id: "openai/gpt-5", type: "language" }],
        });
      }
    );
    const listed = await vercelModels({
      baseURL: "https://vc.test/v1",
      fetch: discoveryFetch,
      headers: async () => ({ "x-oidc": "oidc-1" }),
      timeoutMs: 2500,
    });
    expect(listed, "dynamic header discovery").toEqual([
      { id: "openai/gpt-5", kind: "text", modelId: "openai/gpt-5" },
    ]);
    expect(discoveryHeaders, "dynamic discovery headers").toEqual({
      "x-oidc": "oidc-1",
    });
    expect(discoverySignal, "discovery timeout signal").toBeInstanceOf(
      AbortSignal
    );

    const seenAuth: string[] = [];
    let tokenIndex = 0;
    const dynamicProvider = vercelProvider({
      config: {
        apiKey: "placeholder",
        baseURL: "https://vc.test/v1",
        fetch: async (_input, init) => {
          seenAuth.push(new Headers(init?.headers).get("x-tenant-auth") ?? "");
          return jsonReply("hi");
        },
        headers: async () => {
          tokenIndex += 1;
          return { "x-tenant-auth": `tok-${tokenIndex}` };
        },
      },
      models: MODELS,
    });
    const dynamicModel = openLanguageModel(dynamicProvider, "m");
    await dynamicModel.doGenerate({ prompt });
    await dynamicModel.doGenerate({ prompt });
    expect(seenAuth, "per-request dynamic headers").toEqual(["tok-1", "tok-2"]);

    vi.stubEnv("AI_GATEWAY_API_KEY", "");
    vi.stubEnv("VERCEL_OIDC_TOKEN", "");
    const unauthFetch = vi.fn(async () => jsonReply("never"));
    const missingAuthProvider = vercelProvider({
      config: {
        available: true,
        baseURL: "https://vc.test/v1",
        fetch: unauthFetch,
        headers: async () => ({ "x-trace": "1" }),
      },
      models: MODELS,
    });
    await expect(
      openLanguageModel(missingAuthProvider, "m").doGenerate({ prompt }),
      "missing credentials fail instead of bypassing SDK auth"
    ).rejects.toThrow();
    expect(unauthFetch).not.toHaveBeenCalled();

    const discoveryAuthSeen: Headers[] = [];
    await vercelModels({
      apiKey: "old",
      baseURL: "https://vc.test/v1",
      fetch: async (_url, init) => {
        discoveryAuthSeen.push(new Headers(init?.headers));
        return Response.json({ data: [{ id: "m1", type: "language" }] });
      },
      headers: { authorization: "Bearer fresh" },
    });
    expect(
      discoveryAuthSeen[0]?.get("authorization"),
      "case-insensitive Authorization in discovery"
    ).toBe("Bearer fresh");

    const generateAuthSeen: Headers[] = [];
    const overrideProvider = vercelProvider({
      config: {
        apiKey: "old",
        baseURL: "https://vc.test/v1",
        fetch: async (_url, init) => {
          generateAuthSeen.push(new Headers(init?.headers));
          return jsonReply("ok");
        },
        headers: { authorization: "Bearer fresh" },
      },
      models: MODELS,
    });
    await openLanguageModel(overrideProvider, "m").doGenerate({ prompt });
    expect(
      generateAuthSeen[0]?.get("authorization"),
      "case-insensitive Authorization in generation"
    ).toBe("Bearer fresh");

    vi.stubEnv("AI_GATEWAY_API_KEY", "env-gateway-key");
    const envHeaders: Headers[] = [];
    let envSignal: AbortSignal | null | undefined;
    const envProvider = vercelProvider({
      config: {
        baseURL: "https://vc.test/v1",
        fetch: async (_input, init) => {
          envHeaders.push(new Headers(init?.headers));
          envSignal = init?.signal;
          await new Promise((resolve) => setTimeout(resolve, 50));
          return jsonReply("streamed-ok");
        },
        headers: { "x-trace": "1" },
        timeoutMs: 25,
      },
      models: MODELS,
    });
    expect(envProvider.available, "non-auth static header is not auth").toBe(
      false
    );
    const envResult = await openLanguageModel(envProvider, "m").doGenerate({
      prompt,
    });
    expect(envResult.content, "generation outlives header timeoutMs").toEqual([
      { text: "streamed-ok", type: "text" },
    ]);
    expect(
      [
        envHeaders[0]?.get("authorization"),
        envHeaders[0]?.get("x-trace"),
        envSignal?.aborted ?? false,
      ],
      "env auth preserved alongside non-auth static headers"
    ).toEqual(["Bearer env-gateway-key", "1", false]);

    const envDynamicHeaders: Headers[] = [];
    const envDynamicProvider = vercelProvider({
      config: {
        available: true,
        baseURL: "https://vc.test/v1",
        fetch: async (_input, init) => {
          envDynamicHeaders.push(new Headers(init?.headers));
          return jsonReply("dynamic-env-ok");
        },
        headers: async () => ({ "x-trace": "2" }),
      },
      models: MODELS,
    });
    await openLanguageModel(envDynamicProvider, "m").doGenerate({ prompt });
    expect(
      [
        envDynamicHeaders[0]?.get("authorization"),
        envDynamicHeaders[0]?.get("x-trace"),
      ],
      "env auth preserved alongside dynamic non-auth headers and available: true"
    ).toEqual(["Bearer env-gateway-key", "2"]);

    const neverHeaders = () =>
      new Promise<Record<string, string>>(() => undefined);
    const unusedFetch = vi.fn(async () => Response.json({ data: [] }));
    await expect(
      vercelModels(
        {
          baseURL: "https://vc.test/v1",
          fetch: unusedFetch,
          headers: neverHeaders,
        },
        { timeoutMs: 40 }
      ),
      "hung discovery headers abort within timeoutMs"
    ).rejects.toThrow();

    const timedOutProvider = vercelProvider({
      config: {
        baseURL: "https://vc.test/v1",
        fetch: unusedFetch,
        headers: neverHeaders,
        timeoutMs: 40,
      },
      models: MODELS,
    });
    await expect(
      openLanguageModel(timedOutProvider, "m").doGenerate({ prompt }),
      "hung generation headers abort within timeoutMs"
    ).rejects.toThrow();
    expect(
      unusedFetch,
      "fetch not called on header timeout"
    ).not.toHaveBeenCalled();
  });

  it("checks availability from apiKey and explicit overrides, and starts with no catalog", () => {
    const rows: [VercelProviderConfig | undefined, boolean][] = [
      [undefined, false],
      [{ apiKey: "" }, false],
      [{ apiKey: "   " }, false],
      [{ apiKey: "k" }, true],
      [{ headers: { "x-trace": "1" } }, false],
      [{ headers: { Authorization: "Bearer k" } }, false],
      [{ headers: async () => ({ "x-tenant-auth": "tok" }) }, false],
      [{ available: true }, true],
      [{ apiKey: "k", available: false }, false],
    ];
    expect(
      rows.map(
        ([config]) =>
          vercelProvider(config === undefined ? {} : { config }).available
      )
    ).toEqual(rows.map(([, available]) => available));
    const provider = vercelProvider();
    expect([provider.id, provider.models, provider.defaults]).toEqual([
      "vercel",
      [],
      undefined,
    ]);
  });
});
