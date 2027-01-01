import { type Clock, systemClock } from "@foundry/lib/time";
import { abandonStaging, type BlobFiles } from "./blob-staging";

export const DEFAULT_ORPHAN_GRACE_MS = 0;

export function validateOrphanGraceMs(value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError("orphanGraceMs must be a finite number >= 0");
  }
  return value;
}

export interface ReclaimOrphanBlobFilesOptions {
  readonly clock?: Clock;
  readonly files: BlobFiles;
  readonly isRetained?: (path: string) => Promise<boolean>;
  readonly listRetainedPaths: (
    signal?: AbortSignal
  ) => Promise<ReadonlySet<string>>;
  readonly orphanGraceMs?: number;
  readonly signal?: AbortSignal;
}

export interface ReclaimOrphanBlobFilesResult {
  readonly pruned: number;
}

function isWithinGraceWindow(
  modifiedAt: Date | undefined,
  cutoffMs: number,
  graceMs: number
): boolean {
  if (modifiedAt === undefined) {
    return false;
  }
  const modifiedMs = modifiedAt.getTime();
  return (
    modifiedMs > cutoffMs || (graceMs > 0 && cutoffMs - modifiedMs < graceMs)
  );
}

export async function reclaimOrphanBlobFiles(
  options: ReclaimOrphanBlobFilesOptions
): Promise<ReclaimOrphanBlobFilesResult> {
  const graceMs = validateOrphanGraceMs(
    options.orphanGraceMs ?? DEFAULT_ORPHAN_GRACE_MS
  );
  options.signal?.throwIfAborted();
  const clock = options.clock ?? systemClock;
  const cutoffMs = clock();
  await abandonStaging(options.files);
  const retained = await options.listRetainedPaths(options.signal);
  const callOptions = options.signal ? { signal: options.signal } : undefined;
  let pruned = 0;
  for await (const entry of options.files.list(callOptions)) {
    options.signal?.throwIfAborted();
    const path = typeof entry === "string" ? entry : entry.path;
    const modifiedAt = typeof entry === "string" ? undefined : entry.modifiedAt;
    if (
      retained.has(path) ||
      isWithinGraceWindow(modifiedAt, cutoffMs, graceMs)
    ) {
      continue;
    }
    const stillRetained =
      options.isRetained === undefined
        ? (await options.listRetainedPaths(options.signal)).has(path)
        : await options.isRetained(path);
    if (stillRetained) {
      continue;
    }
    await options.files.remove(path, callOptions);
    pruned += 1;
  }
  return { pruned };
}
