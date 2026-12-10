import {
  CliLineChannel,
  type CliProcess,
  JsonRpcError,
  JsonRpcPeer,
} from "@foundry/models";
import { describe, expect, it, vi } from "vitest";

interface FakePeerProcess {
  readonly child: CliProcess;
  readonly closeStdout: () => void;
  readonly emitExit: (exitCode?: number | null) => void;
  readonly emitStderr: (text: string) => void;
  readonly emitStdout: (text: string) => void;
  readonly emitStdoutBytes: (bytes: Uint8Array) => void;
  readonly killed: () => boolean;
  readonly written: Record<string, unknown>[];
}

function createFakePeerProcess(): FakePeerProcess {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8");
  const written: Record<string, unknown>[] = [];
  let buffer = "";
  let killed = false;
  let stdoutController!: ReadableStreamDefaultController<Uint8Array>;
  let stderrController!: ReadableStreamDefaultController<Uint8Array>;
  const exitDeferred = Promise.withResolvers<{
    readonly exitCode: number | null;
    readonly signal?: string | null;
  }>();

  const child: CliProcess = {
    exited: exitDeferred.promise,
    kill: () => {
      killed = true;
    },
    stderr: new ReadableStream<Uint8Array>({
      start(controller) {
        stderrController = controller;
      },
    }),
    stdin: new WritableStream<Uint8Array>({
      write(chunk) {
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (line.trim()) {
            written.push(JSON.parse(line) as Record<string, unknown>);
          }
        }
      },
    }),
    stdout: new ReadableStream<Uint8Array>({
      start(controller) {
        stdoutController = controller;
      },
    }),
  };

  return {
    child,
    closeStdout: () => stdoutController.close(),
    emitExit: (exitCode = 1) => exitDeferred.resolve({ exitCode }),
    emitStderr: (text) => stderrController.enqueue(encoder.encode(text)),
    emitStdout: (text) => stdoutController.enqueue(encoder.encode(text)),
    emitStdoutBytes: (bytes) => stdoutController.enqueue(bytes),
    killed: () => killed,
    written,
  };
}

describe("JsonRpcPeer guards", () => {
  it("fails closed with a redacted error on non-JSON lines and rejects in-flight requests", async () => {
    const fake = createFakePeerProcess();
    const closed: Error[] = [];
    const peer = new JsonRpcPeer(fake.child, {
      label: "Test peer",
      onClose: (error) => {
        closed.push(error);
      },
      signal: new AbortController().signal,
    });

    const pending = peer.request("echo", { value: 1 });
    fake.emitStdout("non-json-secret-payload\n");

    await expect(pending, "in-flight request rejects").rejects.toThrow(
      "Test peer emitted invalid JSON."
    );
    expect(closed, "onClose fires once").toHaveLength(1);
    expect(closed[0]?.message, "redacts raw line").not.toContain("secret");
    expect(fake.killed(), "kills misbehaving child").toBe(true);
    await peer.settled;
  });

  it("closes on oversized lines and rejects in-flight requests", async () => {
    const fake = createFakePeerProcess();
    const closed: Error[] = [];
    const peer = new JsonRpcPeer(fake.child, {
      label: "Bounded peer",
      maxLineBytes: 32,
      onClose: (error) => {
        closed.push(error);
      },
      signal: new AbortController().signal,
    });

    const pending = peer.request("ping", {});
    fake.emitStdoutBytes(new Uint8Array(33).fill(0x61));

    await expect(pending, "oversized frame rejects request").rejects.toThrow(
      "Bounded peer protocol line exceeded size limit."
    );
    expect(closed[0]?.message, "close error matches size limit").toBe(
      "Bounded peer protocol line exceeded size limit."
    );
    expect(fake.killed(), "kills oversized child").toBe(true);
    await peer.settled;
  });

  it("rejects in-flight requests on mid-request child exit and retains a bounded stderr tail", async () => {
    const fake = createFakePeerProcess();
    const peer = new JsonRpcPeer(fake.child, {
      label: "Failing peer",
      maxStderrBytes: 22,
      signal: new AbortController().signal,
    });

    const pending = peer.request("work", { step: 1 });
    fake.emitStderr("prefix-discarded-noise-");
    fake.emitStderr("fatal: boom on stderr\n");
    await new Promise((resolve) => setTimeout(resolve, 10));
    fake.emitExit(1);
    fake.closeStdout();

    const failure = await pending.then(
      () => undefined,
      (error: unknown) => error as Error
    );
    expect(failure, "request rejected on exit").toBeInstanceOf(Error);
    expect(failure?.message, "carries stderr tail").toContain(
      "Failing peer process exited."
    );
    expect(failure?.message, "retains trailing stderr bytes").toContain(
      "fatal: boom on stderr"
    );
    expect(failure?.message, "drops bytes beyond stderr cap").not.toContain(
      "prefix-discarded"
    );
    expect(peer.stderrTail, "stderrTail getter exposes bounded tail").toBe(
      "fatal: boom on stderr"
    );
    await peer.settled;

    const channelFake = createFakePeerProcess();
    const channelErrors: Error[] = [];
    const channel = new CliLineChannel(channelFake.child, {
      label: "Channel",
      maxLineBytes: 128,
      maxStderrBytes: 16,
      onClose: (error) => channelErrors.push(error),
      onLine: () => undefined,
      signal: new AbortController().signal,
    });
    channelFake.emitStderr("0123456789abcdefghij");
    await new Promise((resolve) => setTimeout(resolve, 10));
    channelFake.emitExit(2);
    channelFake.closeStdout();
    await channel.settled;
    expect(channel.stderrTail, "CliLineChannel retains last 16 bytes").toBe(
      "456789abcdefghij"
    );
    expect(channelErrors[0]?.message, "channel close includes tail").toContain(
      "456789abcdefghij"
    );
  });

  it("enforces opt-in timeouts without timing out requests that omit timeoutMs", async () => {
    const fake = createFakePeerProcess();
    const peer = new JsonRpcPeer(fake.child, {
      label: "Timed peer",
      signal: new AbortController().signal,
    });

    const unbounded = peer.request("long_running", { ok: true });
    const bounded = peer.request("quick", {}, { timeoutMs: 25 });

    await expect(bounded, "opt-in timeout rejects").rejects.toThrow(
      "Timed peer request quick timed out."
    );
    expect(peer.closed, "request timeout leaves peer open").toBe(false);

    await vi.waitFor(() => expect(fake.written).toHaveLength(2));
    fake.emitStdout(`${JSON.stringify({ id: 1, result: { done: true } })}\n`);
    await expect(
      unbounded,
      "unbounded request still resolves"
    ).resolves.toEqual({ done: true });
    peer.close();
    await peer.settled;
  });

  it("rejects RPC errors as typed JsonRpcError and supports bidirectional messaging", async () => {
    const fake = createFakePeerProcess();
    const incoming: {
      id?: string | number;
      method: string;
      params: Record<string, unknown>;
    }[] = [];
    const peer = new JsonRpcPeer(fake.child, {
      label: "Typed peer",
      onMessage: async (method, params, id) => {
        incoming.push({ ...(id === undefined ? {} : { id }), method, params });
        if (id !== undefined && method === "host/ping") {
          peer.respond(id, { pong: true });
        }
        if (id !== undefined && method === "host/fail") {
          peer.respondError(id, {
            code: -32_602,
            data: { field: "x" },
            message: "Invalid params",
          });
        }
      },
      signal: new AbortController().signal,
    });

    const rejected = peer.request("bad/method", { x: 1 });
    await vi.waitFor(() => expect(fake.written).toHaveLength(1));
    fake.emitStdout(
      `${JSON.stringify({
        error: { code: -32_602, data: { field: "x" }, message: "Bad params" },
        id: 1,
      })}\n`
    );

    const error = await rejected.then(
      () => undefined,
      (caught: unknown) => caught
    );
    expect(error, "instance of JsonRpcError").toBeInstanceOf(JsonRpcError);
    expect(error, "carries code, message, and data").toMatchObject({
      code: -32_602,
      data: { field: "x" },
      message: "Bad params",
    });

    peer.notify("client/ready", { v: 1 });
    fake.emitStdout(
      `${JSON.stringify({ id: "req-1", method: "host/ping", params: { n: 1 } })}\n`
    );
    fake.emitStdout(
      `${JSON.stringify({ id: "req-2", method: "host/fail", params: {} })}\n`
    );

    await vi.waitFor(() => expect(fake.written).toHaveLength(4));
    expect(
      fake.written.slice(1),
      "outbound notify, respond, respondError"
    ).toEqual([
      { method: "client/ready", params: { v: 1 } },
      { id: "req-1", result: { pong: true } },
      {
        error: {
          code: -32_602,
          data: { field: "x" },
          message: "Invalid params",
        },
        id: "req-2",
      },
    ]);
    expect(incoming, "incoming requests delivered in order").toEqual([
      { id: "req-1", method: "host/ping", params: { n: 1 } },
      { id: "req-2", method: "host/fail", params: {} },
    ]);

    peer.close();
    peer.close();
    await peer.settled;
  });
});
