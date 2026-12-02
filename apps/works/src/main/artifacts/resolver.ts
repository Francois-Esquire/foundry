import {
  type ArtifactId,
  ArtifactNotFoundError,
  type ArtifactResolved,
  type ArtifactSubstrate,
  artifactIdSchema,
  type Content,
  InvalidArtifactInputError,
  isUsableContent,
  rootPath,
} from "@foundry/artifacts";
import { type ArtifactBase, createRegistry } from "@foundry/artifacts/registry";
import { MODULE_MIME } from "@foundry/modules";
import {
  type ArtifactEditorsResult,
  type ArtifactEntryOption,
  type ClearDefaultEditorResult,
  type DefaultEditorResult,
  type EditorCandidate,
  type EditorMatch,
  editorRoute,
  type OpenArtifactResult,
} from "~/shared/artifacts";
import { moduleInstallationId } from "../modules/runtime/installation";
import type { EditorBindings } from "./bindings";
import {
  type EditorPreference,
  type EditorPreferences,
  normalizeEditorMime,
} from "./editor-preferences";
import type { EditorDiscovery, EditorRegistration } from "./editors";

const familyRegistry = createRegistry<null>({ fallback: null });

export interface EditorResolution {
  readonly defaultEditor: EditorCandidate | null;
  readonly editors: readonly EditorCandidate[];
  readonly match: EditorMatch;
  readonly mime: string;
  readonly registrations: readonly EditorRegistration[];
}

export interface EditorResolverOptions {
  readonly artifacts: Pick<ArtifactSubstrate, "get">;
  readonly bindings: Pick<EditorBindings, "openEditor">;
  readonly discover: EditorDiscovery;
  readonly preferences: Pick<
    EditorPreferences,
    "clear" | "get" | "list" | "set"
  >;
}

export interface ListArtifactEditorsInput {
  readonly entry?: string;
  readonly id?: string;
  readonly mime?: string;
}

export interface OpenArtifactInput {
  readonly choose?: boolean;
  readonly entry?: string;
  readonly id: string;
  readonly moduleId?: string;
  readonly rememberDefault?: boolean;
  readonly view?: string;
}

export interface SetDefaultEditorInput {
  readonly mime: string;
  readonly moduleId: string;
  readonly view: string;
}

function familyOf(mime: string): ArtifactBase | null {
  return familyRegistry.resolve({ artifact: { type: mime } }).base;
}

function toCandidate(editor: EditorRegistration): EditorCandidate {
  return {
    mode: editor.mode,
    moduleId: editor.moduleId,
    moduleName: editor.moduleName,
    release: editor.release,
    view: editor.view,
    viewTitle: editor.viewTitle,
  };
}

function compareRegistrations(
  left: EditorRegistration,
  right: EditorRegistration
): number {
  return (
    left.moduleName.localeCompare(right.moduleName) ||
    left.moduleId.localeCompare(right.moduleId) ||
    left.view.localeCompare(right.view)
  );
}

function matchingRegistrations(
  editors: readonly EditorRegistration[],
  accepts: (mime: string) => boolean
): EditorRegistration[] {
  return editors
    .filter((editor) => editor.mimeTypes.some(accepts))
    .toSorted(compareRegistrations);
}

function* matchTiers(
  type: string,
  entryMime: string | null,
  editors: readonly EditorRegistration[]
): Generator<{
  readonly match: EditorMatch;
  readonly mime: string;
  readonly registrations: EditorRegistration[];
}> {
  yield {
    match: "type",
    mime: type,
    registrations: matchingRegistrations(editors, (mime) => mime === type),
  };
  if (entryMime !== null && entryMime !== type) {
    yield {
      match: "entry",
      mime: entryMime,
      registrations: matchingRegistrations(
        editors,
        (mime) => mime === entryMime
      ),
    };
  }
  const typeFamily = familyOf(type);
  const familyMime = typeFamily === null ? entryMime : type;
  const base = familyMime === null ? null : familyOf(familyMime);
  if (familyMime !== null && base !== null) {
    yield {
      match: "family",
      mime: familyMime,
      registrations: matchingRegistrations(
        editors,
        (mime) => familyOf(mime) === base
      ),
    };
  }
}

function resolveEditors(input: {
  readonly editors: readonly EditorRegistration[];
  readonly entryMime?: string | null;
  readonly preferences?: Readonly<Record<string, EditorPreference>>;
  readonly type: string;
}): EditorResolution {
  const type = normalizeEditorMime(input.type);
  const entryMime = input.entryMime
    ? normalizeEditorMime(input.entryMime)
    : null;
  for (const tier of matchTiers(type, entryMime, input.editors)) {
    if (tier.registrations.length === 0) {
      continue;
    }
    const candidates = tier.registrations.map(toCandidate);
    const saved = input.preferences?.[tier.mime];
    const defaultEditor = saved
      ? (candidates.find(
          (candidate) =>
            candidate.moduleId === saved.moduleId &&
            candidate.view === saved.view
        ) ?? null)
      : null;
    return {
      defaultEditor,
      editors: candidates,
      match: tier.match,
      mime: tier.mime,
      registrations: tier.registrations,
    };
  }
  return {
    defaultEditor: null,
    editors: [],
    match: "none",
    mime: entryMime ?? type,
    registrations: [],
  };
}

type EntrySelection =
  | { readonly kind: "empty" }
  | { readonly entry: ArtifactEntryOption; readonly kind: "entry" }
  | { readonly entries: ArtifactEntryOption[]; readonly kind: "entries" };

function fileEntryAt(
  content: Pick<Content, "tree">,
  entryPath: string
): ArtifactEntryOption | null {
  const node = Object.hasOwn(content.tree, entryPath)
    ? content.tree[entryPath]
    : undefined;
  return node?.type === "file"
    ? { bytes: node.bytes, mime: node.mime, path: entryPath }
    : null;
}

function chooseEntry(
  content: Pick<Content, "metadata" | "tree">,
  requested?: string
): EntrySelection | null {
  if (requested !== undefined) {
    const found = fileEntryAt(content, requested);
    return found ? { entry: found, kind: "entry" } : null;
  }
  const primary = rootPath(content);
  if (primary !== null) {
    const found = fileEntryAt(content, primary);
    if (found !== null) {
      return { entry: found, kind: "entry" };
    }
  }
  const files = Object.keys(content.tree)
    .toSorted((left, right) => left.localeCompare(right))
    .flatMap((entryPath) => {
      const found = fileEntryAt(content, entryPath);
      return found === null ? [] : [found];
    });
  if (files.length === 0) {
    return { kind: "empty" };
  }
  if (files.length === 1 && files[0] !== undefined) {
    return { entry: files[0], kind: "entry" };
  }
  return { entries: files, kind: "entries" };
}

export class EditorResolver {
  readonly #artifacts: EditorResolverOptions["artifacts"];
  readonly #bindings: EditorResolverOptions["bindings"];
  readonly #discover: EditorDiscovery;
  readonly #preferences: EditorResolverOptions["preferences"];

  constructor(options: EditorResolverOptions) {
    this.#artifacts = options.artifacts;
    this.#bindings = options.bindings;
    this.#discover = options.discover;
    this.#preferences = options.preferences;
  }

  async editors(
    input: ListArtifactEditorsInput
  ): Promise<ArtifactEditorsResult> {
    const [discovered, preferences] = await Promise.all([
      this.#discover(),
      this.#preferences.list(),
    ]);
    if (input.mime !== undefined) {
      const normalized = normalizeEditorMime(input.mime);
      if (normalized.length === 0) {
        throw new InvalidArtifactInputError(
          "mime",
          "MIME type must not be empty"
        );
      }
      const resolved = resolveEditors({
        editors: discovered,
        preferences,
        type: normalized,
      });
      return {
        defaultEditor: resolved.defaultEditor,
        editors: resolved.editors,
        match: resolved.match,
        mime: resolved.mime,
      };
    }
    if (input.id === undefined) {
      throw new InvalidArtifactInputError(
        "id",
        "Provide either an artifact id or a MIME type"
      );
    }
    const artifact = await this.#requireArtifact(input.id);
    const entryMime = this.#entryMimeFor(artifact, input.entry);
    const resolved = resolveEditors({
      editors: discovered,
      entryMime,
      preferences,
      type: artifact.type,
    });
    return {
      defaultEditor: resolved.defaultEditor,
      editors: resolved.editors,
      match: resolved.match,
      mime: resolved.mime,
    };
  }

  async open(input: OpenArtifactInput): Promise<OpenArtifactResult> {
    const artifact = await this.#requireArtifact(input.id);
    if (artifact.archivedAt !== null) {
      throw new InvalidArtifactInputError(
        "id",
        "Archived artifacts must be restored before opening"
      );
    }
    const { content } = artifact;
    if (content === null || !isUsableContent(content)) {
      return {
        artifactId: artifact.id,
        artifactName: artifact.name,
        kind: "empty",
      };
    }
    const selection = chooseEntry(content, input.entry);
    if (selection === null) {
      throw new InvalidArtifactInputError("entry", "Artifact file not found");
    }
    if (selection.kind === "empty") {
      return {
        artifactId: artifact.id,
        artifactName: artifact.name,
        kind: "empty",
      };
    }
    if (selection.kind === "entries") {
      return {
        artifactId: artifact.id,
        artifactName: artifact.name,
        entries: selection.entries,
        kind: "choose-entry",
      };
    }

    const { entry } = selection;
    const [discovered, preferences] = await Promise.all([
      this.#discover(),
      this.#preferences.list(),
    ]);
    const resolution = resolveEditors({
      editors: discovered,
      entryMime: entry.mime,
      preferences,
      type: artifact.type,
    });

    if (input.moduleId !== undefined && input.view !== undefined) {
      const chosen = resolution.registrations.find(
        (candidate) =>
          candidate.moduleId === input.moduleId && candidate.view === input.view
      );
      if (chosen === undefined) {
        throw new InvalidArtifactInputError(
          "moduleId",
          "Selected editor is not available for this artifact"
        );
      }
      if (input.rememberDefault) {
        await this.#preferences.set(resolution.mime, {
          moduleId: chosen.moduleId,
          view: chosen.view,
        });
      }
      return this.#mintOpened(artifact, content, entry.path, chosen);
    }

    if (resolution.registrations.length === 0) {
      return {
        artifactId: artifact.id,
        artifactName: artifact.name,
        entry: entry.path,
        kind: "none",
        mime: resolution.mime,
      };
    }

    if (input.choose) {
      return {
        artifactId: artifact.id,
        artifactName: artifact.name,
        defaultEditor: resolution.defaultEditor,
        editors: resolution.editors,
        entry: entry.path,
        kind: "choose",
        match: resolution.match,
        mime: resolution.mime,
      };
    }

    const direct = this.#directRegistration(resolution);
    if (direct !== null) {
      return this.#mintOpened(artifact, content, entry.path, direct);
    }

    return {
      artifactId: artifact.id,
      artifactName: artifact.name,
      defaultEditor: resolution.defaultEditor,
      editors: resolution.editors,
      entry: entry.path,
      kind: "choose",
      match: resolution.match,
      mime: resolution.mime,
    };
  }

  async setDefaultEditor(
    input: SetDefaultEditorInput
  ): Promise<DefaultEditorResult> {
    const normalized = normalizeEditorMime(input.mime);
    if (normalized.length === 0) {
      throw new InvalidArtifactInputError(
        "mime",
        "MIME type must not be empty"
      );
    }
    const discovered = await this.#discover();
    const resolved = resolveEditors({
      editors: discovered,
      type: normalized,
    });
    const match = resolved.registrations.find(
      (candidate) =>
        candidate.moduleId === input.moduleId && candidate.view === input.view
    );
    if (match === undefined) {
      throw new InvalidArtifactInputError(
        "moduleId",
        "Selected editor is not available for this MIME type"
      );
    }
    await this.#preferences.set(normalized, {
      moduleId: match.moduleId,
      view: match.view,
    });
    return {
      mime: normalized,
      moduleId: match.moduleId,
      view: match.view,
    };
  }

  async clearDefaultEditor(mime: string): Promise<ClearDefaultEditorResult> {
    const normalized = normalizeEditorMime(mime);
    if (normalized.length === 0) {
      throw new InvalidArtifactInputError(
        "mime",
        "MIME type must not be empty"
      );
    }
    await this.#preferences.clear(normalized);
    return { cleared: true, mime: normalized };
  }

  #directRegistration(resolution: EditorResolution): EditorRegistration | null {
    if (resolution.registrations.length === 1) {
      return resolution.registrations[0] ?? null;
    }
    if (resolution.defaultEditor === null) {
      return null;
    }
    const { moduleId, view } = resolution.defaultEditor;
    return (
      resolution.registrations.find(
        (candidate) =>
          candidate.moduleId === moduleId && candidate.view === view
      ) ?? null
    );
  }

  #mintOpened(
    artifact: ArtifactResolved,
    content: Content,
    entryPath: string,
    editor: EditorRegistration
  ): Extract<OpenArtifactResult, { readonly kind: "opened" }> {
    const opened = this.#bindings.openEditor({
      artifactId: artifact.id,
      contentId: content.id,
      entry: entryPath,
      installationId: moduleInstallationId(editor.moduleId),
      mode: editor.mode,
      moduleId: editor.moduleId,
      release: editor.release,
      view: editor.view,
    });
    return {
      artifactId: artifact.id,
      binding: opened.id,
      contentId: content.id,
      entry: entryPath,
      kind: "opened",
      mode: editor.mode,
      moduleId: editor.moduleId,
      moduleName: editor.moduleName,
      release: editor.release,
      route: editorRoute({
        binding: opened.id,
        moduleId: editor.moduleId,
        release: editor.release,
        view: editor.view,
      }),
      view: editor.view,
      viewTitle: editor.viewTitle,
    };
  }

  async #requireArtifact(rawId: string): Promise<ArtifactResolved> {
    const parsed = artifactIdSchema.safeParse(rawId);
    if (!parsed.success) {
      throw new ArtifactNotFoundError(rawId as ArtifactId);
    }
    const artifact = await this.#artifacts.get(parsed.data);
    if (artifact === null || artifact.type.toLowerCase() === MODULE_MIME) {
      throw new ArtifactNotFoundError(parsed.data);
    }
    return artifact;
  }

  #entryMimeFor(
    artifact: ArtifactResolved,
    requestedEntry?: string
  ): string | null {
    const { content } = artifact;
    if (content === null || !isUsableContent(content)) {
      return null;
    }
    const selection = chooseEntry(content, requestedEntry);
    if (selection === null) {
      throw new InvalidArtifactInputError("entry", "Artifact file not found");
    }
    return selection.kind === "entry" ? selection.entry.mime : null;
  }
}
