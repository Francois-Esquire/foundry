import { isUncertainOutcome } from "../draft/artifact-entry";
import { type ArtifactEntryClient, safeRelativePath } from "../draft/types";
import { GatewayRelayError } from "../view/gateway";
import {
  type CompanionCreationState,
  type CompanionCreationStatus,
  formatCommandError,
} from "./types";

const UNDECIDED_COMPANION_STATUSES = new Set<CompanionCreationStatus>([
  "creating",
  "pending",
  "uncertain",
]);

function companionBase(companion: CompanionCreationState) {
  return {
    content: companion.content,
    mime: companion.mime,
    name: companion.name,
    path: companion.path,
    request: companion.request,
  };
}

export function findCompanion(
  companions: readonly CompanionCreationState[],
  target: number | string
): CompanionCreationState | undefined {
  return typeof target === "number"
    ? companions[target]
    : companions.find((item) => item.request === target);
}

export function hasUndecidedCompanion(
  companions: readonly CompanionCreationState[]
): boolean {
  return companions.some((item) =>
    UNDECIDED_COMPANION_STATUSES.has(item.status)
  );
}

export function toCreatingCompanion(
  companion: CompanionCreationState
): Extract<CompanionCreationState, { readonly status: "creating" }> {
  return {
    ...companionBase(companion),
    status: "creating",
  };
}

export async function runCompanionCreate(
  companion: CompanionCreationState,
  artifacts: Pick<ArtifactEntryClient, "create"> | undefined
): Promise<CompanionCreationState> {
  const base = companionBase(companion);
  if (!artifacts) {
    return {
      ...base,
      error: "Artifact creation is not configured",
      status: "failed",
    };
  }
  try {
    const created = await artifacts.create({
      content: companion.content,
      mime: companion.mime,
      name: companion.name,
      path: companion.path,
      request: companion.request,
    });
    return {
      ...base,
      artifactId: created.artifactId,
      evidence: created.evidence,
      path: created.path,
      status: "created",
    };
  } catch (error) {
    const code = error instanceof GatewayRelayError ? error.code : "uncertain";
    const message = formatCommandError(
      code,
      error instanceof Error ? error.message : "Failed to create artifact"
    );
    return isUncertainOutcome(error)
      ? { ...base, error: message, status: "uncertain" }
      : { ...base, error: message, status: "failed" };
  }
}

export function renameCompanion(
  companion: Extract<CompanionCreationState, { readonly status: "pending" }>,
  name: string
): Extract<CompanionCreationState, { readonly status: "pending" }> {
  return {
    ...companion,
    name,
    path: safeRelativePath(name, companion.mime),
  };
}

export function replaceCompanion(
  companions: readonly CompanionCreationState[],
  requestId: string,
  next: CompanionCreationState
): readonly CompanionCreationState[] {
  return companions.map((item) => (item.request === requestId ? next : item));
}
