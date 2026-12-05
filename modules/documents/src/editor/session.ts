import type { ProposalBaseSnapshot } from "@foundry/agentic-kit/command";
import {
  type ArtifactWatchUpdate,
  createArtifactEntryClient,
  edit as editDraft,
  dirty as isDraftDirty,
  keepMine as keepMineDraft,
  observed,
  opened,
  type SavedBase,
  takeTheirs as takeTheirsDraft,
} from "@foundry/agentic-kit/draft";
import { useSyncExternalStore } from "react";
import {
  createNewMarkdown,
  listMarkdownReferences,
  loadMarkdownReference,
  performFencedSave,
  type RetainedCreate,
  type RetainedSave,
  reloadBoundDocument,
  saveDraftAsCopy,
  validateAndApplyChanges,
} from "./session-ops";
import {
  clampSelection,
  DEFAULT_MAX_REFERENCE_BYTES,
  type DocumentEditorSession,
  type DocumentEditorSessionOptions,
  type DocumentSessionState,
  EMPTY_SELECTION,
  errorMessage,
  initialSessionState,
} from "./session-types";

export type {
  AcceptChangesResult,
  DocumentEditorSession,
  DocumentEditorSessionOptions,
  DocumentSessionState,
  LoadedReference,
  TextSelection,
} from "./session-types";

export function createDocumentEditorSession(
  options: DocumentEditorSessionOptions
): DocumentEditorSession {
  const artifacts =
    options.artifacts ??
    createArtifactEntryClient(options.gateway, {
      reconnectDelay: options.reconnectDelay,
    });
  const maxReferenceBytes =
    options.maxReferenceBytes ?? DEFAULT_MAX_REFERENCE_BYTES;
  const listeners = new Set<() => void>();

  let watchController: AbortController | null = null;
  let openController: AbortController | null = null;
  let retainedSave: RetainedSave | null = null;
  let retainedCopy: RetainedCreate | null = null;
  let retainedCreate: RetainedCreate | null = null;
  let creatingNewGeneration: number | null = null;
  let sessionGeneration = 0;
  let state = initialSessionState(options.initialBinding ?? null);

  const isCurrent = (generation: number): boolean =>
    generation === sessionGeneration;

  function emit(partial: Partial<DocumentSessionState>): void {
    const nextDraft = partial.draft === undefined ? state.draft : partial.draft;
    const nextBound = partial.bound === undefined ? state.bound : partial.bound;
    state = {
      ...state,
      ...partial,
      dirty: nextDraft ? isDraftDirty(nextDraft) : false,
      writable: nextBound?.mode === "write",
    };
    for (const listener of listeners) {
      listener();
    }
  }

  const opsContext = {
    artifacts,
    emit,
    getGeneration: () => sessionGeneration,
    getState: () => state,
    isCurrent,
  };

  function clearRetainedDraftRequests(): void {
    retainedSave = null;
    retainedCopy = null;
  }

  function notifyBaseChanged(): void {
    if (!state.draft) {
      return;
    }
    const snap: ProposalBaseSnapshot = {
      binding: state.binding,
      contentId: state.draft.base.contentId,
      draftRevision: state.draftRevision,
      savedDigest: state.draft.base.digest,
    };
    options.onBaseChanged?.(snap);
  }

  function stopWatch(): void {
    watchController?.abort();
    watchController = null;
  }

  const reloadFromBase = (
    targetBase: SavedBase,
    reloadOptions: { readonly fromWatch: boolean; readonly generation: number }
  ) =>
    reloadBoundDocument(
      {
        ...opsContext,
        clearRetained: clearRetainedDraftRequests,
        isCommandProtected: options.isCommandActiveOrProposed,
        notifyBaseChanged,
        onExternalChange: options.onExternalChange,
      },
      targetBase,
      { ...reloadOptions, signal: openController?.signal }
    );

  function handleWatchUpdate(
    binding: string,
    generation: number,
    event: ArtifactWatchUpdate
  ): void {
    if (!isCurrent(generation) || state.binding !== binding) {
      return;
    }
    if (event.kind === "unavailable") {
      emit({ watchWarning: event.message });
      return;
    }
    if (!state.draft) {
      return;
    }
    const next = observed(state.draft, event);
    if (next.removed) {
      options.onExternalChange?.("This file was removed");
      emit({
        draft: next.draft,
        removed: true,
        statusMessage: "This file was removed. Your text is still here.",
        watchWarning: null,
      });
      return;
    }
    if (next.draft.newer) {
      options.onExternalChange?.("A newer version was saved elsewhere");
    }
    if (next.reload && options.isCommandActiveOrProposed?.()) {
      emit({
        draft: next.draft,
        statusMessage:
          "A newer version was saved elsewhere. Keeping your draft during the active command.",
        watchWarning: null,
      });
      return;
    }
    emit({ draft: next.draft, watchWarning: null });
    if (next.reload) {
      reloadFromBase(next.reload, { fromWatch: true, generation }).catch(() => {
        if (isCurrent(generation)) {
          emit({ statusMessage: "Could not load the newer version" });
        }
      });
    }
  }

  function startWatch(
    binding: string,
    base: SavedBase,
    generation: number
  ): void {
    stopWatch();
    const controller = new AbortController();
    watchController = controller;
    artifacts
      .watch(
        { binding },
        base,
        (event) => handleWatchUpdate(binding, generation, event),
        {
          reconnectDelay: options.reconnectDelay,
          signal: controller.signal,
        }
      )
      .catch(() => undefined);
  }

  return {
    acceptChanges(proposalBase, changes) {
      const result = validateAndApplyChanges(state, proposalBase, changes);
      if (!result.ok) {
        return result;
      }
      clearRetainedDraftRequests();
      emit(result.patch);
      notifyBaseChanged();
      return { ok: true };
    },

    async createNew(name) {
      const generation = sessionGeneration;
      if (creatingNewGeneration === generation) {
        return null;
      }
      creatingNewGeneration = generation;
      try {
        return await createNewMarkdown(
          {
            ...opsContext,
            getRetainedCreate: () => retainedCreate,
            onBindingChanged: options.onBindingChanged,
            openBinding: (binding) => this.open(binding),
            setRetainedCreate: (next) => {
              retainedCreate = next;
            },
          },
          name
        );
      } finally {
        if (creatingNewGeneration === generation) {
          creatingNewGeneration = null;
        }
      }
    },

    currentBase(scopeLabel) {
      if (!state.draft) {
        return null;
      }
      const { contentId, digest } = state.draft.base;
      return {
        binding: state.binding,
        contentId,
        draftRevision: state.draftRevision,
        savedDigest: digest,
        scopeLabel,
        token: `${contentId}:${digest}:${String(state.draftRevision)}`,
      };
    },

    dispose() {
      sessionGeneration += 1;
      stopWatch();
      openController?.abort();
      openController = null;
    },

    edit(text) {
      if (!(state.draft && state.writable) || state.draft.text === text) {
        return;
      }
      clearRetainedDraftRequests();
      emit({
        draft: editDraft(state.draft, text),
        draftRevision: state.draftRevision + 1,
        selection: clampSelection(state.selection, text.length),
      });
      notifyBaseChanged();
    },

    getSnapshot: () => state,

    keepMine() {
      if (!state.draft?.conflict) {
        return;
      }
      clearRetainedDraftRequests();
      emit({
        draft: keepMineDraft(state.draft),
        statusMessage: "Keeping your version: save to replace the other one",
      });
      notifyBaseChanged();
    },

    listReferences: () => listMarkdownReferences(opsContext),

    async open(bindingArg) {
      const targetBinding =
        bindingArg === undefined ? state.binding : bindingArg;
      const hadDraft = state.draft !== null;
      sessionGeneration += 1;
      const generation = sessionGeneration;
      stopWatch();
      openController?.abort();
      openController = null;
      retainedSave = null;
      retainedCopy = null;
      retainedCreate = null;
      creatingNewGeneration = null;
      if (hadDraft) {
        options.onExternalChange?.("Active document changed");
      }
      if (!targetBinding) {
        emit({
          ...initialSessionState(null),
          ready: true,
          statusMessage: "No file open",
        });
        return;
      }
      const controller = new AbortController();
      openController = controller;
      emit({
        binding: targetBinding,
        bound: null,
        draft: null,
        loading: true,
        removed: false,
        saving: false,
        selection: EMPTY_SELECTION,
        statusMessage: "Opening…",
        watchWarning: null,
      });
      try {
        const snapshot = await artifacts.openBoundEntry(targetBinding, {
          signal: controller.signal,
        });
        if (!isCurrent(generation)) {
          return;
        }
        emit({
          binding: targetBinding,
          bound: snapshot.bound,
          draft: opened(snapshot.base, snapshot.text),
          draftRevision: state.draftRevision + 1,
          loading: false,
          ready: true,
          saving: false,
          selection: EMPTY_SELECTION,
          statusMessage:
            snapshot.bound.mode === "write" ? "Saved" : "Read only",
        });
        notifyBaseChanged();
        startWatch(targetBinding, snapshot.base, generation);
      } catch (error) {
        if (isCurrent(generation)) {
          emit({
            loading: false,
            ready: true,
            statusMessage: `This file could not be opened (${errorMessage(error, "open failed")})`,
          });
        }
      }
    },

    readReference: (artifactId, name) =>
      loadMarkdownReference(opsContext, artifactId, maxReferenceBytes, name),

    async reload() {
      const generation = sessionGeneration;
      const target = state.draft?.newer;
      if (!(target && state.draft)) {
        return;
      }
      try {
        await reloadFromBase(target, { fromWatch: false, generation });
      } catch (error) {
        if (isCurrent(generation)) {
          emit({
            statusMessage: `Could not load the newer version (${errorMessage(error, "reload failed")})`,
          });
        }
      }
    },

    removeReference(artifactId) {
      emit({
        references: state.references.filter((ref) => ref.id !== artifactId),
      });
    },

    save: () =>
      performFencedSave({
        ...opsContext,
        getRetained: () => retainedSave,
        notifyBaseChanged,
        setRetained: (next) => {
          retainedSave = next;
        },
      }),

    saveAsCopy: (name) =>
      saveDraftAsCopy(
        {
          ...opsContext,
          getRetainedCopy: () => retainedCopy,
          setRetainedCopy: (next) => {
            retainedCopy = next;
          },
        },
        name
      ),

    setSelection(selection) {
      const clamped = clampSelection(selection, state.draft?.text.length ?? 0);
      if (
        clamped.start !== state.selection.start ||
        clamped.end !== state.selection.end
      ) {
        emit({ selection: clamped });
      }
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    takeTheirs() {
      if (!state.draft?.conflict) {
        return;
      }
      clearRetainedDraftRequests();
      const nextDraft = takeTheirsDraft(state.draft);
      emit({
        draft: nextDraft,
        draftRevision: state.draftRevision + 1,
        selection: clampSelection(state.selection, nextDraft.text.length),
        statusMessage: "Showing the saved version",
      });
      notifyBaseChanged();
    },
  };
}

export function useDocumentSession(
  session: DocumentEditorSession
): DocumentSessionState {
  return useSyncExternalStore(session.subscribe, session.getSnapshot);
}
