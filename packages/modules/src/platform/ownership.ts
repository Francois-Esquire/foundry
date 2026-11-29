import {
  type OwnerLiveness,
  ownerStateOf,
} from "@foundry/lib/process-identity";
import type { Timestamp } from "@foundry/lib/time";
import type { Installation } from "../domain";
import { decodeProcessHolder, encodeProcessHolder } from "./program-teardown";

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
  readonly holder: string | null;
  readonly policy: ModuleOwnershipPolicy;
  readonly renewIntervalMs: number | undefined;
  readonly ttlMs: number | undefined;
}

export function resolveModuleOwnership(
  policy: ModuleOwnershipPolicy = { kind: "single-host" }
): ResolvedModuleOwnership {
  if (policy.kind === "single-host") {
    return Object.freeze({
      holder: null,
      policy,
      renewIntervalMs: undefined,
      ttlMs: undefined,
    });
  }
  if (policy.kind === "lease") {
    assertHolder(policy.holder, "lease");
    if (!Number.isSafeInteger(policy.ttlMs) || policy.ttlMs <= 0) {
      throw new TypeError("Module lease TTL must be a positive safe integer");
    }
    const renewIntervalMs =
      policy.renewIntervalMs ?? Math.max(1, Math.floor(policy.ttlMs / 3));
    if (
      !Number.isSafeInteger(renewIntervalMs) ||
      renewIntervalMs <= 0 ||
      (policy.ttlMs > 1 && renewIntervalMs >= policy.ttlMs)
    ) {
      throw new TypeError(
        "Module lease renew interval must be a positive safe integer shorter than ttlMs"
      );
    }
    return Object.freeze({
      holder: policy.holder,
      policy,
      renewIntervalMs,
      ttlMs: policy.ttlMs,
    });
  }
  if (policy.kind === "process") {
    return Object.freeze({
      holder: encodeProcessHolder(policy.liveness.identity()),
      policy,
      renewIntervalMs: undefined,
      ttlMs: undefined,
    });
  }
  assertHolder(policy.holder, "custom");
  return Object.freeze({
    holder: policy.holder,
    policy,
    renewIntervalMs: undefined,
    ttlMs: undefined,
  });
}

function assertHolder(holder: unknown, kind: "custom" | "lease"): void {
  if (typeof holder !== "string" || holder.trim().length === 0) {
    throw new TypeError(`Module ${kind} holder must be a non-empty string`);
  }
}

export function isUnownedInstallation(installation: Installation): boolean {
  return installation.holder === null && installation.leaseExpiresAt === null;
}

export function leaseExpiryAt(
  ownership: ResolvedModuleOwnership,
  now: Timestamp
): Timestamp | null {
  return ownership.ttlMs === undefined ? null : now + ownership.ttlMs;
}

export function canClaimInstallationLease(
  installation: Installation,
  claimantHolder: string | null,
  now: Timestamp
): boolean {
  if (installation.holder === null) {
    return true;
  }
  if (claimantHolder !== null && installation.holder === claimantHolder) {
    return true;
  }
  if (installation.leaseExpiresAt !== null) {
    return installation.leaseExpiresAt <= now;
  }
  return false;
}

export async function isInstallationOwnerDead(
  ownership: ResolvedModuleOwnership,
  installation: Installation,
  now: Timestamp
): Promise<boolean> {
  const { policy } = ownership;
  if (isUnownedInstallation(installation)) {
    return true;
  }
  if (policy.kind === "custom") {
    return Boolean(await policy.isOwnerDead(installation));
  }
  if (policy.kind === "process") {
    if (installation.holder === null) {
      return (
        installation.leaseExpiresAt !== null &&
        installation.leaseExpiresAt <= now
      );
    }
    const identity = decodeProcessHolder(installation.holder);
    if (identity !== null) {
      const state = ownerStateOf(policy.liveness, identity);
      if (state === "gone") {
        return true;
      }
      if (state === "running") {
        return false;
      }
    }
    if (installation.leaseExpiresAt !== null) {
      return installation.leaseExpiresAt <= now;
    }
    return false;
  }
  if (installation.leaseExpiresAt !== null) {
    return installation.leaseExpiresAt <= now;
  }
  return false;
}
