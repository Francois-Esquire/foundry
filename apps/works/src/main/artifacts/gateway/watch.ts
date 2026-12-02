import type { ArtifactResolved } from "@foundry/artifacts";
import type { Permit } from "@foundry/authorization";
import { toIsoString } from "@foundry/lib/time";
import type { ModulePrincipal } from "@foundry/modules/gateway";
import { authorizeRuntimePermit } from "~/main/gateway/authority";
import { denied } from "~/main/gateway/provider-kit";
import { latest } from "~/main/platform/latest";
import { ARTIFACT_CAPABILITIES } from "./contract";
import {
  type ArtifactCapabilityHost,
  type ArtifactEntrySummary,
  entryOf,
  loadUserArtifact,
  resolveBinding,
  resolveScopedEntry,
  scopedEntryPath,
} from "./host";

export interface WatchRequest {
  readonly after?: { readonly contentId: string; readonly digest: string };
  readonly artifactId?: string;
  readonly binding?: string;
  readonly path?: string;
}

export interface WatchedEntryEvent {
  readonly artifactId: string;
  readonly contentId: string | null;
  readonly entry: ArtifactEntrySummary | null;
  readonly gap?: boolean;
  readonly kind: "change" | "removed" | "snapshot";
  readonly updatedAt: string | null;
}

type EntryState = Omit<WatchedEntryEvent, "gap" | "kind">;

const ACCESS_REVOKED = "Access to this Artifact was revoked";

interface PreparedWatch {
  readonly artifactId: string;
  readonly bindingSignal?: AbortSignal;
  entryPath(artifact: ArtifactResolved): string | null;
  readonly scopePermit?: Permit;
}

async function prepareWatch(
  host: ArtifactCapabilityHost,
  principal: ModulePrincipal,
  invocationId: string,
  request: WatchRequest,
  signal: AbortSignal
): Promise<PreparedWatch> {
  if (request.binding !== undefined) {
    const binding = resolveBinding(host, principal, request.binding);
    const artifact = await loadUserArtifact(host.artifacts, binding.artifactId);
    if (artifact === null) {
      throw denied("This file is no longer available");
    }
    return {
      artifactId: binding.artifactId,
      ...(binding.signal === undefined
        ? {}
        : { bindingSignal: binding.signal }),
      entryPath: () => (binding.current() ? binding.entry : null),
    };
  }
  const scoped = await resolveScopedEntry(
    host,
    principal,
    invocationId,
    request.artifactId ?? "",
    request.path,
    signal
  );
  return {
    artifactId: scoped.artifact.id,
    entryPath: (current) =>
      scopedEntryPath(scoped.types, current, request.path),
    scopePermit: scoped.permit,
  };
}

function sameState(
  left: Pick<WatchedEntryEvent, "contentId" | "entry">,
  right: Pick<WatchedEntryEvent, "contentId" | "entry">
): boolean {
  return (
    left.contentId === right.contentId &&
    left.entry?.digest === right.entry?.digest &&
    left.entry?.mime === right.entry?.mime &&
    left.entry?.path === right.entry?.path
  );
}

async function readState(
  host: Pick<ArtifactCapabilityHost, "artifacts">,
  target: PreparedWatch
): Promise<EntryState> {
  const artifact = await loadUserArtifact(host.artifacts, target.artifactId);
  const path = artifact ? target.entryPath(artifact) : null;
  const entry = path === null ? null : entryOf(artifact?.content, path);
  return {
    artifactId: target.artifactId,
    contentId: entry ? (artifact?.contentId ?? null) : null,
    entry,
    updatedAt:
      entry && artifact?.content
        ? toIsoString(artifact.content.updatedAt)
        : null,
  };
}

export async function* watchArtifactEntry(
  host: ArtifactCapabilityHost,
  principal: ModulePrincipal,
  invocationId: string,
  digest: string,
  request: WatchRequest,
  signal: AbortSignal
): AsyncGenerator<WatchedEntryEvent, void> {
  const { permit: watchPermit } = await authorizeRuntimePermit(
    host.modules,
    principal,
    { capability: ARTIFACT_CAPABILITIES.watch, digest },
    `${invocationId}:watch`,
    signal
  );
  let target: PreparedWatch | undefined;
  try {
    target = await prepareWatch(
      host,
      principal,
      invocationId,
      request,
      watchPermit.signal
    );
    const activeTarget = target;
    const signals: AbortSignal[] = [signal, watchPermit.signal];
    if (activeTarget.bindingSignal !== undefined) {
      signals.push(activeTarget.bindingSignal);
    }
    if (activeTarget.scopePermit !== undefined) {
      signals.push(activeTarget.scopePermit.signal);
    }
    const streamSignal = AbortSignal.any(signals);

    const states = latest<EntryState>({
      read: () => readState(host, activeTarget),
      same: sameState,
      signal: streamSignal,
      subscribe: (changed) =>
        host.artifacts.observe((changedId) => {
          if (changedId === activeTarget.artifactId) {
            changed();
          }
        }),
    });

    let first = true;
    for await (const state of states) {
      if (!state.entry) {
        yield { ...state, kind: "removed" };
        return;
      }
      if (first) {
        first = false;
        const gap = request.after
          ? state.contentId !== request.after.contentId ||
            state.entry.digest !== request.after.digest
          : false;
        yield { ...state, gap, kind: "snapshot" };
      } else {
        yield { ...state, kind: "change" };
      }
    }

    if (
      !signal.aborted &&
      (watchPermit.signal.aborted ||
        activeTarget.scopePermit?.signal.aborted ||
        activeTarget.bindingSignal?.aborted)
    ) {
      throw denied(ACCESS_REVOKED);
    }
  } finally {
    target?.scopePermit?.release();
    watchPermit.release();
  }
}
