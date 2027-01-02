import { mkdir, readdir, realpath, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  hasErrorCode,
  realpathOrNull,
  statOrNull,
  writeFileAtomic,
} from "@foundry/lib/node/atomic-file";
import {
  openRegularFileRead,
  readHandleRange,
  SafeFsError,
} from "@foundry/lib/node/safe-fs";

import type { BlobFiles } from "../blob-staging";
import { stagingArea } from "./staging";

const BLOB_FILENAME = /^[a-f0-9-]+(?:\.(?:[a-f0-9-]+\.)?tmp)?$/;

export function blobFiles(root: string): BlobFiles {
  const directory = resolve(root);
  async function ready(): Promise<string> {
    await mkdir(directory, { recursive: true });
    return realpath(directory);
  }
  async function located(): Promise<string | undefined> {
    return (await realpathOrNull(directory)) ?? undefined;
  }
  function filename(path: string): string {
    if (!BLOB_FILENAME.test(path)) {
      throw new Error("Invalid blob storage path");
    }
    return path;
  }
  return {
    async *list() {
      const base = await located();
      if (base === undefined) {
        return;
      }
      for (const entry of await readdir(base, {
        withFileTypes: true,
      })) {
        if (!BLOB_FILENAME.test(entry.name)) {
          continue;
        }
        const info = await statOrNull(join(base, entry.name));
        if (info !== null) {
          yield { modifiedAt: info.mtime, path: entry.name };
        }
      }
    },
    async publish(bytes) {
      const base = await ready();
      const path = crypto.randomUUID();
      await writeFileAtomic(join(base, path), bytes, {
        fsync: true,
        mode: 0o400,
      });
      return path;
    },
    async *read(path, { start, end }) {
      const target = join((await located()) ?? directory, filename(path));
      let opened: Awaited<ReturnType<typeof openRegularFileRead>>;
      try {
        opened = await openRegularFileRead(target, { noFollow: true });
      } catch (error) {
        if (error instanceof SafeFsError && error.code === "not_regular_file") {
          throw new Error("Blob source is not a regular file", {
            cause: error,
          });
        }
        throw error;
      }
      try {
        yield* readHandleRange(opened.handle, { end, start, strict: true });
      } catch (error) {
        if (
          error instanceof Error &&
          error.message === "File source ended early"
        ) {
          throw new Error("Blob source ended early", { cause: error });
        }
        throw error;
      } finally {
        await opened.handle.close();
      }
    },
    async remove(path) {
      const base = await located();
      if (base === undefined) {
        return;
      }
      try {
        await unlink(join(base, filename(path)));
      } catch (error) {
        if (!hasErrorCode(error, "ENOENT")) {
          throw error;
        }
      }
    },
    staging: stagingArea(ready, located),
  };
}
