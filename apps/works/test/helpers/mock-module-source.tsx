import { type ChangeEvent, type MouseEvent, useCallback } from "react";

export const ModuleCode = ({
  path,
  contents,
  disabled,
  onChange,
}: {
  path: string;
  contents: string;
  disabled: boolean;
  onChange: (path: string, contents: string) => void;
}) => {
  const change = useCallback(
    (event: ChangeEvent<HTMLTextAreaElement>) =>
      onChange(path, event.currentTarget.value),
    [onChange, path]
  );
  return (
    <section aria-label="Editor">
      <textarea
        aria-label="Source code"
        disabled={disabled}
        onChange={change}
        value={contents}
      />
    </section>
  );
};

export const ModuleFileDiff = ({
  path,
  before,
  after,
}: {
  path: string;
  before?: string;
  after?: string;
}) => (
  <section aria-label={`Changes in ${path}`}>
    <pre>{before}</pre>
    <pre>{after}</pre>
  </section>
);

export const ModuleTree = ({
  paths,
  onSelect,
}: {
  paths: string[];
  onSelect: (path: string) => void;
}) => {
  const select = useCallback(
    (event: MouseEvent<HTMLButtonElement>) =>
      onSelect(event.currentTarget.dataset.path ?? ""),
    [onSelect]
  );
  return (
    <div>
      {paths.map((path) => (
        <button data-path={path} key={path} onClick={select} type="button">
          {path}
        </button>
      ))}
    </div>
  );
};
