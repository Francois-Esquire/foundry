import {
  gatewayModels,
  gatewayProvider,
} from "@foundry/models/providers/gateway";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type FakeApi, fakeApi, openAiCompatible, reply } from "./helpers/http";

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

  it("is available only with both a base URL and a key", () => {
    const rows: [string, string | undefined, boolean][] = [
      ["http://gw", undefined, false],
      ["http://gw", "", false],
      ["http://gw", "   ", false],
      ["   ", "k", false],
      ["http://gw", "k", true],
    ];
    expect(
      rows.map(
        ([baseURL, apiKey]) =>
          gatewayProvider({
            config: { ...(apiKey === undefined ? {} : { apiKey }), baseURL },
            models: [],
          }).available
      )
    ).toEqual(rows.map(([, , available]) => available));
    expect(
      gatewayProvider({ config: { baseURL: "http://gw" }, models: [] }).id
    ).toBe("gateway");
  });
});
