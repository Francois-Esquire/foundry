import { EmitListeners } from "~/lib/events/records-gate";
import type { Fact } from "~/lib/events/source";

const OBSERVE_ORIGINS = ["local", "inner", "all"] as const;

export type ObserveOrigin = (typeof OBSERVE_ORIGINS)[number];

export function isObserveOrigin(value: unknown): value is ObserveOrigin {
  return value === "local" || value === "inner" || value === "all";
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
      readonly reason: "no-outer-orbit" | "origin-loop";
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

export interface PropagatedReceiver {
  receivePropagated(
    input: PropagateInput
  ): Promise<{ readonly deduplicated: boolean; readonly position: number }>;
}

export const NO_ORBITS: Orbits = {
  propagate: () =>
    Promise.resolve({ propagated: false, reason: "no-outer-orbit" }),
};

const TRAILING_SEPARATORS = /[\\/]+$/;
const BACKSLASH = /\\/g;
const WINDOWS_DRIVE_ROOT = /^[a-zA-Z]:$/;
const WINDOWS_DRIVE_PREFIX = /^[a-zA-Z]:(?:\/|$)/;

function workspaceName(root: string | null): string | null {
  if (root === null) {
    return null;
  }
  const trimmed = root.replace(TRAILING_SEPARATORS, "");
  if (trimmed === "" || WINDOWS_DRIVE_ROOT.test(trimmed)) {
    return null;
  }
  const slash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  const name = slash === -1 ? trimmed : trimmed.slice(slash + 1);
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
  const normalized = root.replace(BACKSLASH, "/");
  if (normalized === "") {
    return undefined;
  }
  if (normalized.startsWith("/")) {
    const trimmed = normalized.replace(TRAILING_SEPARATORS, "");
    const parts =
      trimmed === "" ? [] : collapseSegments(trimmed.slice(1).split("/"));
    return ["/", ...parts];
  }
  if (WINDOWS_DRIVE_PREFIX.test(normalized)) {
    const drive = normalized.slice(0, 2).toLowerCase();
    const rest = normalized.slice(2).replace(TRAILING_SEPARATORS, "");
    const parts = rest === "" ? [] : collapseSegments(rest.slice(1).split("/"));
    return [drive, ...parts];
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
      readonly receiver: PropagatedReceiver;
      readonly workspace: ObserveWorkspace;
    }
  >();
  readonly #listeners = new Map<string, EmitListeners>();

  register(
    workspace: { readonly id: string; readonly root: string },
    receiver: PropagatedReceiver
  ): () => void {
    const identity = workspaceOf(workspace.id, workspace.root);
    this.#entries.set(identity.id, { receiver, workspace: identity });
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
    if (
      target.id === input.fromWorkspace.id ||
      target.id === input.origin.workspace.id
    ) {
      return { propagated: false, reason: "origin-loop" };
    }
    const entry = this.#entries.get(target.id);
    if (entry === undefined) {
      return { propagated: false, reason: "no-outer-orbit" };
    }
    const outcome = await entry.receiver.receivePropagated(input);
    if (!outcome.deduplicated) {
      this.#listeners.get(target.id)?.emit();
    }
    return {
      deduplicated: outcome.deduplicated,
      position: outcome.position,
      propagated: true,
      target: { ...target },
    };
  }

  watch(scope: string, listener: () => void): () => void {
    let listeners = this.#listeners.get(scope);
    if (listeners === undefined) {
      listeners = new EmitListeners();
      this.#listeners.set(scope, listeners);
    }
    return listeners.add(listener);
  }
}
