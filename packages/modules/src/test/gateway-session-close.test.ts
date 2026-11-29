import { describe, expect, it, vi } from "vitest";
import {
  createDisabledInstallation,
  defineModule,
  defineModuleVersion,
  installationIdSchema,
  moduleIdSchema,
  runtimeInstanceIdSchema,
} from "../domain";
import { ModuleGatewayContractError } from "../gateway/catalog";
import { createModuleGateway } from "../gateway/module-gateway";
import type {
  ModuleGatewayRuntimeDispatcher,
  ModuleRuntimeIdentity,
  ModuleTransport,
} from "../gateway/types";
import { Modules } from "../modules";
import { moduleFixture } from "./helpers/module-fixture";

const manifest = {
  capabilities: [],
  compatibility: { gateway: "1", runtime: "bun@1" },
  format: "foundry.module/1",
  program: { entry: "outputs/program/server.js" },
  views: { home: { path: "/" } },
} as const;

const invoke = {
  alias: "agent",
  id: "request-1",
  input: {},
  kind: "invoke" as const,
  mode: "unary" as const,
};

interface UnaryResult {
  readonly mode: "unary";
  readonly output: unknown;
}

describe("Module Gateway session close", () => {
  it("resolves close and closed within closeTimeoutMs when a dispatch ignores its signal", async () => {
    const fixture = await createFixture();
    const pending = Promise.withResolvers<UnaryResult>();
    const dispatch = vi.fn<ModuleGatewayRuntimeDispatcher["dispatch"]>(
      () => pending.promise
    );
    const gateway = createModuleGateway({
      closeTimeoutMs: 20,
      heartbeat: false,
      runtimeDispatcher: { dispatch, revoke: vi.fn() },
      store: fixture.store,
    });
    const transport = new ControlledTransport();
    transport.push({ kind: "ready", mode: "runtime", protocol: 1 });
    const session = await gateway.connect({
      capabilities: fixture.capabilities,
      runtime: fixture.runtime,
      transport,
    });
    transport.push(invoke);
    await vi.waitFor(() => {
      expect(dispatch).toHaveBeenCalledOnce();
    });

    await session.close("done");
    await expect(session.closed).resolves.toEqual({
      code: "requested",
      reason: "done",
    });

    const sentBeforeLateResult = transport.send.mock.calls.length;
    pending.resolve({ mode: "unary", output: { late: true } });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(transport.send.mock.calls.length).toBe(sentBeforeLateResult);
  });

  it("resolves closed on heartbeat timeout when a dispatch never settles", async () => {
    const fixture = await createFixture();
    const dispatch = vi.fn<ModuleGatewayRuntimeDispatcher["dispatch"]>(
      () => new Promise<UnaryResult>(() => undefined)
    );
    const gateway = createModuleGateway({
      closeTimeoutMs: 20,
      heartbeatIntervalMs: 5,
      runtimeDispatcher: { dispatch, revoke: vi.fn() },
      store: fixture.store,
    });
    const transport = new ControlledTransport();
    transport.push({ kind: "ready", mode: "runtime", protocol: 1 });
    const session = await gateway.connect({
      capabilities: fixture.capabilities,
      runtime: fixture.runtime,
      transport,
    });
    transport.push(invoke);
    await vi.waitFor(() => {
      expect(dispatch).toHaveBeenCalledOnce();
    });

    await expect(session.closed).resolves.toEqual({
      code: "protocol-error",
      reason: "Gateway heartbeat timed out",
    });
  });

  it("runs one teardown when an abort listener closes the session again", async () => {
    const fixture = await createFixture();
    let reentrant: Promise<void> | undefined;
    const dispatch = vi.fn<ModuleGatewayRuntimeDispatcher["dispatch"]>(
      ({ signal }) =>
        new Promise<UnaryResult>((resolve) => {
          signal.addEventListener("abort", () => {
            reentrant = session.close("again");
            resolve({ mode: "unary", output: {} });
          });
        })
    );
    const gateway = createModuleGateway({
      heartbeat: false,
      runtimeDispatcher: { dispatch, revoke: vi.fn() },
      store: fixture.store,
    });
    const transport = new ControlledTransport();
    transport.push({ kind: "ready", mode: "runtime", protocol: 1 });
    const session = await gateway.connect({
      capabilities: fixture.capabilities,
      runtime: fixture.runtime,
      transport,
    });
    transport.push(invoke);
    await vi.waitFor(() => {
      expect(dispatch).toHaveBeenCalledOnce();
    });

    await session.close("first");
    await reentrant;
    expect(transport.close).toHaveBeenCalledOnce();
    await expect(session.closed).resolves.toEqual({
      code: "requested",
      reason: "first",
    });
  });

  it("admits no invocation that arrives after close starts", async () => {
    const fixture = await createFixture();
    const dispatch = vi.fn<ModuleGatewayRuntimeDispatcher["dispatch"]>(() =>
      Promise.resolve({ mode: "unary" as const, output: {} })
    );
    const gateway = createModuleGateway({
      heartbeat: false,
      runtimeDispatcher: { dispatch, revoke: vi.fn() },
      store: fixture.store,
    });
    const transport = new ControlledTransport({ holdClose: true });
    transport.push({ kind: "ready", mode: "runtime", protocol: 1 });
    const session = await gateway.connect({
      capabilities: fixture.capabilities,
      runtime: fixture.runtime,
      transport,
    });
    await new Promise((resolve) => setTimeout(resolve, 5));

    const closing = session.close("done");
    await vi.waitFor(() => {
      expect(transport.close).toHaveBeenCalledOnce();
    });
    transport.push(invoke);
    await new Promise((resolve) => setTimeout(resolve, 5));
    transport.releaseClose();
    await closing;

    expect(dispatch).not.toHaveBeenCalled();
  });

  it("bounds iterator return after the transport fails to close", async () => {
    const fixture = await createFixture();
    const gateway = createModuleGateway({
      closeTimeoutMs: 20,
      heartbeat: false,
      store: fixture.store,
    });
    const transport = new ControlledTransport({ failClose: true });
    transport.push({ kind: "ready", mode: "runtime", protocol: 1 });
    const session = await gateway.connect({
      capabilities: fixture.capabilities,
      runtime: fixture.runtime,
      transport,
    });

    await expect(session.close("done")).rejects.toThrow("close failed");
    await expect(session.closed).resolves.toEqual({
      code: "requested",
      reason: "done",
    });
  });

  it("resolves closed within closeTimeoutMs when transport close never settles", async () => {
    const fixture = await createFixture();
    const gateway = createModuleGateway({
      closeTimeoutMs: 20,
      heartbeat: false,
      store: fixture.store,
    });
    const transport = new ControlledTransport({ holdClose: true });
    transport.push({ kind: "ready", mode: "runtime", protocol: 1 });
    const session = await gateway.connect({
      capabilities: fixture.capabilities,
      runtime: fixture.runtime,
      transport,
    });

    await session.close("done");
    await expect(session.closed).resolves.toEqual({
      code: "requested",
      reason: "done",
    });
    transport.releaseClose();
  });

  it.each([0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])(
    "rejects closeTimeoutMs %s",
    async (closeTimeoutMs) => {
      const fixture = await createFixture();
      expect(() =>
        createModuleGateway({ closeTimeoutMs, store: fixture.store })
      ).toThrow(ModuleGatewayContractError);
    }
  );
});

async function createFixture() {
  const { artifact, content } = await moduleFixture();
  const module = defineModule({
    artifact,
    id: moduleIdSchema.parse("module-1"),
  });
  const version = defineModuleVersion({
    artifact,
    content,
    manifest,
    module,
  });
  const store = new Modules();
  await store.registerModule({ module });
  const installation = createDisabledInstallation({
    id: installationIdSchema.parse("installation-1"),
    now: Date.parse("2026-08-09T00:00:00.000Z"),
    version,
  });
  await store.createInstallation({
    id: installation.id,
    now: installation.createdAt,
    version,
  });
  const runtime: ModuleRuntimeIdentity = Object.freeze({
    contentId: version.contentId,
    generation: installation.generation,
    installationId: installation.id,
    runtimeInstanceId: runtimeInstanceIdSchema.parse("runtime-1"),
  });
  return { capabilities: version.manifest.capabilities, runtime, store };
}

class ControlledTransport implements ModuleTransport {
  readonly #frames: FrameQueue;
  readonly #closed = Promise.withResolvers<undefined>();
  readonly #release = Promise.withResolvers<undefined>();
  readonly #failClose: boolean;
  readonly #holdClose: boolean;
  readonly incoming: FrameQueue;
  readonly closed = this.#closed.promise;
  readonly send = vi.fn(() => Promise.resolve());
  readonly close = vi.fn(async (_reason: string) => {
    if (this.#failClose) {
      throw new Error("close failed");
    }
    if (this.#holdClose) {
      await this.#release.promise;
    }
    this.#frames.end();
    this.#closed.resolve(undefined);
  });

  constructor(
    options: { readonly failClose?: boolean; readonly holdClose?: boolean } = {}
  ) {
    this.#failClose = options.failClose ?? false;
    this.#holdClose = options.holdClose ?? false;
    this.#frames = new FrameQueue(this.#failClose);
    this.incoming = this.#frames;
  }

  push(frame: unknown): void {
    this.#frames.push(frame);
  }

  releaseClose(): void {
    this.#release.resolve(undefined);
  }
}

class FrameQueue implements AsyncIterableIterator<unknown> {
  readonly #queued: unknown[] = [];
  #waiting: ((result: IteratorResult<unknown>) => void) | undefined;
  #ended = false as boolean;
  readonly #hangOnReturn: boolean;

  constructor(hangOnReturn = false) {
    this.#hangOnReturn = hangOnReturn;
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<unknown> {
    return this;
  }

  next(): Promise<IteratorResult<unknown>> {
    const value = this.#queued.shift();
    if (value !== undefined) {
      return Promise.resolve({ done: false, value });
    }
    if (this.#ended) {
      return Promise.resolve({ done: true, value: undefined });
    }
    return new Promise((resolve) => {
      this.#waiting = resolve;
    });
  }

  return(): Promise<IteratorResult<unknown>> {
    if (this.#hangOnReturn) {
      return new Promise(() => undefined);
    }
    this.end();
    return Promise.resolve({ done: true, value: undefined });
  }

  push(value: unknown): void {
    if (this.#ended) {
      return;
    }
    const waiting = this.#waiting;
    if (waiting === undefined) {
      this.#queued.push(value);
      return;
    }
    this.#waiting = undefined;
    waiting({ done: false, value });
  }

  end(): void {
    if (this.#ended) {
      return;
    }
    this.#ended = true;
    const waiting = this.#waiting;
    this.#waiting = undefined;
    waiting?.({ done: true, value: undefined });
  }
}
