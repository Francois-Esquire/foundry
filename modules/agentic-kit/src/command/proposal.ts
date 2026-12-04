import { safeRelativePath } from "../draft/types";
import type { CompanionArtifactDraft } from "./script";

export interface ProposalBase {
  readonly binding: string | null;
  readonly contentId: string;
  readonly draftRevision: number;
  readonly savedDigest: string;
  readonly scopeLabel: string;
  readonly token: string;
}

export type ProposalBaseSnapshot = Pick<
  ProposalBase,
  "binding" | "contentId" | "draftRevision" | "savedDigest"
>;

export type CompanionCreationStatus =
  | "created"
  | "creating"
  | "failed"
  | "pending"
  | "uncertain";

export interface CompanionCreationState {
  readonly artifactId?: string;
  readonly content: string;
  readonly error?: string;
  readonly evidence?: "recorded" | "recovery-required";
  readonly mime: string;
  readonly name: string;
  readonly path: string;
  readonly request: string;
  readonly status: CompanionCreationStatus;
}

export function createCompanionState(
  draft: CompanionArtifactDraft
): CompanionCreationState {
  return {
    content: draft.content,
    mime: draft.mime,
    name: draft.name,
    path: safeRelativePath(draft.name, draft.mime),
    request: crypto.randomUUID(),
    status: "pending",
  };
}

export function isBaseStale(
  base: ProposalBase,
  current: ProposalBaseSnapshot
): boolean {
  return (
    base.binding !== current.binding ||
    base.contentId !== current.contentId ||
    base.savedDigest !== current.savedDigest ||
    base.draftRevision !== current.draftRevision
  );
}
