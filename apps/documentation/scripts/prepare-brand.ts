import { copyFile, readFile, writeFile } from "node:fs/promises";

const source = new URL("../../website/public/", import.meta.url);
const output = new URL("../public/", import.meta.url);

for (const icon of ["apple-touch-icon.png", "favicon.svg"]) {
  await copyFile(new URL(icon, source), new URL(icon, output));
}

// Blume inlines the mark in the header, so it can follow the text color.
const emblem = await readFile(new URL("foundry.svg", source), "utf8");
await writeFile(
  new URL("foundry.svg", output),
  emblem.replaceAll("#1c1a17", "currentColor")
);
