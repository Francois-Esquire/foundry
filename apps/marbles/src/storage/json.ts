import { readFileSync } from "node:fs";
import { writeFileAtomicSync } from "@foundry/lib/node/atomic-file";

// biome-ignore lint/performance/noBarrelFile: Re-export portable json helpers for existing callers.
export { isRecord, jsonData, NotStorableError } from "~/lib/shared/json-data";

export function writeJson(path: string, value: unknown): void {
  writeFileAtomicSync(path, JSON.stringify(value, null, 2), {
    createDirectory: true,
  });
}

export function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}
