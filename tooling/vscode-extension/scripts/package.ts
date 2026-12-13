import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { assetPath, copyAssets } from "@foundry/assets/node";
import { createVSIX } from "@vscode/vsce";
import { build, file } from "bun";

const root = resolve(import.meta.dirname, "..");
const staging = resolve(root, ".cache/vsix");
const output = resolve(root, "dist");
const manifest = JSON.parse(
  await readFile(resolve(root, "package.json"), "utf8")
);
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const sha = git("rev-parse", "HEAD");
const icon = "brand/foundry.png";
const clean =
  git("status", "--porcelain", "--", ".", "../../LICENSE", assetPath(icon)) ===
  "";

await rm(staging, { force: true, recursive: true });
await mkdir(staging, { recursive: true });
await mkdir(output, { recursive: true });
const bundle = await build({
  entrypoints: [
    resolve(root, "src/extension.ts"),
    resolve(root, "src/server.ts"),
  ],
  external: ["vscode"],
  format: "cjs",
  minify: true,
  naming: "[name].cjs",
  outdir: output,
  target: "node",
});
for (const { path } of bundle.outputs) {
  await cp(path, resolve(staging, "dist", basename(path)));
}
for (const path of [".vscodeignore", "README.md", "syntaxes"]) {
  await cp(resolve(root, path), resolve(staging, path), { recursive: true });
}
await cp(resolve(root, "../../LICENSE"), resolve(staging, "LICENSE"));
await copyAssets(staging, { [basename(icon)]: icon });
const changelog = file(resolve(root, "CHANGELOG.md"));
if (await changelog.exists()) {
  await cp(resolve(root, "CHANGELOG.md"), resolve(staging, "CHANGELOG.md"));
}
await writeFile(
  resolve(staging, "package.json"),
  `${JSON.stringify(
    {
      activationEvents: manifest.activationEvents,
      bugs: manifest.bugs,
      categories: manifest.categories,
      contributes: manifest.contributes,
      description: manifest.description,
      displayName: manifest.displayName,
      engines: manifest.engines,
      homepage: manifest.homepage,
      icon: basename(icon),
      keywords: manifest.keywords,
      license: manifest.license,
      main: manifest.main,
      name: "prompts",
      preview: manifest.preview,
      publisher: manifest.publisher,
      repository: manifest.repository,
      version: manifest.version,
    },
    null,
    2
  )}\n`
);
const archive = "prompts.vsix";
await createVSIX({
  baseContentUrl: `https://github.com/Francois-Esquire/foundry/blob/${sha}/tooling/vscode-extension`,
  baseImagesUrl: `https://raw.githubusercontent.com/Francois-Esquire/foundry/${sha}/tooling/vscode-extension`,
  cwd: staging,
  dependencies: false,
  packagePath: resolve(output, archive),
});
const sha256 = createHash("sha256")
  .update(await readFile(resolve(output, archive)))
  .digest("hex");
await writeFile(
  resolve(output, "extension.json"),
  `${JSON.stringify({ archive, clean, name: "prompts", publisher: manifest.publisher, sha, sha256, version: manifest.version }, null, 2)}\n`
);
