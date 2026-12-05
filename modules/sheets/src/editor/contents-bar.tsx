import {
  type ChangeEvent,
  type FocusEvent,
  type FormEvent,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useRef,
} from "react";

export interface EditRequest {
  readonly initial?: string;
}

export interface ContentsBarProps {
  readonly cell: string;
  readonly editable: boolean;
  readonly initial: string;
  onDone(): void;
  onDrop(): void;
  onEnter(): boolean;
  onType(text: string): void;
  readonly request: EditRequest | null;
  readonly typed: string | null;
}

export function ContentsBar({
  cell,
  editable,
  initial,
  request,
  typed,
  onDone,
  onDrop,
  onEnter,
  onType,
}: ContentsBarProps) {
  const input = useRef<HTMLInputElement>(null);
  const shown = typed ?? initial;

  useEffect(() => {
    if (!request) {
      return;
    }
    if (request.initial !== undefined) {
      onType(request.initial);
    }
    input.current?.focus();
  }, [request, onType]);

  const change = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => onType(event.target.value),
    [onType]
  );
  const submit = useCallback(
    (event: FormEvent) => {
      event.preventDefault();
      if (onEnter()) {
        onDone();
      }
    },
    [onEnter, onDone]
  );
  const blur = useCallback(
    (event: FocusEvent<HTMLButtonElement | HTMLInputElement>) => {
      const next = event.relatedTarget;
      const bar = event.currentTarget.form;
      if (!(next instanceof Node && bar?.contains(next))) {
        onEnter();
      }
    },
    [onEnter]
  );
  const key = useCallback(
    (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key !== "Escape") {
        return;
      }
      event.preventDefault();
      onDrop();
      onDone();
    },
    [onDrop, onDone]
  );

  return (
    <form className="bar" onSubmit={submit}>
      <label htmlFor="contents" id="cell-name">
        {cell}
      </label>
      <input
        autoComplete="off"
        id="contents"
        onBlur={blur}
        onChange={change}
        onKeyDown={key}
        placeholder="A number, text, or a formula such as =SUM(A1:A3)"
        readOnly={!editable}
        ref={input}
        spellCheck={false}
        value={shown}
      />
      <button
        disabled={!editable || typed === null}
        onBlur={blur}
        type="submit"
      >
        Enter
      </button>
    </form>
  );
}
