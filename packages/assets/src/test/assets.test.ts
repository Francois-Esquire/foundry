import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assetRepositoryPath, icons } from "@foundry/assets";
import { assetPath, assetsIn, copyAssets } from "@foundry/assets/node";
import { publicAssets } from "@foundry/assets/node/vite";
import { build } from "vite";
import { expect, test } from "vitest";

test("stage selected assets and refresh stale copies without touching other files", async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), "foundry-assets-"));
  onTestFinished(() => rm(root, { force: true, recursive: true }));
  const sample = "examples/marbles/pre-push.ts";
  const files = { ...icons, "samples/review.ts": sample } as const;
  expect(assetsIn("examples/marbles")["pre-push.ts"]).toBe(sample);
  await copyAssets(root, files);
  const copy = join(root, "samples/review.ts");
  const original = await readFile(assetPath(sample), "utf8");
  expect(original).toContain("export const prePush");
  expect(assetRepositoryPath(sample)).toBe(
    "packages/assets/examples/marbles/pre-push.ts"
  );
  expect(await readFile(copy, "utf8"), "initial copy").toBe(original);
  await writeFile(copy, "stale");
  await copyAssets(root, { "samples/review.ts": sample });
  expect(await readFile(copy, "utf8"), "refreshed copy").toBe(original);
  expect(
    await readFile(join(root, "apple-touch-icon.png")),
    "unrelated icon"
  ).toEqual(await readFile(assetPath(icons["apple-touch-icon.png"])));
  expect((await readdir(root)).sort()).toEqual([
    "apple-touch-icon.png",
    "favicon.ico",
    "favicon.svg",
    "samples",
  ]);
});

test("Vite emits only requested public files at stable paths", async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), "foundry-vite-"));
  onTestFinished(() => rm(root, { force: true, recursive: true }));
  await writeFile(
    join(root, "index.html"),
    "<!doctype html><title>Assets</title>"
  );
  await build({
    configFile: false,
    logLevel: "silent",
    plugins: [publicAssets({ "brand/mark.svg": "brand/foundry.svg" })],
    root,
  });
  const output = join(root, "dist");
  expect((await readdir(output)).sort()).toEqual(["brand", "index.html"]);
  expect(await readFile(join(output, "brand/mark.svg"), "utf8")).toBe(
    await readFile(assetPath("brand/foundry.svg"), "utf8")
  );
});

test("Blume can include a complete multi-file example with its relative imports", async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), "foundry-includes-"));
  onTestFinished(() => rm(root, { force: true, recursive: true }));
  const examples = join(root, "_shared/marbles");
  await copyAssets(examples, assetsIn("examples/marbles"));
  const factory = join(examples, "use-cases/software-factory");
  expect(await readFile(join(factory, "factory.ts"), "utf8")).toContain(
    'from "./_factory/build"'
  );
  expect(await readFile(join(factory, "_factory/build.ts"), "utf8")).toBe(
    await readFile(
      assetPath(
        "examples/marbles/use-cases/software-factory/_factory/build.ts"
      ),
      "utf8"
    )
  );
});
