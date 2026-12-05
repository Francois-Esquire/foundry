import type { RestrictionKind } from "@foundry/authorization";
import type { InstallationStatus } from "@foundry/modules";

export const SCOPE_AREAS = {
  artifacts: "Artifacts",
  workflows: "Workflows",
} as const;

export type ScopeArea = keyof typeof SCOPE_AREAS;

interface ModuleAccessGrantView {
  readonly capability: string;
  readonly current: boolean;
  readonly grantId?: string;
  readonly kind: "capability" | "network";
  readonly version: number;
}

export interface ModuleAccessRestrictionView {
  readonly capability: string | null;
  readonly id: string;
  readonly kind: RestrictionKind;
  readonly liftable: boolean;
  readonly reason: string;
  readonly target: string;
}

export interface ModuleAccessView {
  readonly grants: readonly ModuleAccessGrantView[];
  readonly installation: {
    readonly enabled: boolean;
    readonly status: InstallationStatus;
  } | null;
  readonly moduleId: string;
  readonly privateFiles: "installation" | "none" | null;
  readonly requests: readonly ModuleAccessRequestView[];
  readonly restrictions: readonly ModuleAccessRestrictionView[];
  readonly scope: {
    readonly artifacts: readonly string[];
    readonly network: readonly string[];
    readonly workflows: readonly string[];
  };
  readonly version: { readonly contentId: string; readonly tag: string } | null;
}

export interface ModuleAccessRequestView {
  readonly alias?: string;
  readonly approved: boolean;
  readonly availability: "available" | "unknown" | "denied";
  readonly blockedBy?: {
    readonly kind: RestrictionKind;
    readonly reason: string;
    readonly restrictionId: string;
  };
  readonly capability: string;
  readonly destinations?: readonly string[];
  readonly kind: "capability" | "network";
  readonly reason: string;
  readonly required: boolean;
  readonly scope?: {
    readonly area: ScopeArea;
    readonly reaches: readonly string[];
  };
  readonly version: number;
}
