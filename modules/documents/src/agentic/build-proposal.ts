import {
  type CommandBuildResult,
  type ProposalBase,
  parseEditScript,
  type RejectedScriptLine,
} from "@foundry/agentic-kit/command";
import {
  createSelectionChange,
  type DocumentChange,
  documentEditOpSchema,
  resolveDocumentChanges,
} from "../document/change";
import type { TextSelection } from "../editor/session-types";

export interface DocumentProposal {
  readonly base: ProposalBase;
  readonly changes: readonly DocumentChange[];
  readonly mode: "inline" | "sweeping";
  readonly summary: string;
  readonly truncatedToOutline: boolean;
}

const WRAPPED_FENCE = /^```(?:markdown|md)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i;

function unwrapInlineReplacement(raw: string, selectedBefore: string): string {
  if (selectedBefore.includes("```")) {
    return raw;
  }
  const match = WRAPPED_FENCE.exec(raw.trim());
  return match?.[1] ?? raw;
}

export function buildInlineProposalResult(params: {
  readonly base: ProposalBase;
  readonly baseText: string;
  readonly rawText: string;
  readonly readOnlyAnswer: boolean;
  readonly selection: TextSelection;
}): CommandBuildResult<DocumentProposal> {
  const { base, baseText, rawText, readOnlyAnswer, selection } = params;
  if (readOnlyAnswer) {
    return { answer: rawText.trim(), kind: "answer" };
  }
  const selectedBefore = baseText.slice(selection.start, selection.end);
  const replacement = unwrapInlineReplacement(rawText, selectedBefore);
  return {
    kind: "proposal",
    proposal: {
      base,
      changes: [createSelectionChange(baseText, selection, replacement)],
      mode: "inline",
      summary: "Replace selected text",
      truncatedToOutline: false,
    },
  };
}

export function buildSweepingProposalResult(params: {
  readonly base: ProposalBase;
  readonly baseText: string;
  readonly editableBlockIds?: ReadonlySet<string> | null;
  readonly rawText: string;
  readonly truncatedToOutline: boolean;
}): CommandBuildResult<DocumentProposal> {
  const { base, baseText, editableBlockIds, rawText, truncatedToOutline } =
    params;
  const parsed = parseEditScript(rawText, documentEditOpSchema);
  if (parsed.kind === "invalid-fence") {
    return {
      code: "invalid-proposal",
      kind: "failed",
      message:
        parsed.rejectedLines[0]?.reason ??
        "Model returned a malformed fenced JSON edit block",
      rejectedLines: parsed.rejectedLines,
    };
  }
  const resolved = resolveDocumentChanges(baseText, parsed.edits, {
    editableBlockIds,
  });
  const semanticRejections: RejectedScriptLine[] = resolved.errors.map(
    (reason, idx) => ({
      line: parsed.rejectedLines.length + idx + 1,
      raw: "(operation)",
      reason,
    })
  );
  const rejectedLines = [...parsed.rejectedLines, ...semanticRejections];

  if (resolved.changes.length === 0) {
    if (
      parsed.narration.length > 0 ||
      resolved.companions.length > 0 ||
      rejectedLines.length === 0
    ) {
      const answer =
        parsed.narration.join("\n") ||
        (resolved.companions.length > 0
          ? "Proposed companion Markdown artifact(s)."
          : rawText.trim() || "No changes proposed.");
      return {
        answer,
        companions: resolved.companions,
        kind: "answer",
        narration: parsed.narration,
        rejectedLines,
      };
    }
    return {
      code: "invalid-proposal",
      kind: "failed",
      message: "No valid document edits were produced",
      rejectedLines,
    };
  }

  const count = resolved.changes.length;
  return {
    companions: resolved.companions,
    kind: "proposal",
    narration: parsed.narration,
    proposal: {
      base,
      changes: resolved.changes,
      mode: "sweeping",
      summary: `${String(count)} proposed ${count === 1 ? "edit" : "edits"}`,
      truncatedToOutline,
    },
    rejectedLines,
  };
}
