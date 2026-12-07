import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, expect, it } from "vitest";
import { stripBunNodeShim } from "./helpers";

describe("stripBunNodeShim", () => {
  it("strips directories whose node binary resolves to Bun while preserving real Node and being a no-op outside Bun", () => {
    const root = mkdtempSync(join(tmpdir(), "bun-node-shim-"));
    try {
      const bunDir = join(root, "bun-bin");
      const shimDir = join(root, "shim");
      const realNodeDir = join(root, "node-bin");
      const otherDir = join(root, "other");
      for (const dir of [bunDir, shimDir, realNodeDir, otherDir]) {
        mkdirSync(dir, { recursive: true });
      }
      const nodeName = process.platform === "win32" ? "node.exe" : "node";
      const fakeBun = join(bunDir, "bun");
      writeFileSync(fakeBun, "#!/bin/sh\n");
      symlinkSync(fakeBun, join(shimDir, nodeName));
      writeFileSync(join(realNodeDir, nodeName), "#!/bin/sh\n");

      const originalPath = [shimDir, realNodeDir, otherDir].join(delimiter);

      const nodeEnv: NodeJS.ProcessEnv = { PATH: originalPath };
      stripBunNodeShim({ env: nodeEnv, execPath: fakeBun, isBun: false });
      expect(nodeEnv.PATH).toBe(originalPath);

      const bunEnv: NodeJS.ProcessEnv = { PATH: originalPath };
      stripBunNodeShim({ env: bunEnv, execPath: fakeBun, isBun: true });
      expect(bunEnv.PATH).toBe([realNodeDir, otherDir].join(delimiter));
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });
});
