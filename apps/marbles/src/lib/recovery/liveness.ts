import type {
  OwnerLiveness,
  ProcessIdentity,
} from "@foundry/lib/process-identity";

export type { OwnerLiveness } from "@foundry/lib/process-identity";
// biome-ignore lint/performance/noBarrelFile: Backwards-compatible re-export of lifted @foundry/lib/process-identity liveness seam.
export { PORTABLE_OWNER_LIVENESS } from "@foundry/lib/process-identity";

export function verdictsOf(liveness: OwnerLiveness): OwnerLiveness["isGone"] {
  const verdicts = new Map<string, boolean>();
  return (owner: ProcessIdentity) => {
    const key = `${String(owner.pid)}:${String(owner.started)}`;
    const verdict = verdicts.get(key) ?? liveness.isGone(owner);
    verdicts.set(key, verdict);
    return verdict;
  };
}
