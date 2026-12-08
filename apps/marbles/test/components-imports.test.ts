import { readdir, readFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type CallExpression,
  type ExportDeclaration,
  type ExportSpecifier,
  type ImportClause,
  type ImportSpecifier,
  isCallExpression,
  isExportDeclaration,
  isExternalModuleReference,
  isIdentifier,
  isImportDeclaration,
  isImportEqualsDeclaration,
  isImportTypeNode,
  isLiteralTypeNode,
  isNamedExports,
  isNamedImports,
  isNoSubstitutionTemplateLiteral,
  isStringLiteral,
  type Node,
  type NodeArray,
  type SourceFile,
  SyntaxKind,
} from "typescript/ast";
import { API } from "typescript/async";
import { expect, it } from "vitest";

const source = fileURLToPath(new URL("../src/", import.meta.url));
const components = resolve(source, "components");
const TYPE_ONLY_TIERS = ["model", "lib"];
const SOURCE_FILE = /\.tsx?$/;

type ModuleReference =
  | {
      readonly kind: "static";
      readonly specifier: string;
      readonly typeOnly: boolean;
    }
  | { readonly kind: "dynamic"; readonly expression: string };

function namedTypeOnly(
  elements: NodeArray<ImportSpecifier | ExportSpecifier>
): boolean {
  return elements.length > 0 && elements.every((element) => element.isTypeOnly);
}

function importIsTypeOnly(clause: ImportClause | undefined): boolean {
  if (!clause) {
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
    namedTypeOnly(bindings.elements)
  );
}

function exportIsTypeOnly(declaration: ExportDeclaration): boolean {
  const clause = declaration.exportClause;
  return (
    declaration.isTypeOnly ||
    (clause !== undefined &&
      isNamedExports(clause) &&
      namedTypeOnly(clause.elements))
  );
}

function staticSpecifier(node: Node | undefined): string | undefined {
  return node &&
    (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node))
    ? node.text
    : undefined;
}

function moduleReference(
  file: SourceFile,
  node: Node | undefined,
  typeOnly: boolean
): ModuleReference {
  const specifier = staticSpecifier(node);
  return specifier === undefined
    ? { expression: node?.getText(file) ?? "", kind: "dynamic" }
    : { kind: "static", specifier, typeOnly };
}

function isModuleCall(node: Node): node is CallExpression {
  return (
    isCallExpression(node) &&
    (node.expression.kind === SyntaxKind.ImportKeyword ||
      (isIdentifier(node.expression) && node.expression.text === "require"))
  );
}

function referenceOf(
  file: SourceFile,
  node: Node
): ModuleReference | undefined {
  if (isImportDeclaration(node)) {
    return moduleReference(
      file,
      node.moduleSpecifier,
      importIsTypeOnly(node.importClause)
    );
  }
  if (isExportDeclaration(node) && node.moduleSpecifier) {
    return moduleReference(file, node.moduleSpecifier, exportIsTypeOnly(node));
  }
  if (
    isImportEqualsDeclaration(node) &&
    isExternalModuleReference(node.moduleReference)
  ) {
    return moduleReference(
      file,
      node.moduleReference.expression,
      node.isTypeOnly
    );
  }
  if (isModuleCall(node)) {
    return moduleReference(file, node.arguments[0], false);
  }
  if (isImportTypeNode(node)) {
    const { argument } = node;
    return moduleReference(
      file,
      isLiteralTypeNode(argument) ? argument.literal : argument,
      true
    );
  }
  return undefined;
}

function references(file: SourceFile): ModuleReference[] {
  const found: ModuleReference[] = [];
  const visit = (node: Node) => {
    const reference = referenceOf(file, node);
    if (reference) {
      found.push(reference);
    }
    node.forEachChild(visit);
  };
  visit(file);
  return found;
}

function target(path: string, specifier: string): string | undefined {
  if (specifier.startsWith("~/")) {
    return resolve(source, specifier.slice(2));
  }
  if (specifier.startsWith(".")) {
    return resolve(dirname(path), specifier);
  }
  return undefined;
}

function within(directory: string, path: string): boolean {
  const inside = relative(directory, path);
  return !(inside.startsWith("..") || isAbsolute(inside));
}

function allowed(path: string, reference: ModuleReference): boolean {
  if (reference.kind === "dynamic") {
    return false;
  }
  const { specifier, typeOnly } = reference;
  if (specifier === "react" || specifier.startsWith("@opentui/")) {
    return true;
  }
  const resolved = target(path, specifier);
  if (resolved === undefined) {
    return false;
  }
  if (within(components, resolved)) {
    return true;
  }
  return (
    typeOnly &&
    TYPE_ONLY_TIERS.some((tier) => within(resolve(source, tier), resolved))
  );
}

const LAYERS = ["ui", "blocks", "layouts"].map((layer) =>
  resolve(components, layer)
);

function layerOf(path: string): number {
  return LAYERS.findIndex((layer) => within(layer, path));
}

function reachesHigherLayer(path: string, reference: ModuleReference): boolean {
  if (reference.kind === "dynamic") {
    return false;
  }
  const resolved = target(path, reference.specifier);
  return (
    resolved !== undefined &&
    within(components, resolved) &&
    layerOf(resolved) > layerOf(path)
  );
}

function describeReference(reference: ModuleReference): string {
  return reference.kind === "dynamic"
    ? `unresolvable module reference ${reference.expression}`
    : reference.specifier;
}

type Rule = (path: string, reference: ModuleReference) => boolean;

async function violations(
  api: API,
  path: string,
  text: string,
  rule: Rule
): Promise<string[]> {
  const retained = await api.createSourceFile(path, text);
  try {
    return references(retained.sourceFile)
      .filter((reference) => rule(path, reference))
      .map(describeReference);
  } finally {
    await retained.dispose();
  }
}

const forbidden: Rule = (path, reference) => !allowed(path, reference);

async function componentViolations(rule: Rule): Promise<string[]> {
  const files = await readdir(components, { recursive: true });
  const found: string[] = [];
  const api = new API({ cwd: source });
  try {
    for (const file of files.filter((name) => SOURCE_FILE.test(name))) {
      const path = resolve(components, file);
      const text = await readFile(path, "utf8");
      for (const violation of await violations(api, path, text, rule)) {
        found.push(`${file}: ${violation}`);
      }
    }
  } finally {
    await api.close();
  }
  return found;
}

it("components import only React, OpenTUI, components, and model or lib types", async () => {
  expect(await componentViolations(forbidden)).toEqual([]);
});

it("ui imports no blocks or layouts, and blocks import no layouts", async () => {
  expect(await componentViolations(reachesHigherLayer)).toEqual([]);
});
