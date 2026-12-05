import type { ChangeEvent, FormEvent } from "react";
import type { DocumentSessionState } from "./session-types";

const WORD_SPLIT = /\s+/;

function countWords(text: string): number {
  const trimmed = text.trim();
  return trimmed.length === 0 ? 0 : trimmed.split(WORD_SPLIT).length;
}

export interface DocumentHeaderProps {
  readonly doc: DocumentSessionState;
  readonly onNew: () => void;
  readonly onSave: () => void;
  readonly onToggleCopy: () => void;
  readonly onTogglePicker: () => void;
}

function documentStatusLabel(doc: DocumentSessionState): string {
  if (doc.saving) {
    return "Saving…";
  }
  if (doc.dirty) {
    return "Unsaved";
  }
  if (doc.bound?.mode === "read") {
    return "Read only";
  }
  return doc.draft ? "Saved" : "No file";
}

export function DocumentHeader({
  doc,
  onNew,
  onSave,
  onToggleCopy,
  onTogglePicker,
}: DocumentHeaderProps) {
  const text = doc.draft?.text ?? "";
  const wordCount = countWords(text);
  const statusLabel = documentStatusLabel(doc);

  return (
    <header className="doc-header">
      <div className="doc-title-group">
        <h1 className="doc-title">{doc.bound?.name ?? "Documents"}</h1>
        <span className="ak-chip" data-dirty={String(doc.dirty)}>
          {statusLabel}
        </span>
        {doc.draft ? (
          <span className="doc-counts">
            {wordCount} {wordCount === 1 ? "word" : "words"} · {text.length}{" "}
            chars
          </span>
        ) : null}
      </div>
      <div className="doc-header-actions">
        {doc.draft ? (
          <>
            <button
              className="ak-btn ak-btn-ghost ak-btn-sm"
              onClick={onTogglePicker}
              type="button"
            >
              References
            </button>
            <button
              className="ak-btn ak-btn-ghost ak-btn-sm"
              onClick={onToggleCopy}
              type="button"
            >
              Save Copy
            </button>
          </>
        ) : null}
        <button
          className="ak-btn ak-btn-ghost ak-btn-sm"
          disabled={doc.saving || doc.dirty}
          onClick={onNew}
          title={
            doc.dirty
              ? "Save or discard unsaved changes before creating a new document"
              : undefined
          }
          type="button"
        >
          New
        </button>
        {doc.writable ? (
          <button
            className="ak-btn ak-btn-primary ak-btn-sm"
            disabled={!(doc.draft && doc.dirty) || doc.saving}
            onClick={onSave}
            type="button"
          >
            Save
          </button>
        ) : null}
      </div>
    </header>
  );
}

export interface DocumentBannersProps {
  readonly copyName: string;
  readonly copyOpen: boolean;
  readonly doc: DocumentSessionState;
  readonly onCopyNameChange: (event: ChangeEvent<HTMLInputElement>) => void;
  readonly onKeepMine: () => void;
  readonly onNew: () => void;
  readonly onReload: () => void;
  readonly onSaveCopySubmit: (event: FormEvent) => void;
  readonly onTakeTheirs: () => void;
  readonly onToggleCopy: () => void;
}

export function DocumentBanners({
  copyName,
  copyOpen,
  doc,
  onCopyNameChange,
  onKeepMine,
  onNew,
  onReload,
  onSaveCopySubmit,
  onTakeTheirs,
  onToggleCopy,
}: DocumentBannersProps) {
  return (
    <>
      {doc.statusMessage ? (
        <p className="doc-status-line" role="status">
          {doc.statusMessage}
        </p>
      ) : null}

      {copyOpen && doc.draft ? (
        <form className="doc-copy-bar" onSubmit={onSaveCopySubmit}>
          <label className="doc-copy-label" htmlFor="doc-copy-name">
            Save copy as
          </label>
          <input
            className="ak-companion-name-input"
            id="doc-copy-name"
            onChange={onCopyNameChange}
            type="text"
            value={copyName}
          />
          <button className="ak-btn ak-btn-primary ak-btn-sm" type="submit">
            Create copy
          </button>
          <button
            className="ak-btn ak-btn-ghost ak-btn-sm"
            onClick={onToggleCopy}
            type="button"
          >
            Cancel
          </button>
        </form>
      ) : null}

      {doc.watchWarning ? (
        <section className="doc-banner doc-banner-warn">
          <p>{doc.watchWarning}</p>
        </section>
      ) : null}

      {!doc.binding && doc.ready ? (
        <section className="doc-banner">
          <p>Open a Markdown file from Artifacts, or start a new one.</p>
          <button
            className="ak-btn ak-btn-primary ak-btn-sm"
            onClick={onNew}
            type="button"
          >
            New Markdown file
          </button>
        </section>
      ) : null}

      {doc.draft?.newer ? (
        <section className="doc-banner doc-banner-warn">
          <p>A newer version was saved elsewhere. Your edits are kept.</p>
          <button
            className="ak-btn ak-btn-secondary ak-btn-sm"
            onClick={onReload}
            type="button"
          >
            Discard my edits and load it
          </button>
        </section>
      ) : null}

      {doc.draft?.conflict ? (
        <section className="doc-banner doc-banner-warn">
          <p>
            This file was saved elsewhere while you edited. Nothing of yours was
            lost. The saved version:
          </p>
          <pre className="doc-conflict-pre">{doc.draft.conflict.text}</pre>
          <div className="doc-banner-buttons">
            <button
              className="ak-btn ak-btn-primary ak-btn-sm"
              onClick={onKeepMine}
              type="button"
            >
              Keep my version
            </button>
            <button
              className="ak-btn ak-btn-secondary ak-btn-sm"
              onClick={onTakeTheirs}
              type="button"
            >
              Use the saved version
            </button>
          </div>
        </section>
      ) : null}
    </>
  );
}
