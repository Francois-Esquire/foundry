import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import type {
  ExternalFileInfo,
  ExternalFileRange,
  ExternalFileReader,
} from "../substrate";

const READ_CHUNK_BYTES = 64 * 1024;
// biome-ignore lint/suspicious/noBitwiseOperators: POSIX open flags combine bitmasks.
const OPEN_READ_FLAGS = constants.O_RDONLY | constants.O_NONBLOCK;

export function nodeFileReader(): ExternalFileReader {
  return {
    async *read(file: string, range?: ExternalFileRange) {
      const handle = await open(file, OPEN_READ_FLAGS);
      try {
        const stats = await handle.stat();
        if (!stats.isFile()) {
          throw new Error(`External file is not a regular file: ${file}`);
        }
        const start = range?.start ?? 0;
        const limit =
          range?.end === undefined
            ? stats.size
            : Math.min(range.end, stats.size);
        let offset = start;
        while (offset < limit) {
          const buffer = new Uint8Array(
            Math.min(READ_CHUNK_BYTES, limit - offset)
          );
          const { bytesRead } = await handle.read(
            buffer,
            0,
            buffer.length,
            offset
          );
          if (bytesRead === 0) {
            break;
          }
          offset += bytesRead;
          yield buffer.subarray(0, bytesRead);
        }
      } finally {
        await handle.close();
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
