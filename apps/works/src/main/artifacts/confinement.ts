import { realpath } from "node:fs/promises";
import path from "node:path";
import {
  type ArtifactOperations,
  type ArtifactSubstrate,
  type EntryInputs,
  type ExternalFileReader,
  InvalidArtifactInputError,
} from "@foundry/artifacts";
import { nodeFileReader } from "@foundry/artifacts/node";
import { isFilesystemPathWithin } from "@foundry/lib/paths";

async function resolveCanonicalRoots(
  allowedRoots: readonly string[] | undefined
): Promise<readonly string[]> {
  if (allowedRoots === undefined || allowedRoots.length === 0) {
    return [];
  }
  const resolved = await Promise.all(
    allowedRoots.map((root) => realpath(path.resolve(root)).catch(() => null))
  );
  return resolved.filter((root): root is string => root !== null);
}

async function resolveConfinedFilePath(
  candidate: string,
  allowedRoots: readonly string[] | undefined
): Promise<string | null> {
  if (
    candidate.trim().length === 0 ||
    candidate.includes("\0") ||
    !path.isAbsolute(candidate)
  ) {
    return null;
  }
  const roots = await resolveCanonicalRoots(allowedRoots);
  if (roots.length === 0) {
    return null;
  }
  const canonical = await realpath(candidate).catch(() => null);
  if (canonical === null) {
    return null;
  }
  return roots.some((root) => isFilesystemPathWithin(root, canonical, path.sep))
    ? canonical
    : null;
}

export async function isConfinedFilePath(
  candidate: string,
  allowedRoots: readonly string[] | undefined
): Promise<boolean> {
  return (await resolveConfinedFilePath(candidate, allowedRoots)) !== null;
}

async function assertConfinedFilePath(
  candidate: string,
  allowedRoots: readonly string[] | undefined
): Promise<string> {
  const canonical = await resolveConfinedFilePath(candidate, allowedRoots);
  if (canonical === null) {
    throw new InvalidArtifactInputError(
      "file",
      `External file path "${candidate}" is outside the allowed artifact roots`
    );
  }
  return canonical;
}

export function confinedFileReader(
  allowedRoots: readonly string[] | undefined,
  base: ExternalFileReader = nodeFileReader()
): ExternalFileReader {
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
