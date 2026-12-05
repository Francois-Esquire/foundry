import type {
  CompanionArtifactDraft,
  ProposalBase,
  ProposalBaseSnapshot,
} from "@foundry/agentic-kit/command";
import type { Workbooks } from "../composition";
import {
  type Draft,
  dirty,
  observed,
  type SavedBase,
  sameBase,
} from "../draft";
import type { CellReference } from "../workbook/address";
import type { WorkbookOperation } from "../workbook/operations";
import type { CellValue } from "../workbook/value";
import type { Workbook } from "../workbook/workbook";
import type { OpenWorkbook, SavedCopyResult, WorkbookHost } from "./host";
import { buildProposalPreview, type WorkbookProposalPreview } from "./preview";

export type WorkbookEdit =
  | {
      readonly kind: "enter";
      readonly sheet: string;
      readonly cell: string;
      readonly contents: string;
    }
  | { readonly kind: "add-sheet" }
  | {
      readonly kind: "rename-sheet";
      readonly sheet: string;
      readonly to: string;
    }
  | { readonly kind: "remove-sheet"; readonly sheet: string };

export interface WorkbookView {
  cells(sheet: string): Readonly<Record<string, string>>;
  contents(reference: CellReference): string;
  readonly sheets: readonly string[];
  value(reference: CellReference): CellValue;
}

export interface PreparedSheetProposal {
  readonly base: ProposalBase;
  readonly companions: readonly CompanionArtifactDraft[];
  readonly id: string;
  readonly operations: readonly WorkbookOperation[];
  readonly preview: WorkbookProposalPreview;
}

interface HeldProposal extends PreparedSheetProposal {
  readonly candidate: Workbook;
}

export interface ProposalContext {
  readonly current: ProposalBaseSnapshot | null;
  readonly draft: Draft | undefined;
  readonly saving: boolean;
  readonly workbook: Workbook | undefined;
  readonly writable: boolean;
}

export type ProposalTakeResult =
  | { readonly candidate: Workbook; readonly ok: true }
  | { readonly message: string; readonly ok: false; readonly stale: boolean };

export function viewOf(workbook: Workbook): WorkbookView {
  return {
    cells: (sheet) => workbook.cells(sheet),
    contents: (reference) => workbook.contents(reference),
    sheets: workbook.sheets,
    value: (reference) => workbook.value(reference),
  };
}

export function unchanged(workbook: Workbook, change: WorkbookEdit): boolean {
  if (change.kind === "enter") {
    return workbook.contents(change) === change.contents;
  }
  return change.kind === "rename-sheet" && change.sheet === change.to;
}

export function applyEdit(workbook: Workbook, change: WorkbookEdit): void {
  switch (change.kind) {
    case "enter":
      workbook.enter(change, change.contents);
      return;
    case "add-sheet":
      workbook.addSheet();
      return;
    case "rename-sheet":
      workbook.renameSheet(change.sheet, change.to);
      return;
    case "remove-sheet":
      workbook.removeSheet(change.sheet);
      return;
    default:
      unexpected(change);
  }
}

function matchesProposalBase(
  base: ProposalBase,
  current: ProposalBaseSnapshot
): boolean {
  return (
    base.binding === current.binding &&
    base.contentId === current.contentId &&
    base.savedDigest === current.savedDigest &&
    base.draftRevision === current.draftRevision
  );
}

export function baseSnapshotOf(
  binding: string | null,
  draft: Draft | undefined,
  contentRevision: number
): ProposalBaseSnapshot | null {
  if (!draft) {
    return null;
  }
  return {
    binding,
    contentId: draft.base.contentId,
    draftRevision: contentRevision,
    savedDigest: draft.base.digest,
  };
}

export class ProposalSlot {
  #held: HeldProposal | null = null;

  get hasActive(): boolean {
    return this.#held !== null;
  }

  prepare(
    context: ProposalContext,
    base: ProposalBase,
    operations: readonly WorkbookOperation[],
    companions: readonly CompanionArtifactDraft[]
  ): PreparedSheetProposal {
    const { current, draft, workbook, writable } = context;
    if (!(workbook && draft)) {
      throw new Error("No workbook is currently open");
    }
    if (!writable) {
      throw new Error("This workbook is read-only. Draft edits are disabled.");
    }
    if (draft.conflict || draft.newer) {
      throw new Error(
        "Workbook has an unresolved external update or conflict."
      );
    }
    if (!(current && matchesProposalBase(base, current))) {
      throw new Error("Workbook changed since this command started.");
    }
    const { candidate, lineage } = workbook.proposeWithLineage(operations);
    try {
      const preview = buildProposalPreview(workbook, candidate, lineage);
      this.clear();
      const held: HeldProposal = {
        base,
        candidate,
        companions,
        id: crypto.randomUUID(),
        operations,
        preview,
      };
      this.#held = held;
      return {
        base: held.base,
        companions: held.companions,
        id: held.id,
        operations: held.operations,
        preview: held.preview,
      };
    } catch (error) {
      candidate.close();
      throw error;
    }
  }

  takeForAccept(
    proposalId: string,
    context: ProposalContext,
    hasPendingInput: boolean
  ): ProposalTakeResult {
    const held = this.#held;
    const { current, draft, saving, workbook, writable } = context;
    if (!(held && held.id === proposalId && workbook && draft)) {
      return { message: "", ok: false, stale: false };
    }
    if (hasPendingInput) {
      return {
        message: "Finish or discard your pending cell or sheet edit first.",
        ok: false,
        stale: false,
      };
    }
    const valid =
      writable &&
      !saving &&
      !draft.conflict &&
      !draft.newer &&
      current !== null &&
      matchesProposalBase(held.base, current);
    if (!valid) {
      this.clear();
      return {
        message:
          "This edit proposal is no longer current. Re-run it on the latest workbook.",
        ok: false,
        stale: true,
      };
    }
    const { candidate } = held;
    this.#held = null;
    return { candidate, ok: true };
  }

  discard(proposalId?: string): void {
    if (
      !this.#held ||
      (proposalId !== undefined && this.#held.id !== proposalId)
    ) {
      return;
    }
    this.clear();
  }

  clear(): void {
    this.#held?.candidate.close();
    this.#held = null;
  }
}

export interface WatchFollowerCallbacks {
  readonly after: SavedBase;
  readonly binding: string;
  readonly getDraft: () => Draft | undefined;
  readonly host: WorkbookHost;
  readonly isGuarded: () => boolean;
  readonly onMessage: (message: string) => void;
  readonly onRemoved: () => void;
  readonly onUpdate: (draft: Draft) => void;
  readonly reload: () => Promise<void>;
  readonly signal: AbortSignal;
}

export async function followWorkbookWatch(
  callbacks: WatchFollowerCallbacks
): Promise<void> {
  let disconnected = false;
  for await (const event of callbacks.host.watch(
    callbacks.binding,
    callbacks.after,
    callbacks.signal
  )) {
    const draft = callbacks.getDraft();
    if (callbacks.signal.aborted || !draft) {
      return;
    }
    if (event.kind === "unavailable") {
      disconnected = true;
      callbacks.onMessage(event.message);
      continue;
    }
    if (disconnected) {
      callbacks.onMessage("Live updates restored");
      disconnected = false;
    }
    const next = observed(draft, event);
    callbacks.onUpdate(next.draft);
    if (next.removed) {
      callbacks.onRemoved();
      return;
    }
    if (next.reload && !callbacks.isGuarded()) {
      await callbacks.reload();
    }
  }
}

export type ReloadOutcome =
  | { readonly draft: Draft; readonly kind: "same-base" }
  | {
      readonly draft: Draft;
      readonly kind: "keep-local";
      readonly message: string;
    }
  | { readonly document: OpenWorkbook; readonly kind: "apply" };

export function evaluateReload(options: {
  readonly discard: boolean;
  readonly document: OpenWorkbook;
  readonly draft: Draft;
  readonly guarded: boolean;
  readonly raced: boolean;
  readonly reported: SavedBase | null;
}): ReloadOutcome {
  const { discard, document, draft, guarded, raced, reported } = options;
  if (sameBase(document.base, draft.base)) {
    return {
      draft: draft.newer === reported ? { ...draft, newer: null } : draft,
      kind: "same-base",
    };
  }
  if (raced || (!discard && (dirty(draft) || guarded))) {
    return {
      draft: { ...draft, newer: document.base },
      kind: "keep-local",
      message: "A newer version is available. Your edits are kept.",
    };
  }
  return { document, kind: "apply" };
}

export async function createWorkbookCopy(
  host: WorkbookHost,
  workbooks: Workbooks,
  workbook: Workbook | undefined,
  name: string,
  signal: AbortSignal
): Promise<SavedCopyResult> {
  if (!workbook) {
    throw new Error("No workbook is open to copy");
  }
  if (!host.createCopy) {
    throw new Error("Saving copies is unavailable in this host");
  }
  const text = workbook.toFile();
  const checked = workbooks.open(text);
  checked.close();
  return await host.createCopy(name, text, signal);
}

function unexpected(change: never): never {
  throw new Error(`Unknown workbook edit: ${JSON.stringify(change)}`);
}
