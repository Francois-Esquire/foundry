import { hasUndecidedCompanion } from "./companions";
import { createCompanionState } from "./proposal";
import type { CommandRunEvent } from "./run";
import {
  type CommandBuildResult,
  type CommandFailOptions,
  type CommandState,
  type CommandSubmitRequest,
  formatCommandError,
  idleCommandState,
} from "./types";

export function normalizeSubmitRequest<TProposal>(
  request: CommandSubmitRequest<TProposal>,
  previousRequestId?: string | null
): {
  readonly request: CommandSubmitRequest<TProposal>;
  readonly requestId: string;
} {
  if (request.transport.kind === "sweeping") {
    const provided = request.transport.input.request;
    const needsFresh =
      !provided ||
      (previousRequestId !== undefined && provided === previousRequestId);
    const requestId = needsFresh ? crypto.randomUUID() : provided;
    return {
      request: {
        ...request,
        transport: {
          input: { ...request.transport.input, request: requestId },
          kind: "sweeping",
        },
      },
      requestId,
    };
  }
  return { request, requestId: crypto.randomUUID() };
}

export function reduceStreamEvent<TProposal>(
  state: CommandState<TProposal>,
  event: CommandRunEvent,
  parseNarration: (text: string) => readonly string[]
): Partial<CommandState<TProposal>> | null {
  switch (event.kind) {
    case "started":
      return {
        execution: event.execution ?? state.execution,
        phase: event.status === "queued" ? "queued" : "streaming",
        request: event.request,
        status: event.execution ? "running" : state.status,
      };
    case "status":
      return {
        phase: event.status === "queued" ? "queued" : "streaming",
        status: "running",
      };
    case "step":
      return {
        phase: "streaming",
        status: "running",
        steps: [...state.steps, { step: event.step, toolName: event.toolName }],
      };
    case "snapshot":
      return {
        narration: parseNarration(event.text),
        phase: event.status === "queued" ? "queued" : "streaming",
        status: "running",
        streamText: event.text,
      };
    case "delta":
      return {
        narration: parseNarration(event.text),
        phase: "streaming",
        status: "running",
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
  staleDuringRun: boolean,
  staleReason?: string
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
    ...(staleDuringRun && staleReason
      ? { error: { code: "stale", message: staleReason } }
      : {}),
    narration,
    phase: staleDuringRun ? "stale" : "ready",
    proposal: built.proposal,
    rejectedLines,
    status: staleDuringRun ? "stale" : "proposed",
  };
}

export function startingState<TProposal>(
  planeOpen: boolean,
  request: CommandSubmitRequest<TProposal>,
  requestId: string,
  readOnly: boolean
): CommandState<TProposal> {
  return {
    ...idleCommandState<TProposal>(planeOpen),
    base: request.base,
    phase: "starting",
    prompt: request.prompt,
    readOnly,
    request: requestId,
    scopeLabel: request.base.scopeLabel,
    status: "starting",
    transport: request.transport.kind,
  };
}

export function failedCommandState<TProposal>(
  planeOpen: boolean,
  code: string,
  message?: string,
  options?: CommandFailOptions
): CommandState<TProposal> {
  return {
    ...idleCommandState<TProposal>(options?.openPlane ?? planeOpen),
    error: { code, message: formatCommandError(code, message) },
    phase: "failed",
    prompt: options?.prompt ?? "",
    scopeLabel: options?.scopeLabel ?? "",
    status: "failed",
  };
}

export function cancelledPatch<TProposal>(): Partial<CommandState<TProposal>> {
  return {
    error: { code: "cancelled", message: formatCommandError("cancelled") },
    phase: "failed",
    status: "failed",
  };
}

export function invalidProposalPatch<TProposal>(
  error: unknown
): Partial<CommandState<TProposal>> {
  return {
    error: {
      cause: error,
      code: "proposal-failed",
      message:
        error instanceof Error ? error.message : "Failed to validate proposal",
    },
    phase: "failed",
    status: "failed",
  };
}

export function readOnlyFailurePatch<TProposal>(): Partial<
  CommandState<TProposal>
> {
  return {
    error: { code: "read-only", message: formatCommandError("read-only") },
    phase: "failed",
    proposal: null,
    status: "failed",
  };
}

export function stalePatch<TProposal>(
  reason?: string
): Partial<CommandState<TProposal>> {
  return {
    ...(reason ? { error: { code: "stale", message: reason } } : {}),
    phase: "stale",
    status: "stale",
  };
}

export function postAcceptState<TProposal>(
  state: CommandState<TProposal>
): CommandState<TProposal> {
  if (hasUndecidedCompanion(state.companions)) {
    return {
      ...idleCommandState<TProposal>(state.planeOpen),
      answer: "Changes applied.",
      companions: state.companions,
      narration: state.narration,
      phase: "answer",
      prompt: state.prompt,
      scopeLabel: state.scopeLabel,
      status: "answer",
      transport: state.transport,
    };
  }
  return idleCommandState<TProposal>(false);
}
