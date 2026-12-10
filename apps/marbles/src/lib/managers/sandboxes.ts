import type {
  Container,
  ContainerSpecInput,
  Containers,
  CopyOnWriteDiff,
  CopyOnWriteDiffOptions,
  CopyOnWriteStageOptions,
  StagedCopyOnWrite,
} from "@foundry/sandbox";
import {
  DEFAULT_SANDBOX_WORKING_DIRECTORY,
  SandboxError,
} from "@foundry/sandbox";
import type { ManagerArgs } from "~/lib/definitions/bindings";
import { SANDBOX_PERSISTENT } from "~/lib/definitions/handles";
import type {
  ImageSandbox,
  PersistentSandboxMeta,
  SandboxDefinition,
  Sandboxes,
  SandboxHandle,
  SandboxSpec,
} from "~/lib/definitions/types";
import { executionArgs } from "~/lib/durable/execution";
import { workingDirectory } from "~/lib/runs/scope";

const MOUNT_ACCESS_LABEL = "marbles.mount.access";
const PERSISTENT_ACCESS_LABEL = "marbles.persistent.access";
const PERSISTENT_KEY_LABEL = "marbles.persistent";
const PERSISTENT_MOUNT_LABEL = "marbles.persistent.mount";
const REUSABLE_ROW_STATUSES: ReadonlySet<string> = new Set([
  "running",
  "paused",
]);

function resolvedAccessFor(
  sandbox: SandboxDefinition | SandboxSpec
): "none" | "read-write" | "read-only" | "copy-on-write" {
  if ("files" in sandbox || sandbox.mount === "none") {
    return "none";
  }
  return sandbox.access ?? "read-write";
}

function assertValidCowSpec(
  sandbox: SandboxDefinition | SandboxSpec,
  persistent: boolean
): void {
  if (resolvedAccessFor(sandbox) !== "copy-on-write") {
    return;
  }
  if (persistent) {
    throw new Error(
      'persistent sandbox cannot use access: "copy-on-write"; use access: "read-write" or "read-only", or a non-persistent sandbox template'
    );
  }
  if (sandbox.lifetime?.whenReleased === "keep") {
    throw new Error(
      'sandbox with lifetime.whenReleased: "keep" cannot use access: "copy-on-write"; use access: "read-write" or "read-only", or lifetime.whenReleased: "stop"'
    );
  }
}

export function persistentMetaOf(
  sandbox: SandboxDefinition | SandboxSpec
): PersistentSandboxMeta | undefined {
  const meta: unknown = Reflect.get(sandbox, SANDBOX_PERSISTENT);
  if (
    typeof meta === "object" &&
    meta !== null &&
    typeof (meta as PersistentSandboxMeta).key === "string"
  ) {
    return meta as PersistentSandboxMeta;
  }
  return undefined;
}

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
  readonly root: string;
  readonly stageCopyOnWrite?: CopyOnWriteStager;
  readonly workspaceMaterialization?: WorkspaceMaterialization;
}

const WORKSPACE_TARGET = DEFAULT_SANDBOX_WORKING_DIRECTORY;
const KIND = "sandboxes.start";

export interface MountDirs {
  readonly cwd: string;
  readonly root: string;
}

const WINDOWS_ABSOLUTE = /^[a-zA-Z]:[\\/]/;

function isAbsolutePath(path: string): boolean {
  return (
    path.startsWith("/") || path.startsWith("\\") || WINDOWS_ABSOLUTE.test(path)
  );
}

function normalizePosix(path: string): string {
  const absolute = path.startsWith("/");
  const segments: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      if (segments.length > 0 && segments.at(-1) !== "..") {
        segments.pop();
      } else if (!absolute) {
        segments.push("..");
      }
    } else {
      segments.push(segment);
    }
  }
  const joined = segments.join("/");
  if (absolute) {
    return `/${joined}`;
  }
  return joined || ".";
}

function resolveMountPath(root: string, target: string): string {
  const raw = isAbsolutePath(target) ? target : `${root}/${target}`;
  return normalizePosix(raw.replaceAll("\\", "/"));
}

function mountSource(spec: ImageSandbox, dirs: MountDirs): string {
  if (spec.mount === undefined || spec.mount === "." || spec.mount === "none") {
    return dirs.cwd;
  }
  return resolveMountPath(dirs.root, spec.mount.path);
}

export function guestFiles(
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
    mounts: shouldBind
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
      : [],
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

interface ParsedRowMount {
  readonly access?: string;
  readonly id?: string;
}

function parseRowSpec(specJson: string): {
  readonly labels: Readonly<Record<string, string>>;
  readonly mounts: readonly ParsedRowMount[];
} {
  try {
    const parsed = JSON.parse(specJson) as {
      readonly labels?: Readonly<Record<string, string>>;
      readonly mounts?: readonly ParsedRowMount[];
    };
    return {
      labels: parsed.labels ?? {},
      mounts: Array.isArray(parsed.mounts) ? parsed.mounts : [],
    };
  } catch {
    return { labels: {}, mounts: [] };
  }
}

function labelsOfRow(specJson: string): Readonly<Record<string, string>> {
  return parseRowSpec(specJson).labels;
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

  async #findPersistent(
    containers: Containers,
    key: string,
    mountTag: string,
    accessTag: string
  ): Promise<string | undefined> {
    const rows = await containers.list();
    for (const row of rows) {
      if (!REUSABLE_ROW_STATUSES.has(row.status)) {
        continue;
      }
      const labels = labelsOfRow(row.spec);
      const rowAccess =
        labels[PERSISTENT_ACCESS_LABEL] ??
        (mountTag === "none" ? "none" : "read-write");
      if (
        labels[PERSISTENT_KEY_LABEL] === key &&
        labels[PERSISTENT_MOUNT_LABEL] === mountTag &&
        rowAccess === accessTag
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
      readonly workspaceMaterialization?: WorkspaceMaterialization;
    }
  ): Promise<Container> {
    const existingId = await this.#findPersistent(
      containers,
      options.key,
      options.resolvedMount,
      options.resolvedAccess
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
      readonly workspaceMaterialization?: WorkspaceMaterialization;
    }
  ): Promise<Container> {
    options.signal?.throwIfAborted();
    const cacheKey = `${options.key}\0${options.resolvedMount}\0${options.resolvedAccess}`;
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
    const { root, workspaceMaterialization } = this.#deps;
    const containers = await this.containers();
    const dirs = { cwd: overrideMountSource ?? workingDirectory(root), root };
    const persistent = persistentMetaOf(sandbox);
    const resolvedMount =
      "files" in sandbox || sandbox.mount === "none"
        ? "none"
        : (overrideMountSource ?? mountSource(sandbox, dirs));
    const resolvedAccess = resolvedAccessFor(sandbox);

    assertValidCowSpec(sandbox, persistent !== undefined);

    if (persistent !== undefined) {
      return await this.#acquirePersistent(sandbox, containers, dirs, {
        key: persistent.key,
        ...(overrideMountSource === undefined ? {} : { overrideMountSource }),
        resolvedAccess,
        resolvedMount,
        ...(signal === undefined ? {} : { signal }),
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
        .copyIn(guestFiles(sandbox.files))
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
    const driverSupportsBind =
      containers.capabilities.mounts === undefined ||
      containers.capabilities.mounts.includes("host-directory");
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
    };
    let container: Container;
    try {
      container = await containers.start(
        constraintsFor(sandbox, dirs, {
          bindWorkspace,
          extraLabels: mergedLabels,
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

  #recordedRowMatches(
    rowId: string,
    specJson: string,
    sandbox: SandboxDefinition | SandboxSpec,
    overrideMountSource?: string
  ): boolean {
    const requestedAccess = resolvedAccessFor(sandbox);
    if (requestedAccess === "copy-on-write") {
      return this.#staged.has(rowId);
    }
    const { labels, mounts } = parseRowSpec(specJson);
    const logicalAccess =
      labels[MOUNT_ACCESS_LABEL] ?? labels[PERSISTENT_ACCESS_LABEL];
    if (logicalAccess !== undefined && logicalAccess !== requestedAccess) {
      return false;
    }
    const workspaceMount = mounts.find((m) => m.id === "workspace");
    if (requestedAccess === "none") {
      return workspaceMount === undefined;
    }
    const persistent = persistentMetaOf(sandbox);
    if (persistent !== undefined) {
      const { root } = this.#deps;
      const dirs = { cwd: overrideMountSource ?? workingDirectory(root), root };
      const expectedMount = overrideMountSource ?? mountSource(sandbox, dirs);
      const rowAccess = labels[PERSISTENT_ACCESS_LABEL] ?? "read-write";
      if (
        labels[PERSISTENT_KEY_LABEL] !== persistent.key ||
        labels[PERSISTENT_MOUNT_LABEL] !== expectedMount ||
        rowAccess !== requestedAccess
      ) {
        return false;
      }
    }
    if (workspaceMount !== undefined) {
      return (workspaceMount.access ?? "read-write") === requestedAccess;
    }
    return requestedAccess === "read-write";
  }

  async startShared(
    sandbox: SandboxDefinition | SandboxSpec,
    options: SharedSandboxOptions
  ): Promise<{ readonly containerId: string; readonly handle: SandboxHandle }> {
    const signal = options.signal();
    const persistent = persistentMetaOf(sandbox);
    assertValidCowSpec(sandbox, persistent !== undefined);
    let container: Container | undefined;
    if (options.recordedId !== undefined) {
      const containers = await this.containers();
      const row = await containers.get(options.recordedId);
      if (
        row !== null &&
        REUSABLE_ROW_STATUSES.has(row.status) &&
        this.#recordedRowMatches(
          row.id,
          row.spec,
          sandbox,
          options.overrideMountSource
        )
      ) {
        try {
          container = await containers.open(options.recordedId, signal);
          this.#started.add(container.id);
        } catch (error) {
          if (signal?.aborted) {
            throw error;
          }
          container = undefined;
        }
      }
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
    sandbox: SandboxDefinition | SandboxSpec
  ): Promise<SandboxHandle> {
    return this.#handle(await this.#start(sandbox), {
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
      start: async (sandbox) => {
        const args = executionArgs(fallback);
        const { frame, scope } = args;
        const { signal } = frame;
        const { key } = scope.claim(frame, KIND);
        await this.containers();
        const recorded = scope.ledger.get<string>(key);
        if (recorded !== undefined && this.#started.has(recorded)) {
          const reopened = await this.#open(recorded, signal).catch(() => {
            scope.record(frame, key, undefined);
          });
          if (reopened !== undefined) {
            return attach(reopened, args, signal);
          }
        }
        const container = await this.#start(sandbox, signal);
        const handle = await attach(container, args, signal);
        scope.record(frame, key, container.id);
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
