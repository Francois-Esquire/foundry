import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  composeModuleStarter,
  MODULE_STARTER_ID,
  MODULE_TEMPLATE_FORMAT,
  ModuleStarterError,
} from "@foundry/module-template";
import {
  admitModuleSource,
  parseModuleManifestSourceText,
} from "@foundry/modules";
import { buildModuleSdkPack, type ModuleSdkPack } from "@foundry/modules/sdk";
import { describe, expect, it } from "vitest";

import { readTemplateFiles } from "../../scripts/emit-template";
import { MODULE_TEMPLATE_FILES } from "../files.generated";

const execute = promisify(execFile);
const SHA256_HEX = /^[0-9a-f]{64}$/;
const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../.."
);
const BIOME_BIN = path.join(REPO_ROOT, "node_modules/.bin/biome");

function fileOf(files: Readonly<Record<string, string>>, filePath: string) {
  const value = files[filePath];
  if (value === undefined) {
    throw new Error(`Starter workspace is missing ${filePath}`);
  }
  return value;
}

function jsonOf<T>(files: Readonly<Record<string, string>>, filePath: string) {
  return JSON.parse(fileOf(files, filePath)) as T;
}

describe("Module starter template", () => {
  it("hydrates project identity, Biome config, and SDK files into a valid workspace", async () => {
    const sdk = await buildModuleSdkPack();
    const files = await composeModuleStarter({
      id: "weather-module",
      name: 'Weather "Pro" Module',
      sdk,
    });

    expect(
      () => admitModuleSource(files),
      "admitted as Module source"
    ).not.toThrow();

    const manifest = parseModuleManifestSourceText(
      fileOf(files, "foundry.module.json")
    );
    expect(manifest.views.home, "manifest home view").toEqual({
      path: "/",
      title: 'Weather "Pro" Module',
    });
    expect(manifest.program.entry, "program entry").toBe(
      "outputs/packages/server/dist/index.js"
    );

    const rootPackage = jsonOf<{
      devDependencies: Record<string, string>;
      name: string;
      scripts: Record<string, string>;
      workspaces: string[];
    }>(files, "package.json");
    expect(rootPackage.name, "root package name").toBe("weather-module");
    expect(rootPackage.workspaces, "workspaces").toEqual(["packages/*"]);
    expect(rootPackage.devDependencies["@biomejs/biome"], "pinned Biome").toBe(
      "2.5.12"
    );
    expect(rootPackage.devDependencies.typescript, "TypeScript 6").toBe(
      "^6.0.3"
    );
    for (const removed of [
      "@eslint/js",
      "eslint",
      "prettier",
      "typescript-eslint",
    ]) {
      expect(
        rootPackage.devDependencies[removed],
        `${removed} removed`
      ).toBeUndefined();
    }
    expect(rootPackage.scripts, "Biome root scripts").toMatchObject({
      check: "biome check . && turbo run typecheck",
      format: "biome format .",
      "format:fix": "biome format --write .",
      lint: "biome lint .",
      "lint:fix": "biome lint --write .",
      validate: "bun run format:fix && bun run check && bun run build",
    });

    expect(files["eslint.config.js"], "no eslint config").toBeUndefined();
    expect(files[".prettierignore"], "no prettier ignore").toBeUndefined();

    const biomeConfig = jsonOf<{
      files: { includes: string[] };
      linter: { enabled: boolean; rules: { preset: string } };
    }>(files, "biome.jsonc");
    expect(biomeConfig.linter, "Biome recommended preset").toEqual({
      enabled: true,
      rules: { preset: "recommended" },
    });
    expect(biomeConfig.files.includes, "Biome ignores").toEqual(
      expect.arrayContaining([
        "!!**/.tmp",
        "!!**/.turbo",
        "!!**/dist",
        "!!**/generated",
        "!!**/node_modules",
        "!!**/packages/module-sdk",
      ])
    );

    const appPackage = jsonOf<{
      name: string;
      scripts: Record<string, string>;
    }>(files, "packages/app/package.json");
    expect(appPackage.name, "app package name").toBe("weather-module-app");
    expect(appPackage.scripts, "app Biome scripts").toMatchObject({
      check: "biome check .",
      format: "biome format .",
      "format:fix": "biome format --write .",
      lint: "biome lint .",
      "lint:fix": "biome lint --write .",
    });

    expect(fileOf(files, "README.md"), "README title").toContain(
      '# Weather "Pro" Module\n'
    );
    expect(
      fileOf(files, "packages/app/src/App.tsx"),
      "escaped App title"
    ).toContain('const MODULE_NAME = "Weather \\"Pro\\" Module";');

    for (const [sdkPath, content] of Object.entries(sdk.files)) {
      expect(
        files[`packages/module-sdk/${sdkPath}`],
        `injected SDK ${sdkPath}`
      ).toBe(content);
    }
    const sdkPackage = jsonOf<{ scripts: Record<string, string> }>(
      files,
      "packages/module-sdk/package.json"
    );
    expect(sdkPackage.scripts.lint, "SDK lint uses Biome").toContain("biome");
    expect(sdkPackage.scripts.format, "SDK format uses Biome").toContain(
      "biome"
    );

    const provenance = jsonOf<{
      format: string;
      sdk: { digest: string; version: string };
      template: { digest: string; id: string };
    }>(files, ".foundry/provenance.json");
    expect(provenance, "provenance").toEqual({
      format: MODULE_TEMPLATE_FORMAT,
      sdk: { digest: sdk.digest, version: sdk.version },
      template: {
        digest: expect.stringMatching(SHA256_HEX),
        id: MODULE_STARTER_ID,
      },
    });

    const renamed = await composeModuleStarter({
      id: "weather-module",
      name: "Weather Module",
      packageName: "@acme/weather",
      sdk,
    });
    expect(
      jsonOf<{ name: string }>(renamed, "package.json").name,
      "custom packageName"
    ).toBe("@acme/weather");
    expect(
      jsonOf<{ name: string }>(renamed, "packages/app/package.json").name,
      "custom app packageName"
    ).toBe("@acme/weather-app");
    expect(
      jsonOf<{ template: { digest: string } }>(
        renamed,
        ".foundry/provenance.json"
      ).template.digest,
      "stable template digest"
    ).toBe(provenance.template.digest);
  });

  it("materializes a workspace that passes Biome check cleanly", async () => {
    const sdk = await buildModuleSdkPack();
    const files = await composeModuleStarter({
      id: "module-starter-check",
      name: "Starter Check",
      sdk,
    });
    const workspaceRoot = await mkdtemp(
      path.join(tmpdir(), "foundry-module-template-")
    );
    try {
      await Promise.all(
        Object.entries(files).map(async ([relativePath, content]) => {
          const target = path.join(workspaceRoot, relativePath);
          await mkdir(path.dirname(target), { recursive: true });
          await writeFile(target, content, "utf8");
        })
      );

      const { stdout } = await execute(BIOME_BIN, ["check", "."], {
        cwd: workspaceRoot,
      });
      expect(stdout, "root biome check").toContain("Checked");

      await expect(
        execute(BIOME_BIN, ["check", "--no-errors-on-unmatched", "."], {
          cwd: path.join(workspaceRoot, "packages/module-sdk"),
        }),
        "sdk biome check"
      ).resolves.toBeDefined();
    } finally {
      await rm(workspaceRoot, { force: true, recursive: true });
    }
  });

  it("keeps the bundled template map in byte-for-byte sync with template/", async () => {
    const onDisk = await readTemplateFiles();
    expect(MODULE_TEMPLATE_FILES).toEqual(onDisk);
  });

  it("refuses invalid project identity and invalid or tampered SDK packs", async () => {
    const sdk = await buildModuleSdkPack();
    const cases: {
      readonly input: {
        readonly id: string;
        readonly name: string;
        readonly packageName?: string;
        readonly sdk: ModuleSdkPack;
      };
      readonly label: string;
      readonly message: string;
    }[] = [
      {
        input: { id: "Bad_Id", name: "Valid", sdk },
        label: "invalid id",
        message: "Invalid Module project id",
      },
      {
        input: { id: "valid-id", name: "   ", sdk },
        label: "empty display name",
        message: "display name must not be empty",
      },
      {
        input: {
          id: "valid-id",
          name: "Valid",
          packageName: "Invalid Name",
          sdk,
        },
        label: "invalid package name",
        message: "Invalid Module package name",
      },
      {
        input: {
          id: "valid-id",
          name: "Valid",
          sdk: { ...sdk, digest: "0".repeat(64) },
        },
        label: "tampered SDK digest",
        message: "digest does not match",
      },
      {
        input: {
          id: "valid-id",
          name: "Valid",
          sdk: { ...sdk, packageName: "@other/sdk" },
        },
        label: "renamed SDK package",
        message: "SDK package must be named",
      },
    ];

    for (const testCase of cases) {
      await expect(
        composeModuleStarter(testCase.input),
        testCase.label
      ).rejects.toThrow(ModuleStarterError);
      await expect(
        composeModuleStarter(testCase.input),
        testCase.label
      ).rejects.toThrow(testCase.message);
    }
  });
});
