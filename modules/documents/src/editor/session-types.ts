import type {
  ProposalBase,
  ProposalBaseSnapshot,
} from "@foundry/agentic-kit/command";
import type {
  ArtifactEntryClient,
  ArtifactListItem,
  BoundArtifact,
  CreatedArtifact,
  Draft,
  SaveAnswer,
} from "@foundry/agentic-kit/draft";
import type { ModuleGatewayClient } from "@foundry/agentic-kit/view";
import type { DocumentChange } from "../document/change";

export interface TextSelection {
  readonly end: number;
  readonly start: number;
}

export interface LoadedReference {
  readonly bytes: number;
  readonly id: string;
  readonly name: string;
  readonly text: string;
}

export interface DocumentSessionState {
  readonly availableReferences: readonly ArtifactListItem[];
  readonly binding: string | null;
  readonly bound: BoundArtifact | null;
  readonly dirty: boolean;
  readonly draft: Draft | null;
  readonly draftRevision: number;
  readonly loading: boolean;
  readonly ready: boolean;
  readonly references: readonly LoadedReference[];
  readonly referencesError: string | null;
  readonly referencesLoading: boolean;
  readonly removed: boolean;
  readonly saving: boolean;
  readonly selection: TextSelection;
  readonly statusMessage: string;
  readonly watchWarning: string | null;
  readonly writable: boolean;
}

export interface DocumentEditorSessionOptions {
  readonly artifacts?: ArtifactEntryClient;
  readonly gateway: ModuleGatewayClient;
  readonly initialBinding?: string | null;
  readonly isCommandActiveOrProposed?: () => boolean;
  readonly maxReferenceBytes?: number;
  readonly onBaseChanged?: (snapshot: ProposalBaseSnapshot) => void;
  readonly onBindingChanged?: (binding: string) => void;
  readonly onExternalChange?: (reason: string) => void;
  readonly reconnectDelay?: (signal: AbortSignal) => Promise<void>;
}

export type AcceptChangesResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export interface DocumentEditorSession {
  acceptChanges(
    proposalBase: ProposalBase,
    changes: readonly DocumentChange[]
  ): AcceptChangesResult;
  createNew(
    name?: string,
    options?: { readonly force?: boolean }
  ): Promise<CreatedArtifact | null>;
  currentBase(scopeLabel: string): ProposalBase | null;
  dispose(): void;
  edit(text: string): void;
  getSnapshot(): DocumentSessionState;
  keepMine(): void;
  listReferences(): Promise<readonly ArtifactListItem[]>;
  open(binding?: string | null): Promise<void>;
  readReference(
    artifactId: string,
    name?: string
  ): Promise<LoadedReference | null>;
  reload(): Promise<void>;
  removeReference(artifactId: string): void;
  save(): Promise<SaveAnswer | null>;
  saveAsCopy(name: string): Promise<CreatedArtifact | null>;
  setSelection(selection: TextSelection): void;
  subscribe(listener: () => void): () => void;
  takeTheirs(): void;
}

export const DEFAULT_MAX_REFERENCE_BYTES = 128 * 1024;
export const EMPTY_SELECTION: TextSelection = { end: 0, start: 0 };

export function initialSessionState(
  initialBinding: string | null
): DocumentSessionState {
  return {
    availableReferences: [],
    binding: initialBinding,
    bound: null,
    dirty: false,
    draft: null,
    draftRevision: 0,
    loading: false,
    ready: false,
    references: [],
    referencesError: null,
    referencesLoading: false,
    removed: false,
    saving: false,
    selection: EMPTY_SELECTION,
    statusMessage: "",
    watchWarning: null,
    writable: false,
  };
}

export function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim().length > 0
    ? error.message
    : fallback;
}

export function clampSelection(
  selection: TextSelection,
  length: number
): TextSelection {
  const start = Math.max(0, Math.min(selection.start, length));
  const end = Math.max(start, Math.min(selection.end, length));
  return { end, start };
}

export function saveStatusMessage(answer: SaveAnswer): string {
  if (answer.kind === "saved" && "digest" in answer) {
    return answer.evidence === "recovery-required"
      ? "Saved (recovery check pending in Works)"
      : "Saved";
  }
  if (answer.kind === "conflict") {
    return "Not saved: this file changed elsewhere";
  }
  if (answer.kind === "stale") {
    return "Not saved: file binding is stale; reload to refresh";
  }
  const detail =
    "reason" in answer && answer.reason ? answer.reason : answer.kind;
  return `Not saved: ${detail}`;
}
