import type {
  Container,
  ContainerSpecInput,
  Containers,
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

const PERSISTENT_KEY_LABEL = "marbles.persistent";
const PERSISTENT_MOUNT_LABEL = "marbles.persistent.mount";
const REUSABLE_ROW_STATUSES: ReadonlySet<string> = new Set([
  "starting",
  "running",
  "paused",
  "restarting",
  "stopped",
]);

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

export interface SandboxesDeps {
  readonly containers: () => Promise<Containers>;
  readonly root: string;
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
  return {
    ...passed,
    ...(labels === undefined ? {} : { labels }),
    ...(lifetime === undefined ? {} : { lifetime }),
    mounts: shouldBind
      ? [
          {
            access: "read-write" as const,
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
  container: Container
): Promise<never> {
  const [closed] = await Promise.allSettled([container.close()]);
  if (closed.status === "rejected") {
    throw new AggregateError(
      [error, closed.reason],
      `${errorMessage(error)}\nSandbox cleanup also failed: ${errorMessage(closed.reason)}`,
      { cause: error }
    );
  }
  throw error;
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

function labelsOfRow(specJson: string): Readonly<Record<string, string>> {
  try {
    const parsed = JSON.parse(specJson) as {
      readonly labels?: Readonly<Record<string, string>>;
    };
    return parsed.labels ?? {};
  } catch {
    return {};
  }
}

export class SandboxesManager implements Sandboxes {
  readonly #deps: SandboxesDeps;
  readonly #handles = new WeakMap<SandboxHandle, Container>();
  readonly #persistentPending = new Map<string, Promise<Container>>();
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
    const handle = wrap(container, site);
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
    mountTag: string
  ): Promise<string | undefined> {
    const rows = await containers.list();
    for (const row of rows) {
      if (!REUSABLE_ROW_STATUSES.has(row.status)) {
        continue;
      }
      const labels = labelsOfRow(row.spec);
      if (
        labels[PERSISTENT_KEY_LABEL] === key &&
        labels[PERSISTENT_MOUNT_LABEL] === mountTag
      ) {
        return row.id;
      }
    }
    return undefined;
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

    if (persistent !== undefined) {
      const cacheKey = `${persistent.key}\0${resolvedMount}`;
      const existingPending = this.#persistentPending.get(cacheKey);
      if (existingPending !== undefined) {
        const container = await existingPending;
        return containers.open(container.id, signal);
      }
      const boot = (async () => {
        const existingId = await this.#findPersistent(
          containers,
          persistent.key,
          resolvedMount
        );
        if (existingId !== undefined) {
          try {
            const reopened = await containers.open(existingId, signal);
            this.#started.add(reopened.id);
            return reopened;
          } catch {
            // Fall through and boot a fresh persistent container if reattach fails
          }
        }
        return await this.#bootFresh(sandbox, containers, dirs, {
          extraLabels: {
            [PERSISTENT_KEY_LABEL]: persistent.key,
            [PERSISTENT_MOUNT_LABEL]: resolvedMount,
          },
          overrideMountSource,
          persistent: true,
          signal,
          workspaceMaterialization,
        });
      })();
      this.#persistentPending.set(cacheKey, boot);
      try {
        return await boot;
      } finally {
        if (this.#persistentPending.get(cacheKey) === boot) {
          this.#persistentPending.delete(cacheKey);
        }
      }
    }

    return await this.#bootFresh(sandbox, containers, dirs, {
      overrideMountSource,
      persistent: false,
      signal,
      workspaceMaterialization,
    });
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
    const container = await containers.start(
      constraintsFor(sandbox, dirs, {
        bindWorkspace,
        ...(options.extraLabels === undefined
          ? {}
          : { extraLabels: options.extraLabels }),
        ...(options.overrideMountSource === undefined
          ? {}
          : { overrideMountSource: options.overrideMountSource }),
        persistent: options.persistent,
      }),
      options.signal
    );
    if ("files" in sandbox) {
      await container.files
        .copyIn(guestFiles(sandbox.files))
        .catch((error: unknown) => closeAfterFailure(error, container));
    } else if (
      typeof workspaceMaterialization === "function" &&
      sandbox.mount !== "none"
    ) {
      const target = sandbox.target ?? WORKSPACE_TARGET;
      await workspaceMaterialization(container, {
        source: options.overrideMountSource ?? mountSource(sandbox, dirs),
        target,
      }).catch((error: unknown) => closeAfterFailure(error, container));
    }
    this.#started.add(container.id);
    return container;
  }

  async startShared(
    sandbox: SandboxDefinition | SandboxSpec,
    options: SharedSandboxOptions
  ): Promise<{ readonly containerId: string; readonly handle: SandboxHandle }> {
    const signal = options.signal();
    let container: Container | undefined;
    if (
      options.recordedId !== undefined &&
      this.#started.has(options.recordedId)
    ) {
      try {
        container = await this.#open(options.recordedId, signal);
      } catch {
        container = undefined;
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
      { frame, write }: ManagerArgs
    ): SandboxHandle => {
      const handle = this.#handle(container, {
        signal: () => frame.signal,
        write,
      });
      frame.opened.add(handle);
      return handle;
    };
    return {
      open: async (id) => {
        const args = executionArgs(fallback);
        return attach(await this.#open(id, args.frame.signal), args);
      },
      start: async (sandbox) => {
        const args = executionArgs(fallback);
        const { frame, scope } = args;
        const { key } = scope.claim(frame, KIND);
        await this.containers();
        const recorded = scope.ledger.get<string>(key);
        if (recorded !== undefined && this.#started.has(recorded)) {
          try {
            return attach(await this.#open(recorded, frame.signal), args);
          } catch {
            scope.ledger.set(key, undefined);
          }
        }
        const container = await this.#start(sandbox, frame.signal);
        scope.ledger.set(key, container.id);
        return attach(container, args);
      },
    };
  }

  async close(): Promise<void> {
    await this.#opened?.then((containers) => containers.shutdown());
  }
}
