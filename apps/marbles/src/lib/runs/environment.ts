import type { HarnessPermissionProfile } from "@foundry/agents/harness";
import type { WorkspaceGit, WorkspaceWorktree } from "@foundry/workspaces";
import { ambient } from "~/lib/async-context";
import type {
  ExecutionConfig,
  SandboxDefinition,
  SandboxHandle,
  SandboxPolicy,
  SandboxSpec,
  WorkspaceHandle,
  WorktreeCleanup,
  WorktreePolicy,
} from "~/lib/definitions/types";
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
  readonly repository: string;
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

export interface RunEnvironmentDeps {
  readonly config?: ExecutionConfig;
  readonly defaults?: ExecutionDefaults;
  readonly kind?: "step" | "workflow";
  readonly ledger: Ledger;
  readonly legacyPath?: readonly string[];
  readonly name: string;
  readonly parent?: RunEnvironment;
  readonly path: readonly string[];
  readonly root: string;
  readonly runId: string;
  readonly sandboxes: SandboxesManager;
  readonly signal: () => AbortSignal;
  readonly workspaces: WorkspacesManager;
}

export interface RunEnvironment {
  readonly cwd: string;
  dispose(outcome: EnvironmentOutcome): Promise<void>;
  prepare(): Promise<void>;
  readonly profile: HarnessPermissionProfile | undefined;
  sandbox(): Promise<SandboxHandle | null>;
  readonly sandboxConfigured: boolean;
  sharedInstance(definition: SandboxDefinition): Promise<SandboxHandle>;
  readonly workspace: WorkspaceHandle;
  readonly workspaceRoot: string;
  readonly worktree: WorkspaceWorktree | null;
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
  config: ExecutionConfig | undefined,
  root: string,
  workspaceRoot: string
): boolean {
  if ("files" in spec || spec.mount === "none") {
    return false;
  }
  if (spec.mount === undefined || spec.mount === ".") {
    return true;
  }
  if (config?.workspace !== undefined) {
    return resolvePath(root, spec.mount.path) === workspaceRoot;
  }
  return resolvePath(root, spec.mount.path) === workspaceRoot;
}

interface ResolvedPolicy {
  readonly inheritsSandbox: boolean;
  readonly inheritsWorktree: boolean;
  readonly ownSandboxSpec: SandboxDefinition | SandboxSpec | null;
  readonly ownWorktreePolicy: WorktreePolicy | null;
  readonly profile: HarnessPermissionProfile | undefined;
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

async function openOrCutWorktree(input: {
  readonly git: WorkspaceGit;
  readonly ledger: Ledger;
  readonly ledgerKey: string;
  readonly legacyLedgerKey?: string;
  readonly name: string;
  readonly policy: WorktreePolicy;
  readonly runId: string;
}): Promise<{
  readonly cleanup: WorktreeCleanup;
  readonly worktree: WorkspaceWorktree;
}> {
  const { git, ledger, ledgerKey, legacyLedgerKey, name, policy, runId } =
    input;
  let recorded = ledger.get<RecordedWorktree>(ledgerKey);
  let fromLegacy = false;
  if (recorded === undefined && legacyLedgerKey !== undefined) {
    const legacy = ledger.get<RecordedWorktree>(legacyLedgerKey);
    if (legacy !== undefined && legacy.repository === git.root) {
      recorded = legacy;
      fromLegacy = true;
    }
  }
  if (recorded !== undefined) {
    const listed = await git.worktrees();
    const existing = listed.find(
      (candidate) => candidate.root === recorded.root
    );
    if (existing !== undefined) {
      if (fromLegacy && legacyLedgerKey !== undefined) {
        ledger.set(ledgerKey, recorded);
        ledger.set(legacyLedgerKey, undefined);
      }
      return { cleanup: recorded.cleanup, worktree: existing };
    }
    ledger.set(
      fromLegacy && legacyLedgerKey ? legacyLedgerKey : ledgerKey,
      undefined
    );
  }
  const branch =
    typeof policy.branch === "function"
      ? policy.branch({ name, runId })
      : policy.branch;
  const worktree = await git.worktree({
    base: policy.base ?? "HEAD",
    ...(branch === undefined ? {} : { branch }),
  });
  const cleanup = policy.cleanup ?? "always";
  ledger.set(ledgerKey, {
    branch: worktree.branch,
    cleanup,
    repository: worktree.repository,
    root: worktree.root,
  } satisfies RecordedWorktree);
  return { cleanup, worktree };
}

export function createRunEnvironment(deps: RunEnvironmentDeps): RunEnvironment {
  const {
    config,
    kind = "step",
    legacyPath,
    ledger,
    name,
    parent,
    path,
    root,
    runId,
    sandboxes,
    signal,
    workspaces,
  } = deps;
  const pathKey = `${kind}:${JSON.stringify(path)}`;
  const legacyPathKey = (legacyPath ?? path).join(".");
  const worktreeLedgerKey = `marbles:env-worktree:${pathKey}`;
  const legacyWorktreeLedgerKey = `marbles:env-worktree:${legacyPathKey}`;
  const sandboxLedgerKey = `marbles:env-sandbox:${pathKey}`;
  const legacySandboxLedgerKey = `marbles:env-sandbox:${legacyPathKey}`;

  const {
    inheritsSandbox,
    inheritsWorktree,
    ownSandboxSpec,
    ownWorktreePolicy,
    profile,
    sandboxGloballyDisabled,
    workspaceRoot,
  } = resolveEnvironmentPolicy(deps);

  let effectiveCwd = inheritsWorktree
    ? (parent?.cwd ?? workspaceRoot)
    : workspaceRoot;
  let activeWorktree: WorkspaceWorktree | null = inheritsWorktree
    ? (parent?.worktree ?? null)
    : null;
  let activeWorktreeCleanup: WorktreeCleanup =
    ownWorktreePolicy?.cleanup ?? "always";
  let ownsWorktree = false;
  let preparePromise: Promise<void> | undefined;
  let removingWorktree: Promise<void> | undefined;

  let ownSandboxPromise: Promise<SandboxHandle | null> | undefined;
  let ownSandboxHandle: SandboxHandle | undefined;
  let disposed = false;
  const extraInstances = new Map<string, Promise<SandboxHandle>>();
  const extraHandles = new Set<SandboxHandle>();

  const dynamicSite = () => ({
    signal: () => ambient.currentRun.get()?.frame.signal ?? signal(),
    write: () => ambient.currentRun.get()?.write,
  });

  const assertNotPersistentWorktree = (
    spec: SandboxDefinition | SandboxSpec | null,
    hasWorktree: boolean
  ): void => {
    if (
      hasWorktree &&
      spec !== null &&
      persistentMetaOf(spec) !== undefined &&
      sameWorkspaceMount(spec, config, root, workspaceRoot)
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
    assertNotPersistentWorktree(spec, activeWorktree !== null);
    const overrideMountSource = sameWorkspaceMount(
      spec,
      config,
      root,
      workspaceRoot
    )
      ? effectiveCwd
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

  const doPrepare = async (): Promise<void> => {
    if (inheritsWorktree) {
      if (parent !== undefined) {
        await parent.prepare();
        effectiveCwd = parent.cwd;
        activeWorktree = parent.worktree;
      }
      assertNotPersistentWorktree(ownSandboxSpec, activeWorktree !== null);
      return;
    }
    if (ownWorktreePolicy === null) {
      return;
    }
    const git = workspaces.gitAt(workspaceRoot);
    if (git === undefined) {
      if (ownWorktreePolicy.ifNotGit === "error") {
        throw new Error(
          `"${name}": worktree isolation requires a git repository at ${workspaceRoot}`
        );
      }
      return;
    }
    assertNotPersistentWorktree(ownSandboxSpec, true);
    const opened = await openOrCutWorktree({
      git,
      ledger,
      ledgerKey: worktreeLedgerKey,
      legacyLedgerKey: legacyWorktreeLedgerKey,
      name,
      policy: ownWorktreePolicy,
      runId,
    });
    activeWorktree = opened.worktree;
    activeWorktreeCleanup = opened.cleanup;
    effectiveCwd = opened.worktree.root;
    ownsWorktree = true;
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
    const legacyInstanceLedgerKey = `marbles:env-sandbox-instance:${legacyPathKey}:${cacheKey}`;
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

  const dispose = async (outcome: EnvironmentOutcome): Promise<void> => {
    disposed = true;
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

    if (
      ownsWorktree &&
      activeWorktree !== null &&
      shouldCleanupWorktree(activeWorktreeCleanup, outcome)
    ) {
      if (removingWorktree === undefined) {
        const toRemove = activeWorktree;
        const pending = toRemove
          .remove({ force: true })
          .then(() => {
            activeWorktree = null;
            ownsWorktree = false;
            ledger.set(worktreeLedgerKey, undefined);
          })
          .finally(() => {
            if (removingWorktree === pending) {
              removingWorktree = undefined;
            }
          });
        removingWorktree = pending;
      }
      await removingWorktree;
    }
  };

  return {
    get cwd() {
      return effectiveCwd;
    },
    dispose,
    prepare,
    profile,
    sandbox,
    get sandboxConfigured() {
      if (sandboxGloballyDisabled) {
        return false;
      }
      return inheritsSandbox
        ? (parent?.sandboxConfigured ?? false)
        : ownSandboxSpec !== null;
    },
    sharedInstance,
    get workspace() {
      return workspaces.handleFor(effectiveCwd, activeWorktree ?? undefined);
    },
    workspaceRoot,
    get worktree() {
      return activeWorktree;
    },
  };
}
