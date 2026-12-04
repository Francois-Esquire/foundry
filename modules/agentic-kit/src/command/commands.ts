import { useSyncExternalStore } from "react";
import type { AiUsage } from "../view/gateway";
import {
  finalizeProposal,
  reduceStreamEvent,
  renameCompanion,
  runCompanionCreate,
} from "./companions";
import {
  type CompanionCreationState,
  isBaseStale,
  type ProposalBaseSnapshot,
} from "./proposal";
import {
  type CommandCancelHandle,
  type CommandRunEvent,
  runAgenticCommand,
} from "./run";
import { extractLiveNarration } from "./script";
import {
  type CommandState,
  type CommandStore,
  type CommandStoreOptions,
  type CommandSubmitRequest,
  formatCommandError,
  idleCommandState,
} from "./types";

interface MutableRunOutcome {
  execution: string | null;
  failed: boolean;
  model: string | null;
  provider: string | null;
  text: string | null;
  usage: AiUsage | null;
}

const ACTIVE_STATUSES = new Set(["starting", "running", "cancelling"]);

function recordFinish(
  outcome: MutableRunOutcome,
  event: Extract<CommandRunEvent, { kind: "finish" }>
): void {
  outcome.text = event.text;
  outcome.usage = event.usage ?? outcome.usage;
  outcome.model = event.model ?? outcome.model;
  outcome.provider = event.provider ?? outcome.provider;
  outcome.execution = event.execution ?? outcome.execution;
}

export function createCommandStore<TProposal>(
  options: CommandStoreOptions
): CommandStore<TProposal> {
  const listeners = new Set<() => void>();
  let state: CommandState<TProposal> = idleCommandState<TProposal>();
  let activeController: AbortController | null = null;
  let activeCancelHandle: CommandCancelHandle | null = null;
  let lastRequest: CommandSubmitRequest<TProposal> | null = null;
  let runSeq = 0;
  let staleDuringRun = false;

  const emit = (next: CommandState<TProposal>) => {
    state = next;
    for (const listener of listeners) {
      listener();
    }
  };
  const patch = (partial: Partial<CommandState<TProposal>>) =>
    emit({ ...state, ...partial });
  const setCompanion = (index: number, next: CompanionCreationState) =>
    patch({
      companions: state.companions.map((item, idx) =>
        idx === index ? next : item
      ),
    });

  async function consumeRun(
    seq: number,
    request: CommandSubmitRequest<TProposal>,
    controller: AbortController
  ): Promise<MutableRunOutcome | null> {
    const parseNarration = request.parseLiveNarration ?? extractLiveNarration;
    const outcome: MutableRunOutcome = {
      execution: null,
      failed: false,
      model: null,
      provider: null,
      text: null,
      usage: null,
    };

    for await (const event of runAgenticCommand(
      options.gateway,
      request.transport,
      {
        onCancelHandle: (handle) => {
          if (runSeq === seq) {
            activeCancelHandle = handle;
          }
        },
        signal: controller.signal,
      }
    )) {
      if (runSeq !== seq) {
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
        return { ...outcome, failed: true, text: null };
      }
      if (event.kind === "finish") {
        recordFinish(outcome, event);
        continue;
      }
      const next = reduceStreamEvent(state, event, parseNarration);
      if (next) {
        outcome.execution = next.execution ?? outcome.execution;
        patch(next);
      }
    }

    return runSeq === seq ? outcome : null;
  }

  async function submit(
    request: CommandSubmitRequest<TProposal>
  ): Promise<void> {
    if (ACTIVE_STATUSES.has(state.status)) {
      return;
    }

    const seq = runSeq + 1;
    runSeq = seq;
    lastRequest = request;
    staleDuringRun = false;
    activeCancelHandle = null;
    const controller = new AbortController();
    activeController = controller;
    const readOnly = request.readOnly === true;

    emit({
      ...idleCommandState<TProposal>(state.planeOpen),
      base: request.base,
      phase: "starting",
      prompt: request.prompt,
      readOnly,
      scopeLabel: request.base.scopeLabel,
      status: "starting",
    });

    const outcome = await consumeRun(seq, request, controller);
    if (runSeq !== seq) {
      return;
    }
    activeController = null;
    activeCancelHandle = null;

    if (!outcome || outcome.failed) {
      return;
    }
    if (outcome.text === null) {
      patch({
        error: { code: "cancelled", message: formatCommandError("cancelled") },
        phase: "failed",
        status: "failed",
      });
      return;
    }

    patch({
      execution: outcome.execution,
      model: outcome.model,
      phase: "validating",
      provider: outcome.provider,
      streamText: outcome.text,
      usage: outcome.usage,
    });

    try {
      const built = await request.buildProposal(outcome.text, {
        base: request.base,
        readOnly,
      });
      if (runSeq === seq) {
        patch(finalizeProposal(state, built, readOnly, staleDuringRun));
      }
    } catch (error) {
      if (runSeq === seq) {
        patch({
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

  async function cancel(): Promise<void> {
    if (state.status !== "starting" && state.status !== "running") {
      return;
    }
    const handle = activeCancelHandle;
    const controller = activeController;
    patch({ phase: "cancelling", status: "cancelling" });
    if (handle) {
      await handle.cancel().catch(() => undefined);
    }
    controller?.abort();
  }

  function markStaleIfChanged(current: ProposalBaseSnapshot): void {
    if (!(state.base && isBaseStale(state.base, current))) {
      return;
    }
    if (ACTIVE_STATUSES.has(state.status)) {
      staleDuringRun = true;
    } else if (state.status === "proposed") {
      patch({ phase: "stale", status: "stale" });
    }
  }

  async function accept(): Promise<boolean> {
    if (state.status !== "proposed" || state.proposal === null) {
      return false;
    }
    if (state.readOnly) {
      patch({
        error: { code: "read-only", message: formatCommandError("read-only") },
        phase: "failed",
        proposal: null,
        status: "failed",
      });
      return false;
    }
    const { proposal } = state;
    await lastRequest?.onAccept?.(proposal);
    emit(idleCommandState<TProposal>(false));
    return true;
  }

  function discard(): void {
    runSeq += 1;
    activeController?.abort();
    activeController = null;
    activeCancelHandle = null;
    staleDuringRun = false;
    emit(idleCommandState<TProposal>(false));
  }

  async function createCompanion(
    index: number
  ): Promise<CompanionCreationState | null> {
    const companion = state.companions[index];
    if (
      !companion ||
      companion.status === "creating" ||
      companion.status === "created"
    ) {
      return null;
    }
    setCompanion(index, { ...companion, error: undefined, status: "creating" });
    const result = await runCompanionCreate(companion, options.artifacts);
    setCompanion(index, result);
    return result;
  }

  return {
    accept,
    cancel,
    createCompanion,
    discard,
    getSnapshot: () => state,
    isBusyOrUndecided: () =>
      ACTIVE_STATUSES.has(state.status) ||
      state.status === "proposed" ||
      state.status === "stale" ||
      state.companions.some((item) => item.status === "creating"),
    markStaleIfChanged,
    async retry() {
      if (!lastRequest) {
        return;
      }
      const requestToRetry = lastRequest;
      if (state.status !== "idle") {
        emit(idleCommandState<TProposal>(state.planeOpen));
      }
      await submit(requestToRetry);
    },
    setPlaneOpen(open) {
      if (state.planeOpen !== open) {
        patch({ planeOpen: open });
      }
    },
    submit,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    updateCompanion(index, updates) {
      const companion = state.companions[index];
      if (
        !companion ||
        companion.status === "creating" ||
        companion.status === "created" ||
        updates.name === undefined
      ) {
        return;
      }
      setCompanion(index, renameCompanion(companion, updates.name));
    },
  };
}

export function useCommandStore<TProposal>(
  store: CommandStore<TProposal>
): CommandState<TProposal> {
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}
