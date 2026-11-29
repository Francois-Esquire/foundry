import type { ContentId } from "@foundry/artifacts";
import { describe, expect, it, vi } from "vitest";
import {
  installationIdSchema,
  moduleIdSchema,
  runtimeInstanceIdSchema,
} from "../domain";
import {
  advanceGatewayHeartbeat,
  completeGatewayRequest,
  createGatewaySessionState,
  dispatchGatewayInvocation,
  processProgramFrame,
} from "../gateway/frame-processor";
import { createModuleGateway } from "../gateway/module-gateway";
import type {
  ModuleGatewayHostFrame,
  ModuleGatewayRuntimeDispatcher,
  ModuleRuntimeIdentity,
  ModuleTransport,
} from "../gateway/types";
import { createCloudModuleFixture } from "./helpers/cloud-runtime";

describe("Stateless Gateway frame processor and session close draining", () => {
  it("drives invocations, does not poison seenRequestIds on capacity-exceeded, enforces bounded FIFO eviction, heartbeats, and JSON hibernation", async () => {
    let state = createGatewaySessionState("runtime");
    const opts = { maximumInFlight: 1, maximumSeenRequestIds: 2 };

    let step = processProgramFrame(
      state,
      {
        alias: "echo",
        id: "req-1",
        input: { x: 1 },
        kind: "invoke",
        mode: "unary",
      },
      opts
    );
    ({ state } = step);
    expect(step.effects).toEqual([
      {
        kind: "invoke",
        request: {
          alias: "echo",
          id: "req-1",
          input: { x: 1 },
          kind: "invoke",
          mode: "unary",
        },
      },
    ]);

    state = JSON.parse(JSON.stringify(state)) as typeof state;

    step = processProgramFrame(
      state,
      { alias: "echo", id: "req-1", input: {}, kind: "invoke", mode: "unary" },
      opts
    );
    expect(step.effects).toEqual([
      {
        frame: {
          code: "duplicate-request",
          id: "req-1",
          kind: "failure",
          message: "Gateway request ID has already been used",
        },
        kind: "send",
      },
    ]);

    step = processProgramFrame(
      state,
      { alias: "echo", id: "req-2", input: {}, kind: "invoke", mode: "unary" },
      opts
    );
    ({ state } = step);
    expect(step.effects[0]).toMatchObject({
      frame: { code: "capacity-exceeded", id: "req-2", kind: "failure" },
      kind: "send",
    });
    expect(state.seenRequestIds).toEqual(["req-1"]);

    state = completeGatewayRequest(state, "req-1");
    step = processProgramFrame(
      state,
      { alias: "echo", id: "req-2", input: {}, kind: "invoke", mode: "unary" },
      opts
    );
    expect(step.effects[0]?.kind).toBe("invoke");
    state = completeGatewayRequest(step.state, "req-2");

    step = processProgramFrame(
      state,
      { alias: "echo", id: "req-3", input: {}, kind: "invoke", mode: "unary" },
      opts
    );
    state = completeGatewayRequest(step.state, "req-3");
    expect(state.seenRequestIds).toEqual(["req-2", "req-3"]);

    const hb1 = advanceGatewayHeartbeat(state);
    expect(hb1.effects).toEqual([
      { frame: { kind: "heartbeat", sequence: 1 }, kind: "send" },
    ]);
    const acked = processProgramFrame(hb1.state, {
      kind: "heartbeat",
      sequence: 1,
    });
    expect(acked.state.missedHeartbeats).toBe(0);
    const miss1 = advanceGatewayHeartbeat(acked.state);
    const miss2 = advanceGatewayHeartbeat(miss1.state);
    const timedOut = advanceGatewayHeartbeat(miss2.state);
    expect(timedOut.effects).toEqual([
      {
        close: {
          code: "protocol-error",
          reason: "Gateway heartbeat timed out",
        },
        kind: "close",
      },
    ]);

    const sent: ModuleGatewayHostFrame[] = [];
    const dispatcher: ModuleGatewayRuntimeDispatcher = {
      dispatch: () => Promise.resolve({ mode: "unary", output: { ok: true } }),
      revoke: vi.fn(),
    };
    const runtime: ModuleRuntimeIdentity = {
      contentId: "c1" as ContentId,
      generation: 1,
      installationId: installationIdSchema.parse("inst-1"),
      runtimeInstanceId: runtimeInstanceIdSchema.parse("rt-1"),
    };
    await dispatchGatewayInvocation({
      binding: {
        capabilities: [],
        mode: "runtime",
        moduleId: moduleIdSchema.parse("mod-1"),
        runtime,
      },
      request: {
        alias: "echo",
        id: "req-1",
        input: { x: 1 },
        kind: "invoke",
        mode: "unary",
      },
      runtimeDispatcher: dispatcher,
      send: (frame) => {
        sent.push(frame);
        return Promise.resolve();
      },
      signal: new AbortController().signal,
    });
    expect(sent).toEqual([
      { id: "req-1", kind: "result", output: { ok: true } },
    ]);
  });

  it("drains tracked in-flight invocation work in DefaultModuleGatewaySession.close before resolving", async () => {
    const fixture = await createCloudModuleFixture({
      installationName: "gw-drain-inst",
      moduleName: "gw-drain-mod",
    });
    const invocationEntered = Promise.withResolvers<void>();
    const invocationRelease = Promise.withResolvers<void>();
    let invocationFinished = false;
    const dispatcher: ModuleGatewayRuntimeDispatcher = {
      dispatch: async ({ signal }) => {
        invocationEntered.resolve();
        await invocationRelease.promise;
        expect(signal.aborted).toBe(true);
        invocationFinished = true;
        return { mode: "unary", output: { done: true } };
      },
      revoke: vi.fn(),
    };
    const gateway = createModuleGateway({
      heartbeat: false,
      runtimeDispatcher: dispatcher,
      store: fixture.store,
    });

    const queue: unknown[] = [
      { kind: "ready", mode: "runtime", protocol: 1 },
      {
        alias: "slow",
        id: "req-drain-1",
        input: {},
        kind: "invoke",
        mode: "unary",
      },
    ];
    let waiting: ((res: IteratorResult<unknown>) => void) | undefined;
    let ended = false;
    const closed = Promise.withResolvers<void>();
    const end = () => {
      if (ended) {
        return;
      }
      ended = true;
      waiting?.({ done: true, value: undefined });
      waiting = undefined;
      closed.resolve();
    };
    const transport: ModuleTransport = {
      close: vi.fn(() => {
        end();
        return Promise.resolve();
      }),
      closed: closed.promise,
      incoming: {
        [Symbol.asyncIterator]() {
          return {
            next() {
              if (queue.length > 0) {
                return Promise.resolve({ done: false, value: queue.shift() });
              }
              if (ended) {
                return Promise.resolve({ done: true, value: undefined });
              }
              return new Promise((resolve) => {
                waiting = resolve;
              });
            },
            return() {
              end();
              return Promise.resolve({ done: true, value: undefined });
            },
          };
        },
      },
      send: vi.fn(() => Promise.resolve()),
    };

    const session = await gateway.connect({
      capabilities: fixture.version.manifest.capabilities,
      runtime: {
        contentId: fixture.version.contentId,
        generation: fixture.installation.generation,
        installationId: fixture.installationId,
        runtimeInstanceId: runtimeInstanceIdSchema.parse("rt-drain-1"),
      },
      transport,
    });

    await invocationEntered.promise;

    let closeResolved = false;
    const closing1 = session.close("shutting down").then(() => {
      closeResolved = true;
    });
    const closing2 = session.close("duplicate close");

    await Promise.resolve();
    await Promise.resolve();
    expect(closeResolved).toBe(false);

    invocationRelease.resolve();
    await Promise.all([closing1, closing2]);
    expect(invocationFinished).toBe(true);
    expect(closeResolved).toBe(true);
  });
});
