import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  inspectWorkspaceConfig,
  updateWorkspaceConfig,
  workspaceIndexPath,
} from "~/workspace/config-file";
import { createStarter } from "~/workspace/create";
import { renderIndexConfig } from "~/workspace/templates";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "marbles-config-file-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { force: true, recursive: true }))
  );
});

describe("workspace config file", () => {
  it("scaffolds starter + index.ts, resolves inheritance, and updates/inherits cleanly", async () => {
    const dir = await makeTempDir();
    const sourceDir = join(dir, ".foundry", "marbles");

    // 1. Before directory exists: workspaceIndexPath points to index.ts and inspect is editable
    const expectedIndex = join(sourceDir, "index.ts");
    expect(workspaceIndexPath(sourceDir), "before create").toBe(expectedIndex);
    const beforeCreate = inspectWorkspaceConfig({
      configPath: sourceDir,
      globalDefaults: { sandbox: true },
      workspaceName: "demo",
    });
    expect(beforeCreate, "inspect missing index.ts").toEqual({
      configPath: sourceDir,
      editable: true,
      exists: false,
      indexPath: expectedIndex,
      overrides: {},
      sandbox: { source: "global", value: true },
      workspaceName: "demo",
      worktree: { source: "default", value: false },
    });

    // 2. createStarter scaffolds both <name>.ts and index.ts
    const starterFile = await createStarter(sourceDir, {
      instructions: "",
      name: "hello",
    });
    expect(starterFile, "starter file path").toBe(join(sourceDir, "hello.ts"));
    expect(await readFile(expectedIndex, "utf8"), "scaffolded index.ts").toBe(
      renderIndexConfig()
    );

    // 3. Inspect after scaffolding: exists=true, inherits global & default
    const afterScaffold = inspectWorkspaceConfig({
      configPath: sourceDir,
      globalDefaults: { sandbox: true, worktree: true },
      workspaceName: "demo",
    });
    expect(afterScaffold, "inspect scaffolded index.ts").toEqual({
      configPath: sourceDir,
      editable: true,
      exists: true,
      indexPath: expectedIndex,
      overrides: {},
      sandbox: { source: "global", value: true },
      workspaceName: "demo",
      worktree: { source: "global", value: true },
    });

    // 4. Set workspace overrides (sandbox=false overrides global true, worktree=true)
    const firstUpdate = await updateWorkspaceConfig(sourceDir, {
      sandbox: false,
      worktree: true,
    });
    expect(firstUpdate, "first update result").toEqual({
      created: false,
      path: expectedIndex,
    });
    expect(await readFile(expectedIndex, "utf8"), "after setting both").toBe(
      renderIndexConfig({ sandbox: false, worktree: true })
    );

    const afterOverride = inspectWorkspaceConfig({
      configPath: sourceDir,
      globalDefaults: { sandbox: true, worktree: false },
      workspaceName: "demo",
    });
    expect(afterOverride.sandbox, "workspace overrides global sandbox").toEqual(
      {
        source: "workspace",
        value: false,
      }
    );
    expect(
      afterOverride.worktree,
      "workspace overrides global worktree"
    ).toEqual({
      source: "workspace",
      value: true,
    });
    expect(afterOverride.overrides, "recorded overrides").toEqual({
      sandbox: false,
      worktree: true,
    });

    // 5. Flip sandbox to true and reset worktree to inherit
    await updateWorkspaceConfig(sourceDir, {
      sandbox: true,
      worktree: "inherit",
    });
    expect(await readFile(expectedIndex, "utf8"), "after flip + inherit").toBe(
      renderIndexConfig({ sandbox: true })
    );
    const afterPartialInherit = inspectWorkspaceConfig({
      configPath: sourceDir,
      globalDefaults: { worktree: true },
      workspaceName: "demo",
    });
    expect(afterPartialInherit.sandbox, "sandbox updated").toEqual({
      source: "workspace",
      value: true,
    });
    expect(
      afterPartialInherit.worktree,
      "worktree fell back to global"
    ).toEqual({
      source: "global",
      value: true,
    });

    // 6. Reset sandbox to inherit -> collapses cleanly back to defineConfig({})
    await updateWorkspaceConfig(sourceDir, { sandbox: "inherit" });
    expect(
      await readFile(expectedIndex, "utf8"),
      "after resetting all keys"
    ).toBe(renderIndexConfig());
  });

  it("never clobbers an existing index.ts or index.tsx when scaffolding a starter", async () => {
    const dir = await makeTempDir();
    const tsDir = join(dir, "with-ts");
    const tsxDir = join(dir, "with-tsx");
    const customIndex =
      'import { defineConfig } from "@foundry.sh/marbles";\n\n// custom\nexport default defineConfig({ sandbox: true });\n';

    await updateWorkspaceConfig(tsDir, { sandbox: true });
    await writeFile(join(tsDir, "index.ts"), customIndex, "utf8");
    await createStarter(tsDir, { instructions: "", name: "alpha" });
    expect(
      await readFile(join(tsDir, "index.ts"), "utf8"),
      "existing index.ts preserved"
    ).toBe(customIndex);

    await createStarter(tsxDir, { instructions: "", name: "first" });
    await rm(join(tsxDir, "index.ts"));
    await writeFile(join(tsxDir, "index.tsx"), customIndex, "utf8");
    await createStarter(tsxDir, { instructions: "", name: "second" });
    expect(workspaceIndexPath(tsxDir), "resolves existing index.tsx").toBe(
      join(tsxDir, "index.tsx")
    );
    expect(
      await readFile(join(tsxDir, "index.tsx"), "utf8"),
      "existing index.tsx preserved"
    ).toBe(customIndex);
    await expect(
      readFile(join(tsxDir, "index.ts"), "utf8"),
      "does not create duplicate index.ts alongside index.tsx"
    ).rejects.toThrow();
  });

  it("creates missing index.ts via updateWorkspaceConfig and handles single-file sources", async () => {
    const dir = await makeTempDir();
    const missingSourceDir = join(dir, "fresh", ".foundry", "marbles");

    const created = await updateWorkspaceConfig(missingSourceDir, {
      sandbox: true,
      worktree: "inherit",
    });
    expect(created, "created missing index.ts").toEqual({
      created: true,
      path: join(missingSourceDir, "index.ts"),
    });
    expect(
      await readFile(created.path, "utf8"),
      "created content omits inherit keys"
    ).toBe(renderIndexConfig({ sandbox: true }));

    // Single-file source (not index.*)
    const singleFile = join(dir, "marbles.config.ts");
    await writeFile(singleFile, "export {};\n", "utf8");
    expect(
      workspaceIndexPath(singleFile),
      "single-file returns null"
    ).toBeNull();
    const singleInspection = inspectWorkspaceConfig({
      configPath: singleFile,
      globalDefaults: { sandbox: true },
      workspaceName: "single",
    });
    expect(singleInspection.editable, "single-file not editable").toBe(false);
    expect(singleInspection.editableReason, "single-file reason").toBeTruthy();
    expect(
      singleInspection.sandbox,
      "single-file still resolves global"
    ).toEqual({ source: "global", value: true });
    await expect(
      updateWorkspaceConfig(singleFile, { sandbox: false }),
      "refuses single-file update"
    ).rejects.toThrow("single-file");
  });

  it("preserves imports, comments, pools, include/exclude, and nested sandbox keys during edits", async () => {
    const dir = await makeTempDir();
    const sourceDir = join(dir, "rich");
    const indexPath = join(sourceDir, "index.ts");
    const richConfig = [
      'import { defineConfig } from "@foundry.sh/marbles";',
      'import { claudeCode } from "@foundry.sh/marbles/providers/claude-code";',
      "",
      "// export default defineConfig({ sandbox: false }) -- commented out",
      'const note = "export default { worktree: true }";',
      "",
      "export default defineConfig({",
      "  // Workspace discovery rules",
      '  include: ["workflows/**/*.ts"],',
      '  exclude: ["**/*.draft.ts"],',
      "  pools: {",
      "    default: 2,",
      "    sandbox: 4,",
      "  },",
      "  providers: [claudeCode()],",
      "  /* inline comment */ sandbox: false, // keep comment on update",
      "});",
      "",
    ].join("\n");

    await createStarter(sourceDir, { instructions: "", name: "task" });
    await writeFile(indexPath, richConfig, "utf8");

    const inspected = inspectWorkspaceConfig({
      configPath: sourceDir,
      workspaceName: "rich",
    });
    expect(inspected.editable, "rich config is editable").toBe(true);
    expect(inspected.overrides, "reads top-level sandbox only").toEqual({
      sandbox: false,
    });

    // Update sandbox=true and insert worktree=true
    await updateWorkspaceConfig(sourceDir, { sandbox: true, worktree: true });
    const afterUpdate = await readFile(indexPath, "utf8");
    expect(afterUpdate, "preserves imports").toContain(
      'import { claudeCode } from "@foundry.sh/marbles/providers/claude-code";'
    );
    expect(afterUpdate, "preserves comments").toContain(
      "// Workspace discovery rules"
    );
    expect(afterUpdate, "preserves include/exclude").toContain(
      'include: ["workflows/**/*.ts"],'
    );
    expect(afterUpdate, "preserves nested pools.sandbox").toContain(
      "    sandbox: 4,"
    );
    expect(afterUpdate, "updates sandbox value in place").toContain(
      "/* inline comment */ sandbox: true, // keep comment on update"
    );
    expect(afterUpdate, "inserts worktree").toContain("  worktree: true,");

    // Reset both to inherit -> preserves all other properties and comments
    await updateWorkspaceConfig(sourceDir, {
      sandbox: "inherit",
      worktree: "inherit",
    });
    const afterInherit = await readFile(indexPath, "utf8");
    expect(afterInherit, "keeps include").toContain(
      'include: ["workflows/**/*.ts"],'
    );
    expect(afterInherit, "keeps nested sandbox pool").toContain(
      "    sandbox: 4,"
    );
    expect(
      inspectWorkspaceConfig({
        configPath: sourceDir,
        workspaceName: "rich",
      }).overrides,
      "overrides cleared"
    ).toEqual({});
  });

  it("supports plain object default exports and single-line objects", async () => {
    const dir = await makeTempDir();
    const plainDir = join(dir, "plain");
    const indexPath = join(plainDir, "index.ts");
    await createStarter(plainDir, { instructions: "", name: "demo" });
    await writeFile(
      indexPath,
      "export default { pools: { default: 1 }, sandbox: true };\n",
      "utf8"
    );

    expect(
      inspectWorkspaceConfig({ configPath: plainDir, workspaceName: "plain" })
        .overrides,
      "reads plain object export"
    ).toEqual({ sandbox: true });

    await updateWorkspaceConfig(plainDir, {
      sandbox: "inherit",
      worktree: true,
    });
    const updated = await readFile(indexPath, "utf8");
    expect(updated, "single-line edit stays valid").toBe(
      "export default { pools: { default: 1 }, worktree: true };\n"
    );
  });

  it("refuses non-static default exports, spread objects, and complex non-boolean sandbox/worktree configs", async () => {
    const dir = await makeTempDir();
    const cases: readonly {
      readonly content: string;
      readonly name: string;
    }[] = [
      {
        content:
          'import { defineConfig } from "@foundry.sh/marbles";\nconst base = { sandbox: true };\nexport default defineConfig(base);\n',
        name: "dynamic-arg",
      },
      {
        content:
          'import { defineConfig } from "@foundry.sh/marbles";\nconst base = {};\nexport default defineConfig({ ...base, sandbox: true });\n',
        name: "spread-object",
      },
      {
        content:
          'import { defineConfig } from "@foundry.sh/marbles";\nexport default defineConfig({\n  worktree: { branch: "feat/custom", cleanup: "on-success" },\n});\n',
        name: "complex-worktree",
      },
      {
        content:
          'import { defineConfig } from "@foundry.sh/marbles";\nexport default defineConfig({\n  sandbox: { image: "node:22" },\n});\n',
        name: "complex-sandbox",
      },
      {
        content: "export const helper = 1;\n",
        name: "no-default-export",
      },
    ];

    for (const testCase of cases) {
      const caseDir = join(dir, testCase.name);
      await createStarter(caseDir, { instructions: "", name: "step1" });
      const indexPath = join(caseDir, "index.ts");
      await writeFile(indexPath, testCase.content, "utf8");

      const inspection = inspectWorkspaceConfig({
        configPath: caseDir,
        workspaceName: testCase.name,
      });
      expect(inspection.editable, `${testCase.name}: editable=false`).toBe(
        false
      );
      expect(
        inspection.editableReason,
        `${testCase.name}: has editableReason`
      ).toBeTruthy();

      await expect(
        updateWorkspaceConfig(caseDir, { sandbox: true }),
        `${testCase.name}: update refuses`
      ).rejects.toThrow();
      expect(
        await readFile(indexPath, "utf8"),
        `${testCase.name}: file untouched after refusal`
      ).toBe(testCase.content);
    }
  });
});
