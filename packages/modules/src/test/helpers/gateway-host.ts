import type { GrantId } from "@foundry/authorization";
import {
  createDisabledInstallation,
  defineModule,
  defineModuleVersion,
  installationIdSchema,
  MODULE_HOST_PRINCIPAL,
  Modules,
  moduleCapabilityScope,
  moduleIdSchema,
  moduleInstallationPrincipal,
  PORTABLE_SCHEMA_DIALECT,
  runtimeInstanceIdSchema,
} from "@foundry/modules";
import type {
  ModuleCapabilityInvocationContext,
  ModuleCapabilityProvider,
  ModuleCapabilitySchema,
  ModuleRuntimeIdentity,
  ModuleTransport,
} from "@foundry/modules/gateway";
import { moduleFixture } from "./module-fixture";

export const OBJECT_SCHEMA = Object.freeze({
  $schema: PORTABLE_SCHEMA_DIALECT,
  type: "object",
} as const);

export const PASS_THROUGH: ModuleCapabilitySchema<unknown> = {
  description: OBJECT_SCHEMA,
  parse: (value) => value,
};

export interface CapabilitySelection {
  readonly alias: string;
  readonly capability: string;
  readonly grant?: boolean;
  readonly version?: number;
}

const START = Date.parse("2026-08-09T00:00:00.000Z");

export async function runningInstallation(
  selections: readonly CapabilitySelection[],
  options: { readonly runtimeInstanceId?: string } = {}
) {
  const { artifact, content } = await moduleFixture();
  const module = defineModule({
    artifact,
    id: moduleIdSchema.parse("module-1"),
  });
  const version = defineModuleVersion({
    artifact,
    content,
    manifest: {
      capabilities: selections.map((selection) => ({
        alias: selection.alias,
        capability: selection.capability,
        reason: `Use ${selection.alias}.`,
        version: selection.version ?? 1,
      })),
      compatibility: { gateway: "1", runtime: "bun@1" },
      format: "foundry.module/1",
      program: { entry: "outputs/program/server.js" },
      views: {},
    },
    module,
  });
  const store = new Modules();
  await store.registerModule({ module });
  const initial = createDisabledInstallation({
    id: installationIdSchema.parse("installation-1"),
    now: START,
    version,
  });
  await store.createInstallation({
    id: initial.id,
    now: initial.createdAt,
    version,
  });
  const installation = await store.startInstallation({
    by: "user",
    expectedGeneration: 0,
    holder: "host",
    installationId: initial.id,
    leaseExpiresAt: null,
    now: START + 60_000,
  });
  const grants = new Map<string, GrantId>();
  for (const selection of selections) {
    if (selection.grant === false) {
      continue;
    }
    const grant = await store.authorization.grant({
      holder: {
        kind: "exact",
        principal: moduleInstallationPrincipal(installation.id),
      },
      requestedBy: MODULE_HOST_PRINCIPAL,
      scope: moduleCapabilityScope({
        capability: selection.capability,
        constraintsDigest: "digest",
        version: selection.version ?? 1,
      }),
    });
    grants.set(selection.capability, grant.id);
  }
  const runtime: ModuleRuntimeIdentity = Object.freeze({
    contentId: version.contentId,
    generation: installation.generation,
    installationId: installation.id,
    runtimeInstanceId: runtimeInstanceIdSchema.parse(
      options.runtimeInstanceId ?? "runtime-1"
    ),
  });
  const revoke = async (capability: string) => {
    const grantId = grants.get(capability);
    if (grantId === undefined) {
      throw new Error(`No Grant for ${capability}`);
    }
    await store.authorization.revoke(
      { grantId, kind: "grant" },
      "Module Grant was revoked"
    );
  };
  return {
    capabilities: version.manifest.capabilities,
    revoke,
    runtime,
    store,
  };
}

export function unaryProvider(
  capability: string,
  invoke: (
    input: unknown,
    context: ModuleCapabilityInvocationContext
  ) => Promise<unknown>,
  options: {
    readonly input?: ModuleCapabilitySchema<unknown>;
    readonly output?: ModuleCapabilitySchema<unknown>;
    readonly resolveConstraints?: ModuleCapabilityProvider["resolveConstraints"];
  } = {}
): ModuleCapabilityProvider {
  return {
    registration: {
      descriptor: {
        capability,
        documentation: `Unary ${capability}.`,
        input: OBJECT_SCHEMA,
        output: OBJECT_SCHEMA,
        version: 1,
      },
      input: options.input ?? PASS_THROUGH,
      invoke,
      mode: "unary",
      output: options.output ?? PASS_THROUGH,
    },
    resolveConstraints:
      options.resolveConstraints ??
      (() => Promise.resolve({ constraintsDigest: "digest" })),
  };
}

export function streamProvider(
  capability: string,
  invoke: (
    input: unknown,
    context: ModuleCapabilityInvocationContext
  ) => AsyncIterable<unknown>,
  options: {
    readonly resolveConstraints?: ModuleCapabilityProvider["resolveConstraints"];
  } = {}
): ModuleCapabilityProvider {
  return {
    registration: {
      descriptor: {
        capability,
        documentation: `Stream ${capability}.`,
        event: OBJECT_SCHEMA,
        input: OBJECT_SCHEMA,
        version: 1,
      },
      event: PASS_THROUGH,
      input: PASS_THROUGH,
      invoke,
      mode: "stream",
    },
    resolveConstraints:
      options.resolveConstraints ??
      (() => Promise.resolve({ constraintsDigest: "digest" })),
  };
}

export function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    const fail = () => reject(new Error("aborted"));
    if (signal.aborted) {
      fail();
    } else {
      signal.addEventListener("abort", fail, { once: true });
    }
  });
}

export function signalled<Value = void>() {
  const waiting = Promise.withResolvers<Value>();
  return { done: waiting.resolve, reached: waiting.promise };
}

export function trackedSignal(): {
  readonly abort: () => void;
  readonly listeners: () => number;
  readonly signal: AbortSignal;
} {
  const controller = new AbortController();
  const listeners = new Set<unknown>();
  const { signal } = controller;
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = (
    ...args: Parameters<AbortSignal["addEventListener"]>
  ) => {
    listeners.add(args[1]);
    add(...args);
  };
  signal.removeEventListener = (
    ...args: Parameters<AbortSignal["removeEventListener"]>
  ) => {
    listeners.delete(args[1]);
    remove(...args);
  };
  return {
    abort: () => controller.abort(),
    listeners: () => listeners.size,
    signal,
  };
}

type Frame = Record<string, unknown>;

export class RecordingTransport implements ModuleTransport {
  readonly sent: Frame[] = [];
  readonly closeReasons: string[] = [];
  readonly #frames = new FrameQueue();
  readonly #closed = Promise.withResolvers<void>();
  readonly #waiters: {
    readonly match: (frame: Frame) => boolean;
    readonly resolve: (frame: Frame) => void;
  }[] = [];
  readonly #closeFailure: unknown;
  readonly #deliver: ((frame: unknown) => void) | undefined;
  readonly #onClose: (() => void) | undefined;
  readonly incoming: AsyncIterable<unknown> = this.#frames;
  readonly closed = this.#closed.promise;

  constructor(
    options: {
      readonly closeFailure?: unknown;
      readonly deliver?: (frame: unknown) => void;
      readonly onClose?: () => void;
    } = {}
  ) {
    this.#closeFailure = options.closeFailure;
    this.#deliver = options.deliver;
    this.#onClose = options.onClose;
  }

  send(frame: unknown): Promise<void> {
    const record = frame as Frame;
    this.sent.push(record);
    this.#deliver?.(frame);
    for (const waiter of [...this.#waiters]) {
      if (waiter.match(record)) {
        this.#waiters.splice(this.#waiters.indexOf(waiter), 1);
        waiter.resolve(record);
      }
    }
    return Promise.resolve();
  }

  close(reason: string): Promise<void> {
    this.closeReasons.push(reason);
    this.#frames.end();
    this.#closed.resolve();
    this.#onClose?.();
    if (this.#closeFailure !== undefined) {
      return Promise.reject(this.#closeFailure);
    }
    return Promise.resolve();
  }

  push(frame: unknown): void {
    this.#frames.push(frame);
  }

  disconnect(): void {
    this.#frames.end();
    this.#closed.resolve();
  }

  signalClosed(): void {
    this.#closed.resolve();
  }

  next(match: (frame: Frame) => boolean): Promise<Frame> {
    const seen = this.sent.find(match);
    if (seen !== undefined) {
      return Promise.resolve(seen);
    }
    return new Promise((resolve) => {
      this.#waiters.push({ match, resolve });
    });
  }

  reply(id: string): Promise<Frame> {
    return this.next(
      (frame) =>
        frame.id === id &&
        (frame.kind === "result" ||
          frame.kind === "failure" ||
          frame.kind === "complete")
    );
  }

  framesFor(id: string): Frame[] {
    return this.sent.filter((frame) => frame.id === id);
  }
}

class FrameQueue implements AsyncIterableIterator<unknown> {
  readonly #queued: unknown[] = [];
  #waiting: ((result: IteratorResult<unknown>) => void) | undefined;
  #ended = false as boolean;

  [Symbol.asyncIterator](): AsyncIterableIterator<unknown> {
    return this;
  }

  next(): Promise<IteratorResult<unknown>> {
    if (this.#queued.length > 0) {
      return Promise.resolve({ done: false, value: this.#queued.shift() });
    }
    if (this.#ended) {
      return Promise.resolve({ done: true, value: undefined });
    }
    return new Promise((resolve) => {
      this.#waiting = resolve;
    });
  }

  return(): Promise<IteratorResult<unknown>> {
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

export function arrivals<Item>() {
  const items: Item[] = [];
  const waiters: ((item: Item) => void)[] = [];
  return {
    next(): Promise<Item> {
      if (items.length > 0) {
        return Promise.resolve(items.shift() as Item);
      }
      return new Promise((resolve) => {
        waiters.push(resolve);
      });
    },
    push(item: Item): void {
      const waiter = waiters.shift();
      if (waiter === undefined) {
        items.push(item);
      } else {
        waiter(item);
      }
    },
  };
}
