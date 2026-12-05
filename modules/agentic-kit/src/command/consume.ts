import type { ModuleGatewayClient } from "../view/gateway";
import {
  type CommandCancelHandle,
  type CommandRunEvent,
  runAgenticCommand,
} from "./run";
import { extractLiveNarration } from "./script";
import { cancelledPatch, reduceStreamEvent } from "./state";
import {
  type CommandState,
  type CommandSubmitRequest,
  formatCommandError,
} from "./types";

export interface ActiveRun {
  cancelHandle: CommandCancelHandle | null;
  cancelled: boolean;
  readonly controller: AbortController;
  readonly seq: number;
  stale: boolean;
  staleReason: string | undefined;
}

export type FinishEvent = Extract<CommandRunEvent, { readonly kind: "finish" }>;

export async function consumeStream<TProposal>(
  gateway: ModuleGatewayClient,
  run: ActiveRun,
  request: CommandSubmitRequest<TProposal>,
  requestId: string,
  isLive: () => boolean,
  getState: () => CommandState<TProposal>,
  patch: (partial: Partial<CommandState<TProposal>>) => void
): Promise<FinishEvent | null> {
  const parseNarration = request.parseLiveNarration ?? extractLiveNarration;
  let finish: FinishEvent | null = null;

  for await (const event of runAgenticCommand(gateway, request.transport, {
    onCancelHandle: (handle) => {
      if (isLive()) {
        run.cancelHandle = handle;
      }
    },
    request: requestId,
    signal: run.controller.signal,
  })) {
    if (!isLive()) {
      return null;
    }
    if (event.kind === "error") {
      patch({
        error: {
          code: event.code,
          message: formatCommandError(event.code, event.message),
        },
        phase: "failed",
        status: "failed",
      });
      return null;
    }
    if (event.kind === "finish") {
      finish = event;
      continue;
    }
    const next = reduceStreamEvent(getState(), event, parseNarration);
    if (next) {
      patch(next);
    }
  }

  if (!isLive()) {
    return null;
  }
  if (!finish) {
    patch(cancelledPatch());
    return null;
  }
  return finish;
}
