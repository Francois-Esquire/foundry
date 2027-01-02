import type { Page, PageInput } from "@foundry/core/pagination";
import {
  EVENTS,
  type EventSource,
  eventChannel,
} from "@foundry/events/binding";
import { asyncScope } from "@foundry/lib/async-scope";
import { trySync } from "@foundry/lib/errors";
import { KeyedQueue } from "@foundry/lib/keyed-queue";
import { INITIAL_REVISION } from "@foundry/lib/revision";
import { type Clock, systemClock } from "@foundry/lib/time";
import { ReentrantCallError } from "@foundry/lib/turns";
import { assertPositiveLimit, awaitWithSignal, isSignalAbort } from "./abort";
import type { WorkspaceChange } from "./catalog";
import { WorkspaceCatalog } from "./catalog";
import {
  InvalidWorkspaceInputError,
  WorkspaceConflictError,
  WorkspaceNotFoundError,
  WorkspaceSourceUnavailableError,
  WorkspaceSourceUnsupportedError,
} from "./errors";
import type {
  AnyWorkspaceExtension,
  CapabilitiesOf,
  RefOf,
  SourceCapabilitiesFor,
  WorkspaceIdentity,
  WorkspaceLifecycle,
} from "./extension";
import { observe } from "./observation";
import { initialEntries } from "./reconcile";
import type {
  WorkspaceEntryId,
  WorkspaceId,
  WorkspaceRegistration,
} from "./schema";
import type { WorkspaceSourceAdapter } from "./source-adapter";
import type { WorkspaceSelector, WorkspaceStore } from "./store";
import { MemoryWorkspaceStore } from "./store/memory";
import type { WorkspaceContext } from "./workspace";
import { RECONCILE, removeWorkspace, Workspace } from "./workspace";

export interface WorkspacesOptions {
  readonly clock?: Clock;
  readonly drainTimeoutMs?: number;
  readonly id?: () => string;
  readonly maxEntriesPerEvent?: number;
  readonly maxEventBytes?: number;
  readonly observe?: boolean;
  readonly onError?: (error: unknown) => void;
  readonly store?: WorkspaceStore;
  readonly waitUntil?: (promise: Promise<unknown>) => void;
}

export interface DrainOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface OpenWorkspaceOptions {
  readonly observe?: boolean;
  readonly signal?: AbortSignal;
}

export interface LoadWorkspaceOptions extends OpenWorkspaceOptions {
  readonly reconcile?: boolean;
}

interface OpenIntent {
  readonly observe: boolean;
  readonly reconcile: boolean;
  readonly signal: AbortSignal | undefined;
}

type ChangeListener = (change: WorkspaceChange) => void | Promise<void>;

interface ComposedWorkspace<
  Extensions extends readonly AnyWorkspaceExtension[],
> {
  readonly adapter: WorkspaceSourceAdapter;
  readonly hooks: readonly WorkspaceLifecycle[];
  readonly sourceOwner: AnyWorkspaceExtension;
  readonly workspace: Workspace & CapabilitiesOf<Extensions>;
}

interface MatchedExtensions {
  readonly matched: readonly AnyWorkspaceExtension[];
  readonly sourceOwner: AnyWorkspaceExtension;
}

interface StartingWorkspace {
  aborting?: Promise<void>;
  active: boolean;
  readonly cleanups: (() => Promise<void> | void)[];
  closed: boolean;
  readonly opening?: Promise<unknown>;
  readonly workspace: Workspace;
}

interface StartupScopeEntry {
  readonly id: WorkspaceId;
  readonly owner: object;
}

const startupScope = asyncScope<StartupScopeEntry>();
const listenerScope = asyncScope<object>();

const STARTUP_CLOSE_REENTRY =
  "[workspaces] Workspaces.close() was called from inside its own start() hook; call workspace.close() or workspace.remove() on the hook's workspace handle instead";

const LISTENER_DRAIN_REENTRY =
  "[workspaces] Workspaces.closeAll() or drain() cannot be called from inside its own change listener";

interface StartedHandle {
  readonly ensureObserving: () => Promise<void>;
  readonly stop: () => Promise<void>;
}

interface OpenedWorkspace<Extensions extends readonly AnyWorkspaceExtension[]>
  extends StartedHandle {
  readonly sourceOwner: AnyWorkspaceExtension;
  readonly workspace: Workspace & CapabilitiesOf<Extensions>;
}

interface OpeningState<Extensions extends readonly AnyWorkspaceExtension[]> {
  aborted: boolean;
  readonly controller: AbortController;
  readonly promise: Promise<OpenedWorkspace<Extensions>>;
  waiters: number;
}

export class Workspaces<
  Extensions extends readonly AnyWorkspaceExtension[] = [],
> {
  readonly #store: WorkspaceStore;
  readonly #context: WorkspaceContext;
  readonly #clock: Clock;
  readonly #id: () => string;
  readonly #defaultObserve: boolean;
  readonly #drainTimeoutMs: number | undefined;
  readonly #waitUntil: ((promise: Promise<unknown>) => void) | undefined;
  readonly #listeners = new Set<ChangeListener>();
  readonly #inflight = new Set<Promise<void>>();
  readonly #extensions: AnyWorkspaceExtension[] = [];
  readonly #closing = new Map<WorkspaceId, Promise<void>>();
  readonly #closingHandles = new WeakMap<Workspace, Promise<void>>();
  readonly #handleOpening = new WeakMap<
    Workspace,
    Promise<OpenedWorkspace<Extensions>>
  >();
  readonly #opened = new Map<
    WorkspaceId,
    Promise<OpenedWorkspace<Extensions>>
  >();
  readonly #opening = new Map<WorkspaceId, OpeningState<Extensions>>();
  readonly #starting = new Map<WorkspaceId, StartingWorkspace>();
  readonly #startingByHandle = new WeakMap<Workspace, StartingWorkspace>();
  readonly #queues = new KeyedQueue();
  #delivering = 0;

  get [EVENTS](): EventSource<
    import("./schema").WorkspaceEvent
  >[typeof EVENTS] {
    return { channel: eventChannel(this.#store) };
  }
  constructor(options: WorkspacesOptions = {}) {
    this.#clock = options.clock ?? systemClock;
    this.#id = options.id ?? (() => crypto.randomUUID());
    this.#defaultObserve = options.observe ?? false;
    this.#drainTimeoutMs = assertPositiveLimit(
      "drainTimeoutMs",
      options.drainTimeoutMs
    );
    this.#waitUntil = options.waitUntil;
    this.#store = options.store ?? new MemoryWorkspaceStore();
    this.#context = {
      catalog: new WorkspaceCatalog(
        this.#store,
        (changes) => {
          this.#publish(changes);
        },
        {
          clock: this.#clock,
          hasListeners: () => this.#listeners.size > 0,
          id: this.#id,
          ...(options.maxEntriesPerEvent === undefined
            ? {}
            : { maxEntriesPerEvent: options.maxEntriesPerEvent }),
          ...(options.maxEventBytes === undefined
            ? {}
            : { maxEventBytes: options.maxEventBytes }),
        }
      ),
      clock: this.#clock,
      close: (workspaceId, from, scope) =>
        this.#close(workspaceId, from, scope),
      id: this.#id,
      report: options.onError ?? reportError,
      serialize: (workspaceId, task) => this.#queues.run(workspaceId, task),
    };
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.closeAll();
  }

  on(_event: "change", listener: ChangeListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  extend<const More extends readonly AnyWorkspaceExtension[]>(
    ...extensions: More
  ): Workspaces<[...Extensions, ...More]> {
    this.#extensions.push(...extensions);
    return this;
  }

  get(selector: WorkspaceSelector): Promise<WorkspaceRegistration | null> {
    return this.#context.catalog.getWorkspace(selector);
  }

  delete(workspaceId: WorkspaceId): Promise<void> {
    return removeWorkspace(this.#context, workspaceId);
  }

  listRegistrations(
    input: PageInput<number> = {}
  ): Promise<Page<WorkspaceRegistration, number>> {
    return this.#context.catalog.listWorkspaces(input);
  }

  async open(
    workspaceId: WorkspaceId,
    options?: OpenWorkspaceOptions
  ): Promise<Workspace & CapabilitiesOf<Extensions>> {
    options?.signal?.throwIfAborted();
    const entry = await this.#openEntry(workspaceId, undefined, {
      observe: options?.observe ?? this.#defaultObserve,
      reconcile: false,
      signal: options?.signal,
    });
    return entry.workspace;
  }

  close(workspaceId: WorkspaceId): Promise<void> {
    return this.#close(workspaceId);
  }

  async drain(options: DrainOptions = {}): Promise<void> {
    if (this.#delivering > 0 || listenerScope.get() === this) {
      throw new ReentrantCallError(LISTENER_DRAIN_REENTRY);
    }
    const { signal } = options;
    signal?.throwIfAborted();
    const timeoutMs = assertPositiveLimit("timeoutMs", options.timeoutMs);
    if (this.#inflight.size === 0) {
      return;
    }
    await awaitBounded(this.#drainInflight(), signal, timeoutMs);
  }

  async #drainInflight(): Promise<void> {
    while (this.#inflight.size > 0) {
      await Promise.all([...this.#inflight]);
    }
  }

  async #close(
    workspaceId: WorkspaceId,
    from?: Workspace,
    scope: "handle" | "workspace" = "workspace"
  ): Promise<void> {
    if (from !== undefined) {
      const ownStartup = this.#startingByHandle.get(from);
      if (ownStartup?.active === true) {
        await this.#abortStartup(workspaceId, ownStartup);
        return;
      }
    }
    const activeStartup = this.#starting.get(workspaceId);
    if (activeStartup?.active === true) {
      const currentStartup = startupScope.get();
      if (
        scope === "workspace" &&
        currentStartup !== undefined &&
        currentStartup.owner === this &&
        currentStartup.id === workspaceId
      ) {
        throw new ReentrantCallError(STARTUP_CLOSE_REENTRY);
      }
    }
    if (scope === "handle" && from !== undefined) {
      const ownClosing = this.#closingHandles.get(from);
      if (ownClosing) {
        return ownClosing;
      }
      const ownOpening = this.#handleOpening.get(from);
      if (
        ownOpening === undefined ||
        this.#opened.get(workspaceId) !== ownOpening
      ) {
        return;
      }
    }
    const closing = this.#closing.get(workspaceId);
    if (closing) {
      return closing;
    }
    const running = this.#opened.get(workspaceId);
    if (!running) {
      return;
    }
    const stopping = running
      .then(
        (entry) => entry.stop(),
        () => undefined
      )
      .finally(() => {
        if (this.#opened.get(workspaceId) === running) {
          this.#opened.delete(workspaceId);
        }
        if (this.#closing.get(workspaceId) === stopping) {
          this.#closing.delete(workspaceId);
        }
        if (from !== undefined && this.#closingHandles.get(from) === stopping) {
          this.#closingHandles.delete(from);
        }
      });
    this.#closing.set(workspaceId, stopping);
    if (from !== undefined) {
      this.#closingHandles.set(from, stopping);
    }
    await stopping;
  }

  #abortStartup(
    workspaceId: WorkspaceId,
    starting: StartingWorkspace
  ): Promise<void> {
    if (starting.aborting) {
      return starting.aborting;
    }
    starting.closed = true;
    const isCurrent =
      starting.opening === undefined ||
      this.#opened.get(workspaceId) === starting.opening;
    if (isCurrent) {
      this.#opened.delete(workspaceId);
    }
    const stopping = this.#settleCleanups(starting.cleanups).finally(() => {
      if (this.#closing.get(workspaceId) === stopping) {
        this.#closing.delete(workspaceId);
      }
    });
    starting.aborting = stopping;
    if (isCurrent && !this.#closing.has(workspaceId)) {
      this.#closing.set(workspaceId, stopping);
    }
    return stopping;
  }

  async closeAll(options?: DrainOptions): Promise<void> {
    if (this.#delivering > 0 || listenerScope.get() === this) {
      throw new ReentrantCallError(LISTENER_DRAIN_REENTRY);
    }
    const signal = options?.signal;
    signal?.throwIfAborted();
    const timeoutMs = assertPositiveLimit(
      "timeoutMs",
      options?.timeoutMs ?? this.#drainTimeoutMs
    );
    const cancelled: Promise<unknown>[] = [];
    for (const [id, state] of [...this.#opening.entries()]) {
      this.#cancelOpening(id, state, new Error("Workspaces closing"));
      cancelled.push(state.promise.catch(() => undefined));
    }
    const ids = new Set([...this.#opened.keys(), ...this.#closing.keys()]);
    const shutdown = (async () => {
      const results = await Promise.allSettled([
        ...cancelled,
        ...[...ids].map((id) => this.close(id)),
      ]);
      await this.#drainInflight();
      const errors: unknown[] = [];
      for (const result of results) {
        if (result.status === "rejected") {
          errors.push(result.reason);
        }
      }
      for (const extra of errors.slice(1)) {
        this.#safeReport(extra);
      }
      if (errors.length > 0) {
        throw errors[0];
      }
    })();
    const settled = shutdown.then(
      () => undefined,
      () => undefined
    );
    this.#notifyWaitUntil(settled);
    await awaitBounded(shutdown, signal, timeoutMs);
  }

  async list(
    input: PageInput<number> = {},
    options?: OpenWorkspaceOptions
  ): Promise<Page<Workspace & CapabilitiesOf<Extensions>, number>> {
    options?.signal?.throwIfAborted();
    const page = await this.#context.catalog.listWorkspaces(input);
    options?.signal?.throwIfAborted();
    const items = await Promise.all(
      page.items.map((registration) =>
        options === undefined
          ? this.open(registration.id)
          : this.open(registration.id, options)
      )
    );
    return { ...page, items };
  }

  async load<R extends RefOf<Extensions>>(
    ref: R,
    options?: LoadWorkspaceOptions
  ): Promise<
    Workspace &
      CapabilitiesOf<Extensions> &
      SourceCapabilitiesFor<Extensions, R>
  > {
    options?.signal?.throwIfAborted();
    const sourceExtension = this.#extensions.find(
      (extension) =>
        extension.identify !== undefined &&
        extension.ref !== undefined &&
        extension.ref in ref
    );
    if (sourceExtension?.identify === undefined) {
      throw new InvalidWorkspaceInputError(
        `No registered extension accepts a ref with keys ${Object.keys(ref).join(", ")}`
      );
    }
    const identity = await awaitWithSignal(
      Promise.resolve(sourceExtension.identify(ref)),
      options?.signal
    );
    const intent: OpenIntent = {
      observe: options?.observe ?? this.#defaultObserve,
      reconcile: options?.reconcile ?? true,
      signal: options?.signal,
    };
    const workspace = await this.#register(identity, sourceExtension, intent);
    return workspace as Workspace &
      CapabilitiesOf<Extensions> &
      SourceCapabilitiesFor<Extensions, R>;
  }

  async #openEntry(
    workspaceId: WorkspaceId,
    prematched: MatchedExtensions | undefined,
    intent: OpenIntent
  ): Promise<OpenedWorkspace<Extensions>> {
    const { observe: shouldObserve, signal } = intent;
    signal?.throwIfAborted();
    const closing = this.#closing.get(workspaceId);
    if (closing) {
      await awaitWithSignal(closing, signal);
      return this.#openEntry(workspaceId, prematched, intent);
    }
    const activeOpening = this.#opening.get(workspaceId);
    if (activeOpening) {
      const entry = await this.#awaitOpening(
        workspaceId,
        activeOpening,
        signal
      );
      if (shouldObserve) {
        await awaitWithSignal(entry.ensureObserving(), signal);
      }
      return entry;
    }
    const running = this.#opened.get(workspaceId);
    if (running) {
      const entry = await awaitWithSignal(running, signal);
      if (shouldObserve) {
        await awaitWithSignal(entry.ensureObserving(), signal);
      }
      return entry;
    }

    const opening = this.#trackOpening(workspaceId, async (state) => {
      const registration = await awaitWithSignal(
        this.#context.catalog.getWorkspace(workspaceId),
        state.controller.signal
      );
      if (!registration) {
        throw new WorkspaceNotFoundError(workspaceId);
      }
      if (state.aborted) {
        throw state.controller.signal.reason;
      }
      const composed = prematched
        ? await this.#attachMatched(
            registration,
            prematched.matched,
            prematched.sourceOwner
          )
        : await this.#compose(registration);
      if (state.aborted) {
        throw state.controller.signal.reason;
      }
      this.#handleOpening.set(composed.workspace, state.promise);
      const started = await this.#start(
        composed,
        shouldObserve,
        () => state.aborted,
        state.promise
      );
      return {
        ...started,
        sourceOwner: composed.sourceOwner,
        workspace: composed.workspace,
      };
    });
    return this.#awaitOpening(workspaceId, opening, signal);
  }

  #trackOpening(
    workspaceId: WorkspaceId,
    run: (
      state: OpeningState<Extensions>
    ) => Promise<OpenedWorkspace<Extensions>>
  ): OpeningState<Extensions> {
    const controller = new AbortController();
    let state!: OpeningState<Extensions>;
    const opening = Promise.resolve()
      .then(() => run(state))
      .then(async (entry) => {
        if (state.aborted) {
          try {
            await entry.stop();
          } catch (error) {
            this.#safeReport(error);
          }
          throw (
            controller.signal.reason ??
            new Error(`Workspace open aborted: ${workspaceId}`)
          );
        }
        return entry;
      });
    state = {
      aborted: false,
      controller,
      promise: opening,
      waiters: 0,
    };
    this.#opened.set(workspaceId, opening);
    this.#opening.set(workspaceId, state);
    opening.then(
      () => {
        if (this.#opening.get(workspaceId) === state) {
          this.#opening.delete(workspaceId);
        }
      },
      () => {
        if (this.#opening.get(workspaceId) === state) {
          this.#opening.delete(workspaceId);
        }
        if (this.#opened.get(workspaceId) === opening) {
          this.#opened.delete(workspaceId);
        }
      }
    );
    return state;
  }

  async #awaitOpening(
    workspaceId: WorkspaceId,
    state: OpeningState<Extensions>,
    signal: AbortSignal | undefined
  ): Promise<OpenedWorkspace<Extensions>> {
    signal?.throwIfAborted();
    state.waiters += 1;
    let settled = false;
    try {
      const entry = await awaitWithSignal(state.promise, signal);
      settled = true;
      return entry;
    } catch (error) {
      if (!settled && isSignalAbort(error, signal)) {
        state.waiters -= 1;
        if (state.waiters === 0) {
          this.#cancelOpening(workspaceId, state, error);
        }
      }
      throw error;
    } finally {
      if (settled) {
        state.waiters -= 1;
      }
    }
  }

  #cancelOpening(
    workspaceId: WorkspaceId,
    state: OpeningState<Extensions>,
    reason: unknown
  ): void {
    if (state.aborted) {
      return;
    }
    state.aborted = true;
    state.controller.abort(reason);
    if (this.#opened.get(workspaceId) === state.promise) {
      this.#opened.delete(workspaceId);
    }
    if (this.#opening.get(workspaceId) === state) {
      this.#opening.delete(workspaceId);
    }
    this.#track(state.promise);
  }

  async #register(
    identity: WorkspaceIdentity,
    sourceOwner: AnyWorkspaceExtension,
    intent: OpenIntent
  ): Promise<Workspace & CapabilitiesOf<Extensions>> {
    const { observe: shouldObserve, signal } = intent;
    signal?.throwIfAborted();
    const existing = await this.#context.catalog.getWorkspace({
      path: identity.source.path,
    });
    if (existing) {
      return this.#reconciled(existing.id, sourceOwner, intent);
    }

    const createdAt = this.#context.clock();
    const registration: WorkspaceRegistration = {
      createdAt,
      id: this.#id() as WorkspaceId,
      lastReconciledAt: createdAt,
      revision: INITIAL_REVISION,
      updatedAt: createdAt,
      ...identity,
    };
    const composed = await this.#compose(registration, sourceOwner);
    signal?.throwIfAborted();
    const scanned = await composed.workspace.scan(
      signal === undefined ? undefined : { signal }
    );
    signal?.throwIfAborted();
    const entries = initialEntries(
      registration.id,
      scanned,
      createdAt,
      () => this.#id() as WorkspaceEntryId
    );

    const committed = Promise.withResolvers<boolean>();
    const opening = this.#trackOpening(registration.id, async (state) => {
      if (!(await committed.promise) || state.aborted) {
        throw new WorkspaceNotFoundError(registration.id);
      }
      this.#handleOpening.set(composed.workspace, state.promise);
      const started = await this.#start(
        composed,
        shouldObserve,
        () => state.aborted,
        state.promise
      );
      return {
        ...started,
        sourceOwner: composed.sourceOwner,
        workspace: composed.workspace,
      };
    });

    let result: Awaited<ReturnType<WorkspaceCatalog["create"]>>;
    try {
      result = await this.#context.catalog.create({
        entries,
        workspace: registration,
      });
    } catch (error) {
      committed.resolve(false);
      await opening.promise.catch(() => undefined);
      throw error;
    }

    if (result.kind === "workspace-exists") {
      committed.resolve(false);
      await opening.promise.catch(() => undefined);
      return this.#reconciled(result.existingId, sourceOwner, intent);
    }

    if (signal?.aborted === true) {
      if (opening.waiters === 0) {
        committed.resolve(false);
        this.#cancelOpening(registration.id, opening, signal.reason);
      } else {
        committed.resolve(true);
      }
      throw signal.reason;
    }

    committed.resolve(true);
    const entry = await this.#awaitOpening(registration.id, opening, signal);
    return entry.workspace;
  }

  async #reconciled(
    workspaceId: WorkspaceId,
    expectedOwner: AnyWorkspaceExtension,
    intent: OpenIntent
  ): Promise<Workspace & CapabilitiesOf<Extensions>> {
    const { observe: shouldObserve, reconcile, signal } = intent;
    signal?.throwIfAborted();
    while (this.#closing.has(workspaceId)) {
      const closing = this.#closing.get(workspaceId);
      if (closing !== undefined) {
        await awaitWithSignal(closing, signal);
      }
    }
    let entry: OpenedWorkspace<Extensions>;
    const activeOpening = this.#opening.get(workspaceId);
    const running = this.#opened.get(workspaceId);
    if (activeOpening) {
      entry = await this.#awaitOpening(workspaceId, activeOpening, signal);
      if (shouldObserve) {
        await awaitWithSignal(entry.ensureObserving(), signal);
      }
    } else if (running) {
      entry = await awaitWithSignal(running, signal);
      if (shouldObserve) {
        await awaitWithSignal(entry.ensureObserving(), signal);
      }
    } else {
      const registration =
        await this.#context.catalog.getWorkspace(workspaceId);
      if (!registration) {
        throw new WorkspaceNotFoundError(workspaceId);
      }
      const prematched = await this.#matchExtensions(
        registration,
        expectedOwner
      );
      entry = await this.#openEntry(workspaceId, prematched, intent);
    }
    if (entry.sourceOwner !== expectedOwner) {
      throw new WorkspaceSourceUnsupportedError(entry.workspace.source.kind);
    }
    if (!reconcile) {
      return entry.workspace;
    }
    const refreshOptions = signal === undefined ? undefined : { signal };
    const view = await refreshWithConflictRetry(
      () => entry.workspace.refresh(refreshOptions),
      signal
    );
    if (view.source.kind !== "reconciled") {
      throw new WorkspaceSourceUnavailableError(view.source.reason, {
        issue: view.source.kind,
      });
    }
    return entry.workspace;
  }

  async #compose(
    registration: WorkspaceRegistration,
    expectedOwner?: AnyWorkspaceExtension
  ): Promise<ComposedWorkspace<Extensions>> {
    const { matched, sourceOwner } = await this.#matchExtensions(
      registration,
      expectedOwner
    );
    return this.#attachMatched(registration, matched, sourceOwner);
  }

  async #matchExtensions(
    registration: WorkspaceRegistration,
    expectedOwner?: AnyWorkspaceExtension
  ): Promise<MatchedExtensions> {
    const matched: AnyWorkspaceExtension[] = [];
    for (const extension of this.#extensions) {
      if (await extension.applies(registration)) {
        matched.push(extension);
      }
    }
    const sourceOwner = matched.find((extension) => extension.source);
    if (
      sourceOwner === undefined ||
      (expectedOwner !== undefined && sourceOwner !== expectedOwner)
    ) {
      throw new WorkspaceSourceUnsupportedError(registration.source.kind);
    }
    return { matched, sourceOwner };
  }

  async #attachMatched(
    registration: WorkspaceRegistration,
    matched: readonly AnyWorkspaceExtension[],
    sourceOwner: AnyWorkspaceExtension
  ): Promise<ComposedWorkspace<Extensions>> {
    if (!sourceOwner.source) {
      throw new WorkspaceSourceUnsupportedError(registration.source.kind);
    }
    const adapter = sourceOwner.source(registration);
    const workspace = new Workspace(
      registration,
      this.#context,
      adapter
    ) as Workspace & CapabilitiesOf<Extensions>;
    const attached: Record<PropertyKey, unknown> = Object.create(null);
    const hooks: WorkspaceLifecycle[] = [];
    for (const extension of matched) {
      const attachment = await extension.attach?.({
        capabilities: Object.freeze({ ...attached }),
        registration,
      });
      if (attachment?.capabilities) {
        attachCapabilities(
          workspace,
          attached,
          extension.name,
          attachment.capabilities
        );
      }
      if (attachment?.start || attachment?.stop) {
        hooks.push(attachment);
      }
    }
    return { adapter, hooks, sourceOwner, workspace };
  }

  async #start(
    composed: ComposedWorkspace<Extensions>,
    shouldObserve: boolean,
    isAborted: () => boolean = () => false,
    opening?: Promise<unknown>
  ): Promise<StartedHandle> {
    const { adapter, hooks, workspace } = composed;
    if (isAborted() || this.#closing.has(workspace.id)) {
      return {
        ensureObserving: () => Promise.resolve(),
        stop: () => Promise.resolve(),
      };
    }
    const state: StartingWorkspace = {
      active: true,
      cleanups: [],
      closed: false,
      ...(opening === undefined ? {} : { opening }),
      workspace,
    };
    const { cleanups } = state;
    let stopped = false;
    let observation: Promise<void> | undefined;

    const ensureObserving = (): Promise<void> => {
      if (
        stopped ||
        state.closed ||
        isAborted() ||
        adapter.watch === undefined
      ) {
        return Promise.resolve();
      }
      observation ??= (async () => {
        const subscription = await observe(
          (changed, failed) =>
            adapter.watch
              ? adapter.watch(changed, failed)
              : Promise.resolve(undefined),
          async () => {
            try {
              await refreshWithConflictRetry(() => workspace[RECONCILE]());
            } catch (error) {
              if (!(error instanceof WorkspaceConflictError)) {
                throw error;
              }
            }
          },
          (error) => {
            this.#safeReport(error);
          },
          {
            shouldCancel: () => stopped || state.closed || isAborted(),
            waitUntil: (promise) => {
              this.#track(promise);
            },
          }
        );
        if (subscription && (stopped || state.closed || isAborted())) {
          await subscription.close();
        } else if (subscription) {
          cleanups.push(() => subscription.close());
        }
      })().catch((error) => {
        observation = undefined;
        throw error;
      });
      return observation;
    };

    this.#starting.set(workspace.id, state);
    this.#startingByHandle.set(workspace, state);
    try {
      if (shouldObserve) {
        await ensureObserving();
      }
      for (const hook of hooks) {
        if (state.closed || isAborted() || this.#closing.has(workspace.id)) {
          break;
        }
        if (hook.stop) {
          cleanups.push(() => hook.stop?.(workspace));
        }
        await startupScope.run({ id: workspace.id, owner: this }, () =>
          hook.start?.(workspace)
        );
      }
      if (isAborted()) {
        stopped = true;
        await observation?.catch(() => undefined);
        for (const cleanupError of await runCleanups(cleanups)) {
          this.#safeReport(cleanupError);
        }
      }
    } catch (startupError) {
      stopped = true;
      for (const cleanupError of await runCleanups(cleanups)) {
        this.#safeReport(cleanupError);
      }
      throw startupError;
    } finally {
      state.active = false;
      if (this.#starting.get(workspace.id) === state) {
        this.#starting.delete(workspace.id);
      }
      if (this.#startingByHandle.get(workspace) === state) {
        this.#startingByHandle.delete(workspace);
      }
    }

    return {
      ensureObserving,
      stop: async () => {
        stopped = true;
        await observation?.catch(() => undefined);
        await this.#settleCleanups(cleanups);
      },
    };
  }

  async #settleCleanups(
    cleanups: (() => Promise<void> | void)[]
  ): Promise<void> {
    const errors = await runCleanups(cleanups);
    for (const extra of errors.slice(1)) {
      this.#safeReport(extra);
    }
    if (errors.length > 0) {
      throw errors[0];
    }
  }

  #safeReport(error: unknown): void {
    trySync(() => this.#context.report(error));
  }

  #notifyWaitUntil(promise: Promise<unknown>): void {
    if (this.#waitUntil === undefined) {
      return;
    }
    try {
      this.#waitUntil(promise);
    } catch (error) {
      this.#safeReport(error);
    }
  }

  #track(promise: Promise<unknown>): void {
    const tracked = Promise.resolve(promise).then(
      () => undefined,
      () => undefined
    );
    this.#inflight.add(tracked);
    tracked.finally(() => {
      this.#inflight.delete(tracked);
    });
    this.#notifyWaitUntil(tracked);
  }

  #publish(changes: readonly WorkspaceChange[]): void {
    for (const change of changes) {
      for (const listener of [...this.#listeners]) {
        if (this.#listeners.has(listener)) {
          this.#deliver(listener, change);
        }
      }
    }
  }

  #deliver(listener: ChangeListener, change: WorkspaceChange): void {
    this.#delivering += 1;
    let result: void | Promise<void>;
    try {
      result = listenerScope.run(this, () => listener(structuredClone(change)));
    } catch (error) {
      this.#safeReport(error);
      return;
    } finally {
      this.#delivering -= 1;
    }
    if (result !== undefined) {
      this.#track(
        Promise.resolve(result).catch((error) => {
          this.#safeReport(error);
        })
      );
    }
  }
}

async function awaitBounded(
  task: Promise<unknown>,
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined
): Promise<void> {
  if (timeoutMs === undefined) {
    await awaitWithSignal(task, signal);
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    await awaitWithSignal(Promise.race([task, timedOut]), signal);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function runCleanups(
  cleanups: (() => Promise<void> | void)[]
): Promise<readonly unknown[]> {
  const errors: unknown[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup();
    } catch (error) {
      errors.push(error);
    }
  }
  return errors;
}

function attachCapabilities(
  workspace: Workspace,
  attached: Record<PropertyKey, unknown>,
  extensionName: string,
  capabilities: object
): void {
  const prototype = Object.getPrototypeOf(capabilities);
  if (prototype !== null && prototype !== Object.prototype) {
    throw new InvalidWorkspaceInputError(
      `Workspace extension "${extensionName}" must return capabilities as a plain object`
    );
  }
  for (const key of Reflect.ownKeys(capabilities)) {
    const descriptor = Object.getOwnPropertyDescriptor(capabilities, key);
    if (!descriptor?.enumerable) {
      continue;
    }
    if (key in workspace) {
      throw new InvalidWorkspaceInputError(
        `Workspace extension "${extensionName}" cannot overwrite existing property "${String(key)}"`
      );
    }
    const value: unknown = Reflect.get(capabilities, key);
    attached[key] = value;
    Object.defineProperty(workspace, key, {
      configurable: false,
      enumerable: true,
      value,
      writable: false,
    });
  }
}

function reportError(error: unknown): void {
  console.error("[workspaces]", error);
}

const MAX_RECONCILE_CONFLICT_RETRIES = 3;

async function refreshWithConflictRetry<T>(
  task: () => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    signal?.throwIfAborted();
    try {
      return await task();
    } catch (error) {
      if (
        !(error instanceof WorkspaceConflictError) ||
        attempt >= MAX_RECONCILE_CONFLICT_RETRIES
      ) {
        throw error;
      }
    }
  }
}
