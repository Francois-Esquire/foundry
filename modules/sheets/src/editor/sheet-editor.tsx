import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  addressOf,
  type CellPosition,
  type CellReference,
} from "../workbook/address";
import { ContentsBar, type EditRequest } from "./contents-bar";
import { Grid } from "./grid";
import type { PendingEdit } from "./pending";
import type { EditorSession, WorkbookView } from "./session";
import { SheetControls, SheetTab, StrandedText } from "./sheet-controls";

export interface SelectionRange {
  readonly end: string;
  readonly sheet: string;
  readonly start: string;
}

interface SheetTarget {
  readonly sheet: string;
}

export interface SheetEditorProps {
  readonly contentsEdit: PendingEdit<CellReference>;
  readonly dirty: boolean;
  readonly nameEdit: PendingEdit<SheetTarget>;
  readonly onSelectionChange?: (range: SelectionRange) => void;
  readonly saving: boolean;
  readonly session: EditorSession;
  readonly view: WorkbookView;
  readonly writable: boolean;
}

function normalizedRange(
  sheet: string,
  anchor: CellPosition,
  focus: CellPosition
): SelectionRange {
  const start = addressOf({
    column: Math.min(anchor.column, focus.column),
    row: Math.min(anchor.row, focus.row),
  });
  const end = addressOf({
    column: Math.max(anchor.column, focus.column),
    row: Math.max(anchor.row, focus.row),
  });
  return { end, sheet, start };
}

export function SheetEditor({
  contentsEdit,
  dirty,
  nameEdit,
  onSelectionChange,
  saving,
  session,
  view,
  writable,
}: SheetEditorProps) {
  const [chosenSheet, setChosenSheet] = useState("");
  const [selected, setSelected] = useState<CellPosition>({ column: 0, row: 0 });
  const [rangeFocus, setRangeFocus] = useState<CellPosition>({
    column: 0,
    row: 0,
  });
  const [request, setRequest] = useState<EditRequest | null>(null);
  const {
    current: currentContents,
    discard: discardContents,
    drop: dropContents,
    pending: contents,
    renamed: renamedContents,
    type: typeContents,
  } = contentsEdit;
  const {
    current: currentName,
    discard: discardName,
    drop: dropName,
    pending: naming,
    type: typeName,
  } = nameEdit;
  const grid = useRef<HTMLDivElement>(null);
  const sheet = view.sheets.includes(chosenSheet)
    ? chosenSheet
    : (view.sheets[0] ?? "");
  const cell = addressOf(selected);
  const selectionRange = useMemo(
    () => normalizedRange(sheet, selected, rangeFocus),
    [sheet, selected, rangeFocus]
  );

  useEffect(() => {
    if (sheet) {
      onSelectionChange?.(selectionRange);
    }
  }, [onSelectionChange, selectionRange, sheet]);

  const stranded = contents?.stranded ? contents : null;
  const typed =
    contents &&
    !contents.stranded &&
    contents.target.sheet === sheet &&
    contents.target.cell === cell
      ? contents.text
      : null;
  const strandedName = naming?.stranded ? naming : null;
  const typedName =
    naming && !naming.stranded && naming.target.sheet === sheet
      ? naming.text
      : null;

  const select = useCallback(
    (position: CellPosition) => {
      dropContents();
      setRequest(null);
      setSelected(position);
      setRangeFocus(position);
    },
    [dropContents]
  );
  const extendRange = useCallback(
    (position: CellPosition) => {
      dropContents();
      setRequest(null);
      setRangeFocus(position);
    },
    [dropContents]
  );
  const choose = useCallback(
    (name: string) => {
      dropContents();
      dropName();
      setRequest(null);
      setChosenSheet(name);
      setRangeFocus(selected);
    },
    [dropContents, dropName, selected]
  );
  const startEditing = useCallback(
    (initial?: string) => {
      if (!currentContents()?.stranded) {
        setRequest({ initial });
      }
    },
    [currentContents]
  );
  const focusGrid = useCallback(() => {
    grid.current
      ?.querySelector<HTMLButtonElement>('[aria-current="true"]')
      ?.focus();
  }, []);
  const type = useCallback(
    (text: string) => typeContents({ cell, sheet }, text),
    [cell, sheet, typeContents]
  );
  const enter = useCallback((): boolean => {
    const entry = currentContents();
    if (!entry) {
      return true;
    }
    const { workbook } = session.getSnapshot();
    if (entry.stranded || !workbook) {
      return false;
    }
    const entered =
      workbook.contents(entry.target) === entry.text ||
      session.apply({ ...entry.target, contents: entry.text, kind: "enter" });
    if (entered) {
      discardContents();
    }
    return entered;
  }, [session, currentContents, discardContents]);
  const typeSheetName = useCallback(
    (text: string) => typeName({ sheet }, text),
    [sheet, typeName]
  );
  const addSheet = useCallback(() => {
    if (session.apply({ kind: "add-sheet" })) {
      choose(session.getSnapshot().workbook?.sheets.at(-1) ?? "");
    }
  }, [session, choose]);
  const renameSheet = useCallback(() => {
    const entry = currentName();
    if (!entry || entry.stranded) {
      return;
    }
    const pendingContents = currentContents();
    const to = entry.text;
    if (
      session.apply({ kind: "rename-sheet", sheet: entry.target.sheet, to })
    ) {
      discardName();
      if (pendingContents?.target.sheet === entry.target.sheet) {
        renamedContents(pendingContents, to);
      }
      setRequest(null);
      setChosenSheet(to);
    }
  }, [session, currentName, discardName, currentContents, renamedContents]);
  const removeSheet = useCallback(() => {
    const entry = currentName();
    const pendingContents = currentContents();
    const removed = session.apply({ kind: "remove-sheet", sheet });
    if (
      removed &&
      pendingContents &&
      !pendingContents.stranded &&
      pendingContents.target.sheet === sheet
    ) {
      discardContents();
    }
    if (removed && entry && !entry.stranded && entry.target.sheet === sheet) {
      discardName();
    }
  }, [
    session,
    sheet,
    currentName,
    discardName,
    currentContents,
    discardContents,
  ]);
  const save = useCallback(() => session.save(), [session]);

  return (
    <>
      <nav aria-label="Sheets" id="sheets">
        {view.sheets.map((name) => (
          <SheetTab
            current={name === sheet}
            key={name}
            name={name}
            onChoose={choose}
          />
        ))}
      </nav>
      <SheetControls
        editable={writable && !strandedName}
        name={typedName ?? sheet}
        onAdd={addSheet}
        onRemove={removeSheet}
        onRename={renameSheet}
        onType={typeSheetName}
        writable={writable}
      />
      {strandedName && (
        <StrandedText
          label={`Name not given to ${strandedName.target.sheet}`}
          onDiscard={discardName}
          text={strandedName.text}
        >
          The sheet {strandedName.target.sheet} was renamed or removed
          elsewhere, so the name you typed for it was not given. Copy it before
          discarding it.
        </StrandedText>
      )}
      {stranded && (
        <StrandedText
          label={`Not entered in ${stranded.target.sheet}!${stranded.target.cell}`}
          onDiscard={discardContents}
          text={stranded.text}
        >
          The sheet {stranded.target.sheet} was renamed or removed elsewhere, so
          what you typed for {stranded.target.cell} there was not entered. Copy
          it before discarding it.
        </StrandedText>
      )}
      <ContentsBar
        cell={cell}
        editable={writable && !stranded}
        initial={view.contents({ cell, sheet })}
        onDone={focusGrid}
        onDrop={dropContents}
        onEnter={enter}
        onType={type}
        request={request}
        typed={typed}
      />
      <div className="scroll" ref={grid}>
        <Grid
          onEdit={startEditing}
          onExtendRange={extendRange}
          onSelect={select}
          rangeFocus={rangeFocus}
          selected={selected}
          sheet={sheet}
          view={view}
          writable={writable}
        />
      </div>
      {writable && (
        <div>
          <button disabled={!dirty || saving} onClick={save} type="button">
            Save
          </button>
        </div>
      )}
    </>
  );
}
