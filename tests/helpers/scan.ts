import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import {
  type BindingName,
  type CallExpression,
  type ExportDeclaration,
  type ImportClause,
  isBindingElement,
  isCallExpression,
  isClassDeclaration,
  isEnumDeclaration,
  isExportDeclaration,
  isExternalModuleReference,
  isFunctionDeclaration,
  isIdentifier,
  isImportDeclaration,
  isImportEqualsDeclaration,
  isImportTypeNode,
  isInterfaceDeclaration,
  isLiteralTypeNode,
  isNamedExports,
  isNamedImports,
  isNamespaceExport,
  isPropertyAccessExpression,
  isStringLiteralLikeNode,
  isTypeAliasDeclaration,
  isVariableStatement,
  type Node,
  type NodeArray,
  ScriptKind,
  type SourceFile,
  type Statement,
  SyntaxKind,
} from "typescript/ast";
import { API } from "typescript/sync";

export const REPO_ROOT = resolve(import.meta.dirname, "../..");
export const PACKAGES_DIR = join(REPO_ROOT, "packages");
export const APPS_DIR = join(REPO_ROOT, "apps");

export const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
] as const;

export interface PackageManifest {
  readonly dependencies?: Record<string, string>;
  readonly devDependencies?: Record<string, string>;
  readonly exports?: Record<string, unknown>;
  readonly name?: string;
  readonly optionalDependencies?: Record<string, string>;
  readonly peerDependencies?: Record<string, string>;
  readonly peerDependenciesMeta?: Record<
    string,
    { readonly optional?: boolean }
  >;
  readonly scripts?: Record<string, string>;
}

const SOURCE_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
];
const GENERATED_DIRS = [
  "node_modules",
  "dist",
  "out",
  ".cache",
  ".turbo",
  "storybook-static",
];
const JS_FILE_PATTERN = /\.[cm]?jsx?$/;
const MOCK_METHODS = new Set(["mock", "doMock"]);

export interface SourceFileOptions {
  readonly extensions?: readonly string[];
  readonly skipDirs?: readonly string[];
}

export function packageDirs(root = PACKAGES_DIR): string[] {
  return readdirSync(root, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        !entry.name.startsWith(".") &&
        existsSync(join(root, entry.name, "package.json"))
    )
    .map((entry) => join(root, entry.name))
    .sort();
}

export function workspaceDirs(): string[] {
  return ["apps", "examples", "modules", "packages", "tooling"]
    .map((group) => join(REPO_ROOT, group))
    .filter((dir) => existsSync(dir))
    .flatMap((dir) => packageDirs(dir))
    .sort();
}

export function readManifest(packageDir: string): PackageManifest {
  return JSON.parse(
    readFileSync(join(packageDir, "package.json"), "utf8")
  ) as PackageManifest;
}

export const TESTING_SUBPATH = "./testing";
export const TESTING_TARGET = "./src/test/helpers/index.ts";

export function resolveExportTarget(target: unknown): string | undefined {
  if (typeof target === "string") {
    return target;
  }
  if (typeof target === "object" && target !== null) {
    const record = target as Record<string, unknown>;
    return (
      resolveExportTarget(record.default) ?? resolveExportTarget(record.import)
    );
  }
  return undefined;
}

export function sourceFiles(
  root: string,
  {
    extensions = SOURCE_EXTENSIONS,
    skipDirs = GENERATED_DIRS,
  }: SourceFileOptions = {}
): string[] {
  const wanted = (path: string): boolean => extensions.includes(extname(path));
  if (statSync(root).isFile()) {
    return wanted(root) ? [root] : [];
  }
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!skipDirs.includes(entry.name)) {
          walk(path);
        }
      } else if (wanted(path)) {
        files.push(path);
      }
    }
  };
  walk(root);
  return files.sort();
}

let parserApi: API | undefined;
const parsedFiles = new Map<string, SourceFile>();

function getParserApi(): API {
  if (parserApi === undefined) {
    parserApi = new API({ cwd: REPO_ROOT });
    process.once("exit", () => {
      parserApi?.close();
      parserApi = undefined;
    });
  }
  return parserApi;
}

function scriptKindOf(file: string): ScriptKind {
  const jsx = file.endsWith("x");
  if (JS_FILE_PATTERN.test(file)) {
    return jsx ? ScriptKind.JSX : ScriptKind.JS;
  }
  return jsx ? ScriptKind.TSX : ScriptKind.TS;
}

export function parseSourceFile(file: string): SourceFile {
  const text = readFileSync(file, "utf8");
  const cached = parsedFiles.get(file);
  if (cached?.text === text) {
    return cached;
  }
  const retained = getParserApi().createSourceFile(file, text, {
    scriptKind: scriptKindOf(file),
  });
  const { sourceFile } = retained;
  retained.dispose();
  parsedFiles.set(file, sourceFile);
  return sourceFile;
}

export function nodeModifiers(node: Node): readonly Node[] {
  if ("modifiers" in node) {
    const { modifiers } = node as { readonly modifiers?: NodeArray<Node> };
    if (modifiers !== undefined) {
      return modifiers;
    }
  }
  return [];
}

type ModuleImportKind =
  | "dynamic"
  | "export"
  | "import"
  | "mock"
  | "require"
  | "type";

export interface ModuleImport {
  readonly kind: ModuleImportKind;
  readonly line: number;
  readonly specifier: string;
  readonly typeOnly: boolean;
}

type FoundImport = Omit<ModuleImport, "line">;

function literalText(node: Node | undefined): string | null {
  return node !== undefined && isStringLiteralLikeNode(node) ? node.text : null;
}

function foundImport(
  kind: ModuleImportKind,
  node: Node | undefined,
  typeOnly = false
): FoundImport | null {
  const specifier = literalText(node);
  return specifier === null ? null : { kind, specifier, typeOnly };
}

function isTypeOnlyImportClause(clause: ImportClause | undefined): boolean {
  if (clause === undefined) {
    return false;
  }
  if (clause.phaseModifier === SyntaxKind.TypeKeyword) {
    return true;
  }
  const bindings = clause.namedBindings;
  return (
    clause.name === undefined &&
    bindings !== undefined &&
    isNamedImports(bindings) &&
    bindings.elements.length > 0 &&
    bindings.elements.every((element) => element.isTypeOnly)
  );
}

function isTypeOnlyExport(node: ExportDeclaration): boolean {
  const clause = node.exportClause;
  return (
    node.isTypeOnly ||
    (clause !== undefined &&
      isNamedExports(clause) &&
      clause.elements.length > 0 &&
      clause.elements.every((element) => element.isTypeOnly))
  );
}

function callImport(node: CallExpression): FoundImport | null {
  const { expression } = node;
  const [argument] = node.arguments;
  if (expression.kind === SyntaxKind.ImportKeyword) {
    return foundImport("dynamic", argument);
  }
  if (isIdentifier(expression) && expression.text === "require") {
    return foundImport("require", argument);
  }
  if (
    isPropertyAccessExpression(expression) &&
    isIdentifier(expression.expression) &&
    expression.expression.text === "vi" &&
    MOCK_METHODS.has(expression.name.text)
  ) {
    return foundImport("mock", argument);
  }
  return null;
}

function moduleImportOf(node: Node): FoundImport | null {
  if (isImportDeclaration(node)) {
    return foundImport(
      "import",
      node.moduleSpecifier,
      isTypeOnlyImportClause(node.importClause)
    );
  }
  if (isExportDeclaration(node)) {
    return foundImport("export", node.moduleSpecifier, isTypeOnlyExport(node));
  }
  if (
    isImportEqualsDeclaration(node) &&
    isExternalModuleReference(node.moduleReference)
  ) {
    return foundImport(
      "require",
      node.moduleReference.expression,
      node.isTypeOnly
    );
  }
  if (isImportTypeNode(node) && isLiteralTypeNode(node.argument)) {
    return foundImport("type", node.argument.literal, true);
  }
  return isCallExpression(node) ? callImport(node) : null;
}

export function collectModuleImports(sourceFile: SourceFile): ModuleImport[] {
  const imports: ModuleImport[] = [];
  const visit = (node: Node): void => {
    const found = moduleImportOf(node);
    if (found !== null) {
      const { line } = sourceFile.getLineAndCharacterOfPosition(
        node.getStart(sourceFile)
      );
      imports.push({ ...found, line: line + 1 });
    }
    node.forEachChild(visit);
  };
  visit(sourceFile);
  return imports;
}

export function parseModuleImports(file: string): ModuleImport[] {
  return collectModuleImports(parseSourceFile(file));
}

function bindingNames(name: BindingName | undefined): string[] {
  if (name === undefined) {
    return [];
  }
  if (isIdentifier(name)) {
    return [name.text];
  }
  return name.elements.flatMap((element) =>
    isBindingElement(element) ? bindingNames(element.name) : []
  );
}

function reExportedNames({ exportClause }: ExportDeclaration): string[] {
  if (exportClause && isNamedExports(exportClause)) {
    return exportClause.elements.map((element) => element.name.text);
  }
  return exportClause && isNamespaceExport(exportClause)
    ? [exportClause.name.text]
    : [];
}

function declaredNames(statement: Statement): string[] {
  const isExported = nodeModifiers(statement).some(
    (modifier) => modifier.kind === SyntaxKind.ExportKeyword
  );
  if (!isExported) {
    return [];
  }
  if (isVariableStatement(statement)) {
    return statement.declarationList.declarations.flatMap((declaration) =>
      declaration.name === undefined ? [] : bindingNames(declaration.name)
    );
  }
  if (
    isClassDeclaration(statement) ||
    isFunctionDeclaration(statement) ||
    isInterfaceDeclaration(statement) ||
    isTypeAliasDeclaration(statement) ||
    isEnumDeclaration(statement)
  ) {
    return statement.name ? [statement.name.text] : [];
  }
  return [];
}

export function exportedNames(sourceFile: SourceFile): string[] {
  return sourceFile.statements.flatMap((statement) =>
    isExportDeclaration(statement)
      ? reExportedNames(statement)
      : declaredNames(statement)
  );
}
