import { mkdir, readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { hasErrorCode, writeFileAtomic } from "@foundry/lib/node/atomic-file";
import { withFileLock } from "@foundry/lib/node/file-lock";
import type { z } from "zod";
import { sha256HexSync } from "~/lib/shared/hash";
import { databasePath } from "~/paths";

export function recoveryDirectory(file: string) {
  return databasePath(dirname(file)) === file ? dirname(file) : `${file}.state`;
}

export function scopedFile(
  directory: string,
  name: "monitors" | "usage",
  scope: string
) {
  return join(directory, `${name}-${sha256HexSync(scope)}.json`);
}

export async function readStateJson<T>(
  path: string,
  schema: z.ZodType<T>
): Promise<T> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      return schema.parse(undefined);
    }
    throw error;
  }
  const value = parseJson(text);
  if (value !== undefined) {
    const parsed = schema.safeParse(value);
    if (parsed.success) {
      return parsed.data;
    }
  }
  throw new Error(`Cannot read Marbles ${basename(path)}`);
}

export async function editJson<T>(
  path: string,
  schema: z.ZodType<T>,
  edit: (current: T) => T
): Promise<T> {
  await mkdir(dirname(path), { mode: 0o700, recursive: true });
  return withFileLock(
    `${path}.lock`,
    async () => {
      const current = await readStateJson(path, schema);
      const next = edit(current);
      if (next !== current) {
        await writeFileAtomic(path, JSON.stringify(next), {
          fsync: true,
          mode: 0o600,
        });
      }
      return next;
    },
    { breakStale: true }
  );
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
