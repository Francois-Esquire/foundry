import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";
import { expect, test } from "vitest";

const docs = resolve(import.meta.dirname, "../..");
const repository = resolve(docs, "../..");
const pages = resolve(docs, "marbles");
const sharedExamples = resolve(repository, "packages/assets/examples/marbles");
const marblesConfig = resolve(repository, "apps/marbles/tsconfig.json");
const authoringImport = /from "@foundry\.sh\/marbles(?:\/[\w/-]+)?"/;
const moduleImport =
  /from "(?:@foundry\.sh\/marbles(?:\/[\w/-]+)?|\.\.?\/[^"]+)"/;
const unresolvedRelativeModule = 2307;
const fence = /^( *)```(?:ts|typescript)\n([\s\S]*?)^\1```$/gm;
const include = /<include>\/_shared\/marbles\/([^<]+)<\/include>/g;
const completeModulePages = /^(primitives\.md|use-cases\/)/;
const markdownFile = /\.mdx?$/;
const relativeSpecifier = /'\.\.?\//;

interface Example {
  file: string;
  source: string;
}

function markdownFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      return markdownFiles(path);
    }
    return markdownFile.test(entry.name) ? [path] : [];
  });
}

function dedent(source: string, indent: string): string {
  return source
    .split("\n")
    .map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line))
    .join("\n");
}

function fencedExamples(page: string, markdown: string): Example[] {
  return [...markdown.matchAll(fence)].map((match, index) => ({
    file: `${page}.example-${index + 1}.ts`,
    source: dedent(match[2] ?? "", match[1] ?? ""),
  }));
}

function includedFiles(markdown: string): string[] {
  return [...markdown.matchAll(include)].map((match) =>
    resolve(sharedExamples, match[1] ?? "")
  );
}

function compilerOptions(): ts.CompilerOptions {
  const { config } = ts.readConfigFile(marblesConfig, ts.sys.readFile);
  const { options } = ts.parseJsonConfigFileContent(
    config,
    ts.sys,
    resolve(marblesConfig, "..")
  );
  return { ...options, noEmit: true, noUnusedLocals: false };
}

function isSiblingModule(diagnostic: ts.Diagnostic): boolean {
  const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, "");
  return (
    diagnostic.code === unresolvedRelativeModule &&
    relativeSpecifier.test(message)
  );
}

function typeErrors(examples: Example[], files: string[]): string[] {
  const sources = new Map(examples.map((item) => [item.file, item.source]));
  const options = compilerOptions();
  const host = ts.createCompilerHost(options);
  const { fileExists, readFile } = host;
  host.fileExists = (file) => sources.has(file) || fileExists(file);
  host.readFile = (file) => sources.get(file) ?? readFile(file);
  const roots = [...sources.keys(), ...files];
  const program = ts.createProgram(roots, options, host);
  return roots.flatMap((root) => {
    const file = program.getSourceFile(root);
    if (!file) {
      return [`${relative(repository, root)}: not loaded`];
    }
    return [
      ...program.getSyntacticDiagnostics(file),
      ...program.getSemanticDiagnostics(file),
    ]
      .filter((diagnostic) => !isSiblingModule(diagnostic))
      .map((diagnostic) => {
        const { line } = file.getLineAndCharacterOfPosition(
          diagnostic.start ?? 0
        );
        const message = ts.flattenDiagnosticMessageText(
          diagnostic.messageText,
          "\n"
        );
        return `${relative(repository, root)}:${line + 1} ${message}`;
      });
  });
}

test("Marbles documentation examples typecheck against the authoring API", () => {
  const markdown = markdownFiles(pages).map((page) => ({
    page,
    text: readFileSync(page, "utf8"),
  }));
  const fenced = markdown.flatMap(({ page, text }) =>
    fencedExamples(page, text)
  );
  const authoring = fenced.filter((example) =>
    authoringImport.test(example.source)
  );
  const incomplete = fenced
    .filter((example) => !moduleImport.test(example.source))
    .map((example) => relative(pages, example.file))
    .filter((file) => completeModulePages.test(file));
  const included = [
    ...new Set(markdown.flatMap(({ text }) => includedFiles(text))),
  ];

  expect(authoring.length, "fenced examples").toBeGreaterThan(0);
  expect(included.length, "included examples").toBeGreaterThan(0);
  expect(incomplete, "examples without an authoring import").toEqual([]);
  expect(typeErrors(authoring, included), "type errors").toEqual([]);
}, 120_000);
