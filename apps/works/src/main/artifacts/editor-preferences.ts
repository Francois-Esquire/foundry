import { InvalidArtifactInputError } from "@foundry/artifacts";
import type { SqliteDatabase } from "@foundry/lib/sqlite";
import { and, eq, sql } from "drizzle-orm";
import {
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";

export interface EditorPreference {
  readonly moduleId: string;
  readonly view: string;
}

export interface EditorPreferenceStore {
  clear(mime: string): Promise<void>;
  get(mime: string): Promise<EditorPreference | null>;
  list(): Promise<Readonly<Record<string, EditorPreference>>>;
  set(mime: string, editor: EditorPreference): Promise<void>;
}

const DEFAULT_PREFERENCES_SCOPE = "works-editor-preferences";

const worksEditorPreferences = sqliteTable(
  "works_editor_preferences",
  {
    mime: text("mime").notNull(),
    moduleId: text("module_id").notNull(),
    scope: text("scope").notNull(),
    updatedAt: integer("updated_at").notNull(),
    view: text("view").notNull(),
  },
  (table) => [primaryKey({ columns: [table.scope, table.mime] })]
);

const EDITOR_PREFERENCES_DDL = [
  `CREATE TABLE IF NOT EXISTS "works_editor_preferences" (
    "mime" text NOT NULL,
    "module_id" text NOT NULL,
    "scope" text NOT NULL,
    "updated_at" integer NOT NULL,
    "view" text NOT NULL,
    PRIMARY KEY ("scope", "mime")
  )`,
] as const;

export function normalizeEditorMime(mime: string): string {
  return (mime.split(";", 1)[0] ?? "").trim().toLowerCase();
}

function requireNormalizedMime(mime: string): string {
  const normalized = normalizeEditorMime(mime);
  if (normalized.length === 0) {
    throw new InvalidArtifactInputError("mime", "MIME type must not be empty");
  }
  return normalized;
}

function normalizeEditor(editor: EditorPreference): EditorPreference {
  const moduleId = editor.moduleId.trim();
  const view = editor.view.trim();
  if (moduleId.length === 0 || view.length === 0) {
    throw new InvalidArtifactInputError(
      "moduleId",
      "Editor moduleId and view must not be empty"
    );
  }
  return { moduleId, view };
}

class MemoryEditorPreferenceStore implements EditorPreferenceStore {
  readonly #preferences = new Map<string, EditorPreference>();

  clear(mime: string): Promise<void> {
    this.#preferences.delete(requireNormalizedMime(mime));
    return Promise.resolve();
  }

  get(mime: string): Promise<EditorPreference | null> {
    const normalized = normalizeEditorMime(mime);
    if (normalized.length === 0) {
      return Promise.resolve(null);
    }
    const found = this.#preferences.get(normalized);
    return Promise.resolve(found ? { ...found } : null);
  }

  list(): Promise<Readonly<Record<string, EditorPreference>>> {
    const entries = [...this.#preferences.entries()].sort(([left], [right]) =>
      left.localeCompare(right)
    );
    return Promise.resolve(
      Object.fromEntries(entries.map(([mime, pref]) => [mime, { ...pref }]))
    );
  }

  set(mime: string, editor: EditorPreference): Promise<void> {
    this.#preferences.set(requireNormalizedMime(mime), normalizeEditor(editor));
    return Promise.resolve();
  }
}

export interface SqliteEditorPreferenceStoreOptions {
  readonly database: SqliteDatabase;
  readonly now?: () => number;
  readonly scope?: string;
}

export class SqliteEditorPreferenceStore implements EditorPreferenceStore {
  readonly #database: SqliteDatabase;
  readonly #now: () => number;
  readonly #scope: string;

  constructor(options: SqliteEditorPreferenceStoreOptions) {
    this.#database = options.database;
    this.#now = options.now ?? (() => Date.now());
    this.#scope = options.scope ?? DEFAULT_PREFERENCES_SCOPE;
  }

  async clear(mime: string): Promise<void> {
    const normalized = requireNormalizedMime(mime);
    await this.#database
      .delete(worksEditorPreferences)
      .where(
        and(
          eq(worksEditorPreferences.scope, this.#scope),
          eq(worksEditorPreferences.mime, normalized)
        )
      );
  }

  async get(mime: string): Promise<EditorPreference | null> {
    const normalized = normalizeEditorMime(mime);
    if (normalized.length === 0) {
      return null;
    }
    const [row] = await this.#database
      .select({
        moduleId: worksEditorPreferences.moduleId,
        view: worksEditorPreferences.view,
      })
      .from(worksEditorPreferences)
      .where(
        and(
          eq(worksEditorPreferences.scope, this.#scope),
          eq(worksEditorPreferences.mime, normalized)
        )
      )
      .limit(1);
    return row === undefined
      ? null
      : { moduleId: row.moduleId, view: row.view };
  }

  async list(): Promise<Readonly<Record<string, EditorPreference>>> {
    const rows = await this.#database
      .select({
        mime: worksEditorPreferences.mime,
        moduleId: worksEditorPreferences.moduleId,
        view: worksEditorPreferences.view,
      })
      .from(worksEditorPreferences)
      .where(eq(worksEditorPreferences.scope, this.#scope));
    rows.sort((left, right) => left.mime.localeCompare(right.mime));
    return Object.fromEntries(
      rows.map((row) => [
        row.mime,
        { moduleId: row.moduleId, view: row.view } satisfies EditorPreference,
      ])
    );
  }

  async set(mime: string, editor: EditorPreference): Promise<void> {
    const normalized = requireNormalizedMime(mime);
    const cleaned = normalizeEditor(editor);
    const now = this.#now();
    await this.#database
      .insert(worksEditorPreferences)
      .values({
        mime: normalized,
        moduleId: cleaned.moduleId,
        scope: this.#scope,
        updatedAt: now,
        view: cleaned.view,
      })
      .onConflictDoUpdate({
        set: {
          moduleId: cleaned.moduleId,
          updatedAt: now,
          view: cleaned.view,
        },
        target: [worksEditorPreferences.scope, worksEditorPreferences.mime],
      });
  }
}

export async function openSqliteEditorPreferenceStore(
  options: SqliteEditorPreferenceStoreOptions
): Promise<SqliteEditorPreferenceStore> {
  for (const statement of EDITOR_PREFERENCES_DDL) {
    await options.database.run(sql.raw(statement));
  }
  return new SqliteEditorPreferenceStore(options);
}

export interface EditorPreferencesOptions {
  readonly store?: EditorPreferenceStore;
}

export class EditorPreferences {
  readonly #store: EditorPreferenceStore;

  constructor(options: EditorPreferencesOptions = {}) {
    this.#store = options.store ?? new MemoryEditorPreferenceStore();
  }

  clear(mime: string): Promise<void> {
    return this.#store.clear(requireNormalizedMime(mime));
  }

  get(mime: string): Promise<EditorPreference | null> {
    const normalized = normalizeEditorMime(mime);
    return normalized.length === 0
      ? Promise.resolve(null)
      : this.#store.get(normalized);
  }

  list(): Promise<Readonly<Record<string, EditorPreference>>> {
    return this.#store.list();
  }

  set(mime: string, editor: EditorPreference): Promise<void> {
    return this.#store.set(
      requireNormalizedMime(mime),
      normalizeEditor(editor)
    );
  }
}
