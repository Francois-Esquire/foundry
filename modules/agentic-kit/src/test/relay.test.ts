import { describe, expect, it } from "vitest";
import {
  createModuleRelay,
  type GatewayClient,
  type ProgramGateway,
  type RelayAnswer,
  type RelayEvent,
} from "../program/relay";
import {
  createModuleGatewayClient,
  type FetchLike,
  GatewayRelayError,
  serverSentEvents,
} from "../view/index";
import { createDeferred } from "./helpers/gateway";

function createTestRelay(client: GatewayClient | undefined) {
  const gateway: ProgramGateway<{ readonly tag: string }> = {
    client,
    websocket: { tag: "ws-handler" },
  };
  return createModuleRelay({
    agentCancel: "agentCancel",
    agentRun: "agentRun",
    agentStream: "agentStream",
    aiStream: "aiStream",
    artifacts: {
      calls: ["binding", "read", "save", "create", "files"],
      watch: "watch",
    },
    assets: {
      "/": () =>
        new Response("<html>ok</html>", {
          headers: { "content-type": "text/html" },
        }),
    },
    execution: {
      calls: ["start", "cancel"],
      watch: "runs",
    },
    extraRoutes: {
      "/custom": () => new Response("custom-ok"),
    },
    gateway,
    theme: "theme",
  });
}

async function collectSse<T>(
  response: Response,
  signal?: AbortSignal
): Promise<RelayEvent<T>[]> {
  const events: RelayEvent<T>[] = [];
  for await (const frame of serverSentEvents<T>(response, signal)) {
    events.push(frame);
  }
  return events;
}

describe("createModuleRelay and view transport", () => {
  it("routes health, gateway upgrade, assets, artifacts, agents, theme, and execution", async () => {
    const calls: Array<{ alias: string; input: unknown }> = [];
    const observes: Array<{ alias: string; input: unknown }> = [];

    const client: GatewayClient = {
      async call(alias, input) {
        calls.push({ alias, input });
        if (alias === "agentRun") {
          return { execution: "exec-1", retried: false, status: "queued" };
        }
        if (alias === "agentCancel") {
          return { status: "cancelled" };
        }
        return { echoed: alias, input };
      },
      observe(alias, input) {
        observes.push({ alias, input });
        return {
          async *[Symbol.asyncIterator]() {
            if (alias === "theme") {
              yield { effective: "dark", mode: "dark", revision: 1 };
              return;
            }
            if (alias === "aiStream") {
              yield { text: "Hello ", type: "delta" };
              yield { text: "Hello world", type: "finish" };
              return;
            }
            yield { alias, input };
          },
        };
      },
    };

    const relay = createTestRelay(client);
    const fetchThroughRelay: FetchLike = async (input, init) => {
      const request =
        input instanceof Request
          ? input
          : new Request(new URL(String(input), "http://module.local"), init);
      const result = await relay.fetch(request);
      if (!result) {
        return new Response(null, { status: 101 });
      }
      return result;
    };

    // Health, upgrade, assets, extraRoutes, 404
    const health = await relay.fetch(
      new Request("http://module.local/_foundry/health")
    );
    expect(await health?.text(), "health check").toBe("ok");

    let upgraded = false;
    const wsUpgrade = relay.fetch(
      new Request("http://module.local/_foundry/module-gateway"),
      {
        upgrade() {
          upgraded = true;
          return true;
        },
      }
    );
    expect(upgraded, "websocket upgrade invoked").toBe(true);
    expect(wsUpgrade, "upgraded response is undefined").toBeUndefined();

    const noUpgrade = await relay.fetch(
      new Request("http://module.local/_foundry/module-gateway")
    );
    expect(noUpgrade?.status, "missing upgrade returns 426").toBe(426);

    const rootAsset = await relay.fetch(new Request("http://module.local/"));
    expect(await rootAsset?.text(), "asset served").toBe("<html>ok</html>");

    const custom = await relay.fetch(new Request("http://module.local/custom"));
    expect(await custom?.text(), "extraRoute served").toBe("custom-ok");

    const missing = await relay.fetch(new Request("http://module.local/nope"));
    expect(missing?.status, "unknown route 404").toBe(404);

    // Gateway browser client talking directly to relay
    const gatewayClient = createModuleGatewayClient({
      baseUrl: "http://module.local",
      fetch: fetchThroughRelay,
    });

    const artifactOut = await gatewayClient.callArtifact("binding", {
      binding: "b-1",
    });
    expect(artifactOut, "allowlisted artifact call").toEqual({
      echoed: "binding",
      input: { binding: "b-1" },
    });

    await expect(
      gatewayClient.callArtifact("forbidden", {}),
      "disallowed artifact alias rejected"
    ).rejects.toMatchObject({ code: "unknown-alias" });

    // Agent run enforces delegateCapabilities: []
    const runResult = await gatewayClient.runAgent({
      prompt: "Summarize",
      request: "req-1",
    });
    expect(runResult, "agentRun result").toEqual({
      execution: "exec-1",
      retried: false,
      status: "queued",
    });
    expect(
      calls.find((call) => call.alias === "agentRun")?.input,
      "agentRun forces empty delegateCapabilities"
    ).toMatchObject({
      delegateCapabilities: [],
      prompt: "Summarize",
      request: "req-1",
    });

    // Reject non-empty delegateCapabilities
    const badDelegateRes = await fetchThroughRelay(
      "http://module.local/_module/agents/run",
      {
        body: JSON.stringify({
          delegateCapabilities: ["works.artifacts.save"],
          prompt: "Sneaky",
          request: "req-2",
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }
    );
    const badDelegate = (await badDelegateRes.json()) as RelayAnswer;
    expect(badDelegate, "non-empty delegation rejected").toMatchObject({
      code: "invalid-input",
      ok: false,
    });

    // Cancel accepts { execution } or { request } and rejects both/neither
    expect(
      await gatewayClient.cancelAgent({ execution: "exec-1" }),
      "cancel by execution"
    ).toEqual({ status: "cancelled" });
    expect(
      await gatewayClient.cancelAgent({ request: "req-1" }),
      "cancel by request"
    ).toEqual({ status: "cancelled" });

    const badCancelRes = await fetchThroughRelay(
      "http://module.local/_module/agents/cancel",
      {
        body: JSON.stringify({ execution: "exec-1", request: "req-1" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }
    );
    expect(
      (await badCancelRes.json()) as RelayAnswer,
      "cancel with both execution and request rejected"
    ).toMatchObject({ code: "invalid-input", ok: false });

    // AI stream SSE framing
    const aiEvents: RelayEvent[] = [];
    for await (const frame of gatewayClient.streamAi({ prompt: "Hi" })) {
      aiEvents.push(frame);
    }
    expect(aiEvents, "ai stream events + complete").toEqual([
      { event: { text: "Hello ", type: "delta" }, kind: "gateway-event" },
      { event: { text: "Hello world", type: "finish" }, kind: "gateway-event" },
      { kind: "gateway-complete" },
    ]);

    // Theme stream
    const themeEvents: RelayEvent[] = [];
    for await (const frame of gatewayClient.watchTheme()) {
      themeEvents.push(frame);
    }
    expect(themeEvents, "theme SSE events").toEqual([
      {
        event: { effective: "dark", mode: "dark", revision: 1 },
        kind: "gateway-event",
      },
      { kind: "gateway-complete" },
    ]);

    // Artifact watch with binding + after cursor, and artifactId + path
    const watchBinding = await relay.fetch(
      new Request(
        "http://module.local/_module/artifacts/watch?binding=b1&contentId=c1&digest=d1"
      )
    );
    expect(watchBinding).toBeDefined();
    if (watchBinding) {
      await collectSse(watchBinding);
    }
    const watchById = await relay.fetch(
      new Request(
        "http://module.local/_module/artifacts/watch?artifactId=a1&path=notes.md"
      )
    );
    if (watchById) {
      await collectSse(watchById);
    }
    expect(
      observes.filter((entry) => entry.alias === "watch").map((e) => e.input),
      "watch query inputs"
    ).toEqual([
      { after: { contentId: "c1", digest: "d1" }, binding: "b1" },
      { artifactId: "a1", path: "notes.md" },
    ]);

    // Optional execution routes for Documents workflows view
    const execStart = await relay.fetch(
      new Request("http://module.local/_module/execution", {
        body: JSON.stringify({ alias: "start", input: { workflow: "w1" } }),
        headers: { "content-type": "application/json; charset=utf-8" },
        method: "POST",
      })
    );
    expect(await execStart?.json(), "execution relay call").toEqual({
      ok: true,
      output: { echoed: "start", input: { workflow: "w1" } },
    });
    const execWatch = await relay.fetch(
      new Request("http://module.local/_module/execution/watch?execution=run-9")
    );
    if (execWatch) {
      const frames = await collectSse(execWatch);
      expect(frames[0], "execution watch frame").toEqual({
        event: { alias: "runs", input: { execution: "run-9" } },
        kind: "gateway-event",
      });
    }
  });

  it("forwards request abort, calls iterator.return(), handles already-aborted requests, and frames errors", async () => {
    let observeCalls = 0;
    let observedSignalAborted = false;
    let iteratorReturned = false;
    const pendingNext = createDeferred<IteratorResult<unknown>>();

    const client: GatewayClient = {
      async call() {
        throw Object.assign(new Error("Denied by Works"), {
          code: "unauthorized",
        });
      },
      observe(alias, _input, options) {
        observeCalls += 1;
        options?.signal?.addEventListener("abort", () => {
          observedSignalAborted = true;
        });
        if (alias === "agentStream") {
          return {
            [Symbol.asyncIterator]() {
              return {
                next: () =>
                  Promise.reject(
                    Object.assign(new Error("Budget blown"), {
                      code: "capacity-exceeded",
                    })
                  ),
              };
            },
          };
        }
        return {
          [Symbol.asyncIterator]() {
            return {
              next() {
                return pendingNext.promise;
              },
              async return() {
                iteratorReturned = true;
                pendingNext.resolve({ done: true, value: undefined });
                return { done: true, value: undefined };
              },
            };
          },
        };
      },
    };

    const relay = createTestRelay(client);

    // Already-aborted request never invokes client.observe
    const preAborted = new AbortController();
    preAborted.abort();
    const preAbortedRes = await relay.fetch(
      new Request("http://module.local/_module/ai/stream", {
        body: JSON.stringify({ prompt: "ignored" }),
        headers: { "content-type": "application/json" },
        method: "POST",
        signal: preAborted.signal,
      })
    );
    expect(preAbortedRes, "already-aborted response").toBeDefined();
    expect(observeCalls, "already-aborted request skips observe").toBe(0);

    // Abort mid-stream withdraws pending observation and invokes iterator.return()
    const abortCtrl = new AbortController();
    const streamRes = await relay.fetch(
      new Request("http://module.local/_module/ai/stream", {
        body: JSON.stringify({ prompt: "wait for approval" }),
        headers: { "content-type": "application/json" },
        method: "POST",
        signal: abortCtrl.signal,
      })
    );
    expect(streamRes).toBeDefined();
    const reader = streamRes?.body?.getReader();
    const reading = reader?.read();
    abortCtrl.abort();
    await reading;
    expect(observedSignalAborted, "gateway signal aborted").toBe(true);
    expect(iteratorReturned, "iterator.return called on abort").toBe(true);
    reader?.releaseLock();

    // Error event framing on stream failure
    const errRes = await relay.fetch(
      new Request(
        "http://module.local/_module/agents/stream?execution=exec-err"
      )
    );
    expect(errRes).toBeDefined();
    if (errRes) {
      const frames = await collectSse(errRes);
      expect(frames, "gateway-error SSE frame").toEqual([
        {
          code: "capacity-exceeded",
          kind: "gateway-error",
          message: "Budget blown",
        },
      ]);
    }

    // Transport-closed when client is undefined
    const disconnectedRelay = createTestRelay(undefined);
    const closedCall = await disconnectedRelay.fetch(
      new Request("http://module.local/_module/artifacts", {
        body: JSON.stringify({ alias: "binding", input: {} }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })
    );
    expect(await closedCall?.json(), "transport-closed call").toMatchObject({
      code: "transport-closed",
      ok: false,
    });

    const closedStream = await disconnectedRelay.fetch(
      new Request("http://module.local/_module/theme")
    );
    if (closedStream) {
      const frames = await collectSse(closedStream);
      expect(frames[0], "transport-closed SSE error").toMatchObject({
        code: "transport-closed",
        kind: "gateway-error",
      });
    }

    // Malformed SSE frame yields gateway-error
    const malformedResponse = new Response("data: {not-valid-json\n\n", {
      headers: { "content-type": "text/event-stream" },
    });
    const malformed = await collectSse(malformedResponse);
    expect(malformed, "malformed SSE frame reported as error").toEqual([
      {
        code: "malformed-event",
        kind: "gateway-error",
        message: "Malformed SSE JSON payload",
      },
    ]);

    // GatewayRelayError preserves code
    const err = new GatewayRelayError("unauthorized", "Denied");
    expect(err.code).toBe("unauthorized");
    expect(err.name).toBe("GatewayRelayError");
  });

  it("rejects non-JSON content-type on POST relay endpoints for CSRF hardening", async () => {
    const client: GatewayClient = {
      async call() {
        return { ok: true };
      },
      observe() {
        return {
          async *[Symbol.asyncIterator]() {
            yield { text: "ok", type: "finish" };
          },
        };
      },
    };
    const relay = createTestRelay(client);

    const endpoints = [
      ["/_module/artifacts", { alias: "binding", input: {} }],
      ["/_module/agents/run", { prompt: "Hi", request: "r1" }],
      ["/_module/agents/cancel", { request: "r1" }],
      ["/_module/ai/stream", { prompt: "Hi" }],
      ["/_module/execution", { alias: "start", input: {} }],
    ] as const;

    for (const [path, payload] of endpoints) {
      const missingHeader = await relay.fetch(
        new Request(`http://module.local${path}`, {
          body: JSON.stringify(payload),
          method: "POST",
        })
      );
      expect(missingHeader?.status, `${path} missing content-type -> 415`).toBe(
        415
      );
      expect(
        await missingHeader?.json(),
        `${path} missing content-type payload`
      ).toEqual({
        code: "invalid-input",
        message: "Expected application/json",
        ok: false,
      });

      const wrongHeader = await relay.fetch(
        new Request(`http://module.local${path}`, {
          body: JSON.stringify(payload),
          headers: { "content-type": "text/plain" },
          method: "POST",
        })
      );
      expect(wrongHeader?.status, `${path} text/plain -> 415`).toBe(415);
    }
  });
});
