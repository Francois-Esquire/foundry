import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import packageJson from "../../package.json";

const execute = promisify(execFile);

describe("the package", () => {
  it("publishes explicit subpaths, each resolving to files that exist", () => {
    const entries = Object.entries(packageJson.exports);
    expect(
      entries.map(([key]) => key).filter((key) => key.includes("*")),
      "no wildcards"
    ).toEqual([]);
    for (const [key, target] of entries) {
      for (const path of Object.values(target)) {
        expect(
          existsSync(resolve(import.meta.dirname, "../..", path)),
          `${key}: ${path}`
        ).toBe(true);
      }
    }
  });

  it("loads its portable entries and container contracts with only core, lib and Zod installed", async () => {
    const root = await mkdtemp(join(tmpdir(), "sandbox-optional-providers-"));
    try {
      await cp(join(import.meta.dirname, ".."), join(root, "src"), {
        filter: (source) =>
          !source.startsWith(import.meta.dirname) ||
          source === import.meta.dirname ||
          source.startsWith(join(import.meta.dirname, "helpers")),
        recursive: true,
      });
      await mkdir(join(root, "node_modules/@foundry"), { recursive: true });
      const require = createRequire(import.meta.url);
      await symlink(
        dirname(dirname(require.resolve("@foundry/core/storage"))),
        join(root, "node_modules/@foundry/core"),
        "dir"
      );
      await symlink(
        dirname(dirname(require.resolve("@foundry/lib/paths"))),
        join(root, "node_modules/@foundry/lib"),
        "dir"
      );
      await symlink(
        dirname(require.resolve("zod/package.json")),
        join(root, "node_modules/zod"),
        "dir"
      );
      await execute(
        "bun",
        [
          "--no-install",
          "--eval",
          `import assert from "node:assert/strict";
import { sandboxFromAdapter } from "./src/index.ts";
import { createSandboxToolkit } from "./src/tools/index.ts";
import { createContainers, prepareSandboxProcess } from "./src/node/index.ts";
import { MemoryContainerStore } from "./src/store/memory.ts";
import "./src/test/helpers/fake-driver.ts";
for (const peer of ["just-bash", "microsandbox"]) {
  assert.throws(() => Bun.resolveSync(peer, process.cwd()));
}
assert.equal(typeof sandboxFromAdapter, "function");
assert.equal(typeof createSandboxToolkit, "function");
assert.equal(typeof createContainers, "function");
assert.equal(typeof prepareSandboxProcess, "function");
assert.equal(typeof MemoryContainerStore, "function");`,
        ],
        { cwd: root, timeout: 10_000 }
      );
      const program = ts.createProgram(
        [
          join(root, "src/index.ts"),
          join(root, "src/tools/index.ts"),
          join(root, "src/store/memory.ts"),
        ],
        {
          module: ts.ModuleKind.ESNext,
          moduleResolution: ts.ModuleResolutionKind.Bundler,
          noEmit: true,
          strict: true,
          target: ts.ScriptTarget.ESNext,
          types: [],
        }
      );
      expect(
        ts
          .getPreEmitDiagnostics(program)
          .map((diagnostic) =>
            ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")
          ),
        "typechecks"
      ).toEqual([]);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  }, 60_000);
});
