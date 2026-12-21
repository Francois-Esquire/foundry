import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  createProgram,
  isTypeOnlyImportOrExportDeclaration,
  SymbolFlags,
  type Symbol as TsSymbol,
  type TypeChecker,
} from "typescript";
import { PACKAGE_NAME } from "./manifest";

export interface EntryExports {
  readonly classes: readonly string[];
  readonly entry: string;
  readonly functions: readonly string[];
  readonly types: readonly string[];
  readonly values: readonly string[];
}

type ExportKind = Exclude<keyof EntryExports, "entry">;

function is(symbol: TsSymbol, flag: SymbolFlags): boolean {
  // biome-ignore lint/suspicious/noBitwiseOperators: TypeScript symbol flags are a bitmask.
  return (symbol.flags & flag) !== 0;
}

function typeOnly(symbol: TsSymbol, checker: TypeChecker): boolean {
  let alias: TsSymbol | undefined = symbol;
  while (alias !== undefined && is(alias, SymbolFlags.Alias)) {
    if (alias.declarations?.some(isTypeOnlyImportOrExportDeclaration)) {
      return true;
    }
    alias = checker.getImmediateAliasedSymbol(alias);
  }
  return false;
}

function kindOf(symbol: TsSymbol, checker: TypeChecker): ExportKind {
  if (typeOnly(symbol, checker)) {
    return "types";
  }
  const target = is(symbol, SymbolFlags.Alias)
    ? checker.getAliasedSymbol(symbol)
    : symbol;
  if (is(target, SymbolFlags.Class)) {
    return "classes";
  }
  if (!is(target, SymbolFlags.Value)) {
    return "types";
  }
  return checker.getTypeOfSymbol(target).getCallSignatures().length > 0
    ? "functions"
    : "values";
}

export function readPublicExports(packageRoot: string): EntryExports[] {
  const manifest = JSON.parse(
    readFileSync(join(packageRoot, "package.json"), "utf8")
  ) as { exports: Record<string, { types: string }> };
  const entries = Object.entries(manifest.exports).map(
    ([subpath, { types }]) => ({
      declarations: resolve(packageRoot, types),
      entry: `${PACKAGE_NAME}${subpath.slice(1)}`,
    })
  );
  const program = createProgram(
    entries.map(({ declarations }) => declarations),
    { noEmit: true, skipLibCheck: true, types: [] }
  );
  const checker = program.getTypeChecker();
  return entries.map(({ declarations, entry }) => {
    const source = program.getSourceFile(declarations);
    const module = source && checker.getSymbolAtLocation(source);
    if (module === undefined) {
      throw new Error(`${entry} has no declarations at ${declarations}`);
    }
    const kinds: Record<ExportKind, string[]> = {
      classes: [],
      functions: [],
      types: [],
      values: [],
    };
    for (const symbol of checker.getExportsOfModule(module)) {
      kinds[kindOf(symbol, checker)].push(symbol.name);
    }
    for (const names of Object.values(kinds)) {
      names.sort();
    }
    return { entry, ...kinds };
  });
}

export function renderExportIndex(exports: readonly EntryExports[]): string {
  const list = (label: string, names: readonly string[]) =>
    names.length === 0
      ? []
      : [`${label}: ${names.map((name) => `\`${name}\``).join(", ")}`, ""];
  return [
    "## Export index",
    "",
    "Every name each entry point exports, read from the declarations this",
    "package ships. Import only these names, from these entry points.",
    "",
    ...exports.flatMap((entry) => [
      `### \`${entry.entry}\``,
      "",
      ...list("Functions", entry.functions),
      ...list("Classes", entry.classes),
      ...list("Values", entry.values),
      ...list("Types", entry.types),
    ]),
  ]
    .join("\n")
    .trim();
}
