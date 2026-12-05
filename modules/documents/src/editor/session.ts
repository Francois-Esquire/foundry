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
  let retainedSave: RetainedSave | null = null;
  let openSeq = 0;
  let state = initialSessionState(options.initialBinding ?? null);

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
    getState: () => state,
  };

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

  const reloadFromBase = (targetBase: SavedBase) =>
    reloadBoundDocument(
      {
        ...opsContext,
        clearRetained: () => {
          retainedSave = null;
        },
        notifyBaseChanged,
      },
      targetBase
    );

  function handleWatchUpdate(event: ArtifactWatchUpdate): void {
    if (event.kind === "unavailable") {
      emit({ watchWarning: event.message });
      return;
    }
    if (!state.draft) {
      return;
    }
    const next = observed(state.draft, event);
    if (next.removed) {
      emit({
        draft: next.draft,
        removed: true,
        statusMessage: "This file was removed. Your text is still here.",
        watchWarning: null,
      });
      return;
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
      reloadFromBase(next.reload).catch(() => {
        emit({ statusMessage: "Could not load the newer version" });
      });
    }
  }

  function startWatch(binding: string, base: SavedBase): void {
    stopWatch();
    const controller = new AbortController();
    watchController = controller;
    artifacts
      .watch({ binding }, base, handleWatchUpdate, {
        reconnectDelay: options.reconnectDelay,
        signal: controller.signal,
      })
      .catch(() => undefined);
  }

  return {
    acceptChanges(proposalBase, changes) {
      const result = validateAndApplyChanges(state, proposalBase, changes);
      if (!result.ok) {
        return result;
      }
      retainedSave = null;
      emit(result.patch);
      notifyBaseChanged();
      return { ok: true };
    },

    createNew(name) {
      return createNewMarkdown(
        {
          ...opsContext,
          onBindingChanged: options.onBindingChanged,
          openBinding: (binding) => this.open(binding),
        },
        name
      );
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
      stopWatch();
      listeners.clear();
    },

    edit(text) {
      if (!(state.draft && state.writable) || state.draft.text === text) {
        return;
      }
      retainedSave = null;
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
      retainedSave = null;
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
      const seq = openSeq + 1;
      openSeq = seq;
      stopWatch();
      retainedSave = null;
      if (!targetBinding) {
        emit({
          ...initialSessionState(null),
          ready: true,
          statusMessage: "No file open",
        });
        return;
      }
      emit({
        binding: targetBinding,
        loading: true,
        removed: false,
        statusMessage: "Opening…",
        watchWarning: null,
      });
      try {
        const bound = await artifacts.resolveBinding(targetBinding);
        const read = await artifacts.readAll({ binding: targetBinding });
        if (seq !== openSeq) {
          return;
        }
        const base: SavedBase = {
          contentId: bound.contentId,
          digest: read.digest,
        };
        emit({
          binding: targetBinding,
          bound,
          draft: opened(base, read.text),
          draftRevision: state.draftRevision + 1,
          loading: false,
          ready: true,
          selection: EMPTY_SELECTION,
          statusMessage: bound.mode === "write" ? "Saved" : "Read only",
        });
        notifyBaseChanged();
        startWatch(targetBinding, base);
      } catch (error) {
        if (seq === openSeq) {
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
      const target = state.draft?.newer;
      if (!(target && state.draft)) {
        return;
      }
      try {
        await reloadFromBase(target);
      } catch (error) {
        emit({
          statusMessage: `Could not load the newer version (${errorMessage(error, "reload failed")})`,
        });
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

    saveAsCopy: (name) => saveDraftAsCopy(opsContext, name),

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
      retainedSave = null;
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
