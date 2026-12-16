import { canonicalizeJson } from "@foundry/lib/json";
import { DEFAULT_SANDBOX_WORKING_DIRECTORY } from "@foundry/sandbox";
import { ambient } from "~/lib/async-context";
import { SANDBOX_PERSISTENT } from "~/lib/definitions/handles";
import type {
  ImageSandbox,
  PersistentSandboxMeta,
  SandboxDefinition,
  SandboxMount,
  SandboxSpec,
} from "~/lib/definitions/types";
import { current } from "~/lib/runs/scope";
import { sha256HexSync } from "~/lib/shared/hash";

export const MOUNT_ACCESS_LABEL = "marbles.mount.access";
export const PERSISTENT_ACCESS_LABEL = "marbles.persistent.access";
export const PERSISTENT_KEY_LABEL = "marbles.persistent";
export const PERSISTENT_MOUNT_LABEL = "marbles.persistent.mount";
export const PERSISTENT_SPEC_LABEL = "marbles.persistent.spec";
export const WORKSPACE_TARGET = DEFAULT_SANDBOX_WORKING_DIRECTORY;

export interface MountDirs {
  readonly cwd: string;
  readonly root: string;
}

interface ParsedRowMount {
  readonly access?: string;
  readonly id?: string;
}

export interface ParsedRowSpec {
  readonly expose?: unknown;
  readonly image?: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly mounts: readonly ParsedRowMount[];
  readonly network?: unknown;
  readonly publicEnvironment?: Readonly<Record<string, string>>;
  readonly resources?: unknown;
  readonly secrets?: unknown;
  readonly workdir?: string;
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

function normalizeHostPath(path: string): string {
  return normalizePosix(path.replaceAll("\\", "/"));
}

export function isStrictAncestorPath(
  candidate: string,
  descendant: string
): boolean {
  const normalizedCandidate = normalizeHostPath(candidate);
  const normalizedDescendant = normalizeHostPath(descendant);
  if (normalizedCandidate === normalizedDescendant) {
    return false;
  }
  const prefix = normalizedCandidate === "/" ? "/" : `${normalizedCandidate}/`;
  return normalizedDescendant.startsWith(prefix);
}

export function normalizeSandboxMount(mount: SandboxMount): SandboxMount {
  if (typeof mount === "object" && "root" in mount) {
    return { root: mount.root };
  }
  return mount;
}

function resolveMountPath(root: string, target: string): string {
  const raw = isAbsolutePath(target) ? target : `${root}/${target}`;
  return normalizeHostPath(raw);
}

export function mountSource(spec: ImageSandbox, dirs: MountDirs): string {
  if (spec.mount === undefined || spec.mount === "." || spec.mount === "none") {
    return dirs.cwd;
  }
  const target = "root" in spec.mount ? spec.mount.root : spec.mount.path;
  return resolveMountPath(dirs.root, target);
}

export function resolveMountTag(
  sandbox: SandboxDefinition | SandboxSpec,
  dirs: MountDirs,
  overrideMountSource?: string
): string {
  if ("files" in sandbox || sandbox.mount === "none") {
    return "none";
  }
  return overrideMountSource ?? mountSource(sandbox, dirs);
}

export function resolvedAccessFor(
  sandbox: SandboxDefinition | SandboxSpec
): "none" | "read-write" | "read-only" | "copy-on-write" {
  if ("files" in sandbox || sandbox.mount === "none") {
    return "none";
  }
  return sandbox.access ?? "read-write";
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

export function assertValidCowSpec(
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

function activeRunWorktreeRoots(): readonly string[] {
  const roots = new Set<string>();
  const add = (
    env:
      | {
          readonly worktree: { readonly root: string } | null;
          readonly worktreeOwned: boolean;
        }
      | undefined
  ) => {
    if (
      env?.worktreeOwned &&
      typeof env.worktree?.root === "string" &&
      env.worktree.root.length > 0
    ) {
      roots.add(normalizeHostPath(env.worktree.root));
    }
  };
  const store = current.getStore();
  add(store?.environment);
  add(ambient.currentWorkflow.get()?.environment);
  add(store?.scope.environment);
  for (const root of store?.scope.worktreeRoots() ?? []) {
    if (root.length > 0) {
      roots.add(normalizeHostPath(root));
    }
  }
  return [...roots];
}

export function assertNotPersistentWorktreeMount(
  persistent: boolean,
  resolvedMount: string,
  worktreeRoots: readonly string[] = activeRunWorktreeRoots()
): void {
  if (!persistent || resolvedMount === "none" || worktreeRoots.length === 0) {
    return;
  }
  const normalizedMount = normalizeHostPath(resolvedMount);
  for (const worktreeRoot of worktreeRoots) {
    if (
      normalizedMount === worktreeRoot ||
      normalizedMount.startsWith(`${worktreeRoot}/`)
    ) {
      throw new Error(
        'persistent sandbox cannot bind-mount an ephemeral per-run worktree; disable worktree isolation, pass mount: "none", or use a non-persistent sandbox template'
      );
    }
  }
}

function stripUndefined(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripUndefined);
  }
  if (typeof value === "object" && value !== null) {
    const clean: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) {
        clean[key] = stripUndefined(entry);
      }
    }
    return clean;
  }
  return value;
}

export function persistentSpecHash(
  sandbox: SandboxDefinition | SandboxSpec,
  resolvedMount: string,
  resolvedAccess: string
): string {
  const target =
    ("target" in sandbox ? sandbox.target : undefined) ?? WORKSPACE_TARGET;
  const spec = {
    access: resolvedAccess,
    executable: "files" in sandbox ? false : (sandbox.executable ?? false),
    expose: sandbox.expose ?? [],
    files: "files" in sandbox ? sandbox.files : null,
    image: sandbox.image ?? null,
    mount: resolvedMount,
    network: sandbox.network ?? null,
    publicEnvironment: sandbox.publicEnvironment ?? {},
    resources: sandbox.resources ?? null,
    secrets: sandbox.secrets ?? [],
    target: resolvedMount === "none" ? null : target,
    workdir: sandbox.workdir ?? target,
  };
  return sha256HexSync(canonicalizeJson(stripUndefined(spec)));
}

export function parseRowSpec(specJson: string): ParsedRowSpec {
  try {
    const parsed = JSON.parse(specJson) as Partial<ParsedRowSpec>;
    return {
      ...(parsed.expose === undefined ? {} : { expose: parsed.expose }),
      ...(parsed.image === undefined ? {} : { image: parsed.image }),
      labels: parsed.labels ?? {},
      mounts: Array.isArray(parsed.mounts) ? parsed.mounts : [],
      ...(parsed.network === undefined ? {} : { network: parsed.network }),
      ...(parsed.publicEnvironment === undefined
        ? {}
        : { publicEnvironment: parsed.publicEnvironment }),
      ...(parsed.resources === undefined
        ? {}
        : { resources: parsed.resources }),
      ...(parsed.secrets === undefined ? {} : { secrets: parsed.secrets }),
      ...(parsed.workdir === undefined ? {} : { workdir: parsed.workdir }),
    };
  } catch {
    return { labels: {}, mounts: [] };
  }
}

function canonicalEqual(left: unknown, right: unknown): boolean {
  return (
    canonicalizeJson(stripUndefined(left)) ===
    canonicalizeJson(stripUndefined(right))
  );
}

function legacyRowMatchesSpec(
  parsed: ParsedRowSpec,
  sandbox: SandboxDefinition | SandboxSpec
): boolean {
  if ("files" in sandbox) {
    return false;
  }
  const target = sandbox.target ?? WORKSPACE_TARGET;
  return (
    (parsed.image ?? null) === (sandbox.image ?? null) &&
    canonicalEqual(parsed.network ?? null, sandbox.network ?? null) &&
    canonicalEqual(
      parsed.publicEnvironment ?? {},
      sandbox.publicEnvironment ?? {}
    ) &&
    canonicalEqual(parsed.secrets ?? [], sandbox.secrets ?? []) &&
    canonicalEqual(parsed.expose ?? [], sandbox.expose ?? []) &&
    canonicalEqual(parsed.resources ?? null, sandbox.resources ?? null) &&
    (parsed.workdir ?? WORKSPACE_TARGET) === (sandbox.workdir ?? target)
  );
}

export function persistentRowMatchesSpec(
  parsed: ParsedRowSpec,
  sandbox: SandboxDefinition | SandboxSpec,
  expectedKey: string,
  expectedMount: string,
  expectedAccess: string,
  expectedSpecHash: string
): boolean {
  const { labels } = parsed;
  const rowAccess =
    labels[PERSISTENT_ACCESS_LABEL] ??
    (expectedMount === "none" ? "none" : "read-write");
  if (
    labels[PERSISTENT_KEY_LABEL] !== expectedKey ||
    labels[PERSISTENT_MOUNT_LABEL] !== expectedMount ||
    rowAccess !== expectedAccess
  ) {
    return false;
  }
  const recordedSpecHash = labels[PERSISTENT_SPEC_LABEL];
  if (recordedSpecHash !== undefined) {
    return recordedSpecHash === expectedSpecHash;
  }
  return legacyRowMatchesSpec(parsed, sandbox);
}
