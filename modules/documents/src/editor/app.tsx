import { useCommandStore } from "@foundry/agentic-kit/command";
import type { ArtifactListItem } from "@foundry/agentic-kit/draft";
import {
  AgenticPlane,
  CommandBar,
  RunToast,
  useTheme,
} from "@foundry/agentic-kit/ui";
import {
  type ModuleGatewayClient,
  useEditorState,
} from "@foundry/agentic-kit/view";
import {
  type ChangeEvent,
  type FormEvent,
  type SyntheticEvent,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import { createDocumentCommands } from "../agentic/document-commands";
import type { DocumentCommandScope } from "../agentic/prompts";
import { DocumentProposalView } from "../agentic/proposal-view";
import { DocumentBanners, DocumentHeader } from "./banners";
import { ReferencePicker } from "./reference-picker";
import { createDocumentEditorSession, useDocumentSession } from "./session";

export interface DocumentsAppProps {
  readonly gateway: ModuleGatewayClient;
  readonly initialBinding?: string | null;
  readonly onBindingChanged?: (binding: string) => void;
  readonly reconnectDelay?: (signal: AbortSignal) => Promise<void>;
}

function useBodyDatasetSync(
  doc: ReturnType<typeof useDocumentSession>,
  isDirty: boolean
): void {
  useEffect(() => {
    document.body.dataset.ready = doc.ready ? "true" : "false";
    document.body.dataset.dirty = String(isDirty);
    document.body.dataset.digest = doc.draft?.base.digest ?? "";
    document.body.dataset.conflict = String(Boolean(doc.draft?.conflict));
    document.body.dataset.newer = String(Boolean(doc.draft?.newer));
  }, [doc.draft, doc.ready, isDirty]);
}

function useSaveShortcut(save: () => void): void {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        save();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [save]);
}

function formatAcceptLabel(prefix: string, count: number): string {
  return count > 0 ? `${prefix} (${String(count)})` : prefix;
}

export function DocumentsApp({
  gateway,
  initialBinding = null,
  onBindingChanged,
  reconnectDelay,
}: DocumentsAppProps) {
  const [{ commands, session }] = useState(() => {
    let commandApi: ReturnType<typeof createDocumentCommands> | null = null;
    const editorSession = createDocumentEditorSession({
      gateway,
      initialBinding,
      isCommandActiveOrProposed: () =>
        commandApi?.store.isBusyOrUndecided() ?? false,
      onBaseChanged: (snap) => commandApi?.store.markStaleIfChanged(snap),
      onBindingChanged,
      onExternalChange: (reason) => commandApi?.store.markStale(reason),
      reconnectDelay,
    });
    commandApi = createDocumentCommands({ gateway, session: editorSession });
    return { commands: commandApi, session: editorSession };
  });

  const doc = useDocumentSession(session);
  const cmd = useCommandStore(commands.store);
  const theme = useTheme(gateway);
  const isDirty = doc.dirty || commands.store.isBusyOrUndecided();
  const { waitingCapabilities } = useEditorState(isDirty, {
    binding: doc.binding,
  });

  const [scopeOverride, setScopeOverride] = useState<"auto" | "document">(
    "auto"
  );
  const [acceptError, setAcceptError] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [copyOpen, setCopyOpen] = useState(false);
  const [copyName, setCopyName] = useState("");

  useEffect(() => {
    session.open(initialBinding);
    return () => {
      commands.store.dispose();
      session.dispose();
    };
  }, [commands, initialBinding, session]);

  useEffect(() => {
    setAcceptError(null);
  }, [cmd.proposal, cmd.status]);

  useBodyDatasetSync(doc, isDirty);

  const selectedChangeCount = cmd.proposal
    ? cmd.proposal.changes.filter((change) => change.selected).length
    : 0;

  const hasSelection = doc.selection.end > doc.selection.start;
  const effectiveScope: DocumentCommandScope =
    scopeOverride === "document" || !hasSelection ? "document" : "selection";
  const scopeLabel =
    effectiveScope === "selection"
      ? `Selection (${String(doc.selection.end - doc.selection.start)} chars)`
      : "Whole document";

  const attachedIds = useMemo(
    () => new Set(doc.references.map((ref) => ref.id)),
    [doc.references]
  );
  const referenceChips = useMemo(
    () => doc.references.map((ref) => ({ id: ref.id, name: ref.name })),
    [doc.references]
  );

  const handlers = useMemo(
    () => ({
      accept: () => {
        commands.acceptSelected().then((result) => {
          setAcceptError(result.ok ? null : result.reason);
        });
      },
      attachRef: (item: ArtifactListItem) => {
        session.readReference(item.artifactId, item.name);
      },
      cancel: () => {
        commands.store.cancel();
      },
      closePlane: () => commands.store.setPlaneOpen(false),
      createCompanion: (index: number) => {
        commands.store.createCompanion(index);
      },
      discard: () => commands.store.discard(),
      keepMine: () => session.keepMine(),
      newFile: () => {
        session.createNew();
      },
      openPlane: () => commands.store.setPlaneOpen(true),
      refreshRefs: () => {
        session.listReferences();
      },
      reload: () => {
        session.reload();
      },
      removeRef: (id: string) => session.removeReference(id),
      rerun: () => {
        commands.rerun();
      },
      retry: () => {
        commands.store.retry();
      },
      save: () => {
        session.save();
      },
      select: (event: SyntheticEvent<HTMLTextAreaElement>) => {
        session.setSelection({
          end: event.currentTarget.selectionEnd,
          start: event.currentTarget.selectionStart,
        });
      },
      takeTheirs: () => session.takeTheirs(),
      textChange: (event: ChangeEvent<HTMLTextAreaElement>) =>
        session.edit(event.target.value),
      toggleChange: (id: string) => commands.toggleChange(id),
      updateCompanionName: (index: number, name: string) =>
        commands.store.updateCompanion(index, { name }),
    }),
    [commands, session]
  );

  useSaveShortcut(handlers.save);

  const handleTogglePicker = useCallback(() => {
    setPickerOpen((open) => {
      if (!open) {
        session.listReferences();
      }
      return !open;
    });
  }, [session]);
  const handleClosePicker = useCallback(() => setPickerOpen(false), []);
  const handleToggleCopy = useCallback(() => {
    setCopyOpen((open) => {
      if (!open && doc.bound) {
        setCopyName(`${doc.bound.name} copy`);
      }
      return !open;
    });
  }, [doc.bound]);
  const handleCopyNameChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => setCopyName(event.target.value),
    []
  );
  const handleSaveCopySubmit = useCallback(
    (event: FormEvent) => {
      event.preventDefault();
      if (copyName.trim().length === 0) {
        return;
      }
      session.saveAsCopy(copyName).then((created) => {
        if (created) {
          setCopyOpen(false);
        }
      });
    },
    [copyName, session]
  );
  const handleToggleScope = useCallback(() => {
    setScopeOverride((prev) => (prev === "document" ? "auto" : "document"));
  }, []);
  const handleSubmitCommand = useCallback(
    (prompt: string) => {
      commands.submit(prompt, { scope: effectiveScope });
    },
    [commands, effectiveScope]
  );

  return (
    <div className="ak-workspace-shell doc-shell" data-theme={theme}>
      <div className="ak-editor-stage doc-stage">
        <DocumentHeader
          doc={doc}
          onNew={handlers.newFile}
          onSave={handlers.save}
          onToggleCopy={handleToggleCopy}
          onTogglePicker={handleTogglePicker}
        />

        <DocumentBanners
          copyName={copyName}
          copyOpen={copyOpen}
          doc={doc}
          onCopyNameChange={handleCopyNameChange}
          onKeepMine={handlers.keepMine}
          onNew={handlers.newFile}
          onReload={handlers.reload}
          onSaveCopySubmit={handleSaveCopySubmit}
          onTakeTheirs={handlers.takeTheirs}
          onToggleCopy={handleToggleCopy}
        />

        {pickerOpen ? (
          <ReferencePicker
            attachedIds={attachedIds}
            currentArtifactId={doc.bound?.artifactId}
            error={doc.referencesError}
            items={doc.availableReferences}
            loading={doc.referencesLoading}
            onAttach={handlers.attachRef}
            onClose={handleClosePicker}
            onRefresh={handlers.refreshRefs}
          />
        ) : null}

        {doc.draft ? (
          <>
            <textarea
              aria-label="Markdown"
              className="doc-textarea"
              onChange={handlers.textChange}
              onKeyUp={handlers.select}
              onMouseUp={handlers.select}
              onSelect={handlers.select}
              readOnly={!doc.writable}
              spellCheck
              value={doc.draft.text}
            />
            <div className="ak-floating-dock">
              <RunToast
                changeCount={cmd.proposal?.changes.length}
                onDismiss={handlers.discard}
                onOpenPlane={handlers.openPlane}
                state={cmd}
              />
              {hasSelection ? (
                <div className="doc-scope-toggle-row">
                  <button
                    className="ak-chip ak-chip-add doc-scope-toggle"
                    onClick={handleToggleScope}
                    type="button"
                  >
                    Scope:{" "}
                    {effectiveScope === "selection"
                      ? "Selection (switch to whole document)"
                      : "Whole document (switch to selection)"}
                  </button>
                </div>
              ) : null}
              <CommandBar
                acceptLabel={formatAcceptLabel("Accept", selectedChangeCount)}
                disabled={!doc.draft}
                onAccept={
                  doc.writable && selectedChangeCount > 0
                    ? handlers.accept
                    : undefined
                }
                onAddReference={handleTogglePicker}
                onCancel={handlers.cancel}
                onDiscard={handlers.discard}
                onInspect={handlers.openPlane}
                onRemoveReference={handlers.removeRef}
                onRerun={handlers.rerun}
                onRetry={handlers.retry}
                onSubmit={handleSubmitCommand}
                placeholder={
                  doc.writable
                    ? "Ask an agent to edit selection or whole document…"
                    : "Ask a question or propose a companion Markdown file…"
                }
                readOnly={!doc.writable}
                references={referenceChips}
                scopeLabel={scopeLabel}
                state={cmd}
                waitingCapabilities={waitingCapabilities}
              />
            </div>
          </>
        ) : null}
      </div>

      <AgenticPlane
        acceptDisabled={!doc.writable || selectedChangeCount === 0}
        acceptLabel={formatAcceptLabel("Accept selected", selectedChangeCount)}
        onAccept={doc.writable ? handlers.accept : undefined}
        onClose={handlers.closePlane}
        onCreateCompanion={handlers.createCompanion}
        onDiscard={handlers.discard}
        onRerun={handlers.rerun}
        onRetry={handlers.retry}
        onUpdateCompanionName={handlers.updateCompanionName}
        state={cmd}
      >
        <DocumentProposalView
          acceptError={acceptError}
          onToggleChange={handlers.toggleChange}
          state={cmd}
        />
      </AgenticPlane>
    </div>
  );
}
