import {
  type ChangeEvent,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { Link, useNavigate } from "react-router";
import { worksApi } from "~/app/api/client";
import { Button } from "~/app/components/button";
import { Dialog } from "~/app/components/dialog";
import type {
  ArtifactEntryOption,
  EditorCandidate,
  OpenArtifactResult,
} from "~/shared/artifacts";
import { artifactKind } from "./artifact-type";

type PromptResult = Exclude<OpenArtifactResult, { readonly kind: "opened" }>;
type ChooseResult = Extract<OpenArtifactResult, { readonly kind: "choose" }>;

type OpenerState =
  | { readonly step: "idle" }
  | { readonly step: "working" }
  | { readonly message: string; readonly step: "failed" }
  | {
      readonly choose: boolean;
      readonly result: PromptResult;
      readonly step: "asking";
    };

export interface ArtifactOpener {
  clearDefault: () => void;
  close: () => void;
  open: (id: string, entry?: string) => void;
  openWith: (id: string, entry?: string) => void;
  pickEditor: (editor: EditorCandidate, rememberDefault: boolean) => void;
  pickEntry: (entry: ArtifactEntryOption) => void;
  readonly state: OpenerState;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function editorLabel(editor: EditorCandidate): string {
  const title = editor.viewTitle ?? editor.view;
  return title === editor.moduleName
    ? editor.moduleName
    : `${title} — ${editor.moduleName}`;
}

function chooseDescription(result: ChooseResult): string {
  if (result.match === "family") {
    return `No editor declares ${result.mime} directly; these open compatible files. Choose an editor for ${result.entry}.`;
  }
  return result.editors.length > 1
    ? `Choose an editor to open ${result.entry} (${result.mime}).`
    : `Open ${result.entry} (${result.mime}) with this editor.`;
}

export function useArtifactOpener(): ArtifactOpener {
  const navigate = useNavigate();
  const [state, setState] = useState<OpenerState>({ step: "idle" });
  const attempt = useRef(0);
  const controller = useRef<AbortController | null>(null);

  const cancel = useCallback(() => {
    attempt.current += 1;
    controller.current?.abort();
    controller.current = null;
  }, []);

  useEffect(() => cancel, [cancel]);

  const run = useCallback(
    (work: (current: number, signal: AbortSignal) => Promise<void>): void => {
      cancel();
      const { current } = attempt;
      const nextController = new AbortController();
      controller.current = nextController;
      setState({ step: "working" });
      work(current, nextController.signal).catch((error) => {
        if (attempt.current === current && !nextController.signal.aborted) {
          setState({ message: messageOf(error), step: "failed" });
        }
      });
    },
    [cancel]
  );

  const handleResult = useCallback(
    async (
      current: number,
      signal: AbortSignal,
      result: OpenArtifactResult,
      choose: boolean
    ) => {
      if (attempt.current !== current || signal.aborted) {
        return;
      }
      if (result.kind === "opened") {
        setState({ step: "idle" });
        await navigate(result.route);
        return;
      }
      setState({ choose, result, step: "asking" });
    },
    [navigate]
  );

  const requestOpen = useCallback(
    (
      input: { readonly entry?: string; readonly id: string },
      choose: boolean
    ) => {
      run(async (current, signal) => {
        const result = await worksApi().artifacts.open.call(
          {
            ...(choose ? { choose: true } : {}),
            ...(input.entry === undefined ? {} : { entry: input.entry }),
            id: input.id,
          },
          { signal }
        );
        await handleResult(current, signal, result, choose);
      });
    },
    [handleResult, run]
  );

  const pickEditor = useCallback(
    (editor: EditorCandidate, rememberDefault: boolean) => {
      if (state.step !== "asking" || state.result.kind !== "choose") {
        return;
      }
      const { artifactId, entry } = state.result;
      run(async (current, signal) => {
        const result = await worksApi().artifacts.open.call(
          {
            entry,
            id: artifactId,
            moduleId: editor.moduleId,
            ...(rememberDefault ? { rememberDefault: true } : {}),
            view: editor.view,
          },
          { signal }
        );
        await handleResult(current, signal, result, false);
      });
    },
    [handleResult, run, state]
  );

  const pickEntry = useCallback(
    (entry: ArtifactEntryOption) => {
      if (state.step !== "asking" || state.result.kind !== "choose-entry") {
        return;
      }
      requestOpen(
        { entry: entry.path, id: state.result.artifactId },
        state.choose
      );
    },
    [requestOpen, state]
  );

  const clearDefault = useCallback(() => {
    if (state.step !== "asking" || state.result.kind !== "choose") {
      return;
    }
    const { artifactId, entry, mime } = state.result;
    run(async (current, signal) => {
      await worksApi().artifacts.clearDefaultEditor.call({ mime }, { signal });
      const result = await worksApi().artifacts.open.call(
        {
          choose: true,
          entry,
          id: artifactId,
        },
        { signal }
      );
      await handleResult(current, signal, result, true);
    });
  }, [handleResult, run, state]);

  return {
    clearDefault,
    close: useCallback(() => {
      cancel();
      setState({ step: "idle" });
    }, [cancel]),
    open: useCallback(
      (id: string, entry?: string) => {
        requestOpen({ ...(entry === undefined ? {} : { entry }), id }, false);
      },
      [requestOpen]
    ),
    openWith: useCallback(
      (id: string, entry?: string) => {
        requestOpen({ ...(entry === undefined ? {} : { entry }), id }, true);
      },
      [requestOpen]
    ),
    pickEditor,
    pickEntry,
    state,
  };
}

function EntryOptionRow({
  entry,
  onPick,
}: {
  entry: ArtifactEntryOption;
  onPick: (entry: ArtifactEntryOption) => void;
}) {
  const handleClick = useCallback(() => onPick(entry), [entry, onPick]);
  return (
    <li>
      <Button
        className="h-auto w-full justify-between gap-3 rounded-xl py-2 text-left"
        onClick={handleClick}
        variant="ghost"
      >
        <span className="min-w-0 truncate font-mono text-xs">{entry.path}</span>
        <span className="shrink-0 text-muted-foreground text-xs">
          {entry.mime ?? "Unknown type"}
        </span>
      </Button>
    </li>
  );
}

function EditorOptionRow({
  editor,
  isDefault,
  onPick,
}: {
  editor: EditorCandidate;
  isDefault: boolean;
  onPick: (editor: EditorCandidate) => void;
}) {
  const handleClick = useCallback(() => onPick(editor), [editor, onPick]);
  return (
    <li>
      <Button
        className="h-auto w-full justify-between gap-3 rounded-xl py-2 text-left"
        onClick={handleClick}
        variant="ghost"
      >
        <span className="min-w-0 truncate">{editorLabel(editor)}</span>
        <span className="shrink-0 text-muted-foreground text-xs">
          {editor.mode === "write" ? "Can edit" : "Read only"}
          {isDefault ? " · Default" : ""}
        </span>
      </Button>
    </li>
  );
}

function ChooseEditorDialog({
  onClearDefault,
  onClose,
  onPick,
  result,
}: {
  onClearDefault: () => void;
  onClose: () => void;
  onPick: (editor: EditorCandidate, rememberDefault: boolean) => void;
  result: ChooseResult;
}) {
  const [rememberDefault, setRememberDefault] = useState(false);
  const checkboxId = useId();
  const typeLabel = artifactKind(result.mime).label;

  const handleToggle = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setRememberDefault(event.target.checked);
  }, []);

  const handlePick = useCallback(
    (editor: EditorCandidate) => {
      onPick(editor, rememberDefault);
    },
    [onPick, rememberDefault]
  );

  return (
    <Dialog
      description={chooseDescription(result)}
      onClose={onClose}
      title={`Open ${result.artifactName} with`}
    >
      <ul aria-label="Editors" className="mt-4 grid gap-1">
        {result.editors.map((editor) => (
          <EditorOptionRow
            editor={editor}
            isDefault={
              editor.moduleId === result.defaultEditor?.moduleId &&
              editor.view === result.defaultEditor?.view
            }
            key={`${editor.moduleId}:${editor.view}`}
            onPick={handlePick}
          />
        ))}
      </ul>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-border/50 border-t pt-3">
        <label
          className="flex cursor-pointer items-center gap-2 text-xs"
          htmlFor={checkboxId}
        >
          <input
            checked={rememberDefault}
            className="size-3.5 rounded border-border accent-primary"
            id={checkboxId}
            onChange={handleToggle}
            type="checkbox"
          />
          <span>Always open {typeLabel} with this editor</span>
        </label>
        {result.hasSavedDefault && (
          <div className="flex items-center gap-2">
            {result.defaultEditor === null && (
              <span className="text-muted-foreground text-xs">
                Saved default unavailable
              </span>
            )}
            <Button onClick={onClearDefault} size="xs" variant="ghost">
              Clear default
            </Button>
          </div>
        )}
      </div>
    </Dialog>
  );
}

export function ArtifactOpenerDialog({ opener }: { opener: ArtifactOpener }) {
  const { clearDefault, close, pickEditor, pickEntry, state } = opener;
  if (state.step === "failed") {
    return (
      <Dialog
        description={state.message}
        onClose={close}
        title="Could not open artifact"
      />
    );
  }
  if (state.step !== "asking") {
    return null;
  }
  const { result } = state;
  if (result.kind === "empty") {
    return (
      <Dialog
        description="This artifact has no files yet, so there is nothing to open."
        onClose={close}
        title={result.artifactName}
      />
    );
  }
  if (result.kind === "choose-entry") {
    return (
      <Dialog
        description={`${result.artifactName} has ${String(result.entries.length)} files and no primary file. Choose one to open.`}
        onClose={close}
        title="Choose a file to open"
      >
        <ul aria-label="Files" className="mt-4 grid gap-1">
          {result.entries.map((entry) => (
            <EntryOptionRow entry={entry} key={entry.path} onPick={pickEntry} />
          ))}
        </ul>
      </Dialog>
    );
  }
  if (result.kind === "none") {
    return (
      <Dialog
        description={`No installed editor module opens ${result.entry} (${result.mime}). Install an editor module for this type, then try again.`}
        onClose={close}
        title="No editor available"
      >
        <div className="mt-4 flex justify-end">
          <Button asChild size="sm" variant="outline">
            <Link onClick={close} to="/modules">
              Browse Modules
            </Link>
          </Button>
        </div>
      </Dialog>
    );
  }
  return (
    <ChooseEditorDialog
      key={`${result.artifactId}:${result.entry}:${result.mime}`}
      onClearDefault={clearDefault}
      onClose={close}
      onPick={pickEditor}
      result={result}
    />
  );
}
