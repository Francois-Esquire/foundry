import type { Page, PageInput } from "@foundry/core/pagination";
import { withAbort } from "@foundry/lib/abort";
import { asyncScope } from "@foundry/lib/async-scope";
import { KeyedQueue } from "@foundry/lib/keyed-queue";
import { ReentrantCallError } from "@foundry/lib/turns";
import type { WorkspaceChange } from "./catalog";
import { WorkspaceCatalog } from "./catalog";
import {
  InvalidWorkspaceInputError,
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
import type { WorkspaceStore } from "./store";
import { MemoryWorkspaceStore } from "./store/memory";
import type { WorkspaceContext } from "./workspace";
import { RECONCILE, Workspace } from "./workspace";

export interface WorkspacesOptions {
  readonly clock?: () => Date;
  readonly id?: () => string;
  readonly maxEntriesPerEvent?: number;
  readonly observe?: boolean;
  readonly onError?: (error: unknown) => void;
  readonly store?: WorkspaceStore;
  readonly waitUntil?: (promise: Promise<unknown>) => void;
}

export interface OpenWorkspaceOptions {
  readonly observe?: boolean;
  readonly signal?: AbortSignal;
}

export interface LoadWorkspaceOptions extends OpenWorkspaceOptions {
  readonly reconcile?: boolean;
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
  readonly workspace: Workspace;
}

interface StartupScopeEntry {
  readonly id: WorkspaceId;
  readonly owner: object;
}

const startupScope = asyncScope<StartupScopeEntry>();

const STARTUP_CLOSE_REENTRY =
  "[workspaces] Workspaces.close() was called from inside its own start() hook; call workspace.close() or workspace.remove() on the hook's workspace handle instead";

interface StartedHandle {
  readonly ensureObserving: () => Promise<void>;
  readonly stop: () => Promise<void>;
}

interface OpenedWorkspace<Extensions extends readonly AnyWorkspaceExtension[]>
  extends StartedHandle {
  readonly sourceOwner: AnyWorkspaceExtension;
  readonly workspace: Workspace & CapabilitiesOf<Extensions>;
}

function awaitWithSignal<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined
): Promise<T> {
  return signal === undefined ? work : withAbort(work, signal);
}

export class Workspaces<
  Extensions extends readonly AnyWorkspaceExtension[] = [],
> {
  readonly #context: WorkspaceContext;
  readonly #clock: () => Date;
  readonly #id: () => string;
  readonly #defaultObserve: boolean;
  readonly #waitUntil: ((promise: Promise<unknown>) => void) | undefined;
  readonly #listeners = new Set<ChangeListener>();
  readonly #inflight = new Set<Promise<void>>();
  readonly #extensions: AnyWorkspaceExtension[] = [];
  readonly #closing = new Map<WorkspaceId, Promise<void>>();
  readonly #opened = new Map<
    WorkspaceId,
    Promise<OpenedWorkspace<Extensions>>
  >();
  readonly #starting = new Map<WorkspaceId, StartingWorkspace>();
  readonly #queues = new KeyedQueue();

  constructor(options: WorkspacesOptions = {}) {
    this.#clock = options.clock ?? (() => new Date());
    this.#id = options.id ?? (() => crypto.randomUUID());
    this.#defaultObserve = options.observe ?? true;
    this.#waitUntil = options.waitUntil;
    this.#context = {
      catalog: new WorkspaceCatalog(
        options.store ?? new MemoryWorkspaceStore(),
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
        }
      ),
      clock: this.#clock,
      close: (workspaceId, from) => this.#close(workspaceId, from),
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
    const shouldObserve = options?.observe ?? this.#defaultObserve;
    const entry = await this.#openEntry(
      workspaceId,
      undefined,
      shouldObserve,
      options?.signal
    );
    return entry.workspace;
  }

  close(workspaceId: WorkspaceId): Promise<void> {
    return this.#close(workspaceId);
  }

  async drain(): Promise<void> {
    while (this.#inflight.size > 0) {
      await Promise.all([...this.#inflight]);
    }
  }

  async #close(workspaceId: WorkspaceId, from?: Workspace): Promise<void> {
    const activeStartup = this.#starting.get(workspaceId);
    if (activeStartup?.active === true) {
      if (from !== undefined && activeStartup.workspace === from) {
        await this.#abortStartup(workspaceId, activeStartup);
        return;
      }
      const currentStartup = startupScope.get();
      if (
        currentStartup !== undefined &&
        currentStartup.owner === this &&
        currentStartup.id === workspaceId
      ) {
        throw new ReentrantCallError(STARTUP_CLOSE_REENTRY);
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
      });
    this.#closing.set(workspaceId, stopping);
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
    this.#opened.delete(workspaceId);
    const stopping = this.#settleCleanups(starting.cleanups).finally(() => {
      if (this.#closing.get(workspaceId) === stopping) {
        this.#closing.delete(workspaceId);
      }
    });
    starting.aborting = stopping;
    if (!this.#closing.has(workspaceId)) {
      this.#closing.set(workspaceId, stopping);
    }
    return stopping;
  }

  async closeAll(): Promise<void> {
    const ids = new Set([...this.#opened.keys(), ...this.#closing.keys()]);
    await Promise.all([...ids].map((id) => this.close(id)));
    await this.drain();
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
    const workspace = await this.#register(identity, sourceExtension, {
      observe: options?.observe ?? this.#defaultObserve,
      reconcile: options?.reconcile ?? true,
      signal: options?.signal,
    });
    return workspace as Workspace &
      CapabilitiesOf<Extensions> &
      SourceCapabilitiesFor<Extensions, R>;
  }

  async #openEntry(
    workspaceId: WorkspaceId,
    prematched: MatchedExtensions | undefined,
    shouldObserve: boolean,
    signal: AbortSignal | undefined
  ): Promise<OpenedWorkspace<Extensions>> {
    signal?.throwIfAborted();
    const closing = this.#closing.get(workspaceId);
    if (closing) {
      await awaitWithSignal(closing, signal);
      return this.#openEntry(workspaceId, prematched, shouldObserve, signal);
    }
    const running = this.#opened.get(workspaceId);
    if (running) {
      const entry = await awaitWithSignal(running, signal);
      if (shouldObserve) {
        await awaitWithSignal(entry.ensureObserving(), signal);
      }
      return entry;
    }

    return awaitWithSignal(
      this.#trackOpening(workspaceId, async () => {
        const registration =
          await this.#context.catalog.getWorkspace(workspaceId);
        if (!registration) {
          throw new WorkspaceNotFoundError(workspaceId);
        }
        const composed = prematched
          ? await this.#attachMatched(
              registration,
              prematched.matched,
              prematched.sourceOwner
            )
          : await this.#compose(registration);
        const started = await this.#start(composed, shouldObserve);
        return {
          ...started,
          sourceOwner: composed.sourceOwner,
          workspace: composed.workspace,
        };
      }),
      signal
    );
  }

  #trackOpening(
    workspaceId: WorkspaceId,
    run: () => Promise<OpenedWorkspace<Extensions>>
  ): Promise<OpenedWorkspace<Extensions>> {
    const opening = Promise.resolve().then(run);
    this.#opened.set(workspaceId, opening);
    opening.catch(() => {
      if (this.#opened.get(workspaceId) === opening) {
        this.#opened.delete(workspaceId);
      }
    });
    return opening;
  }

  async #register(
    identity: WorkspaceIdentity,
    sourceOwner: AnyWorkspaceExtension,
    options: {
      readonly observe: boolean;
      readonly reconcile: boolean;
      readonly signal: AbortSignal | undefined;
    }
  ): Promise<Workspace & CapabilitiesOf<Extensions>> {
    const { observe: shouldObserve, reconcile, signal } = options;
    signal?.throwIfAborted();
    const existing = await this.#context.catalog.findWorkspaceByPath(
      identity.source.path
    );
    if (existing) {
      return this.#reconciled(existing.id, sourceOwner, options);
    }

    const createdAt = this.#clock();
    const registration: WorkspaceRegistration = {
      createdAt,
      id: this.#id() as WorkspaceId,
      lastReconciledAt: createdAt,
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
    const opening = this.#trackOpening(registration.id, async () => {
      if (!(await committed.promise)) {
        throw new WorkspaceNotFoundError(registration.id);
      }
      const started = await this.#start(composed, shouldObserve);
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
      await opening.catch(() => undefined);
      throw error;
    }

    if (result.kind === "workspace-exists") {
      committed.resolve(false);
      await opening.catch(() => undefined);
      return this.#reconciled(result.existingId, sourceOwner, {
        observe: shouldObserve,
        reconcile,
        signal,
      });
    }

    committed.resolve(true);
    const entry = await opening;
    return entry.workspace;
  }

  async #reconciled(
    workspaceId: WorkspaceId,
    expectedOwner: AnyWorkspaceExtension,
    options: {
      readonly observe: boolean;
      readonly reconcile: boolean;
      readonly signal: AbortSignal | undefined;
    }
  ): Promise<Workspace & CapabilitiesOf<Extensions>> {
    const { observe: shouldObserve, reconcile, signal } = options;
    signal?.throwIfAborted();
    while (this.#closing.has(workspaceId)) {
      const closing = this.#closing.get(workspaceId);
      if (closing !== undefined) {
        await awaitWithSignal(closing, signal);
      }
    }
    let entry: OpenedWorkspace<Extensions>;
    const running = this.#opened.get(workspaceId);
    if (running) {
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
      entry = await this.#openEntry(
        workspaceId,
        prematched,
        shouldObserve,
        signal
      );
    }
    if (entry.sourceOwner !== expectedOwner) {
      throw new WorkspaceSourceUnsupportedError(entry.workspace.source.kind);
    }
    if (!reconcile) {
      return entry.workspace;
    }
    const view = await entry.workspace.refresh(
      signal === undefined ? undefined : { signal }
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
    shouldObserve: boolean
  ): Promise<StartedHandle> {
    const { adapter, hooks, workspace } = composed;
    if (this.#closing.has(workspace.id)) {
      return {
        ensureObserving: () => Promise.resolve(),
        stop: () => Promise.resolve(),
      };
    }
    const state: StartingWorkspace = {
      active: true,
      cleanups: [],
      closed: false,
      workspace,
    };
    const { cleanups } = state;
    let stopped = false;
    let observation: Promise<void> | undefined;

    const ensureObserving = (): Promise<void> => {
      if (stopped || state.closed || adapter.watch === undefined) {
        return Promise.resolve();
      }
      observation ??= (async () => {
        const subscription = await observe(
          (changed, failed) =>
            adapter.watch
              ? adapter.watch(changed, failed)
              : Promise.resolve(undefined),
          () => workspace[RECONCILE](),
          (error) => {
            this.#safeReport(error);
          },
          {
            waitUntil: (promise) => {
              this.#track(promise);
            },
          }
        );
        if (subscription && (stopped || state.closed)) {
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
    try {
      if (shouldObserve) {
        await ensureObserving();
      }
      for (const hook of hooks) {
        if (state.closed || this.#closing.has(workspace.id)) {
          break;
        }
        if (hook.stop) {
          cleanups.push(() => hook.stop?.(workspace));
        }
        await startupScope.run({ id: workspace.id, owner: this }, () =>
          hook.start?.(workspace)
        );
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
    try {
      this.#context.report(error);
    } catch {
      // Never let a listener or error reporter mask primary errors or abort cleanup.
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
    this.#waitUntil?.(tracked);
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
    try {
      const result = listener(structuredClone(change));
      if (result !== undefined) {
        this.#track(
          Promise.resolve(result).catch((error) => {
            this.#safeReport(error);
          })
        );
      }
    } catch (error) {
      this.#safeReport(error);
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
