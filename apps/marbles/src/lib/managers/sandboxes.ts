import type {
  Container,
  ContainerMount,
  ContainerSpecInput,
  Containers,
  CopyOnWriteDiff,
  CopyOnWriteDiffOptions,
  CopyOnWriteStageOptions,
  StagedCopyOnWrite,
} from "@foundry/sandbox";
import { SandboxError } from "@foundry/sandbox";
import type { ManagerArgs } from "~/lib/definitions/bindings";
import { SANDBOX_PERSISTENT } from "~/lib/definitions/handles";
import { normalizeSandboxMount } from "~/lib/definitions/sandbox-mount";
import type {
  SandboxDefinition,
  Sandboxes,
  SandboxHandle,
  SandboxMount,
  SandboxSpec,
  SandboxStartOptions,
} from "~/lib/definitions/types";
import { executionArgs } from "~/lib/durable/execution";
import {
  AUTH_LABEL,
  assertNotPersistentWorktreeMount,
  assertValidCowSpec,
  MOUNT_ACCESS_LABEL,
  type MountDirs,
  mountSource,
  PERSISTENT_ACCESS_LABEL,
  PERSISTENT_KEY_LABEL,
  PERSISTENT_MOUNT_LABEL,
  PERSISTENT_SPEC_LABEL,
  parseRowSpec,
  persistentMetaOf,
  persistentRowMatchesSpec,
  persistentSpecHash,
  resolvedAccessFor,
  resolveMountTag,
  WORKSPACE_TARGET,
} from "~/lib/managers/sandbox-policy";
import { workingDirectory } from "~/lib/runs/scope";
import { normalizePath } from "~/lib/shared/paths";

const REUSABLE_ROW_STATUSES: ReadonlySet<string> = new Set([
  "running",
  "paused",
]);

type WorkspaceMaterializer = (
  container: Container,
  input: { readonly source: string; readonly target: string }
) => Promise<void>;

export type WorkspaceMaterialization = "bind" | "none" | WorkspaceMaterializer;

export type CopyOnWriteStager = (
  source: string,
  options?: CopyOnWriteStageOptions
) => Promise<StagedCopyOnWrite>;

export interface SandboxesDeps {
  readonly containers: () => Promise<Containers>;
  readonly extraMounts?: (spec: SandboxSpec) => readonly ContainerMount[];
  readonly root: string;
  readonly stageCopyOnWrite?: CopyOnWriteStager;
  readonly trustMount?: (sourcePath: string) => Promise<void>;
  readonly workspaceMaterialization?: WorkspaceMaterialization;
}

function withPersistentMeta<T extends SandboxDefinition | SandboxSpec>(
  target: T,
  source: SandboxDefinition | SandboxSpec
): T {
  const persistent = persistentMetaOf(source);
  return persistent === undefined
    ? target
    : Object.defineProperty(target, SANDBOX_PERSISTENT, {
        enumerable: false,
        value: persistent,
      });
}

function hasExplicitRootMount(
  sandbox: SandboxDefinition | SandboxSpec
): boolean {
  return (
    !("files" in sandbox) &&
    typeof sandbox.mount === "object" &&
    sandbox.mount !== null &&
    "root" in sandbox.mount
  );
}

function applyStartOptions(
  sandbox: SandboxDefinition | SandboxSpec,
  options?: SandboxStartOptions
): SandboxDefinition | SandboxSpec {
  const overrideMount = options?.mount;
  if (overrideMount === undefined) {
    if (hasExplicitRootMount(sandbox) && !("files" in sandbox)) {
      return withPersistentMeta(
        {
          ...sandbox,
          mount: normalizeSandboxMount(sandbox.mount as SandboxMount),
        },
        sandbox
      );
    }
    return sandbox;
  }
  if ("files" in sandbox) {
    throw new Error(
      "sandbox.start(): cannot pass mount override with a files sandbox"
    );
  }
  return withPersistentMeta(
    {
      ...sandbox,
      mount: normalizeSandboxMount(overrideMount),
    },
    sandbox
  );
}

const KIND = "sandboxes.start";

export function sandboxFiles(
  files: Readonly<Record<string, string>>
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(files).map(([path, content]) => [
      path.startsWith("/") ? path : `${WORKSPACE_TARGET}/${path}`,
      content,
    ])
  );
}

export function constraintsFor(
  spec: SandboxSpec,
  dirs: MountDirs,
  options?: {
    readonly bindWorkspace?: boolean;
    readonly extraLabels?: Readonly<Record<string, string>>;
    readonly extraMounts?: readonly ContainerMount[];
    readonly overrideMountSource?: string;
    readonly persistent?: boolean;
  }
): ContainerSpecInput {
  const target =
    ("target" in spec ? spec.target : undefined) ?? WORKSPACE_TARGET;
  const passed = Object.fromEntries(
    PASSED_THROUGH.flatMap((key) =>
      spec[key] === undefined ? [] : [[key, spec[key]]]
    )
  );
  const shouldBind =
    !("files" in spec) &&
    spec.mount !== "none" &&
    (options?.bindWorkspace ?? true);
  const labels =
    options?.extraLabels === undefined
      ? spec.labels
      : { ...spec.labels, ...options.extraLabels };
  const lifetime = options?.persistent
    ? { ...spec.lifetime, whenReleased: "keep" as const }
    : spec.lifetime;
  const mountAccess =
    !("files" in spec) && spec.access === "read-only"
      ? ("read-only" as const)
      : ("read-write" as const);
  return {
    ...passed,
    ...(labels === undefined ? {} : { labels }),
    ...(lifetime === undefined ? {} : { lifetime }),
    mounts: [
      ...(shouldBind
        ? [
            {
              access: mountAccess,
              executable: spec.executable ?? false,
              id: "workspace",
              source: {
                kind: "host-directory" as const,
                path: options?.overrideMountSource ?? mountSource(spec, dirs),
              },
              target,
            },
          ]
        : []),
      ...(options?.extraMounts ?? []),
    ],
    workdir: spec.workdir ?? target,
  };
}

const PASSED_THROUGH = [
  "expose",
  "image",
  "labels",
  "lifetime",
  "network",
  "publicEnvironment",
  "resources",
  "secrets",
] as const satisfies readonly (keyof SandboxSpec)[];

interface HandleSite {
  readonly close?: () => Promise<void>;
  readonly diff?: (
    options?: CopyOnWriteDiffOptions
  ) => Promise<CopyOnWriteDiff>;
  readonly signal: () => AbortSignal | undefined;
  readonly write?: (value: unknown) => void;
}

function withSignal<O extends { readonly signal?: AbortSignal }>(
  options: O | undefined,
  site: HandleSite
): O & { signal?: AbortSignal } {
  const owned = site.signal();
  const given = options?.signal;
  const signal =
    owned && given ? AbortSignal.any([owned, given]) : (owned ?? given);
  signal?.throwIfAborted();
  return { ...(options as O), ...(signal ? { signal } : {}) };
}

function wrap(container: Container, site: HandleSite): SandboxHandle {
  const exec: SandboxHandle["exec"] = async (command, options) => {
    const result = await container.commands.exec(
      command,
      withSignal(options, site)
    );
    if (site.write) {
      const shown = typeof command === "string" ? command : command.join(" ");
      site.write(`$ ${shown}\n${result.stdout}${result.stderr}`);
    }
    return result;
  };
  const containerProcesses = container.processes;
  const containerSpawn = containerProcesses?.spawn;
  const processes: SandboxHandle["processes"] =
    containerProcesses === undefined
      ? undefined
      : {
          ...(containerSpawn === undefined
            ? {}
            : {
                spawn: (command, options) =>
                  containerSpawn(command, withSignal(options, site)),
              }),
          start: (command, options) =>
            containerProcesses.start(command, withSignal(options, site)),
        };
  const overrides: Record<PropertyKey, unknown> = {
    ...(site.close ? { close: site.close } : {}),
    commands: { exec },
    ...(site.diff ? { diff: site.diff } : {}),
    exec,
    ...(processes === undefined ? {} : { processes }),
  };
  return new Proxy(
    {},
    {
      get(_target, property) {
        if (property === "row") {
          return;
        }
        if (Object.hasOwn(overrides, property)) {
          return overrides[property];
        }
        const value = Reflect.get(container, property, container);
        return typeof value === "function" ? value.bind(container) : value;
      },
      has: (_target, property) =>
        property !== "row" &&
        (Object.hasOwn(overrides, property) || property in container),
    }
  ) as SandboxHandle;
}

async function closeAfterFailure(
  error: unknown,
  container: Container,
  containers?: Containers,
  destroyPersistent = false
): Promise<never> {
  const cleanupErrors: unknown[] = [];
  const [closed] = await Promise.allSettled([container.close()]);
  if (closed.status === "rejected") {
    cleanupErrors.push(closed.reason);
  }
  if (destroyPersistent && containers !== undefined) {
    const [deleted] = await Promise.allSettled([
      containers.delete(container.id),
    ]);
    if (deleted.status === "rejected") {
      cleanupErrors.push(deleted.reason);
    }
  }
  if (cleanupErrors.length > 0) {
    throw new AggregateError(
      [error, ...cleanupErrors],
      `${errorMessage(error)}\nSandbox cleanup also failed: ${cleanupErrors.map(errorMessage).join("; ")}`,
      { cause: error }
    );
  }
  throw error;
}

function raceSignal<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) {
    return work;
  }
  if (signal.aborted) {
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });
}

interface PendingPersistentBoot {
  readonly promise: Promise<Container>;
  settledContainer?: Container;
  waiters: number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface SharedSandboxOptions {
  readonly overrideMountSource?: string;
  readonly recordedId?: string;
  readonly signal: () => AbortSignal | undefined;
  readonly write?: () => ((value: unknown) => void) | undefined;
}

interface StagedMountEntry {
  handles: number;
  readonly staged: StagedCopyOnWrite;
}

export class SandboxesManager implements Sandboxes {
  readonly #deps: SandboxesDeps;
  readonly #handles = new WeakMap<SandboxHandle, Container>();
  readonly #persistentPending = new Map<string, PendingPersistentBoot>();
  readonly #staged = new Map<string, StagedMountEntry>();
  readonly #started = new Set<string>();
  #opened: Promise<Containers> | undefined;

  constructor(deps: SandboxesDeps) {
    this.#deps = deps;
  }

  containerOf(sandbox: SandboxHandle): Container {
    const container = this.#handles.get(sandbox);
    if (!container) {
      throw new Error("The sandbox must be opened by this engine.");
    }
    return container;
  }

  #handle(container: Container, site: HandleSite) {
    const stagedEntry = this.#staged.get(container.id);
    let effectiveSite = site;
    if (stagedEntry !== undefined) {
      const diff = (options?: CopyOnWriteDiffOptions) =>
        stagedEntry.staged.diff(options);
      if (site.close === undefined) {
        stagedEntry.handles += 1;
        let released = false;
        const close = async (): Promise<void> => {
          try {
            await container.close();
          } finally {
            if (!released) {
              released = true;
              stagedEntry.handles -= 1;
              if (
                stagedEntry.handles === 0 &&
                this.#staged.get(container.id) === stagedEntry
              ) {
                this.#staged.delete(container.id);
                await stagedEntry.staged.dispose();
              }
            }
          }
        };
        effectiveSite = { ...site, close, diff };
      } else {
        effectiveSite = { ...site, diff };
      }
    }
    const handle = wrap(container, effectiveSite);
    this.#handles.set(handle, container);
    return handle;
  }

  containers(): Promise<Containers> {
    this.#opened ??= this.#deps.containers();
    return this.#opened;
  }

  async #open(id: string, signal?: AbortSignal): Promise<Container> {
    const containers = await this.containers();
    return containers.open(id, signal);
  }

  #validateStart(
    sandbox: SandboxDefinition | SandboxSpec,
    overrideMountSource?: string
  ) {
    const { root } = this.#deps;
    const dirs: MountDirs = {
      cwd: overrideMountSource ?? workingDirectory(root),
      root,
    };
    const persistent = persistentMetaOf(sandbox);
    const resolvedMount = resolveMountTag(sandbox, dirs, overrideMountSource);
    const resolvedAccess = resolvedAccessFor(sandbox);
    assertValidCowSpec(sandbox, persistent !== undefined);
    assertNotPersistentWorktreeMount(persistent !== undefined, resolvedMount);
    return { dirs, persistent, resolvedAccess, resolvedMount };
  }

  async #findPersistent(
    containers: Containers,
    sandbox: SandboxDefinition | SandboxSpec,
    key: string,
    mountTag: string,
    accessTag: string,
    specHash: string
  ): Promise<string | undefined> {
    const rows = await containers.list();
    for (const row of rows) {
      if (!REUSABLE_ROW_STATUSES.has(row.status)) {
        continue;
      }
      const parsed = parseRowSpec(row.spec);
      if (
        this.#recordedAuthMatches(parsed, sandbox, containers) &&
        persistentRowMatchesSpec(
          parsed,
          sandbox,
          key,
          mountTag,
          accessTag,
          specHash
        )
      ) {
        return row.id;
      }
    }
    return undefined;
  }

  async #bootOrReusePersistent(
    sandbox: SandboxDefinition | SandboxSpec,
    containers: Containers,
    dirs: MountDirs,
    options: {
      readonly key: string;
      readonly overrideMountSource?: string;
      readonly resolvedAccess: string;
      readonly resolvedMount: string;
      readonly specHash: string;
      readonly workspaceMaterialization?: WorkspaceMaterialization;
    }
  ): Promise<Container> {
    const existingId = await this.#findPersistent(
      containers,
      sandbox,
      options.key,
      options.resolvedMount,
      options.resolvedAccess,
      options.specHash
    );
    if (existingId !== undefined) {
      try {
        const reopened = await containers.open(existingId);
        this.#started.add(reopened.id);
        return reopened;
      } catch {
        // Fall through and boot a fresh persistent container if reattach fails
      }
    }
    return await this.#bootFresh(sandbox, containers, dirs, {
      extraLabels: {
        [PERSISTENT_ACCESS_LABEL]: options.resolvedAccess,
        [PERSISTENT_KEY_LABEL]: options.key,
        [PERSISTENT_MOUNT_LABEL]: options.resolvedMount,
        [PERSISTENT_SPEC_LABEL]: options.specHash,
      },
      ...(options.overrideMountSource === undefined
        ? {}
        : { overrideMountSource: options.overrideMountSource }),
      persistent: true,
      ...(options.workspaceMaterialization === undefined
        ? {}
        : { workspaceMaterialization: options.workspaceMaterialization }),
    });
  }

  async #acquirePersistent(
    sandbox: SandboxDefinition | SandboxSpec,
    containers: Containers,
    dirs: MountDirs,
    options: {
      readonly key: string;
      readonly overrideMountSource?: string;
      readonly resolvedAccess: string;
      readonly resolvedMount: string;
      readonly signal?: AbortSignal;
      readonly specHash: string;
      readonly workspaceMaterialization?: WorkspaceMaterialization;
    }
  ): Promise<Container> {
    options.signal?.throwIfAborted();
    const cacheKey = `${options.key}\0${options.resolvedMount}\0${options.resolvedAccess}\0${options.specHash}`;
    let entry = this.#persistentPending.get(cacheKey);
    if (entry === undefined) {
      const created: PendingPersistentBoot = {
        promise: this.#bootOrReusePersistent(sandbox, containers, dirs, {
          key: options.key,
          ...(options.overrideMountSource === undefined
            ? {}
            : { overrideMountSource: options.overrideMountSource }),
          resolvedAccess: options.resolvedAccess,
          resolvedMount: options.resolvedMount,
          specHash: options.specHash,
          ...(options.workspaceMaterialization === undefined
            ? {}
            : { workspaceMaterialization: options.workspaceMaterialization }),
        }).then((container) => {
          created.settledContainer = container;
          return container;
        }),
        waiters: 0,
      };
      entry = created;
      this.#persistentPending.set(cacheKey, entry);
      created.promise
        .finally(() => {
          if (this.#persistentPending.get(cacheKey) === created) {
            this.#persistentPending.delete(cacheKey);
          }
          if (created.waiters === 0 && created.settledContainer !== undefined) {
            const orphan = created.settledContainer;
            created.settledContainer = undefined;
            orphan.close().catch(() => undefined);
          }
        })
        .catch(() => undefined);
    }
    entry.waiters += 1;
    try {
      const base = await raceSignal(entry.promise, options.signal);
      options.signal?.throwIfAborted();
      return await containers.open(base.id, options.signal);
    } finally {
      entry.waiters -= 1;
      if (entry.waiters === 0 && entry.settledContainer !== undefined) {
        const base = entry.settledContainer;
        entry.settledContainer = undefined;
        await base.close().catch(() => undefined);
      }
    }
  }

  async #start(
    sandbox: SandboxDefinition | SandboxSpec,
    signal?: AbortSignal,
    overrideMountSource?: string
  ): Promise<Container> {
    const { trustMount, workspaceMaterialization } = this.#deps;
    const { dirs, persistent, resolvedAccess, resolvedMount } =
      this.#validateStart(sandbox, overrideMountSource);
    if (
      trustMount !== undefined &&
      hasExplicitRootMount(sandbox) &&
      resolvedMount !== "none"
    ) {
      await trustMount(resolvedMount);
    }
    const containers = await this.containers();

    if (persistent !== undefined) {
      return await this.#acquirePersistent(sandbox, containers, dirs, {
        key: persistent.key,
        ...(overrideMountSource === undefined ? {} : { overrideMountSource }),
        resolvedAccess,
        resolvedMount,
        ...(signal === undefined ? {} : { signal }),
        specHash: persistentSpecHash(sandbox, resolvedMount, resolvedAccess),
        ...(workspaceMaterialization === undefined
          ? {}
          : { workspaceMaterialization }),
      });
    }

    return await this.#bootFresh(sandbox, containers, dirs, {
      overrideMountSource,
      persistent: false,
      signal,
      workspaceMaterialization,
    });
  }

  async #stageCowMount(
    containers: Containers,
    sandbox: SandboxDefinition | SandboxSpec,
    dirs: MountDirs,
    options: {
      readonly bindWorkspace: boolean;
      readonly overrideMountSource?: string;
      readonly persistent: boolean;
      readonly signal?: AbortSignal;
    }
  ): Promise<StagedCopyOnWrite | undefined> {
    if (
      "files" in sandbox ||
      sandbox.mount === "none" ||
      sandbox.access !== "copy-on-write"
    ) {
      return undefined;
    }
    assertValidCowSpec(sandbox, options.persistent);
    if (!options.bindWorkspace) {
      return undefined;
    }
    const stage = this.#deps.stageCopyOnWrite;
    if (stage === undefined) {
      throw new SandboxError(
        "unsupported",
        "copy-on-write mounts require a host staging adapter"
      );
    }
    const sourcePath =
      options.overrideMountSource ?? mountSource(sandbox, dirs);
    await containers.validateMounts?.([
      {
        access: "read-only",
        executable: sandbox.executable ?? false,
        id: "workspace",
        source: { kind: "host-directory", path: sourcePath },
        target: sandbox.target ?? WORKSPACE_TARGET,
      },
    ]);
    return await stage(sourcePath, {
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  }

  async #materializeContainer(
    container: Container,
    containers: Containers,
    sandbox: SandboxDefinition | SandboxSpec,
    dirs: MountDirs,
    options: {
      readonly overrideMountSource?: string;
      readonly persistent: boolean;
      readonly workspaceMaterialization?: WorkspaceMaterialization;
    }
  ): Promise<void> {
    if ("files" in sandbox) {
      await container.files
        .copyIn(sandboxFiles(sandbox.files))
        .catch((error: unknown) =>
          closeAfterFailure(error, container, containers, options.persistent)
        );
      return;
    }
    if (
      typeof options.workspaceMaterialization !== "function" ||
      sandbox.mount === "none"
    ) {
      return;
    }
    const target = sandbox.target ?? WORKSPACE_TARGET;
    await options
      .workspaceMaterialization(container, {
        source: options.overrideMountSource ?? mountSource(sandbox, dirs),
        target,
      })
      .catch((error: unknown) =>
        closeAfterFailure(error, container, containers, options.persistent)
      );
  }

  #resolveAuthMounts(
    sandbox: SandboxDefinition | SandboxSpec,
    explicitLocalBind: boolean
  ): readonly ContainerMount[] {
    if (sandbox.auth === undefined) {
      return [];
    }
    if (!explicitLocalBind) {
      throw new SandboxError(
        "unsupported",
        "sandbox auth requires a local host-directory bind mount"
      );
    }
    if (sandbox.network === undefined || sandbox.network === "none") {
      throw new Error(
        'sandbox auth requires network access (for example network: "open")'
      );
    }
    if (this.#deps.extraMounts === undefined) {
      throw new SandboxError(
        "unsupported",
        "sandbox auth is not configured on this engine"
      );
    }
    return this.#deps.extraMounts(sandbox);
  }

  async #bootFresh(
    sandbox: SandboxDefinition | SandboxSpec,
    containers: Containers,
    dirs: MountDirs,
    options: {
      readonly extraLabels?: Readonly<Record<string, string>>;
      readonly overrideMountSource?: string;
      readonly persistent: boolean;
      readonly signal?: AbortSignal;
      readonly workspaceMaterialization?: WorkspaceMaterialization;
    }
  ): Promise<Container> {
    const { workspaceMaterialization } = options;
    const explicitLocalBind =
      containers.capabilities.mounts?.includes("host-directory") === true;
    const driverSupportsBind =
      containers.capabilities.mounts === undefined || explicitLocalBind;
    const bindWorkspace =
      workspaceMaterialization === undefined
        ? driverSupportsBind
        : workspaceMaterialization === "bind";
    if (
      !("files" in sandbox) &&
      sandbox.mount !== "none" &&
      !bindWorkspace &&
      typeof workspaceMaterialization !== "function"
    ) {
      throw new SandboxError(
        "unsupported",
        "driver does not support host-directory mounts and no workspaceMaterialization callback is configured"
      );
    }
    const requestedAccess = resolvedAccessFor(sandbox);
    if (
      !bindWorkspace &&
      requestedAccess !== "none" &&
      requestedAccess !== "read-write"
    ) {
      throw new SandboxError(
        "unsupported",
        `sandbox access "${requestedAccess}" requires a host-directory bind mount`
      );
    }
    const extraMounts = this.#resolveAuthMounts(sandbox, explicitLocalBind);
    const staged = await this.#stageCowMount(containers, sandbox, dirs, {
      bindWorkspace,
      ...(options.overrideMountSource === undefined
        ? {}
        : { overrideMountSource: options.overrideMountSource }),
      persistent: options.persistent,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    const effectiveMountSource = staged?.path ?? options.overrideMountSource;
    const mergedLabels: Record<string, string> = {
      ...options.extraLabels,
      [MOUNT_ACCESS_LABEL]: requestedAccess,
      ...(sandbox.auth === undefined ? {} : { [AUTH_LABEL]: sandbox.auth }),
    };
    let container: Container;
    try {
      container = await containers.start(
        constraintsFor(sandbox, dirs, {
          bindWorkspace,
          extraLabels: mergedLabels,
          ...(extraMounts.length > 0 ? { extraMounts } : {}),
          ...(effectiveMountSource === undefined
            ? {}
            : { overrideMountSource: effectiveMountSource }),
          persistent: options.persistent,
        }),
        options.signal
      );
    } catch (error: unknown) {
      await staged?.dispose().catch(() => undefined);
      throw error;
    }
    try {
      await this.#materializeContainer(container, containers, sandbox, dirs, {
        ...(options.overrideMountSource === undefined
          ? {}
          : { overrideMountSource: options.overrideMountSource }),
        persistent: options.persistent,
        ...(workspaceMaterialization === undefined
          ? {}
          : { workspaceMaterialization }),
      });
    } catch (error: unknown) {
      await staged?.dispose().catch(() => undefined);
      throw error;
    }
    if (staged !== undefined) {
      this.#staged.set(container.id, { handles: 0, staged });
    }
    this.#started.add(container.id);
    return container;
  }

  #recordedAuthMatches(
    parsed: ReturnType<typeof parseRowSpec>,
    sandbox: SandboxDefinition | SandboxSpec,
    containers: Containers
  ): boolean {
    const recordedAuth = parsed.labels[AUTH_LABEL];
    const recordedAuthMounts = parsed.mounts.filter(
      (mount) => mount.id === "claude-auth"
    );
    if (sandbox.auth === undefined) {
      return recordedAuth === undefined && recordedAuthMounts.length === 0;
    }
    if (recordedAuth !== sandbox.auth) {
      return false;
    }
    const explicitLocalBind =
      containers.capabilities.mounts?.includes("host-directory") === true;
    let expectedMounts: readonly ContainerMount[];
    try {
      expectedMounts = this.#resolveAuthMounts(sandbox, explicitLocalBind);
    } catch {
      return false;
    }
    if (recordedAuthMounts.length !== expectedMounts.length) {
      return false;
    }
    return expectedMounts.every((expected) =>
      recordedAuthMounts.some(
        (recorded) =>
          recorded.id === expected.id &&
          recorded.target === expected.target &&
          expected.source.kind === "host-directory" &&
          recorded.source?.kind === "host-directory" &&
          typeof recorded.source.path === "string" &&
          normalizePath(recorded.source.path) ===
            normalizePath(expected.source.path)
      )
    );
  }

  #recordedRowMatches(
    containers: Containers,
    rowId: string,
    specJson: string,
    sandbox: SandboxDefinition | SandboxSpec,
    overrideMountSource?: string
  ): boolean {
    const parsed = parseRowSpec(specJson);
    if (!this.#recordedAuthMatches(parsed, sandbox, containers)) {
      return false;
    }
    const requestedAccess = resolvedAccessFor(sandbox);
    if (requestedAccess === "copy-on-write") {
      return this.#staged.has(rowId);
    }
    const { labels, mounts } = parsed;
    const logicalAccess =
      labels[MOUNT_ACCESS_LABEL] ?? labels[PERSISTENT_ACCESS_LABEL];
    if (logicalAccess !== undefined && logicalAccess !== requestedAccess) {
      return false;
    }
    const persistent = persistentMetaOf(sandbox);
    if (persistent !== undefined) {
      const { root } = this.#deps;
      const dirs = { cwd: overrideMountSource ?? workingDirectory(root), root };
      const expectedMount = resolveMountTag(sandbox, dirs, overrideMountSource);
      const expectedSpecHash = persistentSpecHash(
        sandbox,
        expectedMount,
        requestedAccess
      );
      if (
        !persistentRowMatchesSpec(
          parsed,
          sandbox,
          persistent.key,
          expectedMount,
          requestedAccess,
          expectedSpecHash
        )
      ) {
        return false;
      }
    }
    const workspaceMount = mounts.find((m) => m.id === "workspace");
    if (requestedAccess === "none") {
      return workspaceMount === undefined;
    }
    if (workspaceMount !== undefined) {
      return (workspaceMount.access ?? "read-write") === requestedAccess;
    }
    return requestedAccess === "read-write";
  }

  async #tryReopenRecorded(
    containers: Containers,
    recordedId: string,
    sandbox: SandboxDefinition | SandboxSpec,
    signal?: AbortSignal,
    overrideMountSource?: string
  ): Promise<Container | undefined> {
    const row = await containers.get(recordedId);
    if (
      row === null ||
      !REUSABLE_ROW_STATUSES.has(row.status) ||
      !this.#recordedRowMatches(
        containers,
        row.id,
        row.spec,
        sandbox,
        overrideMountSource
      )
    ) {
      return undefined;
    }
    try {
      const container = await containers.open(recordedId, signal);
      this.#started.add(container.id);
      return container;
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      return undefined;
    }
  }

  async startShared(
    sandbox: SandboxDefinition | SandboxSpec,
    options: SharedSandboxOptions
  ): Promise<{ readonly containerId: string; readonly handle: SandboxHandle }> {
    const signal = options.signal();
    this.#validateStart(sandbox, options.overrideMountSource);
    let container: Container | undefined;
    if (options.recordedId !== undefined) {
      const containers = await this.containers();
      container = await this.#tryReopenRecorded(
        containers,
        options.recordedId,
        sandbox,
        signal,
        options.overrideMountSource
      );
    }
    container ??= await this.#start(
      sandbox,
      signal,
      options.overrideMountSource
    );
    const { write } = options;
    const handle = this.#handle(container, {
      signal: options.signal,
      ...(write === undefined
        ? {}
        : {
            write: (value) => write()?.(value),
          }),
    });
    return { containerId: container.id, handle };
  }

  adopt(container: Container, signal?: AbortSignal): SandboxHandle {
    return this.#handle(container, {
      close: () => Promise.resolve(),
      signal: () => signal,
    });
  }

  async open(id: string): Promise<SandboxHandle> {
    return this.#handle(await this.#open(id), { signal: () => undefined });
  }

  async start(
    sandbox: SandboxDefinition | SandboxSpec,
    options?: SandboxStartOptions
  ): Promise<SandboxHandle> {
    const resolved = applyStartOptions(sandbox, options);
    return this.#handle(await this.#start(resolved), {
      signal: () => undefined,
    });
  }

  scoped(fallback: ManagerArgs): Sandboxes {
    const attach = (
      container: Container,
      { frame, scope, write }: ManagerArgs,
      signal: AbortSignal
    ): Promise<SandboxHandle> => {
      const handle = this.#handle(container, {
        signal: () => frame.signal,
        write,
      });
      return scope.retain(frame, handle, signal);
    };
    return {
      open: async (id) => {
        const args = executionArgs(fallback);
        const { signal } = args.frame;
        return attach(await this.#open(id, signal), args, signal);
      },
      start: async (sandbox, options) => {
        const resolved = applyStartOptions(sandbox, options);
        const args = executionArgs(fallback);
        const { frame, scope } = args;
        const { signal } = frame;
        this.#validateStart(resolved);
        const { key } = scope.claim(frame, KIND);
        const containers = await this.containers();
        const recorded = scope.ledger.get<string>(key);
        if (recorded !== undefined && this.#started.has(recorded)) {
          const reopened = await this.#tryReopenRecorded(
            containers,
            recorded,
            resolved,
            signal
          );
          if (reopened !== undefined) {
            return attach(reopened, args, signal);
          }
          scope.ledger.set(key, undefined);
        }
        const container = await this.#start(resolved, signal);
        const handle = await attach(container, args, signal);
        scope.ledger.set(key, container.id);
        return handle;
      },
    };
  }

  async close(): Promise<void> {
    try {
      await this.#opened?.then((containers) => containers.shutdown());
    } finally {
      const pending = [...this.#staged.values()];
      this.#staged.clear();
      await Promise.allSettled(pending.map((entry) => entry.staged.dispose()));
    }
  }
}
