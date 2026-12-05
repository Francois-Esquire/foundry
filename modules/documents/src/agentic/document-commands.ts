import {
  type CommandState,
  type CommandSubmitRequest,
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
  dispose(): void;
  getSnapshot(): DocumentCommandSnapshot;
  isBusyOrUndecided(): boolean;
  markStale(reason?: string): void;
  markStaleIfChanged(current: ProposalBaseSnapshot): void;
  rerun(): Promise<void>;
  retry(): Promise<void>;
  setPlaneOpen(open: boolean): void;
  submit(
    prompt: string,
    options?: { readonly scope?: DocumentCommandScope }
  ): Promise<void>;
  subscribe(listener: () => void): () => void;
  toggleChange(id: string): void;
  updateCompanionName(index: number, name: string): void;
}

const ACTIVE_STATUSES = new Set(["starting", "running", "cancelling"]);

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
  let acceptError: string | null = null;
  let activeRunMode: "inline" | "sweeping" | null = null;
  let lastSubmission: {
    readonly prompt: string;
    readonly scope?: DocumentCommandScope;
  } | null = null;

  function computeSnapshot(): DocumentCommandSnapshot {
    const raw = store.getSnapshot();
    const selectedChangeCount = raw.proposal
      ? raw.proposal.changes.filter((change) => change.selected).length
      : 0;
    return {
      ...raw,
      acceptError,
      activeMode:
        raw.status === "idle" ? null : (raw.proposal?.mode ?? activeRunMode),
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

  store.subscribe(() => {
    acceptError = null;
    notify();
  });

  function buildSubmitRequest(
    prompt: string,
    scopeOption?: DocumentCommandScope
  ): CommandSubmitRequest<DocumentProposal> | null {
    const doc = session.getSnapshot();
    if (!doc.draft) {
      return null;
    }
    const hasSelection = doc.selection.end > doc.selection.start;
    const scope: DocumentCommandScope =
      scopeOption ?? (hasSelection ? "selection" : "document");
    const readOnly = !doc.writable;
    const baseText = doc.draft.text;

    const promptInput = {
      instruction: prompt,
      readOnly,
      references: doc.references,
      selection: doc.selection,
      text: baseText,
    };
    const builtPrompt =
      scope === "selection" && hasSelection
        ? buildInlinePrompt(promptInput)
        : buildSweepingPrompt(promptInput);

    const base = session.currentBase(builtPrompt.scopeLabel);
    if (!base) {
      return null;
    }
    activeRunMode = builtPrompt.kind;

    if (builtPrompt.kind === "inline") {
      return {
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
      };
    }

    return {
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
    };
  }

  async function submit(
    prompt: string,
    submitOptions?: { readonly scope?: DocumentCommandScope }
  ): Promise<void> {
    if (ACTIVE_STATUSES.has(store.getSnapshot().status)) {
      return;
    }
    if (!session.getSnapshot().draft) {
      return;
    }
    lastSubmission = { prompt, scope: submitOptions?.scope };
    acceptError = null;

    let request: CommandSubmitRequest<DocumentProposal> | null;
    try {
      request = buildSubmitRequest(prompt, submitOptions?.scope);
    } catch (error) {
      store.fail(
        "invalid-input",
        error instanceof Error ? error.message : "Could not prepare prompt",
        { prompt }
      );
      return;
    }
    if (!request) {
      return;
    }
    await store.submit(request);
  }

  return {
    async acceptSelected() {
      const current = store.getSnapshot();
      if (current.status !== "proposed" || !current.proposal) {
        const reason =
          current.status === "stale"
            ? (current.error?.message ??
              "Draft changed since this proposal was generated")
            : "No proposal is ready to accept";
        acceptError = reason;
        notify();
        return { ok: false, reason };
      }
      if (!current.proposal.changes.some((change) => change.selected)) {
        const reason = "Select at least one change to accept";
        acceptError = reason;
        notify();
        return { ok: false, reason };
      }

      let failureReason: string | null = null;
      const accepted = await store.accept((proposal, base) => {
        const result = session.acceptChanges(base, proposal.changes);
        if (!result.ok) {
          failureReason = result.reason;
        }
        return result;
      });
      if (!accepted) {
        const reason =
          failureReason ??
          store.getSnapshot().error?.message ??
          "Could not accept proposed edits";
        acceptError = reason;
        notify();
        return { ok: false, reason };
      }
      if (acceptError !== null) {
        acceptError = null;
        notify();
      }
      return { ok: true };
    },
    cancel: () => store.cancel(),
    createCompanion: (index) => store.createCompanion(index),
    discard() {
      acceptError = null;
      lastSubmission = null;
      store.discard();
    },
    dispose: () => store.dispose(),
    getSnapshot: () => snapshot,
    isBusyOrUndecided: () => store.isBusyOrUndecided(),
    markStale: (reason) => store.markStale(reason),
    markStaleIfChanged: (current) => store.markStaleIfChanged(current),
    async rerun() {
      if (!lastSubmission) {
        return;
      }
      const { prompt, scope } = lastSubmission;
      acceptError = null;
      await store.rerun(() => buildSubmitRequest(prompt, scope));
    },
    retry: () => store.retry(),
    setPlaneOpen: (open) => store.setPlaneOpen(open),
    submit,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    toggleChange(id) {
      store.updateProposal((proposal) => {
        if (!proposal.changes.some((change) => change.id === id)) {
          return proposal;
        }
        return {
          ...proposal,
          changes: proposal.changes.map((change) =>
            change.id === id
              ? { ...change, selected: !change.selected }
              : change
          ),
        };
      });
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
