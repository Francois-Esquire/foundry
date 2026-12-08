import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "vitest";

const RELATIVE_PREFIX = /^\.\//;
const DEVELOPMENT_PATH = /node_modules|fixtures|scripts|media/;

const root = resolve(import.meta.dirname, "../..");
const archive = resolve(root, "dist/prompts.vsix");
const unzip = (...args: string[]) =>
  execFileSync("unzip", [...args], { encoding: "utf8" });

test("the installable VSIX strips dev metadata and packs only runtime and listing files", () => {
  const packaged = JSON.parse(unzip("-p", archive, "extension/package.json"));
  expect(packaged).toMatchObject({
    main: "./dist/extension.cjs",
    name: "prompts",
    publisher: "foundry-sh",
  });
  expect(packaged).not.toHaveProperty("type");
  expect(packaged).not.toHaveProperty("devDependencies");
  expect(packaged).not.toHaveProperty("scripts");
  expect(packaged).not.toHaveProperty("private");
  const files = unzip("-Z1", archive).split("\n");
  for (const grammar of packaged.contributes.grammars) {
    expect(files).toContain(
      `extension/${grammar.path.replace(RELATIVE_PREFIX, "")}`
    );
  }
  expect(files).toContain("extension/dist/extension.cjs");
  expect(files).toContain("extension/dist/server.cjs");
  expect(files).toContain("extension/LICENSE.txt");
  expect(files).toContain("extension/readme.md");
  expect(files.includes("extension/changelog.md")).toBe(
    existsSync(resolve(root, "CHANGELOG.md"))
  );
  expect(files.some((path) => DEVELOPMENT_PATH.test(path))).toBe(false);
});

test("the build record matches the archive digest", () => {
  const record = JSON.parse(
    readFileSync(resolve(root, "dist/extension.json"), "utf8")
  );
  expect(record).toMatchObject({
    archive: "prompts.vsix",
    name: "prompts",
    publisher: "foundry-sh",
    sha256: createHash("sha256").update(readFileSync(archive)).digest("hex"),
  });
});
