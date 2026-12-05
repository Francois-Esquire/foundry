import {
  type ChangeEvent,
  type FormEvent,
  type ReactNode,
  useCallback,
} from "react";

export function SheetTab({
  current,
  name,
  onChoose,
}: {
  readonly current: boolean;
  readonly name: string;
  onChoose(name: string): void;
}) {
  const choose = useCallback(() => onChoose(name), [name, onChoose]);
  return (
    <button aria-pressed={current} onClick={choose} type="button">
      {name}
    </button>
  );
}

export function SheetControls({
  editable,
  name,
  writable,
  onAdd,
  onRemove,
  onRename,
  onType,
}: {
  readonly editable: boolean;
  readonly name: string;
  readonly writable: boolean;
  onAdd(): void;
  onRemove(): void;
  onRename(): void;
  onType(name: string): void;
}) {
  const change = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => onType(event.target.value),
    [onType]
  );
  const rename = useCallback(
    (event: FormEvent) => {
      event.preventDefault();
      onRename();
    },
    [onRename]
  );
  return (
    <form className="bar" onSubmit={rename}>
      <button disabled={!writable} onClick={onAdd} type="button">
        Add sheet
      </button>
      <label htmlFor="sheet-name">Sheet name</label>
      <input
        disabled={!writable}
        id="sheet-name"
        maxLength={31}
        onChange={change}
        readOnly={!editable}
        value={name}
      />
      <button disabled={!editable} type="submit">
        Rename
      </button>
      <button disabled={!writable} onClick={onRemove} type="button">
        Remove sheet
      </button>
    </form>
  );
}

export function StrandedText({
  children,
  label,
  text,
  onDiscard,
}: {
  readonly children: ReactNode;
  readonly label: string;
  readonly text: string;
  onDiscard(): void;
}) {
  return (
    <section className="notice">
      <p>{children}</p>
      <input aria-label={label} readOnly value={text} />
      <button onClick={onDiscard} type="button">
        Discard it
      </button>
    </section>
  );
}
