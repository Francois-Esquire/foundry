import { copyFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import manifest from "../../package.json" with { type: "json" };
import type { Asset, AssetFiles } from "../index";

export function assetPath(asset: Asset): string {
  return resolve(import.meta.dirname, "../..", asset);
}

export function assetsIn(
  directory:
    | "brand"
    | "examples/marbles"
    | "fonts/ibm-plex"
    | "fonts/inter"
    | "screenshots/prompts"
): AssetFiles {
  const files: Record<string, Asset> = {};
  const prefix = `./${directory}/`;
  for (const key of Object.keys(manifest.exports)) {
    if (key.startsWith(prefix)) {
      files[key.slice(prefix.length)] = key.slice(2) as Asset;
    }
  }
  return files;
}

export async function copyAssets(
  directory: string,
  files: AssetFiles
): Promise<void> {
  for (const [name, asset] of Object.entries(files)) {
    const output = resolve(directory, name);
    await mkdir(dirname(output), { recursive: true });
    await copyFile(assetPath(asset), output);
  }
}
