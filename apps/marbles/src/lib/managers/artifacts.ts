import type {
  ArtifactId,
  ArtifactOperations,
  Content,
  ContentResolved,
  FileInput,
  FileInputs,
} from "@foundry/artifacts";
import { artifactIdSchema, contentIdSchema } from "@foundry/artifacts";
import { classifyFile } from "@foundry/lib/file-classification";
import type { ManagerArgs } from "~/lib/definitions/bindings";
import type {
  ArtifactDefinition,
  ArtifactFiles,
  ArtifactRef,
  ArtifactVersion,
  ArtifactWriteOptions,
  LatestArtifact,
  ScopedArtifacts,
} from "~/lib/definitions/types";
import { executionArgs } from "~/lib/durable/execution";
import { sha256HexSync } from "~/lib/shared/hash";

export interface ArtifactsDeps {
  readonly artifacts: Pick<
    ArtifactOperations,
    | "create"
    | "get"
    | "getContent"
    | "listContents"
    | "readFile"
    | "readRoot"
    | "revise"
  >;
  readonly workspaceId: string;
}

const KIND = "artifacts.write";
const CREATE_KIND = "artifacts.create";
const ID_LENGTH = 24;

export function artifactIdFor(workspaceId: string, name: string): ArtifactId {
  const digest = sha256HexSync(`${workspaceId}\0${name}`).slice(0, ID_LENGTH);
  return artifactIdSchema.parse(`artifact-${digest}`);
}

function isFileInput(
  value: string | Uint8Array | FileInput
): value is FileInput {
  return typeof value === "object" && !(value instanceof Uint8Array);
}

function entriesOf(files: ArtifactFiles, fallbackMime?: string): FileInputs {
  return Object.fromEntries(
    Object.entries(files).map(([path, content]) => {
      if (isFileInput(content)) {
        if (
          ("file" in content && content.file !== undefined) ||
          "path" in content
        ) {
          throw new Error(
            "artifact.write(): external file references are not accepted from step code"
          );
        }
        return [path, content];
      }
      return [
        path,
        {
          bytes:
            typeof content === "string"
              ? new TextEncoder().encode(content)
              : content,
          mime: classifyFile(path).mime ?? fallbackMime ?? null,
        },
      ];
    })
  );
}

function versionOf(content: Content): ArtifactVersion {
  const { artifact: _artifact, ...version } = content as ContentResolved;
  return JSON.parse(JSON.stringify(version)) as ArtifactVersion;
}

type Provenance = Readonly<Record<string, unknown>>;

export class ArtifactsManager implements ScopedArtifacts {
  readonly #deps: ArtifactsDeps;

  constructor(deps: ArtifactsDeps) {
    this.#deps = deps;
  }

  #idOf(artifact: ArtifactRef): ArtifactId {
    return typeof artifact === "string"
      ? artifactIdSchema.parse(artifact)
      : artifactIdFor(this.#deps.workspaceId, artifact.name);
  }

  create(
    input: Parameters<ScopedArtifacts["create"]>[0]
  ): Promise<ArtifactVersion> {
    return this.#create(input, {});
  }

  async #create(
    {
      entries,
      freeze,
      metadata,
      name,
      type,
    }: Parameters<ScopedArtifacts["create"]>[0],
    provenance: Provenance
  ): Promise<ArtifactVersion> {
    const created = await this.#deps.artifacts.create({
      ...(entries === undefined ? {} : { entries: entriesOf(entries, type) }),
      ...(freeze === undefined ? {} : { freeze }),
      metadata: { ...provenance, ...metadata },
      name,
      type,
    });
    if (!created.content) {
      throw new Error(`artifact "${name}" was created without content`);
    }
    return versionOf(created.content);
  }

  write(
    definition: ArtifactDefinition,
    files: ArtifactFiles,
    options?: ArtifactWriteOptions
  ): Promise<ArtifactVersion> {
    return this.#write(definition, files, options, {});
  }

  async #write(
    definition: ArtifactDefinition,
    files: ArtifactFiles,
    options: ArtifactWriteOptions | undefined,
    provenance: Provenance
  ): Promise<ArtifactVersion> {
    const { artifacts } = this.#deps;
    const id = this.#idOf(definition);
    const existing = await artifacts.get(id);
    const entries = entriesOf(files, definition.type);
    const metadata = { ...provenance, ...options?.metadata };
    if (existing === null) {
      const created = await artifacts.create({
        entries,
        id,
        metadata,
        name: definition.name,
        type: definition.type,
      });
      if (!created.content) {
        throw new Error(`artifact "${definition.name}" has no content`);
      }
      return versionOf(created.content);
    }
    if (!existing.content) {
      throw new Error(`artifact "${definition.name}" has no content`);
    }
    const revised = await artifacts.revise({
      artifactId: id,
      changes: { put: entries, replace: options?.replace ?? true },
      contentId: existing.content.id,
      expectedRevision: existing.content.revision,
      metadata,
    });
    return versionOf(revised);
  }

  get(artifact: ArtifactRef) {
    return this.#deps.artifacts.get(this.#idOf(artifact));
  }

  getContent(versionId: string) {
    return this.#deps.artifacts.getContent(contentIdSchema.parse(versionId));
  }

  async latest(artifact: ArtifactRef): Promise<LatestArtifact | undefined> {
    const id = this.#idOf(artifact);
    const source = this.#deps.artifacts;
    const found = await source.get(id);
    if (!found?.content) {
      return;
    }
    const { content } = found;
    const bytes = async (path: string) =>
      (await source.readFile(content.id, path))?.blob;
    return {
      bytes,
      text: async (path) => {
        const read = await bytes(path);
        return read === undefined ? undefined : new TextDecoder().decode(read);
      },
      version: versionOf(content),
    };
  }

  listContents(artifact: ArtifactRef) {
    return this.#deps.artifacts.listContents(this.#idOf(artifact));
  }

  readFile(versionId: string, path: string) {
    return this.#deps.artifacts.readFile(
      contentIdSchema.parse(versionId),
      path
    );
  }

  readRoot(versionId: string) {
    return this.#deps.artifacts.readRoot(contentIdSchema.parse(versionId));
  }

  scoped(args: ManagerArgs): ScopedArtifacts {
    const once = async (
      kind: string,
      make: (provenance: Provenance) => Promise<ArtifactVersion>
    ): Promise<ArtifactVersion> => {
      const { frame, scope } = executionArgs(args);
      const { key } = scope.claim(frame, kind);
      const recorded = scope.ledger.get<string>(key);
      if (typeof recorded === "string") {
        const found = await this.getContent(recorded);
        if (found) {
          return versionOf(found);
        }
      }
      const version = await make({
        runId: scope.id,
        sessionId: scope.session.id,
      });
      scope.ledger.set(key, version.id);
      return version;
    };
    return {
      create: (input) =>
        once(CREATE_KIND, (provenance) => this.#create(input, provenance)),
      get: (artifact) => this.get(artifact),
      getContent: (versionId) => this.getContent(versionId),
      latest: (artifact) => this.latest(artifact),
      listContents: (artifact) => this.listContents(artifact),
      readFile: (versionId, path) => this.readFile(versionId, path),
      readRoot: (versionId) => this.readRoot(versionId),
      write: (definition, files, options) =>
        once(KIND, (provenance) =>
          this.#write(definition, files, options, provenance)
        ),
    };
  }
}
