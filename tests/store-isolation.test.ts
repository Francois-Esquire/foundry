import { existsSync } from "node:fs";
import { basename, join, relative } from "node:path";
import {
  type Expression,
  isCallExpression,
  isExportDeclaration,
  isIdentifier,
  isPropertyAccessExpression,
  isStringLiteral,
  type Node,
} from "typescript/ast";
import { describe, expect, it } from "vitest";
import {
  exportedNames,
  packageDirs,
  parseModuleImports,
  parseSourceFile,
  readManifest,
  resolveExportTarget,
  sourceFiles,
  TESTING_SUBPATH,
  TESTING_TARGET,
} from "./helpers/scan";

const DRIZZLE_IMPORT = /^drizzle-orm(?:\/|$)/;
const LIBSQL_IMPORT = /^@libsql\//;
const NON_PRODUCTION_DIRS = ["node_modules", "dist", "test"];

const ALLOWED_DRIZZLE_FILES: Readonly<Record<string, readonly string[]>> = {
  lib: ["sqlite.ts"],
};
const DEFAULT_ALLOWED_DRIZZLE_FILES = ["store/sqlite.ts", "store/tables.ts"];

const CANONICAL_STORE_SUBPATHS = [
  "./store",
  "./store/memory",
  "./store/sqlite",
  "./store/tables",
] as const;

const ALL_PACKAGES = packageDirs().map((dir) => ({
  dir,
  manifest: readManifest(dir),
  name: basename(dir),
}));

const HELPERS_STORE = "src/test/helpers/store.ts";

function reExportsStore(barrel: string): boolean {
  return parseSourceFile(barrel).statements.some(
    (statement) =>
      isExportDeclaration(statement) &&
      statement.exportClause === undefined &&
      !statement.isTypeOnly &&
      statement.moduleSpecifier !== undefined &&
      isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text === "./store"
  );
}

function barrelSuiteNames(dir: string, testingExport: unknown): string[] {
  const store = join(dir, HELPERS_STORE);
  if (
    resolveExportTarget(testingExport) !== TESTING_TARGET ||
    !existsSync(store) ||
    !reExportsStore(join(dir, TESTING_TARGET))
  ) {
    return [];
  }
  return exportedNames(parseSourceFile(store));
}

function calleeName(expression: Expression): string | undefined {
  if (isIdentifier(expression)) {
    return expression.text;
  }
  return isPropertyAccessExpression(expression)
    ? expression.name.text
    : undefined;
}

function callsAny(file: string, names: readonly string[]): boolean {
  const visit = (node: Node): boolean =>
    (isCallExpression(node) &&
      names.includes(calleeName(node.expression) ?? "")) ||
    (node.forEachChild(visit) ?? false);
  return visit(parseSourceFile(file));
}

describe("SQLite / Drizzle store isolation", () => {
  it.each(ALL_PACKAGES)(
    "keeps Drizzle confined and @libsql/* out of packages/$name/src",
    ({ dir, manifest, name }) => {
      const srcDir = join(dir, "src");
      expect(existsSync(srcDir), `packages/${name} missing src/`).toBe(true);

      const allowedDrizzle = new Set(
        ALLOWED_DRIZZLE_FILES[name] ?? DEFAULT_ALLOWED_DRIZZLE_FILES
      );
      const files = sourceFiles(srcDir, {
        extensions: [".ts", ".tsx"],
        skipDirs: NON_PRODUCTION_DIRS,
      });

      const drizzleViolations: string[] = [];
      const libsqlViolations: string[] = [];

      for (const file of files) {
        const rel = relative(srcDir, file).replaceAll("\\", "/");
        for (const { specifier } of parseModuleImports(file)) {
          if (DRIZZLE_IMPORT.test(specifier) && !allowedDrizzle.has(rel)) {
            drizzleViolations.push(`${rel} imports ${specifier}`);
          }
          if (LIBSQL_IMPORT.test(specifier)) {
            libsqlViolations.push(`${rel} imports ${specifier}`);
          }
        }
      }

      expect(drizzleViolations).toEqual([]);
      expect(libsqlViolations).toEqual([]);

      const exports = manifest.exports ?? {};
      if (
        exports["./store/sqlite"] !== undefined ||
        exports["./store/tables"] !== undefined
      ) {
        expect(manifest.peerDependencies?.["drizzle-orm"]).toBeDefined();
        expect(manifest.peerDependenciesMeta?.["drizzle-orm"]?.optional).toBe(
          true
        );
      }
    }
  );

  it("keeps canonical Domain store subpaths symmetric and wired to a shared store suite", () => {
    const violations: string[] = [];
    for (const { dir, manifest, name } of ALL_PACKAGES) {
      const exports = manifest.exports ?? {};
      if (exports["./store"] === undefined) {
        continue;
      }

      for (const subpath of CANONICAL_STORE_SUBPATHS) {
        if (exports[subpath] === undefined) {
          violations.push(
            `packages/${name}: missing store subpath "${subpath}"`
          );
        }
      }

      const suiteNames = barrelSuiteNames(dir, exports[TESTING_SUBPATH]);
      if (suiteNames.length === 0) {
        violations.push(
          `packages/${name}: missing a store suite at ${TESTING_SUBPATH}`
        );
        continue;
      }

      const testDir = join(dir, "src/test");
      const exercisesSuite =
        existsSync(testDir) &&
        sourceFiles(testDir, { extensions: [".ts", ".tsx"] }).some((file) =>
          parseModuleImports(file).some(
            ({ specifier }) =>
              specifier === `${manifest.name}/testing` &&
              callsAny(file, suiteNames)
          )
        );
      if (!exercisesSuite) {
        violations.push(
          `packages/${name}: src/test/ does not import the store suite`
        );
      }
    }
    expect(violations).toEqual([]);
  });
});
