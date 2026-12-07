import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Artifacts } from "@foundry/artifacts";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { importModulePackage, Modules } from "@foundry/modules";
import { expect, it } from "vitest";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../../", import.meta.url));

it("builds a valid release from a path containing spaces and non-ASCII characters", {
  timeout: 30_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), "Sheets build é "));
  try {
    await cp(join(root, "src"), join(directory, "src"), { recursive: true });
    for (const name of [
      "package.json",
      "foundry.module.json",
      "tsconfig.json",
    ]) {
      await cp(join(root, name), join(directory, name));
    }
    await symlink(
      join(root, "../../node_modules"),
      join(directory, "node_modules"),
      "dir"
    );
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => key !== "NODE_ENV" && key !== "BUN_ENV"
      )
    );
    await run("bun", ["src/build.ts"], { cwd: directory, env });
    const artifacts = new Artifacts({ store: new MemoryArtifactStore() });
    const version = await importModulePackage({
      artifacts,
      encoded: await readFile(
        join(directory, "dist/sheets.module.json"),
        "utf8"
      ),
      modules: new Modules(),
    });
    expect(version.moduleId).toBe("sheets");
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});
