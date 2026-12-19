import type {
  OpenWorktreeOptions,
  WorkspaceGit,
  WorkspaceWorktree,
} from "@foundry/workspaces";
import { ambient } from "~/lib/async-context";
import type {
  ConnectedWorktreePolicy,
  CurrentSandboxState,
  CutWorktreePolicy,
  ExecutionConfig,
  PermissionProfile,
  SandboxDefinition,
  SandboxHandle,
  SandboxPolicy,
  SandboxSpec,
  WorkspaceHandle,
  WorktreeCleanup,
  WorktreeConnectTarget,
  WorktreePolicy,
} from "~/lib/definitions/types";
import { type WorktreeEvent, worktreeEvent } from "~/lib/events/source";
import { persistentMetaOf } from "~/lib/managers/sandbox-policy";
import type { SandboxesManager } from "~/lib/managers/sandboxes";
import type { WorkspacesManager } from "~/lib/managers/workspaces";
import type { Ledger } from "~/lib/runs/ledger";

export type EnvironmentOutcome =
  | "complete"
  | "failed"
  | "cancelled"
  | "suspended";

export type ExecutionDefaults = Omit<ExecutionConfig, "workspace">;

interface RecordedWorktree {
  readonly branch: string | null;
  readonly cleanup: WorktreeCleanup;
  readonly owned?: boolean;
  readonly repository: string;
  readonly root: string;
  readonly sameRepository?: boolean;
}

interface CheckoutBinding {
  readonly cleanup: WorktreeCleanup;
  readonly owned: boolean;
  readonly sameRepository: boolean;
  readonly worktree: WorkspaceWorktree;
}

function targetPathOf(target: WorktreeConnectTarget): string {
  return typeof target === "string" ? target : target.root;
}

function isConnectedPolicy(
  policy: WorktreePolicy
): policy is ConnectedWorktreePolicy {
  return "connect" in policy && policy.connect !== undefined;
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

function resolvePath(root: string, target: string): string {
  const raw = isAbsolutePath(target) ? target : `${root}/${target}`;
  return normalizePosix(raw.replaceAll("\\", "/"));
}

function normalizeWorktree(
  value: boolean | WorktreePolicy | undefined
): WorktreePolicy | null {
  if (value === undefined || value === false) {
    return null;
  }
  return value === true ? {} : value;
}

function normalizeSandbox(
  value: SandboxPolicy | undefined
): SandboxDefinition | SandboxSpec | null {
  if (value === undefined || value === false) {
    return null;
  }
  return value === true ? {} : value;
}

function sandboxIdOf(
  spec: SandboxDefinition | SandboxSpec | null
): string | undefined {
  return spec !== null && "id" in spec && typeof spec.id === "string"
    ? spec.id
    : undefined;
}

function sandboxStateOf(own: {
  readonly handle: SandboxHandle | undefined;
  readonly inheritedFrom: RunEnvironment | undefined;
  readonly spec: SandboxDefinition | SandboxSpec | null;
  readonly starting: boolean;
}): CurrentSandboxState | null {
  if (own.spec === null) {
    return own.inheritedFrom?.sandboxState ?? null;
  }
  if (own.handle !== undefined) {
    return { id: own.handle.id, status: "running" };
  }
  return { id: null, status: own.starting ? "starting" : "configured" };
}

export interface RunEnvironmentDeps {
  readonly config?: ExecutionConfig;
  readonly defaults?: ExecutionDefaults;
  readonly input?: Readonly<Record<string, unknown>>;
  readonly kind?: "step" | "workflow" | "connect";
  readonly ledger: Ledger;
  readonly legacyPath?: readonly string[];
  readonly name: string;
  readonly onWorktreeEvent?: (event: WorktreeEvent) => Promise<void>;
  readonly parent?: RunEnvironment;
  readonly path: readonly string[];
  readonly root: string;
  readonly runId: string;
  readonly sandboxes: SandboxesManager;
  readonly signal: () => AbortSignal;
  readonly trustMountRoot?: (canonicalRoot: string) => Promise<void> | void;
  readonly workspaces: WorkspacesManager;
}

export interface RunEnvironment {
  connectWorktree(
    target: WorktreeConnectTarget,
    options?: OpenWorktreeOptions
  ): Promise<WorkspaceWorktree>;
  readonly cwd: string;
  dispose(outcome: EnvironmentOutcome): Promise<void>;
  prepare(): Promise<void>;
  readonly profile: PermissionProfile | undefined;
  sandbox(): Promise<SandboxHandle | null>;
  readonly sandboxActive: boolean;
  readonly sandboxConfigured: boolean;
  readonly sandboxSpec: SandboxDefinition | SandboxSpec | null;
  readonly sandboxState: CurrentSandboxState | null;
  sharedInstance(definition: SandboxDefinition): Promise<SandboxHandle>;
  readonly workspace: WorkspaceHandle;
  readonly workspaceRoot: string;
  readonly worktree: WorkspaceWorktree | null;
  readonly worktreeOwned: boolean;
}

function shouldCleanupWorktree(
  cleanup: WorktreeCleanup,
  outcome: EnvironmentOutcome
): boolean {
  if (outcome === "suspended") {
    return false;
  }
  if (cleanup === "always") {
    return true;
  }
  return cleanup === "on-success" && outcome === "complete";
}

function sameWorkspaceMount(
  spec: SandboxDefinition | SandboxSpec,
  root: string,
  workspaceRoot: string
): boolean {
  if ("files" in spec || spec.mount === "none") {
    return false;
  }
  if (spec.mount === undefined || spec.mount === ".") {
    return true;
  }
  const mountPath = "root" in spec.mount ? spec.mount.root : spec.mount.path;
  return resolvePath(root, mountPath) === workspaceRoot;
}

interface ResolvedPolicy {
  readonly inheritsSandbox: boolean;
  readonly inheritsWorktree: boolean;
  readonly ownSandboxSpec: SandboxDefinition | SandboxSpec | null;
  readonly ownWorktreePolicy: WorktreePolicy | null;
  readonly profile: PermissionProfile | undefined;
  readonly sandboxGloballyDisabled: boolean;
  readonly workspaceRoot: string;
}

function resolveEnvironmentPolicy(
  deps: Pick<RunEnvironmentDeps, "config" | "defaults" | "parent" | "root">
): ResolvedPolicy {
  const { config, defaults, parent, root } = deps;
  const sandboxGloballyDisabled = defaults?.sandbox === false;
  const hasOwnWorkspace = config?.workspace !== undefined;
  const workspaceRoot =
    config?.workspace === undefined
      ? (parent?.workspaceRoot ?? root)
      : resolvePath(root, config.workspace.path);
  const inheritsWorktree =
    parent !== undefined && !hasOwnWorkspace && config?.worktree === undefined;
  const ownWorktreePolicy = inheritsWorktree
    ? null
    : normalizeWorktree(
        config?.worktree === undefined ? defaults?.worktree : config.worktree
      );
  const inheritsSandbox =
    !sandboxGloballyDisabled &&
    parent !== undefined &&
    !hasOwnWorkspace &&
    config?.worktree === undefined &&
    config?.sandbox === undefined;
  const ownSandboxSpec =
    sandboxGloballyDisabled || inheritsSandbox
      ? null
      : normalizeSandbox(
          config?.sandbox === undefined ? defaults?.sandbox : config.sandbox
        );
  const profile = config?.profile ?? parent?.profile ?? defaults?.profile;
  return {
    inheritsSandbox,
    inheritsWorktree,
    ownSandboxSpec,
    ownWorktreePolicy,
    profile,
    sandboxGloballyDisabled,
    workspaceRoot,
  };
}

function readRecordedWorktree(
  ledger: Ledger,
  ledgerKey: string,
  legacyLedgerKey: string | undefined,
  repositoryRoot?: string
): { readonly fromLegacy: boolean; readonly recorded?: RecordedWorktree } {
  const direct = ledger.get<RecordedWorktree>(ledgerKey);
  if (direct !== undefined) {
    return { fromLegacy: false, recorded: direct };
  }
  if (legacyLedgerKey !== undefined) {
    const legacy = ledger.get<RecordedWorktree>(legacyLedgerKey);
    if (
      legacy !== undefined &&
      (repositoryRoot === undefined || legacy.repository === repositoryRoot)
    ) {
      return { fromLegacy: true, recorded: legacy };
    }
  }
  return { fromLegacy: false };
}

function writeRecordedWorktree(
  ledger: Ledger,
  ledgerKey: string,
  binding: CheckoutBinding
): void {
  ledger.set(ledgerKey, {
    branch: binding.worktree.branch,
    cleanup: binding.cleanup,
    owned: binding.owned,
    repository: binding.worktree.repository,
    root: binding.worktree.root,
    sameRepository: binding.sameRepository,
  } satisfies RecordedWorktree);
}

async function reopenRecordedWorktree(input: {
  readonly defaultSameRepository?: boolean;
  readonly fromLegacy: boolean;
  readonly git: WorkspaceGit;
  readonly ledger: Ledger;
  readonly ledgerKey: string;
  readonly legacyLedgerKey?: string;
  readonly name: string;
  readonly recorded: RecordedWorktree;
}): Promise<CheckoutBinding | undefined> {
  const {
    defaultSameRepository,
    fromLegacy,
    git,
    ledger,
    ledgerKey,
    legacyLedgerKey,
    name,
    recorded,
  } = input;
  const owned = recorded.owned !== false;
  const sameRepository =
    recorded.sameRepository ?? defaultSameRepository ?? true;
  let opened: WorkspaceWorktree;
  try {
    opened = await git.openWorktree(recorded.root, { sameRepository });
    if (!sameRepository && opened.repository !== recorded.repository) {
      throw new Error(
        `repository at ${recorded.root} changed from ${recorded.repository}`
      );
    }
  } catch (error) {
    if (!owned) {
      throw new Error(
        `"${name}": connected worktree at ${recorded.root} is no longer available`,
        { cause: error }
      );
    }
    ledger.set(
      fromLegacy && legacyLedgerKey ? legacyLedgerKey : ledgerKey,
      undefined
    );
    return undefined;
  }
  if (fromLegacy && legacyLedgerKey !== undefined) {
    ledger.set(ledgerKey, recorded);
    ledger.set(legacyLedgerKey, undefined);
  }
  return {
    cleanup: owned ? recorded.cleanup : "never",
    owned,
    sameRepository,
    worktree: opened,
  };
}

const worktreeInheritors = new WeakMap<RunEnvironment, Set<() => boolean>>();

export function createRunEnvironment(deps: RunEnvironmentDeps): RunEnvironment {
  const {
    input: stepInput = {},
    kind = "step",
    legacyPath,
    ledger,
    name,
    onWorktreeEvent,
    parent,
    path,
    root,
    runId,
    sandboxes,
    signal,
    trustMountRoot,
    workspaces,
  } = deps;
  const pathKey = `${kind}:${JSON.stringify(path)}`;
  const legacyPathKey =
    kind === "connect" ? undefined : (legacyPath ?? path).join(".");
  const worktreeLedgerKey = `marbles:env-worktree:${pathKey}`;
  const legacyWorktreeLedgerKey =
    legacyPathKey === undefined
      ? undefined
      : `marbles:env-worktree:${legacyPathKey}`;
  const sandboxLedgerKey = `marbles:env-sandbox:${pathKey}`;
  const legacySandboxLedgerKey =
    legacyPathKey === undefined
      ? undefined
      : `marbles:env-sandbox:${legacyPathKey}`;

  const {
    inheritsSandbox,
    inheritsWorktree,
    ownSandboxSpec,
    ownWorktreePolicy,
    profile,
    sandboxGloballyDisabled,
    workspaceRoot,
  } = resolveEnvironmentPolicy(deps);

  let effectiveCwd = workspaceRoot;
  let activeWorktree: WorkspaceWorktree | null = null;
  let activeWorktreeCleanup: WorktreeCleanup =
    ownWorktreePolicy !== null && !isConnectedPolicy(ownWorktreePolicy)
      ? (ownWorktreePolicy.cleanup ?? "always")
      : "never";
  let ownsWorktree = false;
  let preparePromise: Promise<void> | undefined;
  let removingWorktree: Promise<void> | undefined;

  let ownSandboxPromise: Promise<SandboxHandle | null> | undefined;
  let ownSandboxHandle: SandboxHandle | undefined;
  let disposed = false;
  const extraInstances = new Map<string, Promise<SandboxHandle>>();
  const extraHandles = new Set<SandboxHandle>();
  const inheritors = new Set<() => boolean>();

  const anyInheritorHasActiveSandbox = (): boolean => {
    for (const check of inheritors) {
      if (check()) {
        return true;
      }
    }
    return false;
  };

  const hasInheritingSandboxActive = (): boolean => {
    if (disposed || activeWorktree !== null) {
      return false;
    }
    return (
      ownSandboxPromise !== undefined ||
      extraInstances.size > 0 ||
      anyInheritorHasActiveSandbox()
    );
  };

  const parentInheritors =
    inheritsWorktree && parent !== undefined
      ? worktreeInheritors.get(parent)
      : undefined;
  parentInheritors?.add(hasInheritingSandboxActive);

  const currentWorktree = (): WorkspaceWorktree | null =>
    activeWorktree ?? (inheritsWorktree ? (parent?.worktree ?? null) : null);

  const currentCwd = (): string => {
    if (activeWorktree !== null) {
      return effectiveCwd;
    }
    if (inheritsWorktree) {
      return parent?.cwd ?? workspaceRoot;
    }
    return effectiveCwd;
  };

  const isOwnedWorktree = (): boolean =>
    ownsWorktree ||
    (activeWorktree === null &&
      inheritsWorktree &&
      (parent?.worktreeOwned ?? false));

  const dynamicSite = () => ({
    signal: () => ambient.currentRun.get()?.frame.signal ?? signal(),
    write: () => ambient.currentRun.get()?.write,
  });

  const assertNotPersistentWorktree = (
    spec: SandboxDefinition | SandboxSpec | null,
    hasOwnedWorktree: boolean
  ): void => {
    if (
      hasOwnedWorktree &&
      spec !== null &&
      persistentMetaOf(spec) !== undefined &&
      sameWorkspaceMount(spec, root, workspaceRoot)
    ) {
      throw new Error(
        `persistent sandbox cannot bind-mount an ephemeral per-run worktree; set worktree: false on "${name}" or pass a non-persistent sandbox template`
      );
    }
  };

  const bootSharedSandbox = async (
    spec: SandboxDefinition | SandboxSpec,
    ledgerKey: string,
    legacyLedgerKey: string | undefined,
    onReady: (handle: SandboxHandle) => void
  ): Promise<SandboxHandle> => {
    if (disposed) {
      throw new Error(`environment "${name}" has been disposed`);
    }
    await prepare();
    assertNotPersistentWorktree(spec, isOwnedWorktree());
    const overrideMountSource = sameWorkspaceMount(spec, root, workspaceRoot)
      ? currentCwd()
      : undefined;
    const recordedId =
      ledger.get<string>(ledgerKey) ??
      (legacyLedgerKey === undefined
        ? undefined
        : ledger.get<string>(legacyLedgerKey));
    const site = dynamicSite();
    const started = await sandboxes.startShared(spec, {
      ...(overrideMountSource === undefined ? {} : { overrideMountSource }),
      ...(recordedId === undefined ? {} : { recordedId }),
      signal: site.signal,
      write: site.write,
    });
    if (disposed) {
      await started.handle.close().catch(() => undefined);
      throw new Error(
        `environment "${name}" was disposed while starting sandbox`
      );
    }
    ledger.set(ledgerKey, started.containerId);
    if (legacyLedgerKey !== undefined) {
      ledger.set(legacyLedgerKey, undefined);
    }
    onReady(started.handle);
    return started.handle;
  };

  const emitWorktree = async (
    event:
      | { readonly owned: true; readonly type: "worktree.created" }
      | { readonly owned: false; readonly type: "worktree.connected" }
      | { readonly owned: boolean; readonly type: "worktree.removed" },
    worktree: WorkspaceWorktree
  ): Promise<void> => {
    if (onWorktreeEvent === undefined) {
      return;
    }
    await onWorktreeEvent(
      worktreeEvent({
        branch: worktree.branch,
        repository: worktree.repository,
        root: worktree.root,
        runId,
        ...event,
      })
    );
  };

  const bindCheckout = async (
    binding: CheckoutBinding,
    persist = true
  ): Promise<WorkspaceWorktree> => {
    activeWorktree = binding.worktree;
    activeWorktreeCleanup = binding.cleanup;
    effectiveCwd = binding.worktree.root;
    ownsWorktree = binding.owned;
    if (persist) {
      writeRecordedWorktree(ledger, worktreeLedgerKey, binding);
    }
    if (binding.sameRepository) {
      await trustMountRoot?.(binding.worktree.root);
    }
    return binding.worktree;
  };

  const restoreRecordedCheckout = async (options?: {
    readonly connectedOnly?: boolean;
    readonly defaultSameRepository?: boolean;
    readonly git?: WorkspaceGit;
    readonly ownedOnly?: boolean;
  }): Promise<boolean> => {
    const { fromLegacy, recorded } = readRecordedWorktree(
      ledger,
      worktreeLedgerKey,
      legacyWorktreeLedgerKey,
      options?.ownedOnly ? options.git?.root : undefined
    );
    if (recorded === undefined) {
      return false;
    }
    const owned = recorded.owned !== false;
    if (options?.connectedOnly && owned) {
      return false;
    }
    if (options?.ownedOnly && !owned) {
      return false;
    }
    const git = options?.git ?? workspaces.gitAt(workspaceRoot);
    if (git === undefined) {
      if (!owned) {
        throw new Error(
          `"${name}": connected worktree at ${recorded.root} requires a git repository at ${workspaceRoot}`
        );
      }
      return false;
    }
    const reopened = await reopenRecordedWorktree({
      ...(options?.defaultSameRepository === undefined
        ? {}
        : { defaultSameRepository: options.defaultSameRepository }),
      fromLegacy,
      git,
      ledger,
      ledgerKey: worktreeLedgerKey,
      legacyLedgerKey: legacyWorktreeLedgerKey,
      name,
      recorded,
    });
    if (reopened === undefined) {
      return false;
    }
    await bindCheckout(reopened, false);
    return true;
  };

  const prepareConnectedPolicy = async (
    policy: ConnectedWorktreePolicy
  ): Promise<void> => {
    if (
      await restoreRecordedCheckout({
        connectedOnly: true,
        defaultSameRepository: policy.sameRepository,
      })
    ) {
      return;
    }
    const git = workspaces.gitAt(workspaceRoot);
    if (git === undefined) {
      throw new Error(
        `"${name}": worktree.connect requires a git repository at ${workspaceRoot}`
      );
    }
    const target =
      typeof policy.connect === "function"
        ? policy.connect({ input: stepInput, name, runId })
        : policy.connect;
    const sameRepository = policy.sameRepository ?? true;
    const opened = await git.openWorktree(targetPathOf(target), {
      sameRepository,
    });
    await bindCheckout({
      cleanup: "never",
      owned: false,
      sameRepository,
      worktree: opened,
    });
    await emitWorktree({ owned: false, type: "worktree.connected" }, opened);
  };

  const prepareCutPolicy = async (policy: CutWorktreePolicy): Promise<void> => {
    const git = workspaces.gitAt(workspaceRoot);
    if (git === undefined) {
      if (policy.ifNotGit === "error") {
        throw new Error(
          `"${name}": worktree isolation requires a git repository at ${workspaceRoot}`
        );
      }
      return;
    }
    assertNotPersistentWorktree(ownSandboxSpec, true);
    if (await restoreRecordedCheckout({ git, ownedOnly: true })) {
      return;
    }
    const branch =
      typeof policy.branch === "function"
        ? policy.branch({ input: stepInput, name, runId })
        : policy.branch;
    const worktree = await git.worktree({
      base: policy.base ?? "HEAD",
      ...(branch === undefined ? {} : { branch }),
    });
    await bindCheckout({
      cleanup: policy.cleanup ?? "always",
      owned: true,
      sameRepository: true,
      worktree,
    });
    await emitWorktree({ owned: true, type: "worktree.created" }, worktree);
  };

  const doPrepare = async (): Promise<void> => {
    if (inheritsWorktree) {
      await parent?.prepare();
      await restoreRecordedCheckout({ connectedOnly: true });
      assertNotPersistentWorktree(ownSandboxSpec, isOwnedWorktree());
      return;
    }
    if (ownWorktreePolicy === null) {
      await restoreRecordedCheckout({ connectedOnly: true });
      return;
    }
    if (isConnectedPolicy(ownWorktreePolicy)) {
      await prepareConnectedPolicy(ownWorktreePolicy);
      return;
    }
    await prepareCutPolicy(ownWorktreePolicy);
  };

  const prepare = (): Promise<void> => {
    if (disposed) {
      return Promise.reject(
        new Error(`environment "${name}" has been disposed`)
      );
    }
    if (preparePromise === undefined) {
      const pending = doPrepare().catch((error: unknown) => {
        if (preparePromise === pending) {
          preparePromise = undefined;
        }
        throw error;
      });
      preparePromise = pending;
    }
    return preparePromise;
  };

  const assertCanConnect = (
    opened: WorkspaceWorktree,
    existing: WorkspaceWorktree | null
  ): void => {
    if (isOwnedWorktree()) {
      throw new Error(
        `cannot connect worktree "${opened.root}" because "${name}" already owns a workflow worktree at "${existing?.root ?? currentCwd()}"`
      );
    }
    if (existing !== null && existing.root !== opened.root) {
      throw new Error(
        `cannot connect worktree "${opened.root}" because "${name}" is already connected to "${existing.root}"; use worktree.connect(path, fn) for an isolated scope`
      );
    }
    const sandboxActive =
      ownSandboxPromise !== undefined ||
      extraInstances.size > 0 ||
      (inheritsSandbox && (parent?.sandboxActive ?? false)) ||
      anyInheritorHasActiveSandbox();
    if (sandboxActive && currentCwd() !== opened.root) {
      throw new Error(
        `cannot connect worktree "${opened.root}" after a sandbox has already started for "${currentCwd()}"; connect before starting the sandbox or use worktree.connect(path, fn)`
      );
    }
  };

  const bindConnectedCheckout = async (
    opened: WorkspaceWorktree,
    sameRepository: boolean,
    existing: WorkspaceWorktree | null
  ): Promise<WorkspaceWorktree> => {
    const alreadyConnectedHere =
      existing !== null && !isOwnedWorktree() && existing.root === opened.root;
    if (alreadyConnectedHere) {
      if (activeWorktree !== null) {
        return await bindCheckout({
          cleanup: "never",
          owned: false,
          sameRepository,
          worktree: opened,
        });
      }
      if (sameRepository) {
        await trustMountRoot?.(opened.root);
      }
      return opened;
    }
    const bound = await bindCheckout({
      cleanup: "never",
      owned: false,
      sameRepository,
      worktree: opened,
    });
    await emitWorktree({ owned: false, type: "worktree.connected" }, bound);
    return bound;
  };

  const connectInheritedWorktree = async (
    parentEnv: RunEnvironment,
    target: WorktreeConnectTarget,
    options?: OpenWorktreeOptions
  ): Promise<WorkspaceWorktree> => {
    const ownSandboxActive =
      ownSandboxPromise !== undefined || extraInstances.size > 0;
    if (!ownSandboxActive) {
      return await parentEnv.connectWorktree(target, options);
    }
    const git = workspaces.gitAt(workspaceRoot);
    const sameRepository = options?.sameRepository ?? true;
    const opened =
      git === undefined
        ? undefined
        : await git.openWorktree(targetPathOf(target), {
            sameRepository,
          });
    if (disposed) {
      throw new Error(`environment "${name}" has been disposed`);
    }
    if (opened === undefined || currentCwd() !== opened.root) {
      throw new Error(
        `cannot connect worktree "${opened?.root ?? targetPathOf(target)}" after a sandbox has already started for "${currentCwd()}"; connect before starting the sandbox or use worktree.connect(path, fn)`
      );
    }
    const existing = currentWorktree();
    if (isOwnedWorktree()) {
      throw new Error(
        `cannot connect worktree "${opened.root}" because "${name}" already owns a workflow worktree at "${existing?.root ?? currentCwd()}"`
      );
    }
    return await bindConnectedCheckout(opened, sameRepository, existing);
  };

  const connectWorktree = async (
    target: WorktreeConnectTarget,
    options?: OpenWorktreeOptions
  ): Promise<WorkspaceWorktree> => {
    if (disposed) {
      throw new Error(`environment "${name}" has been disposed`);
    }
    await prepare();
    if (inheritsWorktree && parent !== undefined) {
      return await connectInheritedWorktree(parent, target, options);
    }
    const git = workspaces.gitAt(workspaceRoot);
    if (git === undefined) {
      throw new Error(
        `"${name}": worktree.connect() requires a git repository at ${workspaceRoot}`
      );
    }
    const sameRepository = options?.sameRepository ?? true;
    const opened = await git.openWorktree(targetPathOf(target), {
      sameRepository,
    });
    if (disposed) {
      throw new Error(`environment "${name}" has been disposed`);
    }
    const existing = currentWorktree();
    const alreadyConnectedHere =
      existing !== null && !isOwnedWorktree() && existing.root === opened.root;
    if (!alreadyConnectedHere) {
      assertCanConnect(opened, existing);
    }
    return await bindConnectedCheckout(opened, sameRepository, existing);
  };

  const sandbox = (): Promise<SandboxHandle | null> => {
    if (sandboxGloballyDisabled) {
      return Promise.resolve(null);
    }
    if (inheritsSandbox && parent !== undefined) {
      return parent.sandbox();
    }
    if (ownSandboxSpec === null) {
      return Promise.resolve(null);
    }
    if (ownSandboxPromise === undefined) {
      const spec = ownSandboxSpec;
      const boot = bootSharedSandbox(
        spec,
        sandboxLedgerKey,
        legacySandboxLedgerKey,
        (handle) => {
          ownSandboxHandle = handle;
        }
      );
      const tracked: Promise<SandboxHandle | null> = boot.catch(
        (error: unknown) => {
          if (ownSandboxPromise === tracked) {
            ownSandboxPromise = undefined;
          }
          throw error;
        }
      );
      ownSandboxPromise = tracked;
    }
    return ownSandboxPromise;
  };

  const sharedInstance = (
    definition: SandboxDefinition
  ): Promise<SandboxHandle> => {
    const ownId = sandboxIdOf(ownSandboxSpec);
    if (
      !sandboxGloballyDisabled &&
      ownSandboxSpec !== null &&
      ownId !== undefined &&
      ownId === definition.id &&
      persistentMetaOf(ownSandboxSpec)?.key ===
        persistentMetaOf(definition)?.key
    ) {
      return sandbox().then((handle) => {
        if (handle === null) {
          throw new Error(`sandbox "${definition.id}" is not available`);
        }
        return handle;
      });
    }
    const cacheKey = `${definition.id}:${persistentMetaOf(definition)?.key ?? "ephemeral"}`;
    const existing = extraInstances.get(cacheKey);
    if (existing !== undefined) {
      return existing;
    }
    const instanceLedgerKey = `marbles:env-sandbox-instance:${pathKey}:${cacheKey}`;
    const legacyInstanceLedgerKey =
      legacyPathKey === undefined
        ? undefined
        : `marbles:env-sandbox-instance:${legacyPathKey}:${cacheKey}`;
    const boot = bootSharedSandbox(
      definition,
      instanceLedgerKey,
      legacyInstanceLedgerKey,
      (handle) => {
        extraHandles.add(handle);
      }
    );
    const tracked = boot.catch((error: unknown) => {
      if (extraInstances.get(cacheKey) === tracked) {
        extraInstances.delete(cacheKey);
      }
      throw error;
    });
    extraInstances.set(cacheKey, tracked);
    return tracked;
  };

  const removeOwnedWorktree = async (
    toRemove: WorkspaceWorktree
  ): Promise<void> => {
    await toRemove.remove({ force: true });
    activeWorktree = null;
    ownsWorktree = false;
    ledger.set(worktreeLedgerKey, undefined);
    await emitWorktree({ owned: true, type: "worktree.removed" }, toRemove);
  };

  const dispose = async (outcome: EnvironmentOutcome): Promise<void> => {
    disposed = true;
    parentInheritors?.delete(hasInheritingSandboxActive);
    const handlesToClose: SandboxHandle[] = [];
    if (ownSandboxHandle !== undefined) {
      handlesToClose.push(ownSandboxHandle);
      ownSandboxHandle = undefined;
    }
    ownSandboxPromise = undefined;
    for (const handle of extraHandles) {
      handlesToClose.push(handle);
    }
    extraHandles.clear();
    extraInstances.clear();
    await Promise.allSettled(handlesToClose.map((handle) => handle.close()));

    if (preparePromise !== undefined) {
      await preparePromise.catch(() => undefined);
    }

    if (!ownsWorktree) {
      if (activeWorktree !== null && outcome !== "suspended") {
        activeWorktree = null;
        ledger.set(worktreeLedgerKey, undefined);
      }
      return;
    }

    if (
      !(
        activeWorktree !== null &&
        shouldCleanupWorktree(activeWorktreeCleanup, outcome)
      )
    ) {
      return;
    }
    if (removingWorktree === undefined) {
      const pending = removeOwnedWorktree(activeWorktree).finally(() => {
        if (removingWorktree === pending) {
          removingWorktree = undefined;
        }
      });
      removingWorktree = pending;
    }
    await removingWorktree;
  };

  const env: RunEnvironment = {
    connectWorktree,
    get cwd() {
      return currentCwd();
    },
    dispose,
    prepare,
    profile,
    sandbox,
    get sandboxActive() {
      return (
        ownSandboxPromise !== undefined ||
        extraInstances.size > 0 ||
        (inheritsSandbox && (parent?.sandboxActive ?? false))
      );
    },
    get sandboxConfigured() {
      if (sandboxGloballyDisabled) {
        return false;
      }
      return inheritsSandbox
        ? (parent?.sandboxConfigured ?? false)
        : ownSandboxSpec !== null;
    },
    get sandboxSpec() {
      if (sandboxGloballyDisabled) {
        return null;
      }
      return inheritsSandbox ? (parent?.sandboxSpec ?? null) : ownSandboxSpec;
    },
    get sandboxState() {
      return sandboxStateOf({
        handle: ownSandboxHandle,
        inheritedFrom: inheritsSandbox ? parent : undefined,
        spec: ownSandboxSpec,
        starting: ownSandboxPromise !== undefined,
      });
    },
    sharedInstance,
    get workspace() {
      return workspaces.handleFor(currentCwd(), currentWorktree() ?? undefined);
    },
    workspaceRoot,
    get worktree() {
      return currentWorktree();
    },
    get worktreeOwned() {
      return isOwnedWorktree();
    },
  };
  worktreeInheritors.set(env, inheritors);
  return env;
}
