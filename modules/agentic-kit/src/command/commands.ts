import { useSyncExternalStore } from "react";
import {
  failedCommandState,
  findCompanion,
  hasUndecidedCompanion,
  normalizeSubmitRequest,
  postAcceptState,
  readOnlyFailurePatch,
  renameCompanion,
  replaceCompanion,
  stalePatch,
  startingState,
} from "./companions";
import {
  executeCommandRun,
  invokeAcceptHandler,
  resolveRerunRequest,
  runFencedCompanionCreate,
} from "./consume";
import {
  type CompanionCreationState,
  isBaseStale,
  type ProposalBaseSnapshot,
} from "./proposal";
import type { CommandCancelHandle } from "./run";
import {
  type CommandAcceptHandler,
  type CommandFailOptions,
  type CommandState,
  type CommandStore,
  type CommandStoreOptions,
  type CommandSubmitRequest,
  idleCommandState,
} from "./types";

interface RetainedRun<TProposal> {
  readonly request: CommandSubmitRequest<TProposal>;
  readonly requestId: string;
}

const ACTIVE_STATUSES = new Set(["starting", "running", "cancelling"]);

export function createCommandStore<TProposal>(
  options: CommandStoreOptions
): CommandStore<TProposal> {
  const listeners = new Set<() => void>();
  let state: CommandState<TProposal> = idleCommandState<TProposal>();
  let activeController: AbortController | null = null;
  let activeCancelHandle: CommandCancelHandle | null = null;
  let lastRun: RetainedRun<TProposal> | null = null;
  let runSeq = 0;
  let commandGeneration = 0;
  let staleDuringRun = false;
  let staleReasonDuringRun: string | undefined;
  let accepting = false;

  const emit = (next: CommandState<TProposal>) => {
    state = next;
    for (const listener of listeners) {
      listener();
    }
  };
  const patch = (partial: Partial<CommandState<TProposal>>) =>
    emit({ ...state, ...partial });

  const setCompanionByRequest = (
    requestId: string,
    next: CompanionCreationState
  ) =>
    patch({ companions: replaceCompanion(state.companions, requestId, next) });

  function abortActiveRun(): void {
    const handle = activeCancelHandle;
    const controller = activeController;
    activeCancelHandle = null;
    activeController = null;
    staleDuringRun = false;
    staleReasonDuringRun = undefined;
    handle?.cancel().catch(() => undefined);
    controller?.abort();
  }

  async function runNormalized(
    request: CommandSubmitRequest<TProposal>,
    requestId: string
  ): Promise<void> {
    const seq = runSeq + 1;
    runSeq = seq;
    commandGeneration += 1;
    lastRun = { request, requestId };
    staleDuringRun = false;
    staleReasonDuringRun = undefined;
    activeCancelHandle = null;
    const controller = new AbortController();
    activeController = controller;
    const readOnly = request.readOnly === true;

    emit(startingState(state.planeOpen, request, requestId, readOnly));

    await executeCommandRun({
      clearActiveHandles: () => {
        activeController = null;
        activeCancelHandle = null;
      },
      controller,
      gateway: options.gateway,
      getStaleInfo: () => ({
        reason: staleReasonDuringRun,
        stale: staleDuringRun,
      }),
      getState: () => state,
      isCurrent: () => runSeq === seq,
      onCancelHandle: (handle) => {
        activeCancelHandle = handle;
      },
      patch,
      readOnly,
      request,
      requestId,
    });
  }

  async function submit(
    request: CommandSubmitRequest<TProposal>
  ): Promise<void> {
    if (ACTIVE_STATUSES.has(state.status)) {
      return;
    }
    const normalized = normalizeSubmitRequest(request);
    await runNormalized(normalized.request, normalized.requestId);
  }

  async function rerun(
    buildRequest: () =>
      | CommandSubmitRequest<TProposal>
      | null
      | Promise<CommandSubmitRequest<TProposal> | null>
  ): Promise<void> {
    if (ACTIVE_STATUSES.has(state.status)) {
      return;
    }
    const previousRequest = state.request;
    const built = await resolveRerunRequest(buildRequest, (code, message) =>
      fail(code, message)
    );
    if (built) {
      const normalized = normalizeSubmitRequest(built, previousRequest);
      await runNormalized(normalized.request, normalized.requestId);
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

  function markStale(reason?: string): void {
    if (accepting) {
      return;
    }
    if (ACTIVE_STATUSES.has(state.status)) {
      staleDuringRun = true;
      staleReasonDuringRun = reason ?? staleReasonDuringRun;
      return;
    }
    if (state.status === "proposed") {
      patch(stalePatch(reason));
    } else if (state.status === "stale" && reason) {
      patch({ error: { code: "stale", message: reason } });
    }
  }

  function markStaleIfChanged(current: ProposalBaseSnapshot): void {
    if (!accepting && state.base && isBaseStale(state.base, current)) {
      markStale();
    }
  }

  async function accept(
    apply?: CommandAcceptHandler<TProposal>
  ): Promise<boolean> {
    if (accepting || state.status !== "proposed" || !state.base) {
      return false;
    }
    if (state.proposal === null) {
      return false;
    }
    if (state.readOnly) {
      patch(readOnlyFailurePatch());
      return false;
    }

    const generation = commandGeneration;
    const { base, proposal } = state;
    accepting = true;
    let applied = false;
    try {
      applied = await invokeAcceptHandler(
        proposal,
        base,
        apply,
        lastRun?.request.onAccept,
        () => commandGeneration === generation,
        (reason) => patch(stalePatch(reason))
      );
    } finally {
      accepting = false;
    }
    if (!applied) {
      return false;
    }

    lastRun = null;
    const transition = postAcceptState(state);
    if (transition.bumpGeneration) {
      commandGeneration += 1;
    }
    emit(transition.next);
    return true;
  }

  function resetCommand(): void {
    runSeq += 1;
    commandGeneration += 1;
    lastRun = null;
    abortActiveRun();
  }

  function fail(
    code: string,
    message?: string,
    failOptions?: CommandFailOptions
  ): void {
    resetCommand();
    emit(failedCommandState(state.planeOpen, code, message, failOptions));
  }

  function discard(): void {
    resetCommand();
    emit(idleCommandState<TProposal>(false));
  }

  function dispose(): void {
    const wasActive = ACTIVE_STATUSES.has(state.status);
    runSeq += 1;
    commandGeneration += 1;
    abortActiveRun();
    if (wasActive) {
      emit(idleCommandState<TProposal>(false));
    }
  }

  function createCompanion(
    target: number | string
  ): Promise<CompanionCreationState | null> {
    return runFencedCompanionCreate(target, {
      artifacts: options.artifacts,
      getCompanions: () => state.companions,
      getGeneration: () => commandGeneration,
      setByRequest: setCompanionByRequest,
    });
  }

  function updateCompanion(
    target: number | string,
    updates: { readonly name?: string }
  ): void {
    const companion = findCompanion(state.companions, target);
    if (companion?.status === "pending" && updates.name !== undefined) {
      setCompanionByRequest(
        companion.request,
        renameCompanion(companion, updates.name)
      );
    }
  }

  function updateProposal(updater: (proposal: TProposal) => TProposal): void {
    if (state.status !== "proposed" || state.proposal === null) {
      return;
    }
    const next = updater(state.proposal);
    if (next !== state.proposal) {
      patch({ proposal: next });
    }
  }

  return {
    accept,
    cancel,
    createCompanion,
    discard,
    dispose,
    fail,
    getSnapshot: () => state,
    isBusyOrUndecided: () =>
      ACTIVE_STATUSES.has(state.status) ||
      state.status === "proposed" ||
      state.status === "stale" ||
      hasUndecidedCompanion(state.companions),
    markStale,
    markStaleIfChanged,
    rerun,
    retry: async () => {
      if (lastRun && !ACTIVE_STATUSES.has(state.status)) {
        await runNormalized(lastRun.request, lastRun.requestId);
      }
    },
    setPlaneOpen: (open) => {
      if (state.planeOpen !== open) {
        patch({ planeOpen: open });
      }
    },
    submit,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    updateCompanion,
    updateProposal,
  };
}

export function useCommandStore<TProposal>(
  store: CommandStore<TProposal>
): CommandState<TProposal> {
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}
