import type { ArtifactEntryClient } from "../draft/types";
import type { AiUsage, ModuleGatewayClient } from "../view/gateway";
import {
  finalizeProposal,
  findCompanion,
  reduceStreamEvent,
  runCompanionCreate,
} from "./companions";
import type { CompanionCreationState, ProposalBase } from "./proposal";
import {
  type CommandCancelHandle,
  type CommandRunEvent,
  runAgenticCommand,
} from "./run";
import { extractLiveNarration } from "./script";
import {
  type CommandAcceptHandler,
  type CommandState,
  type CommandSubmitRequest,
  formatCommandError,
} from "./types";

interface RunOutcome {
  execution: string | null;
  failed: boolean;
  model: string | null;
  provider: string | null;
  text: string | null;
  usage: AiUsage | null;
}

function recordFinish(
  outcome: RunOutcome,
  event: Extract<CommandRunEvent, { kind: "finish" }>
): void {
  outcome.text = event.text;
  outcome.usage = event.usage ?? outcome.usage;
  outcome.model = event.model ?? outcome.model;
  outcome.provider = event.provider ?? outcome.provider;
  outcome.execution = event.execution ?? outcome.execution;
}

export interface ExecuteRunContext<TProposal> {
  readonly clearActiveHandles: () => void;
  readonly controller: AbortController;
  readonly gateway: ModuleGatewayClient;
  readonly getStaleInfo: () => {
    readonly reason: string | undefined;
    readonly stale: boolean;
  };
  readonly getState: () => CommandState<TProposal>;
  readonly isCurrent: () => boolean;
  readonly onCancelHandle: (handle: CommandCancelHandle) => void;
  readonly patch: (partial: Partial<CommandState<TProposal>>) => void;
  readonly readOnly: boolean;
  readonly request: CommandSubmitRequest<TProposal>;
  readonly requestId: string;
}

async function consumeStream<TProposal>(
  ctx: ExecuteRunContext<TProposal>
): Promise<RunOutcome | null> {
  const parseNarration = ctx.request.parseLiveNarration ?? extractLiveNarration;
  const outcome: RunOutcome = {
    execution: null,
    failed: false,
    model: null,
    provider: null,
    text: null,
    usage: null,
  };

  for await (const event of runAgenticCommand(
    ctx.gateway,
    ctx.request.transport,
    {
      onCancelHandle: (handle) => {
        if (ctx.isCurrent()) {
          ctx.onCancelHandle(handle);
        }
      },
      request: ctx.requestId,
      signal: ctx.controller.signal,
    }
  )) {
    if (!ctx.isCurrent()) {
      return null;
    }
    if (event.kind === "error") {
      ctx.patch({
        error: {
          code: event.code,
          message: formatCommandError(event.code, event.message),
        },
        phase: "failed",
        status: "failed",
      });
      return { ...outcome, failed: true, text: null };
    }
    if (event.kind === "finish") {
      recordFinish(outcome, event);
      continue;
    }
    const next = reduceStreamEvent(ctx.getState(), event, parseNarration);
    if (next) {
      outcome.execution = next.execution ?? outcome.execution;
      ctx.patch(next);
    }
  }

  return ctx.isCurrent() ? outcome : null;
}

export async function resolveRerunRequest<TProposal>(
  buildRequest: () =>
    | CommandSubmitRequest<TProposal>
    | null
    | Promise<CommandSubmitRequest<TProposal> | null>,
  onFail: (code: string, message: string) => void
): Promise<CommandSubmitRequest<TProposal> | null> {
  try {
    return await buildRequest();
  } catch (error) {
    onFail(
      "invalid-input",
      error instanceof Error ? error.message : "Failed to prepare command"
    );
    return null;
  }
}

export async function runFencedCompanionCreate(
  target: number | string,
  ctx: {
    readonly artifacts: Pick<ArtifactEntryClient, "create"> | undefined;
    readonly getCompanions: () => readonly CompanionCreationState[];
    readonly getGeneration: () => number;
    readonly setByRequest: (
      requestId: string,
      next: CompanionCreationState
    ) => void;
  }
): Promise<CompanionCreationState | null> {
  const companion = findCompanion(ctx.getCompanions(), target);
  if (
    !companion ||
    companion.status === "creating" ||
    companion.status === "created"
  ) {
    return null;
  }
  const generation = ctx.getGeneration();
  const companionRequest = companion.request;
  ctx.setByRequest(companionRequest, {
    ...companion,
    error: undefined,
    status: "creating",
  });
  const result = await runCompanionCreate(companion, ctx.artifacts);
  if (
    ctx.getGeneration() !== generation ||
    !ctx.getCompanions().some((item) => item.request === companionRequest)
  ) {
    return null;
  }
  ctx.setByRequest(companionRequest, result);
  return result;
}

export async function invokeAcceptHandler<TProposal>(
  proposal: TProposal,
  base: ProposalBase,
  apply: CommandAcceptHandler<TProposal> | undefined,
  onAccept: ((proposal: TProposal) => void | Promise<void>) | undefined,
  isSameGeneration: () => boolean,
  markStaleWithReason: (reason: string) => void
): Promise<boolean> {
  if (apply) {
    const result = await apply(proposal, base);
    if (!isSameGeneration()) {
      return false;
    }
    if (!result.ok) {
      markStaleWithReason(result.reason);
      return false;
    }
    return true;
  }
  if (onAccept) {
    await onAccept(proposal);
    return isSameGeneration();
  }
  return true;
}

export async function executeCommandRun<TProposal>(
  ctx: ExecuteRunContext<TProposal>
): Promise<void> {
  const outcome = await consumeStream(ctx);
  if (!ctx.isCurrent()) {
    return;
  }
  ctx.clearActiveHandles();

  if (!outcome || outcome.failed) {
    return;
  }
  if (outcome.text === null) {
    ctx.patch({
      error: { code: "cancelled", message: formatCommandError("cancelled") },
      phase: "failed",
      status: "failed",
    });
    return;
  }

  ctx.patch({
    execution: outcome.execution,
    model: outcome.model,
    phase: "validating",
    provider: outcome.provider,
    streamText: outcome.text,
    usage: outcome.usage,
  });

  try {
    const built = await ctx.request.buildProposal(outcome.text, {
      base: ctx.request.base,
      readOnly: ctx.readOnly,
    });
    if (ctx.isCurrent()) {
      const staleInfo = ctx.getStaleInfo();
      ctx.patch(
        finalizeProposal(
          ctx.getState(),
          built,
          ctx.readOnly,
          staleInfo.stale,
          staleInfo.reason
        )
      );
    }
  } catch (error) {
    if (ctx.isCurrent()) {
      ctx.patch({
        error: {
          code: "invalid-proposal",
          message:
            error instanceof Error
              ? error.message
              : "Failed to validate proposal",
        },
        phase: "failed",
        status: "failed",
      });
    }
  }
}
