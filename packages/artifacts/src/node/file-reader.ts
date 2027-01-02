import { stat } from "node:fs/promises";
import {
  openRegularFileRead,
  readHandleRange,
  SafeFsError,
} from "@foundry/lib/node/safe-fs";
import type {
  ExternalFileInfo,
  ExternalFileRange,
  ExternalFileReader,
} from "../substrate";

export function nodeFileReader(): ExternalFileReader {
  return {
    async *read(file: string, range?: ExternalFileRange) {
      let opened: Awaited<ReturnType<typeof openRegularFileRead>>;
      try {
        opened = await openRegularFileRead(file);
      } catch (error) {
        if (error instanceof SafeFsError && error.code === "not_regular_file") {
          throw new Error(`External file is not a regular file: ${file}`, {
            cause: error,
          });
        }
        throw error;
      }
      try {
        const size = Number(opened.stats.size);
        const start = range?.start ?? 0;
        const end = range?.end === undefined ? size : Math.min(range.end, size);
        yield* readHandleRange(opened.handle, { end, start });
      } finally {
        await opened.handle.close();
      }
    },
    async stat(file: string): Promise<ExternalFileInfo> {
      const stats = await stat(file);
      if (!stats.isFile()) {
        throw new Error(`External file is not a regular file: ${file}`);
      }
      return { bytes: stats.size };
    },
  };
}
