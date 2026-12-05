import { useSyncExternalStore } from "react";
import {
  findCompanion,
  hasUndecidedCompanion,
  renameCompanion,
  replaceCompanion,
  runCompanionCreate,
  toCreatingCompanion,
} from "./companions";
import { type ActiveRun, consumeStream } from "./consume";
import { isBaseStale, type ProposalBaseSnapshot } from "./proposal";
import {
  cancelledPatch,
  failedCommandState,
  finalizeProposal,
  invalidProposalPatch,
  normalizeSubmitRequest,
  postAcceptState,
  readOnlyFailurePatch,
  stalePatch,
  startingState,
} from "./state";
import {
  type CommandAcceptHandler,
  type CommandFailOptions,
  type CommandState,
  type CommandStore,
  type CommandStoreOptions,
  type CommandSubmitRequest,
  type CompanionCreationState,
  idleCommandState,
  isActiveCommandStatus,
} from "./types";

interface RetainedRun<TProposal> {
  readonly request: CommandSubmitRequest<TProposal>;
  readonly requestId: string;
}

export function createCommandStore<TProposal>(
  options: CommandStoreOptions
): CommandStore<TProposal> {
  const listeners = new Set<() => void>();
  let state: CommandState<TProposal> = idleCommandState<TProposal>();
  let activeRun: ActiveRun | null = null;
  let lastRun: RetainedRun<TProposal> | null = null;
  let seq = 0;
  let accepting = false;

  const emit = (next: CommandState<TProposal>) => {
    state = next;
    for (const listener of listeners) {
      listener();
    }
  };
  const patch = (partial: Partial<CommandState<TProposal>>) =>
    emit({ ...state, ...partial });

  const isRunLive = (run: ActiveRun): boolean =>
    activeRun === run && run.seq === seq && !run.cancelled;

  const setCompanionByRequest = (
    requestId: string,
    next: CompanionCreationState
  ) =>
    patch({ companions: replaceCompanion(state.companions, requestId, next) });

  function abortActiveRun(): void {
    const run = activeRun;
    activeRun = null;
    if (!run) {
      return;
    }
    run.cancelled = true;
    const handle = run.cancelHandle;
    run.cancelHandle = null;
    handle?.cancel().catch(() => undefined);
    run.controller.abort();
  }

  function beginActiveRun(): ActiveRun {
    seq += 1;
    abortActiveRun();
    const run: ActiveRun = {
      cancelHandle: null,
      cancelled: false,
      controller: new AbortController(),
      seq,
      stale: false,
      staleReason: undefined,
    };
    activeRun = run;
    return run;
  }

  async function validateProposal(
    run: ActiveRun,
    request: CommandSubmitRequest<TProposal>,
    text: string,
    readOnly: boolean
  ): Promise<void> {
    try {
      const built = await request.buildProposal(text, {
        base: request.base,
        readOnly,
      });
      if (isRunLive(run)) {
        activeRun = null;
        patch(
          finalizeProposal(state, built, readOnly, run.stale, run.staleReason)
        );
      }
    } catch (error) {
      if (isRunLive(run)) {
        activeRun = null;
        patch(invalidProposalPatch(error));
      }
    }
  }

  async function runNormalized(
    request: CommandSubmitRequest<TProposal>,
    requestId: string,
    ownedRun?: ActiveRun
  ): Promise<void> {
    const run = ownedRun ?? beginActiveRun();
    lastRun = { request, requestId };
    const readOnly = request.readOnly === true;

    emit(startingState(state.planeOpen, request, requestId, readOnly));

    const finish = await consumeStream(
      options.gateway,
      run,
      request,
      requestId,
      () => isRunLive(run),
      () => state,
      patch
    );
    if (!(finish && isRunLive(run))) {
      if (activeRun === run && !run.cancelled) {
        activeRun = null;
      }
      return;
    }

    run.cancelHandle = null;
    patch({
      execution: finish.execution ?? state.execution,
      model: finish.model ?? null,
      phase: "validating",
      provider: finish.provider ?? null,
      streamText: finish.text,
      usage: finish.usage ?? null,
    });

    await validateProposal(run, request, finish.text, readOnly);
  }

  async function submit(
    request: CommandSubmitRequest<TProposal>
  ): Promise<void> {
    if (isActiveCommandStatus(state.status)) {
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
    if (isActiveCommandStatus(state.status)) {
      return;
    }
    const previousRequest = state.request;
    const run = beginActiveRun();
    let built: CommandSubmitRequest<TProposal> | null;
    try {
      built = await buildRequest();
    } catch (error) {
      if (!isRunLive(run)) {
        return;
      }
      activeRun = null;
      lastRun = null;
      emit({
        ...failedCommandState<TProposal>(state.planeOpen, "preparation-failed"),
        error: {
          cause: error,
          code: "preparation-failed",
          message:
            error instanceof Error
              ? error.message
              : "Failed to prepare command",
        },
      });
      return;
    }
    if (!isRunLive(run)) {
      return;
    }
    if (!built) {
      activeRun = null;
      return;
    }
    const normalized = normalizeSubmitRequest(built, previousRequest);
    await runNormalized(normalized.request, normalized.requestId, run);
  }

  async function cancel(): Promise<void> {
    const run = activeRun;
    if (!run || run.cancelled) {
      return;
    }
    if (state.status !== "starting" && state.status !== "running") {
      abortActiveRun();
      return;
    }
    run.cancelled = true;
    const handle = run.cancelHandle;
    run.cancelHandle = null;
    if (handle) {
      patch({ phase: "cancelling", status: "cancelling" });
      await handle.cancel().catch(() => undefined);
    }
    run.controller.abort();
    if (activeRun === run && run.seq === seq) {
      activeRun = null;
      patch(cancelledPatch());
    }
  }

  function markStale(reason?: string): void {
    if (accepting) {
      return;
    }
    if (isActiveCommandStatus(state.status)) {
      if (activeRun) {
        activeRun.stale = true;
        activeRun.staleReason = reason ?? activeRun.staleReason;
      }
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
    if (
      accepting ||
      state.status !== "proposed" ||
      !state.base ||
      state.proposal === null
    ) {
      return false;
    }
    if (state.readOnly) {
      patch(readOnlyFailurePatch());
      return false;
    }

    const acceptSeq = seq;
    const { base, proposal } = state;
    const onAccept = lastRun?.request.onAccept;
    accepting = true;
    try {
      if (apply) {
        const result = await apply(proposal, base);
        if (seq !== acceptSeq) {
          return false;
        }
        if (!result.ok) {
          patch(stalePatch(result.reason));
          return false;
        }
      } else if (onAccept) {
        await onAccept(proposal);
        if (seq !== acceptSeq) {
          return false;
        }
      }
    } finally {
      accepting = false;
    }

    lastRun = null;
    emit(postAcceptState(state));
    return true;
  }

  function resetCommand(): void {
    seq += 1;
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
    const wasActive = isActiveCommandStatus(state.status);
    seq += 1;
    abortActiveRun();
    if (wasActive) {
      emit(idleCommandState<TProposal>(false));
    }
  }

  async function createCompanion(
    target: number | string
  ): Promise<CompanionCreationState | null> {
    const companion = findCompanion(state.companions, target);
    if (
      !companion ||
      companion.status === "creating" ||
      companion.status === "created"
    ) {
      return null;
    }
    const companionRequest = companion.request;
    setCompanionByRequest(companionRequest, toCreatingCompanion(companion));
    const result = await runCompanionCreate(companion, options.artifacts);
    if (!state.companions.some((item) => item.request === companionRequest)) {
      return null;
    }
    setCompanionByRequest(companionRequest, result);
    return result;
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
      activeRun !== null ||
      isActiveCommandStatus(state.status) ||
      state.status === "proposed" ||
      state.status === "stale" ||
      hasUndecidedCompanion(state.companions),
    markStale,
    markStaleIfChanged,
    rerun,
    retry: async () => {
      if (lastRun && !isActiveCommandStatus(state.status)) {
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
