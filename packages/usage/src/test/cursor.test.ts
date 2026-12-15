import { createUsage } from "@foundry/usage";
import {
  createCursor,
  DEFAULT_CURSOR_API_ENDPOINT,
  exchangeCursorApiKey,
  normalizeCursorApiEndpoint,
  readCursorLimits,
} from "@foundry/usage/providers/cursor";
import { describe, expect, it } from "vitest";

const DEFAULT_ENDPOINT_ERROR = /default Cursor endpoint/;
const AMBIENT_ENDPOINT_ERROR = /non-default Cursor endpoint/;
const OVERSIZED_ERROR = /exceeded maximum allowed size/;
const QUERY_FRAGMENT_ERROR = /query or fragment/;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

describe("Cursor usage provider", () => {
  it("exchanges CURSOR_API_KEY on default origin with redirect: error and maps monthly plan usage windows", async () => {
    const calls: {
      readonly headers: Record<string, string>;
      readonly method?: string;
      readonly redirect?: string;
      readonly url: string;
    }[] = [];

    const cycleEndMs = Date.UTC(2027, 0, 15, 0, 0, 0);
    const mockFetch = async (
      input: Parameters<typeof fetch>[0],
      init?: RequestInit
    ): Promise<Response> => {
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      const url = String(input);
      calls.push({
        headers,
        method: init?.method,
        redirect: init?.redirect,
        url,
      });
      if (url === `${DEFAULT_CURSOR_API_ENDPOINT}/auth/exchange_user_api_key`) {
        expect(headers.authorization, "sends API key as Bearer").toBe(
          "Bearer cursor-api-key-1"
        );
        return json({ accessToken: "exchanged-access-token" });
      }
      if (
        url ===
        `${DEFAULT_CURSOR_API_ENDPOINT}/aiserver.v1.DashboardService/GetCurrentPeriodUsage`
      ) {
        expect(headers.authorization, "sends exchanged access token").toBe(
          "Bearer exchanged-access-token"
        );
        expect(headers["connect-protocol-version"]).toBe("1");
        expect(headers["x-cursor-client-type"]).toBe("cli");
        return json({
          billingCycleEnd: String(cycleEndMs),
          billingCycleStart: String(cycleEndMs - 30 * 86_400_000),
          planUsage: {
            apiPercentUsed: 12.5,
            autoPercentUsed: 42,
            totalPercentUsed: 55,
          },
        });
      }
      return new Response("unexpected", { status: 404 });
    };

    const provider = createCursor({
      env: { CURSOR_API_KEY: "cursor-api-key-1" },
      fetch: mockFetch,
    });
    expect(
      await provider.defaultAccount(),
      "detects CURSOR_API_KEY account"
    ).toBeDefined();

    const usage = createUsage();
    usage.add(provider({ name: "grok-build" }));
    const [snapshot] = await usage.query();
    expect(snapshot, "snapshot metadata and monthly windows").toMatchObject({
      billing: "allowance",
      limits: [
        {
          kind: "window",
          resetsAt: new Date(cycleEndMs),
          span: "monthly",
          usedPercent: 55,
        },
        {
          kind: "window",
          model: "auto",
          resetsAt: new Date(cycleEndMs),
          span: "monthly",
          usedPercent: 42,
        },
        {
          kind: "window",
          model: "api",
          resetsAt: new Date(cycleEndMs),
          span: "monthly",
          usedPercent: 12.5,
        },
      ],
      name: "grok-build",
      provider: "cursor",
    });

    expect(calls, "two POST calls with redirect: error").toMatchObject([
      { method: "POST", redirect: "error" },
      { method: "POST", redirect: "error" },
    ]);
  });

  it("uses CURSOR_AUTH_TOKEN directly, rejects custom endpoints for API keys, and degrades cleanly without credentials", async () => {
    let called = false;
    const rejectingFetch = async () => {
      called = true;
      return new Response("must not call", { status: 500 });
    };

    for (const [label, run, error] of [
      [
        "exchangeCursorApiKey refuses non-default origin",
        () =>
          exchangeCursorApiKey({
            apiKey: "secret-key",
            endpoint: "https://proxy.example.com",
            fetch: rejectingFetch,
          }),
        DEFAULT_ENDPOINT_ERROR,
      ],
      [
        "readCursorLimits refuses non-default origin without explicit allowCustomEndpoint",
        () =>
          readCursorLimits({
            authToken: "ambient-token",
            endpoint: "https://evil.example.com",
            fetch: rejectingFetch,
          }),
        AMBIENT_ENDPOINT_ERROR,
      ],
    ] as const) {
      await expect(run(), label).rejects.toThrow(error);
    }

    const customKeyReading = await readCursorLimits({
      apiKey: "secret-key",
      endpoint: "https://proxy.example.com",
      fetch: rejectingFetch,
    });
    expect(
      customKeyReading.unsupported,
      "custom endpoint API key unsupported"
    ).toContain("default Cursor endpoint");

    const missingReading = await readCursorLimits({ fetch: rejectingFetch });
    expect(missingReading).toMatchObject({
      limits: [],
      unsupported: expect.any(String),
    });

    const ambientUsage = createUsage();
    ambientUsage.add(
      createCursor({
        env: {
          CURSOR_API_ENDPOINT: "https://evil.example.com",
          CURSOR_AUTH_TOKEN: "ambient-env-token",
        },
        fetch: rejectingFetch,
      })({ name: "ambient-custom" })
    );
    const [ambientSnap] = await ambientUsage.query();
    expect(
      ambientSnap?.failed,
      "createCursor refuses ambient token against custom endpoint"
    ).toMatch(AMBIENT_ENDPOINT_ERROR);
    expect(called, "refused/unsupported cases never dispatch network").toBe(
      false
    );

    const oversizedFetch = async () =>
      new Response("x".repeat(1024 * 1024 + 32), { status: 200 });
    for (const [label, pending] of [
      [
        "rejects oversized > 1 MiB usage response",
        readCursorLimits({ authToken: "ok-token", fetch: oversizedFetch }),
      ],
      [
        "rejects oversized > 1 MiB key exchange response",
        exchangeCursorApiKey({ apiKey: "ok-key", fetch: oversizedFetch }),
      ],
    ] as const) {
      await expect(pending, label).rejects.toThrow(OVERSIZED_ERROR);
    }

    const directCalls: string[] = [];
    const directReading = await readCursorLimits({
      allowCustomEndpoint: true,
      authToken: "direct-bearer-token",
      endpoint: "https://custom.cursor.example.com/",
      fetch: async (input, init) => {
        directCalls.push(String(input));
        expect(init?.redirect, "redirect: error on direct call").toBe("error");
        expect(new Headers(init?.headers).get("authorization")).toBe(
          "Bearer direct-bearer-token"
        );
        return json({ planUsage: { totalPercentUsed: 80 } });
      },
    });
    expect(directCalls).toEqual([
      "https://custom.cursor.example.com/aiserver.v1.DashboardService/GetCurrentPeriodUsage",
    ]);
    expect(directReading.limits).toMatchObject([
      { kind: "window", span: "monthly", usedPercent: 80 },
    ]);

    for (const bad of [
      "https://api2.cursor.sh?foo=1",
      "https://api2.cursor.sh#frag",
    ]) {
      expect(() => normalizeCursorApiEndpoint(bad), bad).toThrow(
        QUERY_FRAGMENT_ERROR
      );
    }
    expect(
      normalizeCursorApiEndpoint("https://proxy.example.com/cursor/"),
      "preserves pathname prefix in API endpoint"
    ).toBe("https://proxy.example.com/cursor");

    const explicitKeyCalls: string[] = [];
    const explicitUsage = createUsage();
    explicitUsage.add(
      createCursor({
        env: { CURSOR_AUTH_TOKEN: "ambient-shadow-token" },
        fetch: async (input, init) => {
          const url = String(input);
          explicitKeyCalls.push(
            `${url}|${new Headers(init?.headers).get("authorization") ?? ""}`
          );
          return json(
            url.endsWith("/auth/exchange_user_api_key")
              ? { accessToken: "from-explicit-api-key" }
              : { planUsage: { totalPercentUsed: 15 } }
          );
        },
      })({ apiKey: "explicit-key-only", name: "explicit-key" })
    );
    const [explicitSnap] = await explicitUsage.query();
    expect(explicitSnap?.failed).toBeUndefined();
    expect(
      explicitKeyCalls,
      "explicit apiKey is not shadowed by ambient CURSOR_AUTH_TOKEN"
    ).toEqual([
      `${DEFAULT_CURSOR_API_ENDPOINT}/auth/exchange_user_api_key|Bearer explicit-key-only`,
      `${DEFAULT_CURSOR_API_ENDPOINT}/aiserver.v1.DashboardService/GetCurrentPeriodUsage|Bearer from-explicit-api-key`,
    ]);

    for (const [label, chunk] of [
      ["stalled empty stream", undefined],
      [
        "stream that emits valid JSON then stalls",
        JSON.stringify({ planUsage: { totalPercentUsed: 42 } }),
      ],
    ] as const) {
      let bodyCancelled = false;
      await expect(
        readCursorLimits({
          authToken: "tok-stall",
          fetch: async () =>
            new Response(
              new ReadableStream<Uint8Array>({
                cancel() {
                  bodyCancelled = true;
                },
                start(controller) {
                  if (chunk) {
                    controller.enqueue(new TextEncoder().encode(chunk));
                  }
                },
              }),
              { status: 200 }
            ),
          timeoutMs: 30,
        }),
        label
      ).rejects.toThrow();
      expect(bodyCancelled, `${label}: reader cancelled`).toBe(true);
    }

    const badSecret = "tok-secret\r\nX-Evil: 1";
    const badErr = await readCursorLimits({
      authToken: badSecret,
      fetch: async () => {
        throw new Error("must not call fetch");
      },
    }).catch((error: unknown) => error);
    expect(String(badErr), "invalid bearer rejected").toContain(
      "missing or invalid"
    );
    expect(String(badErr), "secret not echoed").not.toContain("tok-secret");

    let redirectCancelled = false;
    const redirResponse = new Response(
      new ReadableStream<Uint8Array>({
        cancel() {
          redirectCancelled = true;
        },
        start(c) {
          c.enqueue(new Uint8Array([1, 2, 3]));
        },
      }),
      { status: 200 }
    );
    Object.defineProperty(redirResponse, "redirected", { value: true });
    await expect(
      readCursorLimits({
        authToken: "tok-ok",
        fetch: async () => redirResponse,
      }),
      "redirected Cursor response refused"
    ).rejects.toThrow("redirect");
    expect(redirectCancelled, "redirected body cancelled").toBe(true);
  });
});
