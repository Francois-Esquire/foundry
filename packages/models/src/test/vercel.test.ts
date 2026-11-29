import { vercelModels, vercelProvider } from "@foundry/models/providers/vercel";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { type FakeApi, fakeApi, reply, vercelGateway } from "./helpers/http";

let api: FakeApi;
beforeAll(async () => {
  api = await fakeApi(vercelGateway);
});
afterAll(() => api.close());
afterEach(() => {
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

  it("is available only with a key and starts with no catalog", () => {
    expect(
      [undefined, "", "   ", "k"].map(
        (apiKey) =>
          vercelProvider(apiKey === undefined ? {} : { config: { apiKey } })
            .available
      )
    ).toEqual([false, false, false, true]);
    const provider = vercelProvider();
    expect([provider.id, provider.models, provider.defaults]).toEqual([
      "vercel",
      [],
      undefined,
    ]);
  });
});
