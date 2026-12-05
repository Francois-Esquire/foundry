import { isBaseStale, type ProposalBase } from "@foundry/agentic-kit/command";
import {
  type ArtifactEntryClient,
  type ArtifactListItem,
  answered,
  type CreatedArtifact,
  edit as editDraft,
  reloaded,
  type SaveAnswer,
  type SavedBase,
  sameBase,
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

export interface RetainedSave {
  readonly base: SavedBase;
  readonly request: string;
  readonly text: string;
}

export interface SessionOpsContext {
  readonly artifacts: ArtifactEntryClient;
  readonly emit: (patch: Partial<DocumentSessionState>) => void;
  readonly getState: () => DocumentSessionState;
}

const CLEAR_RETAINED_KINDS = new Set([
  "conflict",
  "denied",
  "refused",
  "stale",
]);

function shouldClearRetainedSave(answer: SaveAnswer): boolean {
  if (answer.kind === "saved" && "digest" in answer) {
    return answer.evidence !== "recovery-required";
  }
  return CLEAR_RETAINED_KINDS.has(answer.kind);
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
    readonly getRetained: () => RetainedSave | null;
    readonly setRetained: (next: RetainedSave | null) => void;
    readonly notifyBaseChanged: () => void;
  }
): Promise<SaveAnswer | null> {
  const {
    artifacts,
    emit,
    getRetained,
    getState,
    notifyBaseChanged,
    setRetained,
  } = ctx;
  const { binding, draft, saving, writable } = getState();
  if (!(binding && draft && writable) || saving) {
    return null;
  }
  const sent = draft.text;
  const { base } = draft;
  const prior = getRetained();
  const isRetry =
    prior !== null && prior.text === sent && sameBase(prior.base, base);
  const request = isRetry ? prior.request : crypto.randomUUID();
  setRetained({ base, request, text: sent });

  emit({ saving: true, statusMessage: "Saving…" });
  try {
    const answer = await artifacts.save({
      expectedContentId: base.contentId,
      expectedDigest: base.digest,
      request,
      retry: isRetry || undefined,
      target: { binding },
      text: sent,
    });
    const latest = getState().draft;
    if (!latest) {
      emit({ saving: false });
      return answer;
    }
    if (shouldClearRetainedSave(answer)) {
      setRetained(null);
    }
    emit({
      draft: answered(latest, sent, answer),
      saving: false,
      statusMessage: saveStatusMessage(answer),
    });
    if (answer.kind === "saved" || answer.kind === "conflict") {
      notifyBaseChanged();
    }
    return answer;
  } catch (error) {
    emit({
      saving: false,
      statusMessage: `Not saved: ${errorMessage(error, "save failed")}`,
    });
    return null;
  }
}

export async function listMarkdownReferences(
  ctx: SessionOpsContext
): Promise<readonly ArtifactListItem[]> {
  ctx.emit({ referencesError: null, referencesLoading: true });
  try {
    const items = await allFiles((input) => ctx.artifacts.list(input.cursor));
    ctx.emit({ availableReferences: items, referencesLoading: false });
    return items;
  } catch (error) {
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
  const { draft } = ctx.getState();
  const trimmed = name.trim();
  if (!draft || trimmed.length === 0) {
    return null;
  }
  try {
    const created = await ctx.artifacts.create({
      content: draft.text,
      mime: "text/markdown",
      name: trimmed,
    });
    ctx.emit({ statusMessage: `Saved copy as ${created.path}` });
    return created;
  } catch (error) {
    ctx.emit({
      statusMessage: `Could not save copy: ${errorMessage(error, "create failed")}`,
    });
    return null;
  }
}

export async function reloadBoundDocument(
  ctx: SessionOpsContext & {
    readonly clearRetained: () => void;
    readonly notifyBaseChanged: () => void;
  },
  targetBase: SavedBase
): Promise<void> {
  const { binding, bound, draft: started } = ctx.getState();
  if (!(binding && started)) {
    return;
  }
  const nextBound =
    targetBase.contentId === bound?.contentId
      ? bound
      : await ctx.artifacts.resolveBinding(binding, { refresh: true });
  const read = await ctx.artifacts.readAll({ binding });
  const latest = ctx.getState();
  if (!latest.draft) {
    return;
  }
  const nextDraft = reloaded(
    latest.draft,
    {
      contentId: nextBound?.contentId ?? targetBase.contentId,
      digest: read.digest,
    },
    read.text,
    started
  );
  const contentChanged = nextDraft.text !== latest.draft.text;
  if (contentChanged) {
    ctx.clearRetained();
  }
  ctx.emit({
    bound: nextBound,
    draft: nextDraft,
    draftRevision: contentChanged
      ? latest.draftRevision + 1
      : latest.draftRevision,
    removed: false,
    selection: clampSelection(latest.selection, nextDraft.text.length),
    statusMessage: "Updated from a newer save",
  });
  ctx.notifyBaseChanged();
}

export async function createNewMarkdown(
  ctx: SessionOpsContext & {
    readonly onBindingChanged?: (binding: string) => void;
    readonly openBinding: (binding: string) => Promise<void>;
  },
  name?: string
): Promise<CreatedArtifact | null> {
  const title = name?.trim() || "Untitled";
  try {
    const created = await ctx.artifacts.create({
      content: `# ${title}\n`,
      mime: "text/markdown",
      name: title,
    });
    if (created.binding) {
      ctx.onBindingChanged?.(created.binding);
      await ctx.openBinding(created.binding);
    } else {
      ctx.emit({ statusMessage: `Created ${created.path}` });
    }
    return created;
  } catch (error) {
    ctx.emit({
      statusMessage: `Could not create: ${errorMessage(error, "create failed")}`,
    });
    return null;
  }
}
