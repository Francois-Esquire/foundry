import { describe, expect, it, vi } from "vitest";
import { AppServerConnection } from "../../providers/codex/app-server";
import {
  CliLineChannel,
  type CliProcess,
} from "../../providers/harness/cli-process";
import {
  JsonRpcError,
  JsonRpcPeer,
  JsonRpcTimeoutError,
} from "../../providers/harness/json-rpc";
import { PiRpc } from "../../providers/pi/rpc";

interface FakePeerProcess {
  readonly child: CliProcess;
  readonly closeStdout: () => void;
  readonly emitExit: (exitCode?: number | null) => void;
  readonly emitStderr: (text: string) => void;
  readonly emitStdout: (text: string) => void;
  readonly emitStdoutBytes: (bytes: Uint8Array) => void;
  readonly errorStdout: (error: Error) => void;
  readonly failNextWrite: (error: Error) => void;
  readonly holdNextWrite: () => PromiseWithResolvers<void>;
  readonly killed: () => boolean;
  readonly written: Record<string, unknown>[];
}

function createFakePeerProcess(): FakePeerProcess {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8");
  const written: Record<string, unknown>[] = [];
  let buffer = "";
  let killed = false;
  let nextWriteError: Error | undefined;
  let nextWriteGate: PromiseWithResolvers<void> | undefined;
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
      async write(chunk) {
        if (nextWriteGate) {
          const gate = nextWriteGate;
          nextWriteGate = undefined;
          await gate.promise;
        }
        if (nextWriteError) {
          const error = nextWriteError;
          nextWriteError = undefined;
          throw error;
        }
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
    errorStdout: (error) => stdoutController.error(error),
    failNextWrite: (error) => {
      nextWriteError = error;
    },
    holdNextWrite: () => {
      const gate = Promise.withResolvers<void>();
      nextWriteGate = gate;
      return gate;
    },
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

  it("withholds raw stderr from close and request errors while keeping a bounded stderrTail getter", async () => {
    const secret = "Authorization: Bearer synthetic-review-secret";
    const fake = createFakePeerProcess();
    const closed: Error[] = [];
    const peer = new JsonRpcPeer(fake.child, {
      label: "Failing peer",
      maxStderrBytes: 45,
      onClose: (error) => {
        closed.push(error);
      },
      signal: new AbortController().signal,
    });

    const pending = peer.request("work", { step: 1 });
    fake.emitStderr("prefix-discarded-noise-");
    fake.emitStderr(`${secret}\n`);
    await new Promise((resolve) => setTimeout(resolve, 10));
    fake.emitExit(1);
    fake.closeStdout();

    const failure = await pending.then(
      () => undefined,
      (error: unknown) => error as Error
    );
    expect(failure, "request rejected on exit").toBeInstanceOf(Error);
    expect(failure?.message, "request rejection uses safe exit message").toBe(
      "Failing peer process exited."
    );
    expect(
      failure?.message,
      "raw stderr absent from rejected request error"
    ).not.toContain("synthetic-review-secret");
    expect(
      closed[0]?.message,
      "raw stderr absent from close error"
    ).not.toContain("synthetic-review-secret");
    expect(peer.stderrTail, "stderrTail getter exposes bounded tail").toContain(
      "synthetic-review-secret"
    );
    expect(peer.stderrTail, "drops bytes beyond stderr cap").not.toContain(
      "prefix-discarded"
    );
    await peer.settled;

    const channelFake = createFakePeerProcess();
    const channelErrors: Error[] = [];
    const channel = new CliLineChannel(channelFake.child, {
      label: "Channel",
      maxLineBytes: 128,
      maxStderrBytes: 24,
      onClose: (error) => channelErrors.push(error),
      onLine: () => undefined,
      signal: new AbortController().signal,
    });
    channelFake.emitStderr(`prefix-${secret}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
    channelFake.emitExit(2);
    channelFake.closeStdout();
    await channel.settled;
    expect(channel.stderrTail, "CliLineChannel retains last 24 bytes").toBe(
      secret.slice(-24).trim()
    );
    expect(channelErrors[0]?.message, "channel close error is safe").toBe(
      "Channel process exited."
    );
    expect(
      channelErrors[0]?.message,
      "channel close error excludes raw stderr"
    ).not.toContain("synthetic-review-secret");
  });

  it("withholds raw stderr from Codex AppServerConnection and PiRpc failures", async () => {
    const secret = "Authorization: Bearer synthetic-review-secret";

    const codexFake = createFakePeerProcess();
    const codexClosed: Error[] = [];
    const codex = new AppServerConnection(
      codexFake.child,
      new AbortController().signal,
      async () => undefined,
      (error) => {
        codexClosed.push(error);
      }
    );
    const codexPending = codex.request("turn/start", {});
    codexFake.emitStderr(`${secret}\n`);
    await new Promise((resolve) => setTimeout(resolve, 10));
    codexFake.errorStdout(new Error("stdout broke"));

    const codexError = await codexPending.then(
      () => undefined,
      (error: unknown) => error as Error
    );
    expect(
      codexError?.message,
      "codex request error redacts stderr"
    ).not.toContain("synthetic-review-secret");
    expect(
      codexClosed[0]?.message,
      "codex close error redacts stderr"
    ).not.toContain("synthetic-review-secret");

    const piFake = createFakePeerProcess();
    const piClosed: Error[] = [];
    const pi = new PiRpc(
      piFake.child,
      new AbortController().signal,
      async () => undefined,
      (error) => {
        piClosed.push(error);
      }
    );
    const piPending = pi.request("prompt", { message: "hi" });
    piFake.emitStderr(`${secret}\n`);
    await new Promise((resolve) => setTimeout(resolve, 10));
    piFake.emitExit(1);
    piFake.closeStdout();

    const piError = await piPending.then(
      () => undefined,
      (error: unknown) => error as Error
    );
    expect(piError?.message, "pi request error redacts stderr").not.toContain(
      "synthetic-review-secret"
    );
    expect(piClosed[0]?.message, "pi close error redacts stderr").not.toContain(
      "synthetic-review-secret"
    );
  });

  it("rejects cleanly on serialization errors without throwing synchronously or leaking timers", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const fake = createFakePeerProcess();
      const peer = new JsonRpcPeer(fake.child, {
        label: "Serialize peer",
        signal: new AbortController().signal,
      });

      const pending = peer.request(
        "serialize",
        { value: 1n },
        { timeoutMs: 5 }
      );
      await expect(
        pending,
        "serialization error rejects promise"
      ).rejects.toThrow(TypeError);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled, "zero unhandled rejections").toEqual([]);
      expect(fake.written, "unserializable request never written").toEqual([]);
      expect(peer.closed, "peer remains open").toBe(false);

      const followUp = peer.request("ok", { value: 2 });
      await vi.waitFor(() => expect(fake.written).toHaveLength(1));
      const requestId = fake.written[0]?.id;
      fake.emitStdout(
        `${JSON.stringify({ error: null, id: requestId, result: { ok: true } })}\n`
      );
      await expect(
        followUp,
        "error: null response resolves cleanly"
      ).resolves.toEqual({ ok: true });

      peer.close();
      await peer.settled;
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("enforces opt-in typed timeouts without timing out requests that omit timeoutMs", async () => {
    const fake = createFakePeerProcess();
    const peer = new JsonRpcPeer(fake.child, {
      label: "Timed peer",
      signal: new AbortController().signal,
    });

    const unbounded = peer.request("long_running", { ok: true });
    const bounded = peer.request("quick", {}, { timeoutMs: 25 });

    const timeoutError = await bounded.then(
      () => undefined,
      (error: unknown) => error
    );
    expect(timeoutError, "typed JsonRpcTimeoutError").toBeInstanceOf(
      JsonRpcTimeoutError
    );
    expect(timeoutError, "timeout carries method and message").toMatchObject({
      message: "Timed peer request quick timed out.",
      method: "quick",
    });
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

  it("propagates PiRpc.send backpressure, close/write rejections, and closes on JsonRpcTimeoutError", async () => {
    const orderedFake = createFakePeerProcess();
    const orderedRpc = new PiRpc(
      orderedFake.child,
      new AbortController().signal,
      async () => undefined,
      () => undefined
    );
    const gate = orderedFake.holdNextWrite();
    const settledOrder: string[] = [];
    const first = orderedRpc
      .send({ seq: 1, type: "extension_ui_response" })
      .then(() => {
        settledOrder.push("first");
      });
    const second = orderedRpc
      .send({ seq: 2, type: "extension_ui_response" })
      .then(() => {
        settledOrder.push("second");
      });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(
      orderedFake.written,
      "second write waits for blocked first write"
    ).toEqual([]);
    gate.resolve();
    await Promise.all([first, second]);
    expect(settledOrder, "writes resolve in order").toEqual([
      "first",
      "second",
    ]);
    expect(orderedFake.written, "messages delivered in order").toEqual([
      { seq: 1, type: "extension_ui_response" },
      { seq: 2, type: "extension_ui_response" },
    ]);

    orderedRpc.close();
    await expect(
      orderedRpc.send({ type: "extension_ui_response" }),
      "send rejects after close"
    ).rejects.toThrow("Pi connection is closed.");

    const failFake = createFakePeerProcess();
    const failRpc = new PiRpc(
      failFake.child,
      new AbortController().signal,
      async () => undefined,
      () => undefined
    );
    failFake.failNextWrite(new Error("EPIPE"));
    await expect(
      failRpc.send({ type: "extension_ui_response" }),
      "send rejects on stdin write failure"
    ).rejects.toThrow("EPIPE");

    vi.useFakeTimers();
    try {
      const timeoutFake = createFakePeerProcess();
      const timeoutClosed: Error[] = [];
      const timeoutRpc = new PiRpc(
        timeoutFake.child,
        new AbortController().signal,
        async () => undefined,
        (error) => {
          timeoutClosed.push(error);
        }
      );
      const timed = timeoutRpc.request("prompt", { message: "slow" });
      const rejection = timed.then(
        () => undefined,
        (caught: unknown) => caught as Error
      );
      await vi.advanceTimersByTimeAsync(30_000);
      const timeoutError = await rejection;
      expect(timeoutError?.message, "PiRpc maps timeout error").toBe(
        "Pi command prompt timed out."
      );
      expect(timeoutClosed, "PiRpc closes connection on timeout").toHaveLength(
        1
      );
      expect(timeoutClosed[0]?.message, "close error matches timeout").toBe(
        "Pi command prompt timed out."
      );
      expect(timeoutFake.killed(), "child killed on timeout").toBe(true);
    } finally {
      vi.useRealTimers();
    }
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
          await peer.respond(id, { pong: true });
        }
        if (id !== undefined && method === "host/fail") {
          await peer.respondError(id, {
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

    await peer.notify("client/ready", { v: 1 });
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

  it("validates maxStderrBytes before locking streams and preserves zero as opt-out", async () => {
    for (const invalid of [Number.NaN, -1, 2.5, Number.POSITIVE_INFINITY]) {
      const fake = createFakePeerProcess();
      expect(
        () =>
          new CliLineChannel(fake.child, {
            label: "Invalid stderr limit",
            maxLineBytes: 128,
            maxStderrBytes: invalid,
            onClose: () => undefined,
            onLine: () => undefined,
            signal: new AbortController().signal,
          }),
        `rejects maxStderrBytes=${String(invalid)}`
      ).toThrow(RangeError);
      expect(fake.child.stdout.locked, "stdout unlocked on error").toBe(false);
      expect(fake.child.stdin.locked, "stdin unlocked on error").toBe(false);
      expect(fake.child.stderr?.locked, "stderr unlocked on error").toBe(false);
    }

    const optOutFake = createFakePeerProcess();
    const optOutChannel = new CliLineChannel(optOutFake.child, {
      label: "Zero stderr limit",
      maxLineBytes: 128,
      maxStderrBytes: 0,
      onClose: () => undefined,
      onLine: () => undefined,
      signal: new AbortController().signal,
    });
    optOutFake.emitStderr("ignored stderr output\n");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(optOutChannel.stderrTail, "zero disables retention").toBe("");
    optOutChannel.close(new Error("done"));
    await optOutChannel.settled;
  });

  it("rejects requests when serialization closes the peer or stdin fails after exit while draining other responses", async () => {
    const abortController = new AbortController();
    const toJsonFake = createFakePeerProcess();
    const toJsonPeer = new JsonRpcPeer(toJsonFake.child, {
      label: "Serialize abort peer",
      signal: abortController.signal,
    });

    await expect(
      toJsonPeer.request("work", {
        toJSON() {
          abortController.abort();
          return { ok: true };
        },
      }),
      "rejects when toJSON closes peer"
    ).rejects.toThrow("Serialize abort peer connection is closed.");
    await toJsonPeer.settled;

    const drainFake = createFakePeerProcess();
    const drainPeer = new JsonRpcPeer(drainFake.child, {
      exitDrainTimeoutMs: 500,
      label: "Drain peer",
      signal: new AbortController().signal,
    });
    const first = drainPeer.request("first", {});
    await vi.waitFor(() => expect(drainFake.written).toHaveLength(1));

    drainFake.emitExit(0);
    await Promise.resolve();
    drainFake.failNextWrite(new Error("EPIPE"));

    await expect(
      drainPeer.request("second", {}),
      "rejected write settles immediately after exit"
    ).rejects.toThrow("Drain peer stdin transport failed.");

    drainFake.emitStdout(
      `${JSON.stringify({ id: 1, result: { ok: true } })}\n`
    );
    await expect(first, "earlier request still drains stdout").resolves.toEqual(
      { ok: true }
    );
    drainFake.closeStdout();
    await drainPeer.settled;

    const piFake = createFakePeerProcess();
    const pi = new PiRpc(
      piFake.child,
      new AbortController().signal,
      async () => undefined,
      () => undefined
    );
    piFake.emitExit(1);
    await Promise.resolve();
    piFake.failNextWrite(new Error("EPIPE"));
    await expect(
      pi.request("prompt", { message: "hi" }),
      "PiRpc fails promptly on post-exit write error"
    ).rejects.toThrow("Pi stdin transport failed.");
    pi.close();
  });

  it("detaches server-to-client request handlers from serial notification delivery without reordering notifications", async () => {
    const fake = createFakePeerProcess();
    const firstReqStarted = Promise.withResolvers<void>();
    const releaseFirstReq = Promise.withResolvers<void>();
    const releaseFirstNote = Promise.withResolvers<void>();
    const events: string[] = [];

    const peer = new JsonRpcPeer(fake.child, {
      label: "Concurrent peer",
      onMessage: async (method, params, id) => {
        if (id === "req-slow") {
          events.push("req-slow:start");
          firstReqStarted.resolve();
          await releaseFirstReq.promise;
          events.push("req-slow:end");
          await peer.respond(id, { ok: true });
          return;
        }
        if (id === "req-fast") {
          events.push("req-fast");
          await peer.respond(id, { fast: true });
          return;
        }
        const seq = String(params.seq ?? "");
        events.push(`note:${method}:${seq}:start`);
        if (seq === "1") {
          await releaseFirstNote.promise;
        }
        events.push(`note:${method}:${seq}:end`);
      },
      signal: new AbortController().signal,
    });

    fake.emitStdout(
      `${JSON.stringify({ id: "req-slow", method: "tool/call", params: {} })}\n`
    );
    await firstReqStarted.promise;

    fake.emitStdout(
      `${JSON.stringify({ method: "status", params: { seq: 1 } })}\n`
    );
    fake.emitStdout(
      `${JSON.stringify({ method: "status", params: { seq: 2 } })}\n`
    );
    fake.emitStdout(
      `${JSON.stringify({ id: "req-fast", method: "tool/call", params: {} })}\n`
    );

    await vi.waitFor(() => {
      expect(
        events,
        "first notification starts while slow request is blocked"
      ).toContain("note:status:1:start");
    });
    expect(
      events,
      "second notification waits for first notification in serial order"
    ).not.toContain("note:status:2:start");

    releaseFirstNote.resolve();
    await vi.waitFor(() => {
      expect(
        events,
        "notifications complete in order and second request runs while first request is still blocked"
      ).toEqual([
        "req-slow:start",
        "note:status:1:start",
        "note:status:1:end",
        "note:status:2:start",
        "note:status:2:end",
        "req-fast",
      ]);
    });

    releaseFirstReq.resolve();
    await vi.waitFor(() => {
      expect(events).toContain("req-slow:end");
    });
    peer.close();
    await peer.settled;
  });
});
