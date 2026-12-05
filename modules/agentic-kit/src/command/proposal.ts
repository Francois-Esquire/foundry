import { safeRelativePath } from "../draft/types";
import type { CompanionArtifactDraft } from "./script";
import type { CompanionCreationState } from "./types";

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

export function createCompanionState(
  draft: CompanionArtifactDraft
): Extract<CompanionCreationState, { readonly status: "pending" }> {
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
