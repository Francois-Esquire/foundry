import {
  isProcessIdentity,
  type OwnerLiveness,
  ownerStateOf,
  PORTABLE_OWNER_LIVENESS,
  type ProcessState,
} from "@foundry/lib/process-identity";
import type { ContainerRow } from "@foundry/sandbox/store";

export function containerHolder(
  liveness: OwnerLiveness = PORTABLE_OWNER_LIVENESS
): string {
  const { pid, started } = liveness.identity();
  return JSON.stringify({ pid, registry: crypto.randomUUID(), started });
}

export function holderState(
  row: ContainerRow,
  liveness: OwnerLiveness = PORTABLE_OWNER_LIVENESS
): ProcessState {
  if (row.holder === undefined) {
    return "unknown";
  }
  let holder: unknown;
  try {
    holder = JSON.parse(row.holder);
  } catch {
    return "unknown";
  }
  if (isProcessIdentity(holder)) {
    return ownerStateOf(liveness, holder);
  }
  return "unknown";
}

const KEPT_LIVE_STATUSES: ReadonlySet<string> = new Set(["running", "paused"]);

function isKeptLiveContainer(row: ContainerRow): boolean {
  if (!KEPT_LIVE_STATUSES.has(row.status)) {
    return false;
  }
  try {
    const parsed = JSON.parse(row.spec) as {
      readonly lifetime?: { readonly whenReleased?: string };
    };
    return parsed.lifetime?.whenReleased === "keep";
  } catch {
    return false;
  }
}

export function leftBehind(
  row: ContainerRow,
  liveness: OwnerLiveness = PORTABLE_OWNER_LIVENESS
): boolean {
  if (isKeptLiveContainer(row)) {
    return false;
  }
  return holderState(row, liveness) === "gone";
}
