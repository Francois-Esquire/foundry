import { useCommandStore } from "@foundry/agentic-kit/command";
import {
  AgenticPlane,
  CommandBar,
  type ReferenceChip,
  RunToast,
  useTheme,
} from "@foundry/agentic-kit/ui";
import {
  defaultGatewayClient,
  type ModuleGatewayClient,
} from "@foundry/agentic-kit/view";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  formatScopeLabel,
  type SheetPromptReference,
  type SheetSelectionScope,
} from "../agentic/prompts";
import { SheetProposalView } from "../agentic/proposal-view";
import {
  createSheetCommands,
  type SheetCommands,
} from "../agentic/sheet-commands";
import type { CellReference } from "../workbook/address";
import { useEditorState } from "./editor-state";
import type { ReferenceArtifactSummary } from "./host";
import { usePending } from "./pending";
import { ReferencePicker } from "./reference-picker";
import type { EditorSession, EditorSnapshot } from "./session";
import { type SelectionRange, SheetEditor } from "./sheet-editor";

const AUDIT_PROMPT =
  "Audit all formulas in this workbook for errors, broken references, and inconsistencies. Propose safe fixes or a companion Markdown audit report.";

const PENDING_ACCEPT_MESSAGE =
  "Finish or discard your pending cell or sheet edit first.";

const SILENT_THEME_GATEWAY: ModuleGatewayClient = {
  ...defaultGatewayClient,
  watchTheme: () => ({
    [Symbol.asyncIterator]: () => ({
      next: () => Promise.resolve({ done: true as const, value: undefined }),
    }),
  }),
};

export interface SheetsAppProps {
  readonly gateway?: ModuleGatewayClient;
  readonly session: EditorSession;
}

function EditorNotices({
  onCreate,
  onKeepLocal,
  onLoadNewer,
  onTakeSaved,
  state,
}: {
  readonly onCreate: () => void;
  readonly onKeepLocal: () => void;
  readonly onLoadNewer: () => void;
  readonly onTakeSaved: () => void;
  readonly state: EditorSnapshot;
}) {
  return (
    <>
      {!(state.workbook || state.binding) && (
        <section className="notice">
          <p>Open a workbook from Artifacts, or start a new one.</p>
          <button
            disabled={!state.ready || state.creating}
            onClick={onCreate}
            type="button"
          >
            {state.creating ? "Creating…" : "New workbook"}
          </button>
        </section>
      )}
      {state.newer && (
        <section className="notice">
          <p>A newer version was saved elsewhere. Your edits are kept.</p>
          <button disabled={state.saving} onClick={onLoadNewer} type="button">
            Discard my edits and load it
          </button>
        </section>
      )}
      {state.conflict && (
        <section className="notice">
          <p>This workbook was saved elsewhere while you edited.</p>
          <button disabled={state.saving} onClick={onKeepLocal} type="button">
            Keep my version
          </button>
          <button disabled={state.saving} onClick={onTakeSaved} type="button">
            Use the saved version
          </button>
        </section>
      )}
    </>
  );
}

function resolveScope(
  scopeMode: "range" | "sheet" | "workbook",
  selection: SelectionRange
): SheetSelectionScope {
  if (scopeMode === "workbook") {
    return { kind: "workbook" };
  }
  if (scopeMode === "sheet") {
    return { kind: "sheet", sheet: selection.sheet };
  }
  return {
    end: selection.end,
    kind: "range",
    sheet: selection.sheet,
    start: selection.start,
  };
}

function useSheetCommandsController(
  session: EditorSession,
  gateway: ModuleGatewayClient
): SheetCommands {
  const [entry, setEntry] = useState<{
    readonly commands: SheetCommands;
    readonly gateway: ModuleGatewayClient;
    readonly session: EditorSession;
  }>(() => ({
    commands: createSheetCommands(session, gateway),
    gateway,
    session,
  }));

  let active = entry;
  if (entry.session !== session || entry.gateway !== gateway) {
    active = {
      commands: createSheetCommands(session, gateway),
      gateway,
      session,
    };
    setEntry(active);
  }

  useEffect(() => active.commands.connect(), [active.commands]);
  return active.commands;
}

export function SheetsApp({ gateway, session }: SheetsAppProps) {
  const commandGateway = gateway ?? defaultGatewayClient;
  const themeGateway = gateway ?? SILENT_THEME_GATEWAY;
  const state = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const commands = useSheetCommandsController(session, commandGateway);

  const cmd = useCommandStore(commands.store);
  const contents = usePending<CellReference>(session);
  const naming = usePending<Pick<CellReference, "sheet">>(session);
  const hasPending = contents.pending !== null || naming.pending !== null;
  const isBusy = commands.store.isBusyOrUndecided();
  const dirty = state.dirty || hasPending || isBusy;

  const { waitingCapabilities } = useEditorState(dirty);
  useTheme(themeGateway);

  const [pendingAcceptBlocked, setPendingAcceptBlocked] = useState(false);
  const [selectionRange, setSelectionRange] = useState<SelectionRange>({
    end: "A1",
    sheet: "Sheet1",
    start: "A1",
  });
  const [scopeMode, setScopeMode] = useState<"range" | "sheet" | "workbook">(
    "range"
  );
  const [references, setReferences] = useState<readonly SheetPromptReference[]>(
    []
  );
  const [picker, setPicker] = useState<{
    readonly error: string | null;
    readonly items: readonly ReferenceArtifactSummary[];
    readonly loading: boolean;
    readonly open: boolean;
  }>({ error: null, items: [], loading: false, open: false });
  const [copying, setCopying] = useState(false);

  useEffect(() => {
    if (!hasPending) {
      setPendingAcceptBlocked(false);
    }
  }, [hasPending]);

  const activeScope = useMemo(
    () => resolveScope(scopeMode, selectionRange),
    [scopeMode, selectionRange]
  );
  const scopeLabel = formatScopeLabel(activeScope);
  const referenceChips: readonly ReferenceChip[] = useMemo(
    () => references.map((ref) => ({ id: ref.artifactId, name: ref.name })),
    [references]
  );
  const attachedIds = useMemo(
    () => new Set(references.map((ref) => ref.artifactId)),
    [references]
  );

  const create = useCallback(() => session.create(), [session]);
  const loadNewer = useCallback(() => {
    contents.discard();
    naming.discard();
    return session.loadNewer();
  }, [contents.discard, naming.discard, session]);
  const keepLocal = useCallback(() => session.keepLocal(), [session]);
  const takeSaved = useCallback(() => {
    contents.discard();
    naming.discard();
    session.takeSaved();
  }, [contents.discard, naming.discard, session]);

  const saveCopy = useCallback(async () => {
    if (copying) {
      return;
    }
    setCopying(true);
    await session
      .saveAsCopy(`${state.name} Copy`)
      .catch(() => undefined)
      .finally(() => {
        setCopying(false);
      });
  }, [copying, session, state.name]);

  const handleSubmit = useCallback(
    (instruction: string) => {
      commands
        .submit({ instruction, references, scope: activeScope })
        .catch(() => undefined);
    },
    [activeScope, commands, references]
  );

  const handleAudit = useCallback(() => {
    commands
      .submit({
        instruction: AUDIT_PROMPT,
        references,
        scope: { kind: "workbook" },
      })
      .catch(() => undefined);
  }, [commands, references]);

  const handleAccept = useCallback(() => {
    if (hasPending) {
      setPendingAcceptBlocked(true);
      return;
    }
    setPendingAcceptBlocked(false);
    commands.accept().catch(() => undefined);
  }, [commands, hasPending]);
  const handleCancel = useCallback(() => {
    commands.store.cancel().catch(() => undefined);
  }, [commands]);
  const handleRetry = useCallback(() => {
    commands.store.retry().catch(() => undefined);
  }, [commands]);
  const handleRerun = useCallback(() => {
    commands.rerun({ references, scope: activeScope }).catch(() => undefined);
  }, [activeScope, commands, references]);
  const handleDiscard = useCallback(() => commands.store.discard(), [commands]);
  const openPlane = useCallback(
    () => commands.store.setPlaneOpen(true),
    [commands]
  );
  const closePlane = useCallback(
    () => commands.store.setPlaneOpen(false),
    [commands]
  );
  const toggleOperation = useCallback(
    (index: number) => commands.toggleOperation(index),
    [commands]
  );
  const createCompanion = useCallback(
    (index: number) => {
      commands.store.createCompanion(index).catch(() => undefined);
    },
    [commands]
  );
  const updateCompanionName = useCallback(
    (index: number, name: string) =>
      commands.store.updateCompanion(index, { name }),
    [commands]
  );
  const cycleScope = useCallback(() => {
    setScopeMode((current) => (current === "range" ? "workbook" : "range"));
  }, []);
  const pickerGenerationRef = useRef(0);
  const closePicker = useCallback(() => {
    pickerGenerationRef.current += 1;
    setPicker((prev) => ({ ...prev, loading: false, open: false }));
  }, []);

  const openReferencePicker = useCallback(async () => {
    pickerGenerationRef.current += 1;
    const generation = pickerGenerationRef.current;
    setPicker((prev) => ({ ...prev, error: null, loading: true, open: true }));
    try {
      const items = await session.listReferences();
      if (pickerGenerationRef.current !== generation) {
        return;
      }
      setPicker({ error: null, items, loading: false, open: true });
    } catch (error) {
      if (pickerGenerationRef.current !== generation) {
        return;
      }
      setPicker((prev) => ({
        ...prev,
        error:
          error instanceof Error ? error.message : "Could not list artifacts",
        loading: false,
      }));
    }
  }, [session]);

  const selectReference = useCallback(
    async (item: ReferenceArtifactSummary) => {
      setPicker((prev) => ({ ...prev, error: null, loading: true }));
      try {
        const loaded = await session.readReference(item.artifactId);
        setReferences((current) => [
          ...current.filter((ref) => ref.artifactId !== item.artifactId),
          {
            artifactId: item.artifactId,
            mime: loaded.mime ?? item.mime,
            name: item.name,
            text: loaded.text,
          },
        ]);
        setPicker((prev) => ({ ...prev, loading: false, open: false }));
      } catch (error) {
        setPicker((prev) => ({
          ...prev,
          error:
            error instanceof Error ? error.message : "Could not read reference",
          loading: false,
        }));
      }
    },
    [session]
  );

  const removeReference = useCallback((id: string) => {
    setReferences((current) => current.filter((ref) => ref.artifactId !== id));
  }, []);

  useEffect(() => {
    if (state.binding) {
      history.replaceState(
        null,
        "",
        `?binding=${encodeURIComponent(state.binding)}`
      );
    }
  }, [state.binding]);

  const acceptHandler = state.writable ? handleAccept : undefined;
  const statusMessage =
    hasPending && pendingAcceptBlocked ? PENDING_ACCEPT_MESSAGE : state.message;

  return (
    <div className="ak-workspace-shell">
      <div className="ak-editor-stage">
        <main
          data-conflict={String(state.conflict)}
          data-dirty={String(dirty)}
          data-newer={String(state.newer)}
          data-ready={String(state.ready)}
          id="root-content"
        >
          <header>
            <div className="header-main">
              <h1>{state.name}</h1>
              <p id="status" role="status">
                {statusMessage}
              </p>
            </div>
            {state.workbook ? (
              <div className="header-actions">
                <button
                  className="ak-btn ak-btn-secondary ak-btn-sm"
                  disabled={copying}
                  onClick={saveCopy}
                  type="button"
                >
                  {copying ? "Saving Copy…" : "Save Copy"}
                </button>
              </div>
            ) : null}
          </header>
          <EditorNotices
            onCreate={create}
            onKeepLocal={keepLocal}
            onLoadNewer={loadNewer}
            onTakeSaved={takeSaved}
            state={state}
          />
          {state.workbook && (
            <SheetEditor
              contentsEdit={contents}
              dirty={state.dirty}
              nameEdit={naming}
              onSelectionChange={setSelectionRange}
              saving={state.saving}
              session={session}
              view={state.workbook}
              writable={state.writable}
            />
          )}
        </main>

        {state.workbook ? (
          <div className="ak-floating-dock">
            {picker.open ? (
              <ReferencePicker
                attachedIds={attachedIds}
                error={picker.error}
                items={picker.items}
                loading={picker.loading}
                onClose={closePicker}
                onSelect={selectReference}
              />
            ) : null}
            <RunToast
              changeCount={cmd.proposal?.prepared.preview.totalCellsChanged}
              onDismiss={handleDiscard}
              onOpenPlane={openPlane}
              state={cmd}
            />
            <div className="sheets-dock-extras">
              <button
                className="ak-chip ak-chip-add"
                disabled={isBusy}
                onClick={cycleScope}
                type="button"
              >
                {scopeMode === "range"
                  ? "Switch to Whole workbook"
                  : "Switch to Selected range"}
              </button>
              <button
                className="ak-chip ak-chip-add"
                disabled={isBusy}
                onClick={handleAudit}
                type="button"
              >
                Formula Audit
              </button>
            </div>
            <CommandBar
              acceptLabel="Accept into Draft"
              onAccept={acceptHandler}
              onAddReference={openReferencePicker}
              onCancel={handleCancel}
              onDiscard={handleDiscard}
              onInspect={openPlane}
              onRemoveReference={removeReference}
              onRerun={handleRerun}
              onRetry={handleRetry}
              onSubmit={handleSubmit}
              placeholder="Ask an agent for formulas, summaries, or audits…"
              readOnly={!state.writable}
              references={referenceChips}
              scopeLabel={scopeLabel}
              state={cmd}
              waitingCapabilities={waitingCapabilities}
            />
          </div>
        ) : null}
      </div>

      <AgenticPlane
        acceptDisabled={!state.writable || hasPending}
        acceptLabel="Accept into Draft"
        onAccept={acceptHandler}
        onClose={closePlane}
        onCreateCompanion={createCompanion}
        onDiscard={handleDiscard}
        onRerun={handleRerun}
        onRetry={handleRetry}
        onUpdateCompanionName={updateCompanionName}
        state={cmd}
      >
        {cmd.proposal ? (
          <SheetProposalView
            onToggleOperation={toggleOperation}
            proposal={cmd.proposal}
          />
        ) : null}
      </AgenticPlane>
    </div>
  );
}
