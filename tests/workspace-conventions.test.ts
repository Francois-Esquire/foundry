import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import {
  APPS_DIR,
  DEPENDENCY_FIELDS,
  PACKAGES_DIR,
  packageDirs,
  REPO_ROOT,
  readManifest,
  sourceFiles,
  workspaceDirs,
} from "./helpers/scan";

const BUN_TEST_PATTERN = /\bbun\s+test\b/;
const VITEST_CONFIG_FILE_PATTERN = /^vitest\..+\.[cm]?[jt]s$/;
const PRIMARY_VITEST_CONFIG_PATTERN = /^vitest\.config\.[cm]?[jt]s$/;
const VITEST_CONFIG_FLAG_PATTERN = /--config(?:\s+|=)(\S+)/g;
const FLOATING_EXEC_PATTERN = /\b(?:bunx|npx)\b/;

function isSecondaryVitestConfig(filePath: string): boolean {
  const name = basename(filePath.replace(/^["']|["']$/g, ""));
  return (
    VITEST_CONFIG_FILE_PATTERN.test(name) &&
    !PRIMARY_VITEST_CONFIG_PATTERN.test(name)
  );
}
const BUN_INSTALL_CALL_PATTERN =
  /["']bun["']\s*,\s*\[([^\]]*["']install["'][^\]]*)\]/g;
const CLEAN_FORBIDDEN_SEGMENT =
  /(?:^|\s)(?:\.\/)?(?:\.env\S*|node_modules|src)(?:\/|\s|$)/;
const TEST_FILE_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

const ALLOWED_CLEAN_SCRIPTS: Readonly<Record<string, string>> = {
  "apps/marbles": "src/database/migrations/bundled.ts",
};

const ALL_WORKSPACES = workspaceDirs();

describe("workspace manifest, script, and repository conventions", () => {
  it("defines a typecheck script in every workspace with a tsconfig.json", () => {
    const violations = ALL_WORKSPACES.filter(
      (dir) =>
        existsSync(join(dir, "tsconfig.json")) &&
        readManifest(dir).scripts?.typecheck === undefined
    ).map((dir) => `${relative(REPO_ROOT, dir)}: missing "typecheck" script`);
    expect(violations).toEqual([]);
  });

  it("uses Vitest for all test scripts (never bun test)", () => {
    const violations: string[] = [];
    for (const dir of [REPO_ROOT, ...ALL_WORKSPACES]) {
      const manifest = readManifest(dir);
      for (const [name, script] of Object.entries(manifest.scripts ?? {})) {
        if (BUN_TEST_PATTERN.test(script)) {
          violations.push(
            `${relative(REPO_ROOT, dir) || "."} scripts.${name}: uses "bun test"`
          );
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("keeps at most one vitest.config.ts per workspace (use test.projects for specialized suites)", () => {
    const violations: string[] = [];
    for (const dir of [REPO_ROOT, ...ALL_WORKSPACES]) {
      const rel = relative(REPO_ROOT, dir) || ".";
      for (const entry of readdirSync(dir)) {
        if (isSecondaryVitestConfig(entry)) {
          violations.push(
            `${rel}/${entry}: use test.projects in vitest.config.ts instead of extra Vitest config files`
          );
        }
      }
      const manifest = readManifest(dir);
      for (const [name, script] of Object.entries(manifest.scripts ?? {})) {
        for (const match of script.matchAll(VITEST_CONFIG_FLAG_PATTERN)) {
          const target = match[1] ?? "";
          if (isSecondaryVitestConfig(target)) {
            violations.push(
              `${rel} scripts.${name}: use --project <name> instead of --config ${target}`
            );
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("uses no floating bunx/npx downloads in scripts or CI workflows", () => {
    const violations: string[] = [];
    for (const dir of [REPO_ROOT, ...ALL_WORKSPACES]) {
      const manifest = readManifest(dir);
      for (const [name, script] of Object.entries(manifest.scripts ?? {})) {
        if (FLOATING_EXEC_PATTERN.test(script)) {
          violations.push(
            `${relative(REPO_ROOT, dir) || "."} scripts.${name}: ${script}`
          );
        }
      }
    }

    const workflowsDir = join(REPO_ROOT, ".github/workflows");
    if (existsSync(workflowsDir)) {
      for (const entry of readdirSync(workflowsDir)) {
        if (!(entry.endsWith(".yml") || entry.endsWith(".yaml"))) {
          continue;
        }
        const path = join(workflowsDir, entry);
        const lines = readFileSync(path, "utf8").split("\n");
        for (const [index, line] of lines.entries()) {
          if (
            !line.trimStart().startsWith("#") &&
            FLOATING_EXEC_PATTERN.test(line)
          ) {
            violations.push(`.github/workflows/${entry}:${index + 1}: ${line}`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("forbids online or script-running bun install calls in tests", () => {
    const violations: string[] = [];
    for (const dir of ALL_WORKSPACES) {
      for (const file of sourceFiles(dir)) {
        if (!TEST_FILE_PATTERN.test(file)) {
          continue;
        }
        const content = readFileSync(file, "utf8");
        for (const match of content.matchAll(BUN_INSTALL_CALL_PATTERN)) {
          const args = match[1] ?? "";
          const isolated =
            args.includes("--offline") || args.includes("--registry=");
          if (!(isolated && args.includes("--ignore-scripts"))) {
            violations.push(
              `${relative(REPO_ROOT, file)}: bun install must be offline/local-registry and pass --ignore-scripts`
            );
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("keeps dependency ranges explicit (no catalog:, latest, or *)", () => {
    const violations: string[] = [];
    for (const dir of [REPO_ROOT, ...ALL_WORKSPACES]) {
      const manifest = readManifest(dir);
      const label = relative(REPO_ROOT, dir) || ".";
      for (const field of DEPENDENCY_FIELDS) {
        for (const [dep, range] of Object.entries(manifest[field] ?? {})) {
          if (
            range.startsWith("catalog:") ||
            range === "latest" ||
            range === "*"
          ) {
            violations.push(`${label} ${field}.${dep}: "${range}"`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("keeps clean scripts scoped to named generated directories", () => {
    const violations: string[] = [];
    for (const dir of [REPO_ROOT, ...ALL_WORKSPACES]) {
      const rel = relative(REPO_ROOT, dir) || ".";
      const script = readManifest(dir).scripts?.clean;
      if (!script) {
        continue;
      }
      const allowed = ALLOWED_CLEAN_SCRIPTS[rel];
      const sanitized = allowed ? script.replaceAll(allowed, "") : script;
      if (CLEAN_FORBIDDEN_SEGMENT.test(sanitized)) {
        violations.push(`${rel} scripts.clean: "${script}"`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("keeps tests in src/test/ for packages/* and test/ for apps/*", () => {
    const violations: string[] = [];
    for (const dir of packageDirs(PACKAGES_DIR)) {
      const allowed = `${join(dir, "src/test")}/`;
      for (const file of sourceFiles(dir)) {
        if (TEST_FILE_PATTERN.test(file) && !file.startsWith(allowed)) {
          violations.push(relative(REPO_ROOT, file));
        }
      }
    }
    for (const dir of packageDirs(APPS_DIR)) {
      const allowed = `${join(dir, "test")}/`;
      for (const file of sourceFiles(dir)) {
        if (TEST_FILE_PATTERN.test(file) && !file.startsWith(allowed)) {
          violations.push(relative(REPO_ROOT, file));
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("keeps bun.lock workspace entries in sync with package.json names and versions", () => {
    const raw = readFileSync(join(REPO_ROOT, "bun.lock"), "utf8");
    const bunGlobal = (
      globalThis as {
        Bun?: { JSONC?: { parse: (text: string) => unknown } };
      }
    ).Bun;
    const lock = (
      bunGlobal?.JSONC
        ? bunGlobal.JSONC.parse(raw)
        : JSON.parse(raw.replace(/,(\s*[}\]])/g, "$1"))
    ) as {
      workspaces?: Record<string, { name?: string; version?: string }>;
    };

    const lockedWorkspaces = lock.workspaces ?? {};
    const expectedDirs = ALL_WORKSPACES.map((dir) =>
      relative(REPO_ROOT, dir)
    ).sort();
    const lockedDirs = Object.keys(lockedWorkspaces)
      .filter((dir) => dir !== "")
      .sort();

    expect(lockedDirs).toEqual(expectedDirs);

    const mismatches: string[] = [];
    for (const dir of ALL_WORKSPACES) {
      const rel = relative(REPO_ROOT, dir);
      const manifest = readManifest(dir);
      const locked = lockedWorkspaces[rel];
      if (!locked) {
        mismatches.push(`${rel}: missing from bun.lock`);
        continue;
      }
      if (locked.name !== manifest.name) {
        mismatches.push(
          `${rel}: bun.lock name ${JSON.stringify(locked.name)} !== package.json ${JSON.stringify(manifest.name)}`
        );
      }
      if (
        manifest.version !== undefined &&
        locked.version !== manifest.version
      ) {
        mismatches.push(
          `${rel}: bun.lock version ${JSON.stringify(locked.version)} !== package.json ${JSON.stringify(manifest.version)}`
        );
      }
    }
    expect(mismatches).toEqual([]);
  });
});
