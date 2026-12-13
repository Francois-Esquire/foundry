import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { type AssetFiles, icons } from "@foundry/assets";
import { assetPath, assetsIn, copyAssets } from "@foundry/assets/node";

const docs = resolve(import.meta.dirname, "..");
const mark = assetPath("brand/foundry.svg");
const copies: Record<string, AssetFiles> = {
  "_shared/marbles": assetsIn("examples/marbles"),
  "_shared/prompts": assetsIn("screenshots/prompts"),
  public: {
    ...icons,
    "foundry.png": "brand/foundry.png",
    "licenses/IBM-Plex-OFL.txt": "fonts/ibm-plex/LICENSE.txt",
    "licenses/Inter-OFL.txt": "fonts/inter/OFL.txt",
  },
};

export const sources = [
  mark,
  ...Object.values(copies).flatMap((files) =>
    Object.values(files).map(assetPath)
  ),
];

export async function prepareAssets(changed?: string): Promise<void> {
  for (const [directory, files] of Object.entries(copies)) {
    const selected = changed
      ? Object.fromEntries(
          Object.entries(files).filter(
            ([, asset]) => assetPath(asset) === changed
          )
        )
      : files;
    await copyAssets(resolve(docs, directory), selected);
  }

  if (!changed || changed === mark) {
    // Blume inlines the mark in the header, so it can follow the text color.
    const emblem = await readFile(mark, "utf8");
    await writeFile(
      resolve(docs, "public/foundry.svg"),
      emblem.replaceAll("#1c1a17", "currentColor")
    );
  }
}

if (import.meta.main) {
  await prepareAssets();
}
