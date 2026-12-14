import type {
  ArtifactDefinition,
  ArtifactFileContent,
  ArtifactFiles,
  ArtifactVersion,
  ArtifactWriteOptions,
  RunArtifact,
  RunArtifactLink,
  ScopedArtifacts,
} from "~/lib/definitions/types";
import { artifactIdFor } from "~/lib/managers/artifacts";
import type { Ledger } from "~/lib/runs/ledger";

const RUN_ARTIFACT_TYPE = "application/vnd.foundry.run-artifact";
const RUN_ARTIFACT_LEDGER_KEY = "marbles:run-artifact";

const RUN_ARTIFACT_HANDLE = Symbol.for("marbles.run-artifact.handle.v1");
export const AMBIENT_ARTIFACT_RESOURCE = Symbol.for(
  "marbles.ambient-artifact.resource.v1"
);

function runArtifactDefinition(
  workspaceId: string,
  runId: string
): ArtifactDefinition {
  const name = `run:${runId}`;
  return {
    id: artifactIdFor(workspaceId, name),
    kind: "artifact",
    name,
    type: RUN_ARTIFACT_TYPE,
  };
}

export function recordedRunArtifact(
  ledger: Ledger
): (RunArtifactLink & { readonly revision?: number }) | undefined {
  const saved = ledger.get<unknown>(RUN_ARTIFACT_LEDGER_KEY);
  if (typeof saved !== "object" || saved === null) {
    return undefined;
  }
  const artifactId: unknown = Reflect.get(saved, "artifactId");
  const contentId: unknown = Reflect.get(saved, "contentId");
  const revision: unknown = Reflect.get(saved, "revision");
  if (
    typeof artifactId !== "string" ||
    artifactId.length === 0 ||
    typeof contentId !== "string" ||
    contentId.length === 0
  ) {
    return undefined;
  }
  return typeof revision === "number"
    ? { artifactId, contentId, revision }
    : { artifactId, contentId };
}

export function isRunArtifact(value: unknown): value is RunArtifact {
  return (
    typeof value === "object" &&
    value !== null &&
    Reflect.get(value, RUN_ARTIFACT_HANDLE) === true
  );
}

export function isAmbientArtifactResource(value: unknown): boolean {
  return (
    (typeof value === "function" || typeof value === "object") &&
    value !== null &&
    Reflect.get(value, AMBIENT_ARTIFACT_RESOURCE) === true
  );
}

export function isArtifactDefinition(
  value: unknown
): value is ArtifactDefinition {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  return (
    Reflect.get(value, "kind") === "artifact" &&
    typeof Reflect.get(value, "id") === "string" &&
    typeof Reflect.get(value, "name") === "string" &&
    typeof Reflect.get(value, "type") === "string"
  );
}

export interface CreateRunArtifactDeps {
  readonly artifacts: () => ScopedArtifacts;
  readonly ledger: Ledger;
  readonly runId: string;
  readonly serialize: <T>(work: () => Promise<T>) => Promise<T>;
  readonly workflowName?: string;
  readonly workspaceId: string;
}

function normalizeAmbientWrite(
  first: string | ArtifactFiles,
  second?: ArtifactFileContent | ArtifactWriteOptions,
  third?: ArtifactWriteOptions
): {
  readonly files: ArtifactFiles;
  readonly options: ArtifactWriteOptions | undefined;
} {
  if (typeof first === "string") {
    if (second === undefined) {
      throw new TypeError(
        `artifact.write(${JSON.stringify(first)}): content is required`
      );
    }
    return {
      files: { [first]: second as ArtifactFileContent },
      options: third,
    };
  }
  return {
    files: first,
    options: second as ArtifactWriteOptions | undefined,
  };
}

export function createRunArtifact(deps: CreateRunArtifactDeps): RunArtifact {
  const { artifacts, ledger, runId, serialize, workflowName, workspaceId } =
    deps;
  const definition = runArtifactDefinition(workspaceId, runId);

  const currentLink = async (): Promise<RunArtifactLink | undefined> => {
    const recorded = recordedRunArtifact(ledger);
    if (recorded === undefined) {
      return;
    }
    const live = await artifacts().get(definition);
    if (live?.content) {
      return { artifactId: live.id, contentId: live.content.id };
    }
    return { artifactId: recorded.artifactId, contentId: recorded.contentId };
  };

  const read = (path: string): Promise<Uint8Array | undefined> =>
    serialize(async () => {
      const link = await currentLink();
      if (link === undefined) {
        return;
      }
      const file = await artifacts().readFile(link.contentId, path);
      return file?.blob;
    });

  const handle: RunArtifact = {
    files(): Promise<readonly string[]> {
      return serialize(async () => {
        const link = await currentLink();
        if (link === undefined) {
          return [];
        }
        const content = await artifacts().getContent(link.contentId);
        if (content === null) {
          return [];
        }
        return Object.entries(content.tree)
          .filter(([, node]) => node.type === "file")
          .map(([path]) => path)
          .sort();
      });
    },
    get() {
      return serialize(() => {
        if (recordedRunArtifact(ledger) === undefined) {
          return Promise.resolve(null);
        }
        return artifacts().get(definition);
      });
    },
    get id() {
      return definition.id;
    },
    latest() {
      return serialize(() => {
        if (recordedRunArtifact(ledger) === undefined) {
          return Promise.resolve(undefined);
        }
        return artifacts().latest(definition);
      });
    },
    get populated() {
      return recordedRunArtifact(ledger) !== undefined;
    },
    read,
    async readText(path: string): Promise<string | undefined> {
      const bytes = await read(path);
      return bytes === undefined ? undefined : new TextDecoder().decode(bytes);
    },
    resolve() {
      return serialize(() => currentLink());
    },
    get versionId() {
      return recordedRunArtifact(ledger)?.contentId;
    },
    write(
      first: string | ArtifactFiles,
      second?: ArtifactFileContent | ArtifactWriteOptions,
      third?: ArtifactWriteOptions
    ): Promise<ArtifactVersion> {
      const { files, options } = normalizeAmbientWrite(first, second, third);
      const metadata: Record<string, unknown> = {
        scope: "run",
        temporary: true,
        ...(workflowName === undefined ? {} : { workflow: workflowName }),
        ...options?.metadata,
      };
      return serialize(async () => {
        const version = await artifacts().write(definition, files, {
          ...options,
          metadata,
          replace: options?.replace ?? false,
        });
        const existing = recordedRunArtifact(ledger);
        if (
          existing === undefined ||
          existing.revision === undefined ||
          version.revision >= existing.revision
        ) {
          ledger.set(RUN_ARTIFACT_LEDGER_KEY, {
            artifactId: version.artifactId,
            contentId: version.id,
            revision: version.revision,
          });
        }
        return version;
      });
    },
  };

  Object.defineProperty(handle, RUN_ARTIFACT_HANDLE, { value: true });
  return Object.freeze(handle);
}
