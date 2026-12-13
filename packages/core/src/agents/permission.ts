import type { Capability, ToolSource } from "./capability";

export const RUNTIME_MODES = Object.freeze([
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
] as const);

export type RuntimeMode = (typeof RUNTIME_MODES)[number];

export interface ResolveRuntimeModeOptions {
  readonly ceiling?: RuntimeMode;
  readonly requested?: RuntimeMode;
  readonly supported?: readonly RuntimeMode[];
}

function runtimeModeRank(mode: RuntimeMode): number {
  const rank = RUNTIME_MODES.indexOf(mode);
  if (rank === -1) {
    throw new RangeError(`Unknown runtime mode "${String(mode)}".`);
  }
  return rank;
}

export function resolveRuntimeMode(
  options: ResolveRuntimeModeOptions = {}
): RuntimeMode {
  const requested = options.requested ?? "approval-required";
  const requestedRank = runtimeModeRank(requested);
  if (options.ceiling !== undefined) {
    const ceilingRank = runtimeModeRank(options.ceiling);
    if (requestedRank > ceilingRank) {
      throw new RangeError(
        `Requested runtime mode "${requested}" exceeds ceiling "${options.ceiling}".`
      );
    }
  }
  if (options.supported === undefined) {
    return requested;
  }
  const supported = new Set(options.supported);
  for (let rank = requestedRank; rank >= 0; rank -= 1) {
    const candidate = RUNTIME_MODES[rank];
    if (candidate !== undefined && supported.has(candidate)) {
      return candidate;
    }
  }
  return "approval-required";
}

export interface HarnessPermissionProfile {
  allowedTools: readonly string[];
  disallowedTools: readonly string[];
  maxSteps: number;
  mode: "scheduled" | "attended";
  runtimeMode?: RuntimeMode;
  unresolved: "ask" | "deny";
}

export function validateHarnessProfile(
  profile: Pick<HarnessPermissionProfile, "maxSteps">
): void {
  if (!Number.isSafeInteger(profile.maxSteps) || profile.maxSteps < 1) {
    throw new Error("Harness maxSteps must be a positive safe integer.");
  }
}

export interface HarnessPermissionRequest {
  activityId?: string;
  capability?: Capability;
  input: unknown;
  resolveCapability?: (input: unknown) => Capability;
  sessionId: string;
  signal: AbortSignal;
  source?: ToolSource;
  suggestions?: unknown;
  title?: string;
  toolCallId: string;
  toolName: string;
}

export type HarnessPermissionResult =
  | {
      behavior: "allow";
      readonly release?: () => void;
      readonly signal?: AbortSignal;
      updatedInput?: unknown;
    }
  | {
      behavior: "deny";
      readonly deferred?: boolean;
      readonly interrupt?: boolean;
      message: string;
    };

export type HarnessPermissionCallback = (
  request: HarnessPermissionRequest
) => Promise<HarnessPermissionResult>;
