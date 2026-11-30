import {
  isProcessIdentity,
  type OwnerLiveness,
  ownerStateOf,
  type ProcessIdentity,
} from "@foundry/lib/process-identity";
import type { Timestamp } from "@foundry/lib/time";
import type { Installation } from "../domain";

export type ModuleOwnershipPolicy =
  | { readonly kind: "single-host" }
  | {
      readonly holder: string;
      readonly kind: "lease";
      readonly renewIntervalMs?: number;
      readonly ttlMs: number;
    }
  | {
      readonly kind: "process";
      readonly liveness: OwnerLiveness;
    }
  | {
      readonly holder: string;
      readonly isOwnerDead: (
        installation: Installation
      ) => boolean | Promise<boolean>;
      readonly kind: "custom";
    };

export interface ResolvedModuleOwnership {
  readonly holder: string;
  isOwnerDead(installation: Installation, now: Timestamp): Promise<boolean>;
  leaseExpiry(now: Timestamp): Timestamp | null;
  readonly renewIntervalMs: number | undefined;
}

export function resolveModuleOwnership(
  policy: ModuleOwnershipPolicy = { kind: "single-host" }
): ResolvedModuleOwnership {
  if (policy.kind === "single-host") {
    const holder = `host:${crypto.randomUUID()}`;
    return owned(holder, (installation) =>
      Promise.resolve(installation.holder !== holder)
    );
  }
  if (policy.kind === "lease") {
    return leased(policy);
  }
  if (policy.kind === "process") {
    const { liveness } = policy;
    return owned(encodeProcessHolder(liveness.identity()), (installation) => {
      const identity =
        installation.holder === null
          ? null
          : decodeProcessHolder(installation.holder);
      return Promise.resolve(
        identity !== null && ownerStateOf(liveness, identity) === "gone"
      );
    });
  }
  assertHolder(policy.holder, "custom");
  return owned(policy.holder, async (installation) =>
    Boolean(await policy.isOwnerDead(installation))
  );
}

function owned(
  holder: string,
  isOwnerDead: (installation: Installation) => Promise<boolean>
): ResolvedModuleOwnership {
  return Object.freeze({
    holder,
    isOwnerDead,
    leaseExpiry: () => null,
    renewIntervalMs: undefined,
  });
}

function leased(
  policy: Extract<ModuleOwnershipPolicy, { kind: "lease" }>
): ResolvedModuleOwnership {
  assertHolder(policy.holder, "lease");
  const { ttlMs } = policy;
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw new TypeError("Module lease TTL must be a positive safe integer");
  }
  const renewIntervalMs =
    policy.renewIntervalMs ?? Math.max(1, Math.floor(ttlMs / 3));
  if (
    !Number.isSafeInteger(renewIntervalMs) ||
    renewIntervalMs <= 0 ||
    (ttlMs > 1 && renewIntervalMs >= ttlMs)
  ) {
    throw new TypeError(
      "Module lease renew interval must be a positive safe integer shorter than ttlMs"
    );
  }
  return Object.freeze({
    holder: policy.holder,
    isOwnerDead: (installation: Installation, now: Timestamp) =>
      Promise.resolve(
        installation.leaseExpiresAt !== null &&
          installation.leaseExpiresAt <= now
      ),
    leaseExpiry: (now: Timestamp) => now + ttlMs,
    renewIntervalMs,
  });
}

function assertHolder(holder: unknown, kind: "custom" | "lease"): void {
  if (typeof holder !== "string" || holder.trim().length === 0) {
    throw new TypeError(`Module ${kind} holder must be a non-empty string`);
  }
}

const PROCESS_HOLDER_PREFIX = "proc:";
const DIGITS = /^\d+$/;

export function encodeProcessHolder(identity: ProcessIdentity): string {
  return `${PROCESS_HOLDER_PREFIX}${String(identity.pid)}:${identity.started ?? ""}`;
}

export function decodeProcessHolder(holder: string): ProcessIdentity | null {
  if (!holder.startsWith(PROCESS_HOLDER_PREFIX)) {
    return null;
  }
  const rest = holder.slice(PROCESS_HOLDER_PREFIX.length);
  const separator = rest.indexOf(":");
  if (separator <= 0) {
    return null;
  }
  const pidText = rest.slice(0, separator);
  if (!DIGITS.test(pidText)) {
    return null;
  }
  const startedText = rest.slice(separator + 1);
  const candidate: ProcessIdentity = {
    pid: Number(pidText),
    started: startedText.length === 0 ? null : startedText,
  };
  return isProcessIdentity(candidate) ? candidate : null;
}
