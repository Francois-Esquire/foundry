import { type ArtifactEntryClient, safeRelativePath } from "../draft/types";
import { GatewayRelayError } from "../view/gateway";
import { type CompanionCreationState, createCompanionState } from "./proposal";
import type { CommandRunEvent } from "./run";
import {
  type CommandBuildResult,
  type CommandState,
  formatCommandError,
} from "./types";

export function reduceStreamEvent<TProposal>(
  state: CommandState<TProposal>,
  event: CommandRunEvent,
  parseNarration: (text: string) => readonly string[]
): Partial<CommandState<TProposal>> | null {
  const running = state.status === "cancelling" ? "cancelling" : "running";
  switch (event.kind) {
    case "started":
      return {
        execution: event.execution ?? state.execution,
        phase: event.status === "queued" ? "queued" : "streaming",
        request: event.request,
        status: event.execution ? running : state.status,
      };
    case "status":
      return {
        phase: event.status === "queued" ? "queued" : "streaming",
        status: running,
      };
    case "step":
      return {
        phase: "streaming",
        status: running,
        steps: [...state.steps, { step: event.step, toolName: event.toolName }],
      };
    case "snapshot":
      return {
        narration: parseNarration(event.text),
        phase: event.status === "queued" ? "queued" : "streaming",
        status: running,
        streamText: event.text,
      };
    case "delta":
      return {
        narration: parseNarration(event.text),
        phase: "streaming",
        status: running,
        streamText: event.text,
      };
    default:
      return null;
  }
}

export function finalizeProposal<TProposal>(
  state: CommandState<TProposal>,
  built: CommandBuildResult<TProposal>,
  readOnly: boolean,
  staleDuringRun: boolean
): Partial<CommandState<TProposal>> {
  if (built.kind === "failed") {
    return {
      error: {
        code: built.code,
        message: formatCommandError(built.code, built.message),
      },
      phase: "failed",
      rejectedLines: built.rejectedLines ?? [],
      status: "failed",
    };
  }
  const companions = (built.companions ?? []).map(createCompanionState);
  const narration = built.narration ?? state.narration;
  const rejectedLines = built.rejectedLines ?? [];
  if (built.kind === "answer") {
    return {
      answer: built.answer,
      companions,
      narration,
      phase: "answer",
      proposal: null,
      rejectedLines,
      status: "answer",
    };
  }
  if (readOnly) {
    return {
      companions,
      error: { code: "read-only", message: formatCommandError("read-only") },
      narration,
      phase: "failed",
      proposal: null,
      rejectedLines,
      status: "failed",
    };
  }
  return {
    companions,
    narration,
    phase: staleDuringRun ? "stale" : "ready",
    proposal: built.proposal,
    rejectedLines,
    status: staleDuringRun ? "stale" : "proposed",
  };
}

export async function runCompanionCreate(
  companion: CompanionCreationState,
  artifacts: Pick<ArtifactEntryClient, "create"> | undefined
): Promise<CompanionCreationState> {
  if (!artifacts) {
    return {
      ...companion,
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
      ...companion,
      artifactId: created.artifactId,
      error: undefined,
      evidence: created.evidence,
      path: created.path,
      status: "created",
    };
  } catch (error) {
    const isGateway = error instanceof GatewayRelayError;
    const code = isGateway ? error.code : "uncertain";
    const uncertain =
      !isGateway || code === "transport-closed" || code === "uncertain";
    return {
      ...companion,
      error: formatCommandError(
        code,
        error instanceof Error ? error.message : "Failed to create artifact"
      ),
      status: uncertain ? "uncertain" : "failed",
    };
  }
}

export function renameCompanion(
  companion: CompanionCreationState,
  name: string
): CompanionCreationState {
  return {
    ...companion,
    name,
    path: safeRelativePath(name, companion.mime),
  };
}
