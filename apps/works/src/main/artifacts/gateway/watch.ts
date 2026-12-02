import { toIsoString } from "@foundry/lib/time";
import type { ModulePrincipal } from "@foundry/modules/gateway";
import { authorizeRuntimePermit } from "~/main/gateway/authority";
import { denied } from "~/main/gateway/provider-kit";
import { latest } from "~/main/platform/latest";
import { ARTIFACT_CAPABILITIES } from "./contract";
import {
  ACCESS_REVOKED,
  type ArtifactCapabilityHost,
  type ArtifactEntrySummary,
  combineAuthorization,
  entryOf,
  loadUserArtifact,
  type ResolvedArtifactTarget,
  resolveTarget,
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
  target: ResolvedArtifactTarget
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
  let target: ResolvedArtifactTarget | undefined;
  try {
    target = await resolveTarget(host, principal, invocationId, request, {
      access: "read",
      signal: watchPermit.signal,
    });
    const activeTarget = target;
    const auth = combineAuthorization(signal, watchPermit.signal, activeTarget);

    const states = latest<EntryState>({
      read: () => readState(host, activeTarget),
      same: sameState,
      signal: auth.signal,
      subscribe: (changed) =>
        host.artifacts.observe((changedId) => {
          if (changedId === activeTarget.artifactId) {
            changed();
          }
        }),
    });

    let first = true;
    for await (const state of states) {
      if (
        !signal.aborted &&
        (auth.authSignal.aborted || !activeTarget.isActive())
      ) {
        throw denied(ACCESS_REVOKED);
      }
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
      (auth.authSignal.aborted || !activeTarget.isActive())
    ) {
      throw denied(ACCESS_REVOKED);
    }
  } finally {
    target?.release();
    watchPermit.release();
  }
}
