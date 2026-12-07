import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { missingExtensionAssets, verifyExtension } from "../extension";

test("attachment adds only missing files and verifies a fully attached release on its own", () => {
  expect(missingExtensionAssets([])).toEqual([
    "prompts.vsix",
    "extension.json",
  ]);
  expect(missingExtensionAssets([{ name: "prompts.vsix" }])).toEqual([
    "extension.json",
  ]);
  expect(
    missingExtensionAssets([
      { name: "extension.json" },
      { name: "prompts.vsix" },
      { name: "notes.txt" },
    ])
  ).toEqual([]);
});

function writeArtifact(
  root: string,
  extension: Record<string, unknown>,
  record: Record<string, unknown> = {}
): string {
  mkdirSync(join(root, "extension"), { recursive: true });
  writeFileSync(
    join(root, "extension/package.json"),
    JSON.stringify(extension)
  );
  rmSync(join(root, "prompts.vsix"), { force: true });
  execFileSync("zip", ["-q", "prompts.vsix", "extension/package.json"], {
    cwd: root,
  });
  const sha256 = createHash("sha256")
    .update(readFileSync(join(root, "prompts.vsix")))
    .digest("hex");
  writeFileSync(
    join(root, "extension.json"),
    JSON.stringify({
      archive: "prompts.vsix",
      clean: true,
      name: "prompts",
      publisher: "foundry-sh",
      sha: "a".repeat(40),
      sha256,
      version: "0.0.1",
      ...record,
    })
  );
  return sha256;
}

test("extension promotion rejects mismatched identity, dirty builds, and tampered VSIX bytes", () => {
  const root = mkdtempSync(join(tmpdir(), "extension-release-"));
  const sha = "a".repeat(40);
  const identity = {
    name: "prompts",
    publisher: "foundry-sh",
    version: "0.0.1",
  };
  try {
    const sha256 = writeArtifact(root, identity);
    expect(verifyExtension(root, "0.0.1", sha)).toBe(sha256);
    expect(() => verifyExtension(root, "0.0.2", sha)).toThrow("does not match");
    expect(() => verifyExtension(root, "0.0.1", "b".repeat(40))).toThrow(
      "does not match"
    );
    writeFileSync(join(root, "prompts.vsix"), "tampered");
    expect(() => verifyExtension(root, "0.0.1", sha)).toThrow("digest changed");

    writeArtifact(root, identity, { clean: false });
    expect(() => verifyExtension(root, "0.0.1", sha)).toThrow(
      "uncommitted sources"
    );
    writeArtifact(root, { ...identity, name: "other" });
    expect(() => verifyExtension(root, "0.0.1", sha)).toThrow("VSIX identity");
    writeArtifact(root, { ...identity, version: "0.0.2" });
    expect(() => verifyExtension(root, "0.0.1", sha)).toThrow("VSIX identity");
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
