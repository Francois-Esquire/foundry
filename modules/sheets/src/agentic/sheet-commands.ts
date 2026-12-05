import {
  type CommandBuildResult,
  type CommandError,
  type CommandState,
  type CommandStore,
  type CompanionArtifactDraft,
  type CompanionCreationState,
  createCommandStore,
  type ProposalBaseSnapshot,
  parseEditScript,
  type RejectedScriptLine,
} from "@foundry/agentic-kit/command";
import { createArtifactEntryClient } from "@foundry/agentic-kit/draft";
import type { ModuleGatewayClient } from "@foundry/agentic-kit/view";
import { useSyncExternalStore } from "react";
import { z } from "zod";
import type { EditorSession, PreparedSheetProposal } from "../editor/session";
import { WORKBOOK_MIME } from "../workbook/file";
import {
  type WorkbookOperation,
  workbookOperationSchema,
} from "../workbook/operations";
import {
  buildSheetPrompt,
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
  ...workbookOperationSchema.options,
  companionLineSchema,
]);

type SheetScriptLine = z.infer<typeof sheetScriptLineSchema>;

export interface SheetCommandProposal {
  readonly allOperations: readonly WorkbookOperation[];
  readonly prepared: PreparedSheetProposal;
  readonly selectedIndexes: readonly number[];
}

interface SheetCommandSubmitInput {
  readonly instruction: string;
  readonly references?: readonly SheetPromptReference[];
  readonly scope: SheetSelectionScope;
}

export interface SheetCommandState extends CommandState<SheetCommandProposal> {
  readonly localError: CommandError | null;
}

export interface SheetCommands {
  accept(options?: { readonly hasPendingInput?: boolean }): Promise<boolean>;
  cancel(): Promise<void>;
  createCompanion(index: number): Promise<CompanionCreationState | null>;
  discard(): void;
  dispose(): void;
  getSnapshot(): SheetCommandState;
  isBusyOrUndecided(): boolean;
  retry(): Promise<void>;
  setPlaneOpen(open: boolean): void;
  submit(input: SheetCommandSubmitInput): Promise<boolean>;
  subscribe(listener: () => void): () => void;
  toggleOperation(index: number): void;
  updateCompanionName(index: number, name: string): void;
}

function effectiveBaseSnapshot(
  session: EditorSession
): ProposalBaseSnapshot | null {
  const base = session.currentBaseSnapshot();
  if (!base) {
    return null;
  }
  const snap = session.getSnapshot();
  if (snap.newer) {
    return { ...base, savedDigest: `${base.savedDigest}:newer` };
  }
  if (snap.conflict) {
    return { ...base, savedDigest: `${base.savedDigest}:conflict` };
  }
  if (!snap.writable) {
    return { ...base, savedDigest: `${base.savedDigest}:readonly` };
  }
  return base;
}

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
      operations.push(item);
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

export function createSheetCommands(
  session: EditorSession,
  gateway: ModuleGatewayClient
): SheetCommands {
  const artifacts = createArtifactEntryClient(gateway);
  const store: CommandStore<SheetCommandProposal> =
    createCommandStore<SheetCommandProposal>({ artifacts, gateway });

  const listeners = new Set<() => void>();
  let localError: CommandError | null = null;
  let proposalOverride: SheetCommandProposal | null = null;
  let cachedState: SheetCommandState = buildState();

  function buildState(): SheetCommandState {
    const base = store.getSnapshot();
    const proposal =
      base.status === "proposed" && proposalOverride
        ? proposalOverride
        : base.proposal;
    return {
      ...base,
      error: localError ?? base.error,
      localError,
      phase: localError ? "failed" : base.phase,
      proposal,
      status: localError ? "failed" : base.status,
    };
  }

  function notify(): void {
    const storeState = store.getSnapshot();
    if (storeState.status !== "proposed") {
      proposalOverride = null;
    }
    session.setWatchGuard(store.isBusyOrUndecided());
    cachedState = buildState();
    for (const listener of listeners) {
      listener();
    }
  }

  const unsubStore = store.subscribe(notify);
  const unsubSession = session.subscribe(() => {
    const current = effectiveBaseSnapshot(session);
    if (!current) {
      return;
    }
    const before = store.getSnapshot().status;
    store.markStaleIfChanged(current);
    const after = store.getSnapshot().status;
    if (before === "proposed" && after === "stale") {
      proposalOverride = null;
      session.rejectProposal();
    }
  });

  async function submit(input: SheetCommandSubmitInput): Promise<boolean> {
    const snap = session.getSnapshot();
    const view = snap.workbook;
    if (!view) {
      return false;
    }
    localError = null;
    proposalOverride = null;
    const promptResult = buildSheetPrompt({
      instruction: input.instruction,
      readOnly: !snap.writable,
      references: input.references ?? [],
      scope: input.scope,
      view,
    });
    if (!promptResult.ok) {
      localError = { code: promptResult.code, message: promptResult.message };
      notify();
      return false;
    }

    const base = session.proposalBase(promptResult.scopeLabel);
    if (!base) {
      return false;
    }
    session.rejectProposal();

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

    await store.submit({
      base,
      buildProposal(text, context): CommandBuildResult<SheetCommandProposal> {
        const parsed = parseEditScript(text, sheetScriptLineSchema);
        const rejected = [...parsed.rejectedLines];
        const { companions, operations } = splitScriptLines(
          parsed.edits,
          session,
          rejected
        );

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
          },
          rejectedLines: rejected,
        };
      },
      prompt: input.instruction,
      readOnly: !snap.writable,
      transport,
    });
    return true;
  }

  async function accept(options?: {
    readonly hasPendingInput?: boolean;
  }): Promise<boolean> {
    const active = cachedState.proposal;
    if (cachedState.status !== "proposed" || !active) {
      return false;
    }
    const applied = session.acceptProposal(active.prepared.id, options);
    if (!applied) {
      return false;
    }
    proposalOverride = null;
    store.discard();
    return true;
  }

  function toggleOperation(index: number): void {
    const active = cachedState.proposal;
    if (cachedState.status !== "proposed" || !active) {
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
      proposalOverride = {
        allOperations: active.allOperations,
        prepared,
        selectedIndexes,
      };
      notify();
    } catch {
      // Keep previous valid selection if subset breaks operation order dependencies.
    }
  }

  function discard(): void {
    localError = null;
    proposalOverride = null;
    session.rejectProposal();
    store.discard();
    notify();
  }

  function dispose(): void {
    unsubStore();
    unsubSession();
    session.setWatchGuard(false);
    session.rejectProposal();
    store.discard();
    listeners.clear();
  }

  return {
    accept,
    cancel: () => store.cancel(),
    createCompanion: (index) => store.createCompanion(index),
    discard,
    dispose,
    getSnapshot: () => cachedState,
    isBusyOrUndecided: () => store.isBusyOrUndecided(),
    retry: () => {
      localError = null;
      return store.retry();
    },
    setPlaneOpen: (open) => store.setPlaneOpen(open),
    submit,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    toggleOperation,
    updateCompanionName(index, name) {
      store.updateCompanion(index, { name });
    },
  };
}

export function useSheetCommands(commands: SheetCommands): SheetCommandState {
  return useSyncExternalStore(commands.subscribe, commands.getSnapshot);
}
