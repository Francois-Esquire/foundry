import type { ChangeLog } from "~/lib/events/log";
import type { Fact } from "~/lib/events/source";

const OBSERVE_ORIGINS = ["local", "inner", "all"] as const;

export type ObserveOrigin = (typeof OBSERVE_ORIGINS)[number];

export function isObserveOrigin(value: unknown): value is ObserveOrigin {
  return (
    typeof value === "string" &&
    (OBSERVE_ORIGINS as readonly string[]).includes(value)
  );
}

export interface ObserveWorkspace {
  readonly id: string;
  readonly name: string | null;
  readonly root: string | null;
}

export interface FactOrigin {
  readonly position: number;
  readonly workspace: ObserveWorkspace;
}

export type PropagateResult =
  | {
      readonly deduplicated: boolean;
      readonly position: number;
      readonly propagated: true;
      readonly target: ObserveWorkspace;
    }
  | {
      readonly propagated: false;
      readonly reason: "no-listener" | "no-outer-orbit";
    };

export interface ObserveContext {
  readonly position: number;
  propagate(): Promise<PropagateResult>;
  readonly propagated: boolean;
  readonly runId: string | null;
  readonly source: string;
  readonly workspace: ObserveWorkspace;
}

export interface PropagateInput {
  readonly fact: Fact;
  readonly fromWorkspace: ObserveWorkspace;
  readonly origin: FactOrigin;
  readonly recordedAt: number;
  readonly runId: string | null;
  readonly source: string;
}

export interface Orbits {
  propagate(input: PropagateInput): Promise<PropagateResult>;
  watch?(scope: string, listener: () => void): () => void;
}

export const NO_ORBITS: Orbits = {
  propagate: () =>
    Promise.resolve({ propagated: false, reason: "no-outer-orbit" }),
};

const TRAILING_POSIX_SEPARATORS = /\/+$/;
const BACKSLASH = /\\/g;
const WINDOWS_DRIVE_ROOT = /^[a-zA-Z]:$/;
const WINDOWS_DRIVE_PATH = /^[a-zA-Z]:(?:[\\/]|$)/;

function isWindowsPath(root: string): boolean {
  return WINDOWS_DRIVE_PATH.test(root) || root.startsWith("\\\\");
}

function workspaceName(root: string | null): string | null {
  if (root === null) {
    return null;
  }
  const normalized = isWindowsPath(root)
    ? root.replace(BACKSLASH, "/").replace(TRAILING_POSIX_SEPARATORS, "")
    : root.replace(TRAILING_POSIX_SEPARATORS, "");
  if (normalized === "" || WINDOWS_DRIVE_ROOT.test(normalized)) {
    return null;
  }
  const slash = normalized.lastIndexOf("/");
  const name = slash === -1 ? normalized : normalized.slice(slash + 1);
  return name === "" ? null : name;
}

export function workspaceOf(
  id: string,
  root: string | null = null
): ObserveWorkspace {
  return {
    id,
    name: workspaceName(root),
    root,
  };
}

function collapseSegments(parts: readonly string[]): readonly string[] {
  const stack: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") {
      continue;
    }
    if (part === "..") {
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  return stack;
}

function orbitSegments(root: string): readonly string[] | undefined {
  if (root === "") {
    return undefined;
  }
  if (root.startsWith("/")) {
    const trimmed = root.replace(TRAILING_POSIX_SEPARATORS, "");
    const parts =
      trimmed === "" ? [] : collapseSegments(trimmed.slice(1).split("/"));
    return ["/", ...parts];
  }
  if (WINDOWS_DRIVE_PATH.test(root)) {
    const normalized = root.replace(BACKSLASH, "/");
    const drive = normalized.slice(0, 2).toLowerCase();
    const rest = normalized.slice(2).replace(TRAILING_POSIX_SEPARATORS, "");
    const parts = rest === "" ? [] : collapseSegments(rest.slice(1).split("/"));
    return [drive, ...parts];
  }
  if (root.startsWith("\\\\")) {
    const normalized = root.replace(BACKSLASH, "/");
    const rest = normalized.slice(2).replace(TRAILING_POSIX_SEPARATORS, "");
    const parts = rest === "" ? [] : collapseSegments(rest.split("/"));
    return ["//", ...parts];
  }
  return undefined;
}

function isStrictAncestor(
  ancestor: readonly string[],
  child: readonly string[]
): boolean {
  if (ancestor.length >= child.length) {
    return false;
  }
  for (let index = 0; index < ancestor.length; index += 1) {
    if (ancestor[index] !== child[index]) {
      return false;
    }
  }
  return true;
}

export function outerOrbitOf(
  workspace: ObserveWorkspace,
  candidates: readonly ObserveWorkspace[]
): ObserveWorkspace | undefined {
  if (workspace.root === null) {
    return undefined;
  }
  const target = orbitSegments(workspace.root);
  if (target === undefined) {
    return undefined;
  }
  let nearest:
    | { readonly depth: number; readonly workspace: ObserveWorkspace }
    | undefined;
  for (const candidate of candidates) {
    if (candidate.id === workspace.id || candidate.root === null) {
      continue;
    }
    const segments = orbitSegments(candidate.root);
    if (segments === undefined || !isStrictAncestor(segments, target)) {
      continue;
    }
    if (
      nearest === undefined ||
      segments.length > nearest.depth ||
      (segments.length === nearest.depth && candidate.id < nearest.workspace.id)
    ) {
      nearest = { depth: segments.length, workspace: candidate };
    }
  }
  return nearest?.workspace;
}

export class MemoryOrbits implements Orbits {
  readonly #entries = new Map<
    string,
    {
      readonly log: ChangeLog;
      readonly workspace: ObserveWorkspace;
    }
  >();

  register(
    workspace: { readonly id: string; readonly root: string },
    log: ChangeLog
  ): () => void {
    const identity = workspaceOf(workspace.id, workspace.root);
    this.#entries.set(identity.id, { log, workspace: identity });
    return () => {
      this.unregister(identity.id);
    };
  }

  unregister(workspaceId: string): void {
    this.#entries.delete(workspaceId);
  }

  async propagate(input: PropagateInput): Promise<PropagateResult> {
    const candidates = [...this.#entries.values()].map(
      (item) => item.workspace
    );
    const target = outerOrbitOf(input.fromWorkspace, candidates);
    if (target === undefined) {
      return { propagated: false, reason: "no-outer-orbit" };
    }
    const entry = this.#entries.get(target.id);
    if (entry === undefined) {
      return { propagated: false, reason: "no-outer-orbit" };
    }
    if (!(await entry.log.hasInnerListener?.(input.source))) {
      return { propagated: false, reason: "no-listener" };
    }
    const outcome = await entry.log.recordPropagated(input);
    return {
      deduplicated: outcome.deduplicated,
      position: outcome.position,
      propagated: true,
      target: { ...target },
    };
  }
}
