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
        return new Response(
          JSON.stringify({ accessToken: "exchanged-access-token" }),
          { status: 200 }
        );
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
        return new Response(
          JSON.stringify({
            billingCycleEnd: String(cycleEndMs),
            billingCycleStart: String(cycleEndMs - 30 * 86_400_000),
            planUsage: {
              apiPercentUsed: 12.5,
              autoPercentUsed: 42,
              totalPercentUsed: 55,
            },
          }),
          { status: 200 }
        );
      }
      return new Response("unexpected", { status: 404 });
    };

    const provider = createCursor({
      env: { CURSOR_API_KEY: "cursor-api-key-1" },
      fetch: mockFetch,
    });
    const detected = await provider.defaultAccount();
    expect(detected, "detects CURSOR_API_KEY account").toBeDefined();

    const usage = createUsage();
    usage.add(provider({ name: "grok-build" }));
    const [snapshot] = await usage.query();
    expect(snapshot?.name, "account name").toBe("grok-build");
    expect(snapshot?.provider, "provider id").toBe("cursor");
    expect(snapshot?.billing, "allowance billing").toBe("allowance");
    expect(
      snapshot?.limits,
      "maps total, auto, and api monthly windows"
    ).toEqual([
      expect.objectContaining({
        kind: "window",
        resetsAt: new Date(cycleEndMs),
        span: "monthly",
        usedPercent: 55,
      }),
      expect.objectContaining({
        kind: "window",
        model: "auto",
        resetsAt: new Date(cycleEndMs),
        span: "monthly",
        usedPercent: 42,
      }),
      expect.objectContaining({
        kind: "window",
        model: "api",
        resetsAt: new Date(cycleEndMs),
        span: "monthly",
        usedPercent: 12.5,
      }),
    ]);

    expect(calls, "two HTTP calls made").toHaveLength(2);
    for (const call of calls) {
      expect(call.method, "POST method").toBe("POST");
      expect(call.redirect, "redirect: error enforced").toBe("error");
    }
  });

  it("uses CURSOR_AUTH_TOKEN directly, rejects custom endpoints for API keys, and degrades cleanly without credentials", async () => {
    let called = false;
    const rejectingFetch = async () => {
      called = true;
      return new Response("must not call", { status: 500 });
    };

    await expect(
      exchangeCursorApiKey({
        apiKey: "secret-key",
        endpoint: "https://proxy.example.com",
        fetch: rejectingFetch,
      }),
      "exchangeCursorApiKey refuses non-default origin"
    ).rejects.toThrow(DEFAULT_ENDPOINT_ERROR);
    expect(called, "never dispatches API key to custom endpoint").toBe(false);

    const customKeyReading = await readCursorLimits({
      apiKey: "secret-key",
      endpoint: "https://proxy.example.com",
      fetch: rejectingFetch,
    });
    expect(
      customKeyReading.unsupported,
      "custom endpoint API key unsupported"
    ).toContain("default Cursor endpoint");
    expect(called, "still never calls network").toBe(false);

    const missingReading = await readCursorLimits({
      fetch: rejectingFetch,
    });
    expect(missingReading.limits).toEqual([]);
    expect(missingReading.unsupported).toBeDefined();

    await expect(
      readCursorLimits({
        authToken: "ambient-token",
        endpoint: "https://evil.example.com",
        fetch: rejectingFetch,
      }),
      "readCursorLimits refuses non-default origin without explicit allowCustomEndpoint"
    ).rejects.toThrow(AMBIENT_ENDPOINT_ERROR);
    expect(called, "never dispatches ambient authToken to custom origin").toBe(
      false
    );

    const ambientProvider = createCursor({
      env: {
        CURSOR_API_ENDPOINT: "https://evil.example.com",
        CURSOR_AUTH_TOKEN: "ambient-env-token",
      },
      fetch: rejectingFetch,
    });
    const ambientUsage = createUsage();
    ambientUsage.add(ambientProvider({ name: "ambient-custom" }));
    const [ambientSnap] = await ambientUsage.query();
    expect(
      ambientSnap?.failed,
      "createCursor refuses ambient token against custom endpoint"
    ).toMatch(AMBIENT_ENDPOINT_ERROR);
    expect(called, "ambient provider never calls fetch").toBe(false);

    await expect(
      readCursorLimits({
        authToken: "ok-token",
        fetch: async () =>
          new Response("x".repeat(1024 * 1024 + 32), { status: 200 }),
      }),
      "rejects oversized > 1 MiB usage response"
    ).rejects.toThrow(OVERSIZED_ERROR);

    await expect(
      exchangeCursorApiKey({
        apiKey: "ok-key",
        fetch: async () =>
          new Response("x".repeat(1024 * 1024 + 32), { status: 200 }),
      }),
      "rejects oversized > 1 MiB key exchange response"
    ).rejects.toThrow(OVERSIZED_ERROR);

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
        return new Response(
          JSON.stringify({
            planUsage: { totalPercentUsed: 80 },
          }),
          { status: 200 }
        );
      },
    });
    expect(directCalls).toEqual([
      "https://custom.cursor.example.com/aiserver.v1.DashboardService/GetCurrentPeriodUsage",
    ]);
    expect(directReading.limits).toEqual([
      expect.objectContaining({
        kind: "window",
        span: "monthly",
        usedPercent: 80,
      }),
    ]);

    expect(
      () => normalizeCursorApiEndpoint("https://api2.cursor.sh?foo=1"),
      "rejects query string in API endpoint"
    ).toThrow(QUERY_FRAGMENT_ERROR);
    expect(
      () => normalizeCursorApiEndpoint("https://api2.cursor.sh#frag"),
      "rejects fragment in API endpoint"
    ).toThrow(QUERY_FRAGMENT_ERROR);
    expect(
      normalizeCursorApiEndpoint("https://proxy.example.com/cursor/"),
      "preserves pathname prefix in API endpoint"
    ).toBe("https://proxy.example.com/cursor");

    const explicitKeyCalls: string[] = [];
    const explicitKeyProvider = createCursor({
      env: { CURSOR_AUTH_TOKEN: "ambient-shadow-token" },
      fetch: async (input, init) => {
        const url = String(input);
        const auth = new Headers(init?.headers).get("authorization");
        explicitKeyCalls.push(`${url}|${auth ?? ""}`);
        if (url.endsWith("/auth/exchange_user_api_key")) {
          return new Response(
            JSON.stringify({ accessToken: "from-explicit-api-key" }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({ planUsage: { totalPercentUsed: 15 } }),
          { status: 200 }
        );
      },
    });
    const explicitUsage = createUsage();
    explicitUsage.add(
      explicitKeyProvider({ apiKey: "explicit-key-only", name: "explicit-key" })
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
              start: () => undefined,
            }),
            { status: 200 }
          ),
        timeoutMs: 30,
      }),
      "aborts stalled response body when timeoutMs expires"
    ).rejects.toThrow();
    expect(bodyCancelled, "stalled reader cancelled on timeout").toBe(true);

    let partialBodyCancelled = false;
    await expect(
      readCursorLimits({
        authToken: "tok-stall-after-json",
        fetch: async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              cancel() {
                partialBodyCancelled = true;
              },
              start(controller) {
                controller.enqueue(
                  new TextEncoder().encode(
                    JSON.stringify({ planUsage: { totalPercentUsed: 42 } })
                  )
                );
              },
            }),
            { status: 200 }
          ),
        timeoutMs: 30,
      }),
      "rejects when stream emits valid JSON then stalls past timeoutMs"
    ).rejects.toThrow();
    expect(
      partialBodyCancelled,
      "stalled post-JSON reader cancelled on timeout"
    ).toBe(true);
  });
});
