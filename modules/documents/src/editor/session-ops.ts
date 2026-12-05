import { isBaseStale, type ProposalBase } from "@foundry/agentic-kit/command";
import {
  type ArtifactEntryClient,
  type ArtifactListItem,
  answered,
  type CreatedArtifact,
  edit as editDraft,
  isUncertainOutcome,
  newerThan,
  reloaded,
  type SaveAnswer,
  type SavedBase,
} from "@foundry/agentic-kit/draft";
import { applyDocumentChanges, type DocumentChange } from "../document/change";
import { allFiles } from "../files";
import {
  clampSelection,
  type DocumentSessionState,
  errorMessage,
  type LoadedReference,
  saveStatusMessage,
} from "./session-types";

export interface SessionOpsContext {
  readonly artifacts: ArtifactEntryClient;
  readonly emit: (patch: Partial<DocumentSessionState>) => void;
  readonly getGeneration: () => number;
  readonly getState: () => DocumentSessionState;
  readonly isCurrent: (generation: number) => boolean;
}

export function validateAndApplyChanges(
  state: DocumentSessionState,
  proposalBase: ProposalBase,
  changes: readonly DocumentChange[]
):
  | { readonly ok: false; readonly reason: string }
  | {
      readonly ok: true;
      readonly patch: Partial<DocumentSessionState>;
    } {
  if (!state.draft) {
    return { ok: false, reason: "No document is open" };
  }
  if (!state.writable) {
    return { ok: false, reason: "This artifact is read-only" };
  }
  if (state.removed) {
    return { ok: false, reason: "This artifact was removed" };
  }
  if (state.draft.conflict) {
    return {
      ok: false,
      reason: "Resolve the save conflict before accepting edits",
    };
  }
  if (state.draft.newer) {
    return {
      ok: false,
      reason:
        "A newer version was saved elsewhere. Reload before accepting edits",
    };
  }
  const current = {
    binding: state.binding,
    contentId: state.draft.base.contentId,
    draftRevision: state.draftRevision,
    savedDigest: state.draft.base.digest,
  };
  if (isBaseStale(proposalBase, current)) {
    return {
      ok: false,
      reason: "Draft changed since this proposal was generated",
    };
  }
  if (!changes.some((change) => change.selected)) {
    return { ok: false, reason: "Select at least one change to accept" };
  }
  let nextText: string;
  try {
    nextText = applyDocumentChanges(state.draft.text, changes);
  } catch (error) {
    return {
      ok: false,
      reason: errorMessage(error, "Could not apply proposed edits"),
    };
  }
  return {
    ok: true,
    patch: {
      draft: editDraft(state.draft, nextText),
      draftRevision: state.draftRevision + 1,
      selection: clampSelection(state.selection, nextText.length),
      statusMessage: "Accepted edits into draft (unsaved)",
    },
  };
}

export async function performFencedSave(
  ctx: SessionOpsContext & {
    readonly notifyBaseChanged: () => void;
  }
): Promise<SaveAnswer | null> {
  const {
    artifacts,
    emit,
    getGeneration,
    getState,
    isCurrent,
    notifyBaseChanged,
  } = ctx;
  const generation = getGeneration();
  const { binding, draft, saving, writable } = getState();
  if (!(binding && draft && writable) || saving) {
    return null;
  }
  const sent = draft.text;
  const { base } = draft;

  emit({ saving: true, statusMessage: "Saving…" });
  try {
    const answer = await artifacts.save({
      expectedContentId: base.contentId,
      expectedDigest: base.digest,
      retentionKey: `save:${binding}`,
      target: { binding },
      text: sent,
    });
    if (!isCurrent(generation)) {
      return null;
    }
    const latestState = getState();
    if (!latestState.draft) {
      return null;
    }
    emit({
      draft: answered(latestState.draft, sent, answer),
      saving: false,
      statusMessage: saveStatusMessage(answer),
    });
    if (answer.kind === "saved" || answer.kind === "conflict") {
      notifyBaseChanged();
    }
    return answer;
  } catch (error) {
    if (!isCurrent(generation)) {
      return null;
    }
    emit({
      saving: false,
      statusMessage: isUncertainOutcome(error)
        ? `Save outcome uncertain — retry to confirm (${errorMessage(error, "save failed")})`
        : `Not saved: ${errorMessage(error, "save failed")}`,
    });
    return null;
  }
}

export async function listMarkdownReferences(
  ctx: SessionOpsContext
): Promise<readonly ArtifactListItem[]> {
  const generation = ctx.getGeneration();
  ctx.emit({ referencesError: null, referencesLoading: true });
  try {
    const items = await allFiles((input) => ctx.artifacts.list(input.cursor));
    if (!ctx.isCurrent(generation)) {
      return [];
    }
    ctx.emit({ availableReferences: items, referencesLoading: false });
    return items;
  } catch (error) {
    if (!ctx.isCurrent(generation)) {
      return [];
    }
    ctx.emit({
      referencesError: errorMessage(error, "Could not list Markdown files"),
      referencesLoading: false,
    });
    return [];
  }
}

export async function loadMarkdownReference(
  ctx: SessionOpsContext,
  artifactId: string,
  maxReferenceBytes: number,
  name?: string
): Promise<LoadedReference | null> {
  const generation = ctx.getGeneration();
  const state = ctx.getState();
  const existing = state.references.find((ref) => ref.id === artifactId);
  if (existing) {
    return existing;
  }
  const listed = state.availableReferences.find(
    (item) => item.artifactId === artifactId
  );
  const label = name ?? listed?.name ?? artifactId;
  ctx.emit({ referencesError: null, referencesLoading: true });
  try {
    const read = await ctx.artifacts.readAll(
      { artifactId },
      { maxBytes: maxReferenceBytes }
    );
    if (!ctx.isCurrent(generation)) {
      return null;
    }
    const alreadyLoaded = ctx
      .getState()
      .references.find((ref) => ref.id === artifactId);
    if (alreadyLoaded) {
      ctx.emit({ referencesLoading: false });
      return alreadyLoaded;
    }
    const loaded: LoadedReference = {
      bytes: read.bytes.byteLength,
      id: artifactId,
      name: label,
      text: read.text,
    };
    ctx.emit({
      references: [...ctx.getState().references, loaded],
      referencesLoading: false,
    });
    return loaded;
  } catch (error) {
    if (!ctx.isCurrent(generation)) {
      return null;
    }
    ctx.emit({
      referencesError: `Could not read ${label}: ${errorMessage(error, "read failed")}`,
      referencesLoading: false,
    });
    return null;
  }
}

export async function saveDraftAsCopy(
  ctx: SessionOpsContext,
  name: string
): Promise<CreatedArtifact | null> {
  const generation = ctx.getGeneration();
  const { binding, draft } = ctx.getState();
  const trimmed = name.trim();
  if (!draft || trimmed.length === 0) {
    return null;
  }

  try {
    const created = await ctx.artifacts.create({
      content: draft.text,
      mime: "text/markdown",
      name: trimmed,
      retentionKey: `copy:${binding ?? ""}:${trimmed}`,
    });
    if (!ctx.isCurrent(generation)) {
      return null;
    }
    ctx.emit({
      statusMessage:
        created.evidence === "recovery-required"
          ? `Saved copy as ${created.path} (recovery check pending in Works)`
          : `Saved copy as ${created.path}`,
    });
    return created;
  } catch (error) {
    if (!ctx.isCurrent(generation)) {
      return null;
    }
    ctx.emit({
      statusMessage: isUncertainOutcome(error)
        ? `Copy outcome uncertain — retry to confirm (${errorMessage(error, "create failed")})`
        : `Could not save copy: ${errorMessage(error, "create failed")}`,
    });
    return null;
  }
}

export async function reloadBoundDocument(
  ctx: SessionOpsContext & {
    readonly isCommandProtected?: () => boolean;
    readonly notifyBaseChanged: () => void;
    readonly onExternalChange?: (reason: string) => void;
  },
  targetBase: SavedBase,
  options: {
    readonly fromWatch: boolean;
    readonly generation: number;
    readonly signal?: AbortSignal;
  }
): Promise<void> {
  const { binding, draft: started } = ctx.getState();
  if (!(binding && started && ctx.isCurrent(options.generation))) {
    return;
  }
  const snapshot = await ctx.artifacts.reloadBoundEntry(
    binding,
    targetBase.contentId,
    { signal: options.signal }
  );
  if (!ctx.isCurrent(options.generation)) {
    return;
  }
  const latest = ctx.getState();
  if (!latest.draft) {
    return;
  }
  if (options.fromWatch && ctx.isCommandProtected?.()) {
    ctx.onExternalChange?.("A newer version was saved elsewhere");
    ctx.emit({
      draft: {
        ...latest.draft,
        newer: newerThan(snapshot.base, latest.draft.base),
      },
      statusMessage:
        "A newer version was saved elsewhere. Keeping your draft during the active command.",
      watchWarning: null,
    });
    return;
  }
  const appliedReload = latest.draft === started;
  const nextDraft = reloaded(
    latest.draft,
    snapshot.base,
    snapshot.text,
    started
  );
  const contentChanged = nextDraft.text !== latest.draft.text;
  if (contentChanged) {
    ctx.artifacts.clearRetainedRequest();
  }
  ctx.emit({
    bound: appliedReload ? snapshot.bound : latest.bound,
    draft: nextDraft,
    draftRevision: contentChanged
      ? latest.draftRevision + 1
      : latest.draftRevision,
    removed: false,
    selection: clampSelection(latest.selection, nextDraft.text.length),
    statusMessage: appliedReload
      ? "Updated from a newer save"
      : "A newer version was saved elsewhere. Your edits are kept.",
  });
  if (appliedReload) {
    ctx.notifyBaseChanged();
  }
}

export async function createNewMarkdown(
  ctx: SessionOpsContext & {
    readonly onBindingChanged?: (binding: string) => void;
    readonly openBinding: (binding: string) => Promise<void>;
  },
  name?: string,
  options?: { readonly force?: boolean }
): Promise<CreatedArtifact | null> {
  const force = options?.force ?? false;
  if (ctx.getState().dirty && !force) {
    ctx.emit({
      statusMessage:
        "Save or discard unsaved changes before creating a new document",
    });
    return null;
  }
  const generation = ctx.getGeneration();
  const title = name?.trim() || "Untitled";

  try {
    const created = await ctx.artifacts.create({
      content: `# ${title}\n`,
      mime: "text/markdown",
      name: title,
      retentionKey: `create:${title}`,
    });
    if (!ctx.isCurrent(generation)) {
      return null;
    }
    if (created.binding) {
      if (ctx.getState().dirty && !force) {
        ctx.emit({
          statusMessage: `Created ${created.path}. Save or discard unsaved changes before switching.`,
        });
        return created;
      }
      ctx.onBindingChanged?.(created.binding);
      await ctx.openBinding(created.binding);
    } else {
      ctx.emit({ statusMessage: `Created ${created.path}` });
    }
    return created;
  } catch (error) {
    if (!ctx.isCurrent(generation)) {
      return null;
    }
    ctx.emit({
      statusMessage: isUncertainOutcome(error)
        ? `Create outcome uncertain — retry to confirm (${errorMessage(error, "create failed")})`
        : `Could not create: ${errorMessage(error, "create failed")}`,
    });
    return null;
  }
}
