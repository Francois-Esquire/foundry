import {
  type GatewayProviderConfig,
  gatewayModels,
  gatewayProvider,
} from "@foundry/models/providers/gateway";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { fetchWithHeaders } from "../providers/http";
import { openLanguageModel } from "./helpers/fake-provider";
import { type FakeApi, fakeApi, openAiCompatible, reply } from "./helpers/http";

const MODELS = [{ id: "m", kind: "text" as const, modelId: "m" }];

let api: FakeApi;
beforeAll(async () => {
  api = await fakeApi(openAiCompatible);
});
afterAll(() => api.close());

describe("gateway discovery", () => {
  it("lists each served id once as a text model, and refuses lists it cannot read", async () => {
    api.answer = openAiCompatible;
    const listed = await gatewayModels(
      {
        apiKey: "secret",
        baseURL: `${api.url}/v1//`,
        headers: { "x-team": "core" },
        queryParams: { v: "1" },
      },
      { signal: new AbortController().signal }
    );
    expect(listed, "listed").toEqual([
      { id: "served/one", kind: "text", modelId: "served/one" },
      { id: "served/two", kind: "text", modelId: "served/two" },
    ]);
    const anonymous = await gatewayModels({ apiKey: "  ", baseURL: api.url });
    expect(anonymous, "listed without a key").toHaveLength(2);
    expect(
      api.received.splice(0).map((request) => ({
        authorization: request.headers.authorization,
        path: request.path,
        team: request.headers["x-team"],
      })),
      "requests"
    ).toEqual([
      { authorization: "Bearer secret", path: "/v1/models?v=1", team: "core" },
      { authorization: undefined, path: "/models", team: undefined },
    ]);

    const refusals: [number, string, string][] = [
      [200, '{"data":[],"object":"list"}', ""],
      [401, '{"error":"no key"}', "GET /models answered 401"],
      [200, "<html>", "GET /models answered without a model list"],
      [200, '{"object":"list"}', "GET /models answered without a model list"],
      [
        200,
        '{"data":[{"id":7}]}',
        "GET /models answered a model without an id",
      ],
      [
        200,
        '{"data":[{"id":"a"},{"object":"model"}]}',
        "GET /models answered a model without an id",
      ],
      [
        200,
        '{"data":[{"id":"a"},null]}',
        "GET /models answered a model without an id",
      ],
      [
        200,
        '{"data":[{"id":""}]}',
        "GET /models answered a model without an id",
      ],
    ];
    const outcomes: string[] = [];
    for (const [status, body] of refusals) {
      api.answer = (_, response) => reply(response, body, status);
      outcomes.push(
        await gatewayModels({ baseURL: api.url }).then(
          (models) => (models.length === 0 ? "" : "listed"),
          (error: Error) => error.message
        )
      );
    }
    expect(outcomes, "refused lists").toEqual(
      refusals.map(([, , message]) => message)
    );
  });

  it("supports injectable fetch, dynamic headers, case-insensitive Authorization, and header timeouts", async () => {
    let seenSignal: AbortSignal | undefined;
    let seenHeaders: HeadersInit | undefined;
    const discoveryFetch = vi.fn(
      async (_url: RequestInfo | URL, init?: RequestInit) => {
        seenSignal = init?.signal ?? undefined;
        seenHeaders = init?.headers;
        return Response.json({ data: [{ id: "m1" }] });
      }
    );

    const rows = await gatewayModels(
      {
        baseURL: "https://gw.test/v1",
        fetch: discoveryFetch,
        headers: async () => ({ "x-dynamic": "token-1" }),
      },
      { timeoutMs: 2500 }
    );
    expect(rows, "dynamic header discovery").toEqual([
      { id: "m1", kind: "text", modelId: "m1" },
    ]);
    expect(seenHeaders, "dynamic headers sent").toEqual({
      "x-dynamic": "token-1",
    });
    expect(seenSignal, "timeout signal").toBeInstanceOf(AbortSignal);

    const discoveryAuthSeen: Headers[] = [];
    await gatewayModels({
      apiKey: "old",
      baseURL: "https://gw.test/v1",
      fetch: async (_url, init) => {
        discoveryAuthSeen.push(new Headers(init?.headers));
        return Response.json({ data: [{ id: "m1" }] });
      },
      headers: async () => ({ authorization: "Bearer fresh" }),
    });
    expect(
      discoveryAuthSeen[0]?.get("authorization"),
      "case-insensitive Authorization in discovery"
    ).toBe("Bearer fresh");

    const generateAuthSeen: Headers[] = [];
    const provider = gatewayProvider({
      config: {
        apiKey: "old",
        baseURL: "https://gw.test/v1",
        fetch: async (_url, init) => {
          generateAuthSeen.push(new Headers(init?.headers));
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
      models: MODELS,
    });
    await openLanguageModel(provider, "m").doGenerate({
      prompt: [{ content: [{ text: "hi", type: "text" }], role: "user" }],
    });
    expect(
      generateAuthSeen[0]?.get("authorization"),
      "case-insensitive Authorization in generation"
    ).toBe("Bearer fresh");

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
      ),
      "hung discovery headers abort within timeoutMs"
    ).rejects.toThrow();

    const timedOutProvider = gatewayProvider({
      config: {
        baseURL: "https://gw.test/v1",
        fetch: unusedFetch,
        headers: neverHeaders,
        timeoutMs: 40,
      },
      models: MODELS,
    });
    await expect(
      openLanguageModel(timedOutProvider, "m").doGenerate({
        prompt: [{ content: [{ text: "hi", type: "text" }], role: "user" }],
      }),
      "hung generation headers abort within timeoutMs"
    ).rejects.toThrow();
    expect(
      unusedFetch,
      "fetch not called on header timeout"
    ).not.toHaveBeenCalled();
  });

  it("checks availability from baseURL, credentials, headers, and explicit overrides", () => {
    const rows: [GatewayProviderConfig, boolean][] = [
      [{ baseURL: "http://gw" }, false],
      [{ apiKey: "", baseURL: "http://gw" }, false],
      [{ apiKey: "   ", baseURL: "http://gw" }, false],
      [{ apiKey: "k", baseURL: "   " }, false],
      [{ apiKey: "k", baseURL: "http://gw" }, true],
      [{ baseURL: "https://vpc.internal/v1", headers: { "x-tok": "1" } }, true],
      [
        {
          baseURL: "https://vpc.internal/v1",
          headers: async () => ({ Authorization: "Bearer dynamic" }),
        },
        true,
      ],
      [{ available: true, baseURL: "https://vpc.internal/v1" }, true],
      [{ available: true, baseURL: "   " }, false],
      [{ apiKey: "k", available: false, baseURL: "https://gw/v1" }, false],
      [{ baseURL: "https://gw/v1", headers: { "x-empty": "   " } }, false],
    ];
    expect(
      rows.map(([config]) => gatewayProvider({ config, models: [] }).available)
    ).toEqual(rows.map(([, available]) => available));
    expect(
      gatewayProvider({ config: { baseURL: "http://gw" }, models: [] }).id
    ).toBe("gateway");
  });

  it("scopes fetchWithHeaders dynamic headers and sentinel stripping to allowedOrigin and guards invalid gateway baseURL", async () => {
    const dynamicHeaders = vi.fn(async () => ({
      "x-secret": "top-secret",
    }));
    const seen: Headers[] = [];
    const baseFetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        seen.push(
          new Headers(
            init?.headers ??
              (input instanceof Request ? input.headers : undefined)
          )
        );
        return new Response("ok");
      }
    );

    const wrapped = fetchWithHeaders({
      allowedOrigin: "https://gw.test",
      baseFetch,
      headers: dynamicHeaders,
    });

    await wrapped("https://gw.test/v1/chat");
    await wrapped(new URL("https://gw.test/v1/models"));
    await wrapped(new Request("https://gw.test/v1/embeddings"));
    await wrapped("https://other.test/v1/chat");
    await wrapped(new URL("https://other.test/v1/models"));
    await wrapped(new Request("https://other.test/v1/embeddings"));
    await wrapped("/relative/path");

    expect(dynamicHeaders).toHaveBeenCalledTimes(3);
    expect(seen.map((headers) => headers.get("x-secret"))).toEqual([
      "top-secret",
      "top-secret",
      "top-secret",
      null,
      null,
      null,
      null,
    ]);

    expect(() =>
      gatewayProvider({
        config: {
          baseURL: "",
          headers: async () => ({ "x-tok": "1" }),
        },
        models: MODELS,
      })
    ).not.toThrow();
    expect(() =>
      gatewayProvider({
        config: {
          baseURL: "not-a-valid-url",
          headers: async () => ({ "x-tok": "1" }),
        },
        models: MODELS,
      })
    ).not.toThrow();
  });
});
