import {
  type CommandStore,
  type CommandSubmitRequest,
  createCommandStore,
  isActiveCommandStatus,
} from "@foundry/agentic-kit/command";
import { createArtifactEntryClient } from "@foundry/agentic-kit/draft";
import type { ModuleGatewayClient } from "@foundry/agentic-kit/view";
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

export interface DocumentCommands {
  acceptSelected(): Promise<AcceptChangesResult>;
  rerun(): Promise<void>;
  readonly store: CommandStore<DocumentProposal>;
  submit(
    prompt: string,
    options?: { readonly scope?: DocumentCommandScope }
  ): Promise<void>;
  toggleChange(id: string): void;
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

  let lastSubmission: {
    readonly prompt: string;
    readonly scope?: DocumentCommandScope;
  } | null = null;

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
          editableBlockIds: builtPrompt.editableBlockIds,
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
    if (isActiveCommandStatus(store.getSnapshot().status)) {
      return;
    }
    if (!session.getSnapshot().draft) {
      return;
    }
    lastSubmission = { prompt, scope: submitOptions?.scope };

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
        return { ok: false, reason };
      }
      if (!current.proposal.changes.some((change) => change.selected)) {
        return { ok: false, reason: "Select at least one change to accept" };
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
        return { ok: false, reason };
      }
      return { ok: true };
    },
    async rerun() {
      if (!lastSubmission || store.getSnapshot().status === "idle") {
        return;
      }
      const { prompt, scope } = lastSubmission;
      await store.rerun(() => buildSubmitRequest(prompt, scope));
    },
    store,
    submit,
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
  };
}
