import {
  type CommandBuildResult,
  type CommandStore,
  type CommandSubmitRequest,
  type CompanionArtifactDraft,
  createCommandStore,
  isActiveCommandStatus,
  parseEditScript,
  type RejectedScriptLine,
} from "@foundry/agentic-kit/command";
import { createArtifactEntryClient } from "@foundry/agentic-kit/draft";
import type { ModuleGatewayClient } from "@foundry/agentic-kit/view";
import { z } from "zod";
import type { EditorSession, PreparedSheetProposal } from "../editor/session";
import { WORKBOOK_MIME } from "../workbook/file";
import {
  normalizeWorkbookOperation,
  type ScopeViolation,
  validateOperationsScope,
  type WorkbookOperation,
  workbookOperationSchemas,
} from "../workbook/operations";
import {
  buildSheetPrompt,
  formatScopeLabel,
  type SheetPromptReference,
  type SheetSelectionScope,
} from "./prompts";

const companionLineSchema = z.strictObject({
  content: z.string(),
  kind: z.literal("create"),
  mime: z.enum(["text/markdown", WORKBOOK_MIME]),
  name: z.string().trim().min(1).max(200),
});

const sheetScriptLineSchema = z.discriminatedUnion("kind", [
  ...workbookOperationSchemas,
  companionLineSchema,
]);

type SheetScriptLine = z.infer<typeof sheetScriptLineSchema>;

export interface SheetCommandProposal {
  readonly allOperations: readonly WorkbookOperation[];
  readonly prepared: PreparedSheetProposal;
  readonly selectedIndexes: readonly number[];
  readonly toggleError: string | null;
}

interface SheetCommandSubmitInput {
  readonly instruction: string;
  readonly references?: readonly SheetPromptReference[];
  readonly scope: SheetSelectionScope;
}

interface RetainedSheetInput {
  readonly instruction: string;
  readonly references: readonly SheetPromptReference[];
  readonly scope: SheetSelectionScope;
}

interface SheetCommandRerunOverrides {
  readonly references?: readonly SheetPromptReference[];
  readonly scope?: SheetSelectionScope;
}

export interface SheetCommands {
  readonly accept: () => Promise<boolean>;
  readonly connect: () => () => void;
  readonly rerun: (overrides?: SheetCommandRerunOverrides) => Promise<void>;
  readonly store: CommandStore<SheetCommandProposal>;
  readonly submit: (input: SheetCommandSubmitInput) => Promise<boolean>;
  readonly toggleOperation: (index: number) => void;
}

type PreparedCommandRequest =
  | {
      readonly ok: true;
      readonly request: CommandSubmitRequest<SheetCommandProposal>;
    }
  | {
      readonly code: string;
      readonly message: string;
      readonly ok: false;
      readonly scopeLabel: string;
    };

function splitScriptLines(
  lines: readonly SheetScriptLine[],
  session: EditorSession,
  rejected: RejectedScriptLine[]
): {
  readonly companions: CompanionArtifactDraft[];
  readonly operations: WorkbookOperation[];
} {
  const operations: WorkbookOperation[] = [];
  const companions: CompanionArtifactDraft[] = [];

  for (const item of lines) {
    if (item.kind !== "create") {
      operations.push(normalizeWorkbookOperation(item));
      continue;
    }
    if (item.mime === WORKBOOK_MIME) {
      try {
        session.validateWorkbookText(item.content);
      } catch (error) {
        rejected.push({
          line: 0,
          raw: item.name,
          reason:
            error instanceof Error
              ? `Invalid companion workbook: ${error.message}`
              : "Invalid companion workbook",
        });
        continue;
      }
    }
    companions.push({
      content: item.content,
      mime: item.mime,
      name: item.name,
    });
  }
  return { companions, operations };
}

function formatScopeRejectionMessage(
  violations: readonly ScopeViolation[],
  scopeLabel: string
): string {
  const first = violations[0]?.reason ?? `Outside ${scopeLabel}.`;
  if (violations.length === 1) {
    return first;
  }
  return `Rejected ${String(violations.length)} out-of-scope operations for ${scopeLabel}: ${first}`;
}

function buildSheetProposal(
  text: string,
  context: {
    readonly base: CommandSubmitRequest<SheetCommandProposal>["base"];
    readonly readOnly: boolean;
  },
  session: EditorSession,
  scope: SheetSelectionScope,
  scopeLabel: string
): CommandBuildResult<SheetCommandProposal> {
  const parsed = parseEditScript(text, sheetScriptLineSchema);
  if (parsed.kind === "invalid-fence") {
    return {
      code: "invalid-proposal",
      kind: "failed",
      message:
        parsed.rejectedLines[0]?.reason ??
        "Model returned a malformed fenced JSON block.",
      rejectedLines: parsed.rejectedLines,
    };
  }
  const rejected = [...parsed.rejectedLines];
  const { companions, operations } = splitScriptLines(
    parsed.edits,
    session,
    rejected
  );

  const violations = validateOperationsScope(operations, scope);
  if (violations.length > 0) {
    for (const violation of violations) {
      rejected.push({
        line: 0,
        raw: JSON.stringify(violation.operation),
        reason: violation.reason,
      });
    }
    return {
      code: "out-of-scope",
      kind: "failed",
      message: formatScopeRejectionMessage(violations, scopeLabel),
      rejectedLines: rejected,
    };
  }

  if (operations.length === 0) {
    const answer =
      parsed.narration.join("\n").trim() ||
      (companions.length > 0
        ? "Prepared companion artifact for review."
        : "No workbook changes proposed.");
    return {
      answer,
      companions,
      kind: "answer",
      narration: parsed.narration,
      rejectedLines: rejected,
    };
  }

  if (context.readOnly) {
    return {
      code: "read-only",
      kind: "failed",
      message: "This workbook is read-only. Draft edits are disabled.",
      rejectedLines: rejected,
    };
  }

  const prepared = session.prepareProposal(
    context.base,
    operations,
    companions
  );
  return {
    companions,
    kind: "proposal",
    narration: parsed.narration,
    proposal: {
      allOperations: operations,
      prepared,
      selectedIndexes: operations.map((_, idx) => idx),
      toggleError: null,
    },
    rejectedLines: rejected,
  };
}

export function createSheetCommands(
  session: EditorSession,
  gateway: ModuleGatewayClient
): SheetCommands {
  const artifacts = createArtifactEntryClient(gateway);
  const store: CommandStore<SheetCommandProposal> =
    createCommandStore<SheetCommandProposal>({ artifacts, gateway });

  let lastInput: RetainedSheetInput | null = null;
  let unsubStore: (() => void) | null = null;
  let unsubSession: (() => void) | null = null;

  function handleSessionChange(): void {
    const snap = session.getSnapshot();
    const beforeState = store.getSnapshot();
    const current = session.currentBaseSnapshot();

    if (!current) {
      store.markStale("Workbook is no longer open.");
    } else if (snap.conflict) {
      store.markStale(
        "Workbook has a save conflict. Resolve it before re-running."
      );
    } else if (snap.newer) {
      store.markStale("A newer version of this workbook was saved elsewhere.");
    } else if (snap.writable || beforeState.readOnly) {
      store.markStaleIfChanged(current);
    } else {
      store.markStale("This workbook became read-only.");
    }
  }

  function disconnect(): void {
    unsubStore?.();
    unsubStore = null;
    unsubSession?.();
    unsubSession = null;
  }

  function cleanup(): void {
    disconnect();
    session.setWatchGuard(false);
    session.discardProposal();
    store.dispose();
  }

  function connect(): () => void {
    if (!unsubStore) {
      unsubStore = store.subscribe(() => {
        const next = store.getSnapshot();
        session.setWatchGuard(store.isBusyOrUndecided());
        if (next.status !== "proposed") {
          session.discardProposal();
        }
      });
    }
    if (!unsubSession) {
      unsubSession = session.subscribe(handleSessionChange);
    }
    return cleanup;
  }

  function buildCommandRequest(
    input: RetainedSheetInput
  ): PreparedCommandRequest {
    const scopeLabel = formatScopeLabel(input.scope);
    const instruction = input.instruction.trim();
    if (instruction.length === 0) {
      return {
        code: "invalid-input",
        message: "Enter a command instruction first.",
        ok: false,
        scopeLabel,
      };
    }

    const snap = session.getSnapshot();
    const view = snap.workbook;
    if (!view) {
      return {
        code: "no-workbook",
        message: "No workbook is currently open.",
        ok: false,
        scopeLabel,
      };
    }
    if (snap.conflict) {
      return {
        code: "conflict",
        message: "Resolve the save conflict before running a command.",
        ok: false,
        scopeLabel,
      };
    }
    if (snap.newer) {
      return {
        code: "stale-workbook",
        message: "Load the newer saved version before running a command.",
        ok: false,
        scopeLabel,
      };
    }
    if (
      input.scope.kind !== "workbook" &&
      !view.sheets.includes(input.scope.sheet)
    ) {
      return {
        code: "invalid-scope",
        message: `Sheet "${input.scope.sheet}" does not exist in this workbook.`,
        ok: false,
        scopeLabel,
      };
    }

    const promptResult = buildSheetPrompt({
      instruction,
      readOnly: !snap.writable,
      references: input.references,
      scope: input.scope,
      view,
    });
    if (!promptResult.ok) {
      return {
        code: promptResult.code,
        message: promptResult.message,
        ok: false,
        scopeLabel,
      };
    }

    const base = session.proposalBase(promptResult.scopeLabel);
    if (!base) {
      return {
        code: "no-workbook",
        message: "No workbook is currently open.",
        ok: false,
        scopeLabel,
      };
    }

    const transport =
      promptResult.transportKind === "inline"
        ? {
            input: {
              prompt: promptResult.prompt,
              system: promptResult.system,
            },
            kind: "inline" as const,
          }
        : {
            input: {
              maxSteps: 8,
              prompt: promptResult.prompt,
              system: promptResult.system,
            },
            kind: "sweeping" as const,
          };

    const { scope } = input;
    return {
      ok: true,
      request: {
        base,
        buildProposal: (text, context) =>
          buildSheetProposal(
            text,
            context,
            session,
            scope,
            promptResult.scopeLabel
          ),
        prompt: instruction,
        readOnly: !snap.writable,
        transport,
      },
    };
  }

  async function submit(input: SheetCommandSubmitInput): Promise<boolean> {
    if (isActiveCommandStatus(store.getSnapshot().status)) {
      return false;
    }
    const retained: RetainedSheetInput = {
      instruction: input.instruction,
      references: [...(input.references ?? [])],
      scope: input.scope,
    };
    lastInput = retained;

    const built = buildCommandRequest(retained);
    session.discardProposal();
    if (!built.ok) {
      store.fail(built.code, built.message, {
        prompt: retained.instruction.trim(),
        scopeLabel: built.scopeLabel,
      });
      return false;
    }

    await store.submit(built.request);
    return true;
  }

  async function rerun(overrides?: SheetCommandRerunOverrides): Promise<void> {
    if (!lastInput || isActiveCommandStatus(store.getSnapshot().status)) {
      return;
    }
    const nextInput: RetainedSheetInput = {
      instruction: lastInput.instruction,
      references: overrides?.references
        ? [...overrides.references]
        : lastInput.references,
      scope: overrides?.scope ?? lastInput.scope,
    };
    lastInput = nextInput;
    session.discardProposal();
    await store.rerun(() => {
      const built = buildCommandRequest(nextInput);
      if (!built.ok) {
        store.fail(built.code, built.message, {
          prompt: nextInput.instruction.trim(),
          scopeLabel: built.scopeLabel,
        });
        return null;
      }
      return built.request;
    });
  }

  async function accept(): Promise<boolean> {
    const current = store.getSnapshot();
    if (current.status !== "proposed" || !current.proposal) {
      return false;
    }
    return await store.accept((proposal) => {
      const applied = session.acceptProposal(proposal.prepared.id);
      if (!applied) {
        return {
          ok: false,
          reason:
            "This edit proposal is no longer current. Re-run it on the latest workbook.",
        };
      }
      return { ok: true };
    });
  }

  function toggleOperation(index: number): void {
    const current = store.getSnapshot();
    const active = current.proposal;
    if (current.status !== "proposed" || !active) {
      return;
    }
    const nextSet = new Set(active.selectedIndexes);
    if (nextSet.has(index)) {
      nextSet.delete(index);
    } else {
      nextSet.add(index);
    }
    const selectedIndexes = [...nextSet].sort((a, b) => a - b);
    const chosenOps = selectedIndexes
      .map((idx) => active.allOperations[idx])
      .filter((op): op is WorkbookOperation => op !== undefined);
    try {
      const prepared = session.prepareProposal(
        active.prepared.base,
        chosenOps,
        active.prepared.companions
      );
      store.updateProposal((proposal) => ({
        ...proposal,
        prepared,
        selectedIndexes,
        toggleError: null,
      }));
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Could not apply that subset of operations.";
      store.updateProposal((proposal) => ({
        ...proposal,
        toggleError: message,
      }));
    }
  }

  return {
    accept,
    connect,
    rerun,
    store,
    submit,
    toggleOperation,
  };
}
