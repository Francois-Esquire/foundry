import { stat } from "node:fs/promises";
import {
  type ArtifactOperations,
  type ArtifactSubstrate,
  type EntryInputs,
  type ExternalFileRange,
  type ExternalFileReader,
  InvalidArtifactInputError,
} from "@foundry/artifacts";
import { isMissingPath } from "@foundry/lib/node/atomic-file";
import {
  openConfinedFileRead,
  readHandleRange,
  resolveConfinedPath,
  SafeFsError,
} from "@foundry/lib/node/safe-fs";

function toArtifactConfinementError(
  locator: string,
  error: unknown
): InvalidArtifactInputError | undefined {
  if (error instanceof SafeFsError) {
    const options =
      error.cause === undefined ? undefined : { cause: error.cause };
    if (error.code === "outside_root") {
      return new InvalidArtifactInputError(
        "file",
        `External file path "${locator}" is outside the allowed artifact roots`,
        options
      );
    }
    if (error.code === "changed_during_open") {
      return new InvalidArtifactInputError(
        "file",
        `External file path "${locator}" changed while opening`,
        options
      );
    }
    if (error.code === "not_regular_file") {
      return new InvalidArtifactInputError(
        "file",
        `External file is not a regular file: ${locator}`,
        options
      );
    }
    return new InvalidArtifactInputError("file", error.message, options);
  }
  if (isMissingPath(error)) {
    return new InvalidArtifactInputError(
      "file",
      `External file path "${locator}" changed while opening`,
      { cause: error }
    );
  }
  return undefined;
}

export async function isConfinedFilePath(
  candidate: string,
  allowedRoots: readonly string[] | undefined
): Promise<boolean> {
  return (await resolveConfinedPath(candidate, allowedRoots)) !== null;
}

async function assertConfinedFilePath(
  candidate: string,
  allowedRoots: readonly string[] | undefined
): Promise<string> {
  const canonical = await resolveConfinedPath(candidate, allowedRoots);
  if (canonical === null) {
    throw new InvalidArtifactInputError(
      "file",
      `External file path "${candidate}" is outside the allowed artifact roots`
    );
  }
  return canonical;
}

async function* readConfinedNodeFile(
  locator: string,
  allowedRoots: readonly string[] | undefined,
  range: ExternalFileRange | undefined
): AsyncIterable<Uint8Array> {
  let opened: Awaited<ReturnType<typeof openConfinedFileRead>>;
  try {
    opened = await openConfinedFileRead(locator, allowedRoots);
  } catch (error: unknown) {
    const mapped = toArtifactConfinementError(locator, error);
    if (mapped !== undefined) {
      throw mapped;
    }
    throw error;
  }
  try {
    const fileSize = Number(opened.stats.size);
    const end =
      range?.end === undefined ? fileSize : Math.min(range.end, fileSize);
    yield* readHandleRange(opened.handle, {
      end,
      ...(range?.start === undefined ? {} : { start: range.start }),
    });
  } finally {
    await opened.handle.close();
  }
}

export function confinedFileReader(
  allowedRoots: readonly string[] | undefined,
  base?: ExternalFileReader
): ExternalFileReader {
  if (base === undefined) {
    return {
      read(locator, range) {
        return readConfinedNodeFile(locator, allowedRoots, range);
      },
      async stat(locator: string) {
        const canonical = await assertConfinedFilePath(locator, allowedRoots);
        const stats = await stat(canonical);
        if (!stats.isFile()) {
          throw new InvalidArtifactInputError(
            "file",
            `External file is not a regular file: ${locator}`
          );
        }
        return { bytes: stats.size };
      },
    };
  }
  const baseStat = base.stat;
  const baseUrl = base.url;
  return {
    async *read(locator, range) {
      const canonical = await assertConfinedFilePath(locator, allowedRoots);
      yield* base.read(canonical, range);
    },
    ...(baseStat === undefined
      ? {}
      : {
          async stat(locator: string) {
            const canonical = await assertConfinedFilePath(
              locator,
              allowedRoots
            );
            return await baseStat(canonical);
          },
        }),
    ...(baseUrl === undefined
      ? {}
      : {
          async url(
            locator: string,
            options?: {
              readonly contentType?: string;
              readonly expiresInSeconds?: number;
              readonly signal?: AbortSignal;
            }
          ) {
            const canonical = await assertConfinedFilePath(
              locator,
              allowedRoots
            );
            return await baseUrl(canonical, options);
          },
        }),
  };
}

async function assertEntriesConfined(
  entries: EntryInputs | undefined,
  allowedRoots: readonly string[] | undefined
): Promise<void> {
  if (entries === undefined) {
    return;
  }
  for (const entry of Object.values(entries)) {
    if ("file" in entry && typeof entry.file === "string") {
      await assertConfinedFilePath(entry.file, allowedRoots);
    }
  }
}

async function assertChangesConfined(
  changes: Parameters<ArtifactOperations["write"]>[0]["changes"] | undefined,
  allowedRoots: readonly string[] | undefined
): Promise<void> {
  await assertEntriesConfined(changes?.put, allowedRoots);
}

function wrapOperations<T extends ArtifactOperations>(
  target: T,
  allowedRoots: readonly string[] | undefined
): T {
  return new Proxy(target, {
    get(current, property) {
      if (property === "create") {
        return async (input: Parameters<ArtifactOperations["create"]>[0]) => {
          await assertEntriesConfined(input.entries, allowedRoots);
          return await current.create(input);
        };
      }
      if (property === "write") {
        return async (input: Parameters<ArtifactOperations["write"]>[0]) => {
          await assertChangesConfined(input.changes, allowedRoots);
          return await current.write(input);
        };
      }
      if (property === "revise") {
        return async (input: Parameters<ArtifactOperations["revise"]>[0]) => {
          await assertChangesConfined(input.changes, allowedRoots);
          return await current.revise(input);
        };
      }
      if (property === "transaction") {
        return <R>(
          fn: (
            ops: ArtifactOperations,
            effects: Parameters<
              Parameters<ArtifactSubstrate["transaction"]>[0]
            >[1]
          ) => Promise<R>
        ) =>
          (current as unknown as ArtifactSubstrate).transaction(
            (ops, effects) => fn(wrapOperations(ops, allowedRoots), effects)
          );
      }
      const value = Reflect.get(current, property, current);
      return typeof value === "function" ? value.bind(current) : value;
    },
  });
}

export function confineArtifactSubstrate(
  substrate: ArtifactSubstrate,
  allowedRoots: readonly string[] | undefined
): ArtifactSubstrate {
  return wrapOperations(substrate, allowedRoots);
}
