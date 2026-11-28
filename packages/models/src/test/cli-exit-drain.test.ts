import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type CliProcess,
  drainDeliveryOnExit,
} from "../providers/harness/cli-process";
import { PiRpc } from "../providers/pi/rpc";
import { vercelProvider } from "../providers/vercel";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("post-exit delivery draining & vercel custom auth bounds", () => {
  it("handles rejecting Pi delivery callbacks on EOF without unhandledRejection", async () => {
    const encoder = new TextEncoder();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const closed = Promise.withResolvers<Error>();
      const child: CliProcess = {
        exited: Promise.resolve({ exitCode: 0 }),
        kill: vi.fn(),
        stdin: new WritableStream<Uint8Array>(),
        stdout: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(`${JSON.stringify({ type: "extension_ui" })}\n`)
            );
            controller.close();
          },
        }),
      };

      const rpc = new PiRpc(
        child,
        new AbortController().signal,
        () => Promise.reject(new Error("receive boom")),
        (error) => closed.resolve(error)
      );

      await closed.promise;
      expect(rpc).toBeDefined();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("bounds post-exit delivery drain when a host callback hangs", async () => {
    const finished = Promise.withResolvers<void>();
    const never = new Promise<void>(() => undefined);
    const started = Date.now();
    drainDeliveryOnExit(
      never,
      new AbortController().signal,
      () => finished.resolve(),
      30
    );
    await finished.promise;
    expect(Date.now() - started).toBeLessThan(500);
  });

  it("preserves env auth for non-auth static headers and does not cut off generation fetch with timeoutMs", async () => {
    vi.stubEnv("AI_GATEWAY_API_KEY", "env-gateway-key");
    const seenHeaders: Headers[] = [];
    let seenSignal: AbortSignal | null | undefined;
    const provider = vercelProvider({
      config: {
        baseURL: "https://vc.test/v1",
        fetch: async (_input, init) => {
          seenHeaders.push(new Headers(init?.headers));
          seenSignal = init?.signal;
          await new Promise((resolve) => setTimeout(resolve, 50));
          return Response.json({
            content: [{ text: "streamed-ok", type: "text" }],
            finishReason: { raw: "stop", unified: "stop" },
            usage: {
              inputTokens: { noCache: 1, total: 1 },
              outputTokens: { text: 1, total: 1 },
            },
          });
        },
        headers: { "x-trace": "1" },
        timeoutMs: 25,
      },
      models: [{ id: "m", kind: "text", modelId: "m" }],
    });

    expect(provider.available).toBe(false);
    const result = await provider.languageModel("m").doGenerate({
      prompt: [{ content: [{ text: "hello", type: "text" }], role: "user" }],
    });
    expect(result.content).toEqual([{ text: "streamed-ok", type: "text" }]);
    expect(seenHeaders[0]?.get("authorization")).toBe("Bearer env-gateway-key");
    expect(seenHeaders[0]?.get("x-trace")).toBe("1");
    expect(seenSignal?.aborted ?? false).toBe(false);
  });
});
