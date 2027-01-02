import {
  lstatOrNull as atomicLstatOrNull,
  writeFileAtomic,
} from "@foundry/lib/node/atomic-file";

export const lstatOrNull = atomicLstatOrNull;

export function writeAtomically(
  target: string,
  temporary: string,
  data: AsyncIterable<Uint8Array>
): Promise<void> {
  return writeFileAtomic(target, data, {
    fsync: true,
    mode: 0o600,
    temporaryPath: temporary,
  });
}
