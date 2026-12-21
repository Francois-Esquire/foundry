import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import {
  createSourceFile,
  isExportDeclaration,
  isImportDeclaration,
  isNamedExports,
  isNamedImports,
  isStringLiteral,
  ScriptKind,
  ScriptTarget,
  type Statement,
} from "typescript";
import type { EntryExports } from "./exports";
import {
  PACKAGE_NAME,
  SKILL_DIRECTORY,
  SKILL_FILES,
  SKILL_ROOT,
} from "./manifest";
import { anchorsOf, codeBlocks, linksOf } from "./markdown";
import type { SkillFiles } from "./render";

interface ModuleImport {
  readonly names: readonly string[];
  readonly specifier: string;
}

const SCRIPT_KINDS: Readonly<Record<string, ScriptKind>> = {
  javascript: ScriptKind.JS,
  js: ScriptKind.JS,
  jsx: ScriptKind.JSX,
  mjs: ScriptKind.JS,
  ts: ScriptKind.TS,
  tsx: ScriptKind.TSX,
  typescript: ScriptKind.TS,
};
const PRIVATE_SPECIFIER = /^(?:@foundry\/|~\/)/;
const INLINE_CODE = /`([^`\n]+)`/g;
const EXTERNAL_LINK = /^(?:https?:|mailto:)/;
const EXPORT_INDEX = "## Export index";
const API = "references/API.md";

function importOf(statement: Statement): ModuleImport | undefined {
  if (
    isImportDeclaration(statement) &&
    isStringLiteral(statement.moduleSpecifier)
  ) {
    const clause = statement.importClause;
    const bindings = clause?.namedBindings;
    return {
      names: [
        ...(clause?.name === undefined ? [] : ["default"]),
        ...(bindings !== undefined && isNamedImports(bindings)
          ? bindings.elements.map(
              (element) => (element.propertyName ?? element.name).text
            )
          : []),
      ],
      specifier: statement.moduleSpecifier.text,
    };
  }
  if (
    isExportDeclaration(statement) &&
    statement.moduleSpecifier !== undefined &&
    isStringLiteral(statement.moduleSpecifier)
  ) {
    const clause = statement.exportClause;
    return {
      names:
        clause !== undefined && isNamedExports(clause)
          ? clause.elements.map(
              (element) => (element.propertyName ?? element.name).text
            )
          : [],
      specifier: statement.moduleSpecifier.text,
    };
  }
}

function importsOf(markdown: string): ModuleImport[] {
  return codeBlocks(markdown).flatMap(({ code, language }) => {
    const kind = SCRIPT_KINDS[language];
    if (kind === undefined) {
      return [];
    }
    return createSourceFile(
      `example.${language}`,
      code,
      ScriptTarget.Latest,
      false,
      kind
    ).statements.flatMap((statement) => importOf(statement) ?? []);
  });
}

function mentions(text: string, name: string): boolean {
  const identifier = new RegExp(
    `(?<![\\w$])${name.replaceAll("$", "\\$")}(?![\\w$])`
  );
  return [...text.matchAll(INLINE_CODE)].some(([, code = ""]) =>
    identifier.test(code)
  );
}

function importProblems(
  file: string,
  { names, specifier }: ModuleImport,
  byEntry: ReadonlyMap<string, ReadonlySet<string>>
): string[] {
  if (PRIVATE_SPECIFIER.test(specifier)) {
    return [`${file} imports the private module ${specifier}`];
  }
  if (!specifier.startsWith(PACKAGE_NAME)) {
    return [];
  }
  const exported = byEntry.get(specifier);
  if (exported === undefined) {
    return [`${file} imports ${specifier}, which the package does not export`];
  }
  return names
    .filter((name) => !exported.has(name))
    .map(
      (name) => `${file} imports ${name}, which ${specifier} does not export`
    );
}

export function apiProblems(
  files: SkillFiles,
  exports: readonly EntryExports[]
): string[] {
  const api = files.get(API);
  const index = api?.indexOf(EXPORT_INDEX) ?? -1;
  if (api === undefined || index === -1) {
    return [`${API} has no "${EXPORT_INDEX}" section`];
  }
  const byEntry = new Map(
    exports.map((entry) => [
      entry.entry,
      new Set([
        ...entry.classes,
        ...entry.functions,
        ...entry.types,
        ...entry.values,
      ]),
    ])
  );
  const authoring = exports.find((entry) => entry.entry === PACKAGE_NAME);
  const documented = api.slice(0, index);
  return [
    ...[
      ...(authoring?.functions ?? []),
      ...(authoring?.classes ?? []),
      ...(authoring?.values ?? []),
    ]
      .filter((name) => !mentions(documented, name))
      .map((name) => `${API} does not document ${PACKAGE_NAME}'s ${name}`),
    ...[...files].flatMap(([file, text]) =>
      importsOf(text).flatMap((imported) =>
        importProblems(file, imported, byEntry)
      )
    ),
  ];
}

export function includeProblems(files: SkillFiles): string[] {
  return [...files]
    .filter(([, text]) => text.includes("<include"))
    .map(([file]) => `${file} has an unexpanded <include> directive`);
}

export function linkProblems(files: SkillFiles): string[] {
  const anchors = new Map(
    [...files].map(([file, text]) => [file, anchorsOf(text)] as const)
  );
  return [...files].flatMap(([file, text]) =>
    linksOf(text)
      .filter((target) => !EXTERNAL_LINK.test(target))
      .filter((target) => {
        const [path = "", fragment] = target.split("#");
        const destination =
          path === ""
            ? file
            : posix.normalize(posix.join(posix.dirname(file), path));
        const headings = anchors.get(destination);
        return (
          headings === undefined ||
          (fragment !== undefined && !headings.has(fragment))
        );
      })
      .map((target) => `${file} links to ${target}, which does not resolve`)
  );
}

export function filesUnder(root: string, prefix = ""): string[] {
  return readdirSync(join(root, prefix), { withFileTypes: true }).flatMap(
    (entry) => {
      const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      return entry.isDirectory() ? filesUnder(root, path) : [path];
    }
  );
}

export function skillDrift(files: SkillFiles): string[] {
  return [
    ...[...files]
      .filter(
        ([file, text]) =>
          !(
            existsSync(join(SKILL_ROOT, file)) &&
            readFileSync(join(SKILL_ROOT, file), "utf8") === text
          )
      )
      .map(([file]) => `${SKILL_DIRECTORY}/${file} is out of date`),
    ...filesUnder(SKILL_ROOT)
      .filter((file) => !SKILL_FILES.includes(file))
      .map((file) => `${SKILL_DIRECTORY}/${file} is not in the manifest`),
  ];
}
