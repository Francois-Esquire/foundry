import {
  type CommandState,
  type CompanionCreationState,
  createCommandStore,
  type ProposalBaseSnapshot,
} from "@foundry/agentic-kit/command";
import { createArtifactEntryClient } from "@foundry/agentic-kit/draft";
import type { ModuleGatewayClient } from "@foundry/agentic-kit/view";
import { useSyncExternalStore } from "react";
import type {
  AcceptChangesResult,
  DocumentEditorSession,
} from "../editor/session";
import {
  buildInlineProposalResult,
  buildSweepingProposalResult,
  type DocumentProposal,
} from "./build-proposal";
import {
  buildInlinePrompt,
  buildSweepingPrompt,
  type DocumentCommandScope,
} from "./prompts";

export interface DocumentCommandSnapshot
  extends CommandState<DocumentProposal> {
  readonly acceptError: string | null;
  readonly activeMode: "inline" | "sweeping" | null;
  readonly selectedChangeCount: number;
}

export interface DocumentCommands {
  acceptSelected(): Promise<AcceptChangesResult>;
  cancel(): Promise<void>;
  createCompanion(index: number): Promise<CompanionCreationState | null>;
  discard(): void;
  getSnapshot(): DocumentCommandSnapshot;
  isBusyOrUndecided(): boolean;
  markStaleIfChanged(current: ProposalBaseSnapshot): void;
  rerun(): Promise<void>;
  setPlaneOpen(open: boolean): void;
  submit(
    prompt: string,
    options?: { readonly scope?: DocumentCommandScope }
  ): Promise<void>;
  subscribe(listener: () => void): () => void;
  toggleChange(id: string): void;
  updateCompanionName(index: number, name: string): void;
}

export function createDocumentCommands(options: {
  readonly gateway: ModuleGatewayClient;
  readonly session: DocumentEditorSession;
}): DocumentCommands {
  const { gateway, session } = options;
  const store = createCommandStore<DocumentProposal>({
    artifacts: createArtifactEntryClient(gateway),
    gateway,
  });

  const listeners = new Set<() => void>();
  let disabledIds = new Set<string>();
  let acceptError: string | null = null;
  let accepting = false;
  let activeMode: "inline" | "sweeping" | null = null;
  let lastSubmission: {
    readonly prompt: string;
    readonly scope?: DocumentCommandScope;
  } | null = null;
  let lastProposalRef: DocumentProposal | null = null;

  function computeSnapshot(): DocumentCommandSnapshot {
    const raw = store.getSnapshot();
    if (raw.proposal !== lastProposalRef) {
      lastProposalRef = raw.proposal;
      disabledIds = new Set<string>();
      acceptError = null;
    }
    const proposal = raw.proposal
      ? {
          ...raw.proposal,
          changes: raw.proposal.changes.map((change) => ({
            ...change,
            selected: !disabledIds.has(change.id),
          })),
        }
      : null;
    const selectedChangeCount = proposal
      ? proposal.changes.filter((change) => change.selected).length
      : 0;
    return {
      ...raw,
      acceptError,
      activeMode: raw.status === "idle" ? null : activeMode,
      proposal,
      selectedChangeCount,
    };
  }

  let snapshot = computeSnapshot();

  function notify(): void {
    snapshot = computeSnapshot();
    for (const listener of listeners) {
      listener();
    }
  }

  store.subscribe(notify);

  async function submit(
    prompt: string,
    submitOptions?: { readonly scope?: DocumentCommandScope }
  ): Promise<void> {
    const doc = session.getSnapshot();
    if (!doc.draft) {
      return;
    }
    const hasSelection = doc.selection.end > doc.selection.start;
    const scope: DocumentCommandScope =
      submitOptions?.scope ?? (hasSelection ? "selection" : "document");
    const readOnly = !doc.writable;
    const baseText = doc.draft.text;

    lastSubmission = { prompt, scope: submitOptions?.scope };
    acceptError = null;

    let builtPrompt:
      | ReturnType<typeof buildInlinePrompt>
      | ReturnType<typeof buildSweepingPrompt>;
    try {
      const promptInput = {
        instruction: prompt,
        readOnly,
        references: doc.references,
        selection: doc.selection,
        text: baseText,
      };
      builtPrompt =
        scope === "selection" && hasSelection
          ? buildInlinePrompt(promptInput)
          : buildSweepingPrompt(promptInput);
    } catch (error) {
      acceptError =
        error instanceof Error ? error.message : "Could not prepare prompt";
      notify();
      return;
    }

    const base = session.currentBase(builtPrompt.scopeLabel);
    if (!base) {
      return;
    }
    activeMode = builtPrompt.kind;

    if (builtPrompt.kind === "inline") {
      await store.submit({
        base,
        buildProposal: (rawText) =>
          buildInlineProposalResult({
            base,
            baseText,
            rawText,
            readOnlyAnswer: builtPrompt.readOnlyAnswer,
            selection: builtPrompt.selection,
          }),
        parseLiveNarration: (text) =>
          text.trim().length > 0 ? [text.trim()] : [],
        prompt,
        readOnly,
        transport: {
          input: { prompt: builtPrompt.prompt, system: builtPrompt.system },
          kind: "inline",
        },
      });
      return;
    }

    await store.submit({
      base,
      buildProposal: (rawText, context) =>
        buildSweepingProposalResult({
          base: context.base,
          baseText,
          rawText,
          truncatedToOutline: builtPrompt.truncatedToOutline,
        }),
      prompt,
      readOnly,
      transport: {
        input: {
          maxSteps: 8,
          prompt: builtPrompt.prompt,
          system: builtPrompt.system,
        },
        kind: "sweeping",
      },
    });
  }

  return {
    async acceptSelected() {
      const current = computeSnapshot();
      if (current.status !== "proposed" || !current.proposal) {
        return { ok: false, reason: "No proposal is ready to accept" };
      }
      accepting = true;
      let result: AcceptChangesResult;
      try {
        result = session.acceptChanges(
          current.proposal.base,
          current.proposal.changes
        );
      } finally {
        accepting = false;
      }
      if (!result.ok) {
        acceptError = result.reason;
        notify();
        return result;
      }
      acceptError = null;
      await store.accept();
      return { ok: true };
    },
    cancel: () => store.cancel(),
    createCompanion: (index) => store.createCompanion(index),
    discard() {
      acceptError = null;
      disabledIds = new Set<string>();
      store.discard();
    },
    getSnapshot: () => snapshot,
    isBusyOrUndecided: () => store.isBusyOrUndecided(),
    markStaleIfChanged(current) {
      if (!accepting) {
        store.markStaleIfChanged(current);
      }
    },
    async rerun() {
      if (!lastSubmission) {
        return;
      }
      const { prompt, scope } = lastSubmission;
      store.discard();
      await submit(prompt, scope ? { scope } : undefined);
    },
    setPlaneOpen: (open) => store.setPlaneOpen(open),
    submit,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    toggleChange(id) {
      const next = new Set(disabledIds);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      disabledIds = next;
      acceptError = null;
      notify();
    },
    updateCompanionName(index, name) {
      store.updateCompanion(index, { name });
    },
  };
}

export function useDocumentCommands(
  commands: DocumentCommands
): DocumentCommandSnapshot {
  return useSyncExternalStore(commands.subscribe, commands.getSnapshot);
}
