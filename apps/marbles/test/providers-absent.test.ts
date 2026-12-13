import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { claudeCode } from "~/providers/claude-code";
import { codex } from "~/providers/codex";
import { pi } from "~/providers/pi";

vi.mock("~/providers/installed", () => ({
  providerInstalled: () => false,
}));

it("disables Claude Code when the Agent SDK is absent while Codex and Pi remain CLI-driven", async () => {
  const root = mkdtempSync(join(tmpdir(), "marbles-no-adapters-"));
  try {
    for (const name of ["claude", "codex", "pi"]) {
      writeFileSync(join(root, name), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    }
    const env = { PATH: root };
    expect(claudeCode.detect?.({ env })).toBeNull();
    const claudeInstance = claudeCode.create({
      env,
      id: claudeCode.id,
      models: [{ id: "test", kind: "text", modelId: "test" }],
      scope: "machine",
      settings: {},
    });
    expect(claudeInstance.provider.available).toBe(false);
    expect(
      await claudeCode.list?.({
        env,
        settings: {},
        signal: new AbortController().signal,
      })
    ).toEqual([]);
    await claudeInstance.provider.dispose?.();

    for (const plugin of [codex, pi]) {
      expect(plugin.detect?.({ env })).not.toBeNull();
      const instance = plugin.create({
        env,
        id: plugin.id,
        models: [{ id: "test", kind: "text", modelId: "test" }],
        scope: "machine",
        settings: {},
      });
      expect(instance.provider.available).toBe(true);
      await instance.provider.dispose?.();
    }
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
