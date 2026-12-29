import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { expect, test } from "vitest";

const docs = resolve(import.meta.dirname, "../..");
const repository = resolve(docs, "../..");
const pages = resolve(docs, "marbles");
const virtualRoot = resolve(docs, ".examples");
const sharedExamples = resolve(repository, "packages/assets/examples/marbles");
const marblesConfig = resolve(repository, "apps/marbles/tsconfig.json");
const block =
  /^( *)```(?:ts|typescript)(?:[ \t][^\n]*)?\n([\s\S]*?)^\1```[ \t]*$|<include>\/_shared\/marbles\/([^<]+)<\/include>/gm;
const declaration = /`\.foundry\/marbles\/([\w./-]+\.ts)`/g;
const authoringImport =
  /from\s+["']@foundry\.sh\/marbles(?:\/[\w/-]+)?["']|import\s+["']@foundry\.sh\/marbles["']/;
const moduleImport =
  /from\s+["'](?:@foundry\.sh\/marbles(?:\/[\w/-]+)?|\.\.?\/[^"']+)["']/;
const completeModulePages = /^(primitives\.md|use-cases\/)/;
const markdownFile = /\.mdx?$/;
const relativeSpecifier = /'\.\.?\//;
const unresolvedModule = 2307;

interface Block {
  declared: string | undefined;
  included: string | undefined;
  source: string;
}

interface Page {
  blocks: Block[];
  complete: boolean;
  name: string;
}

interface Root {
  file: string;
  label: string;
  lenient: boolean;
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

function lastDeclaration(prose: string): string | undefined {
  return [...prose.matchAll(declaration)].at(-1)?.[1];
}

function readPage(path: string): Page {
  const markdown = readFileSync(path, "utf8");
  const name = relative(pages, path);
  let previous = 0;
  const blocks = [...markdown.matchAll(block)].map((match): Block => {
    const [whole, indent, fenced, shared] = match;
    const declared = lastDeclaration(markdown.slice(previous, match.index));
    previous = match.index + whole.length;
    if (shared !== undefined) {
      const included = resolve(sharedExamples, shared);
      return { declared, included, source: readFileSync(included, "utf8") };
    }
    return {
      declared,
      included: undefined,
      source: dedent(fenced ?? "", indent ?? ""),
    };
  });
  return { blocks, complete: completeModulePages.test(name), name };
}

function sharedModules(all: Page[]): Map<string, string> {
  const declared = new Map<string, Set<string>>();
  for (const page of all.filter((candidate) => candidate.complete)) {
    for (const { declared: path, source } of page.blocks) {
      if (path !== undefined) {
        declared.set(path, (declared.get(path) ?? new Set()).add(source));
      }
    }
  }
  return new Map(
    [...declared]
      .filter(([, sources]) => sources.size === 1)
      .map(([path, sources]) => [path, [...sources][0] ?? ""])
  );
}

function duplicateDeclarations(all: Page[]): string[] {
  return all
    .filter((page) => page.complete)
    .flatMap((page) => {
      const paths = page.blocks.flatMap((item) =>
        item.declared === undefined || item.included !== undefined
          ? []
          : [item.declared]
      );
      return paths
        .filter((path, index) => paths.indexOf(path) !== index)
        .map((path) => `${page.name}: .foundry/marbles/${path}`);
    });
}

function layout(all: Page[]) {
  const library = sharedModules(all);
  const files = new Map<string, string>();
  const roots: Root[] = [];
  const included = new Set<string>();
  for (const page of all) {
    const tree = join(virtualRoot, page.name, ".foundry/marbles");
    if (page.complete) {
      for (const [path, source] of library) {
        files.set(join(tree, path), source);
      }
    }
    page.blocks.forEach((item, index) => {
      if (item.included !== undefined) {
        included.add(item.included);
        if (page.complete && item.declared !== undefined) {
          files.set(join(tree, item.declared), item.source);
        }
        return;
      }
      const checked = page.complete || authoringImport.test(item.source);
      if (!checked) {
        return;
      }
      const placed =
        page.complete && item.declared !== undefined
          ? join(tree, item.declared)
          : join(virtualRoot, page.name, `example-${index + 1}.ts`);
      files.set(placed, item.source);
      roots.push({
        file: placed,
        label:
          page.complete && item.declared !== undefined
            ? `${page.name} .foundry/marbles/${item.declared}`
            : `${page.name} block ${index + 1}`,
        lenient: !page.complete,
      });
    });
  }
  for (const file of included) {
    roots.push({ file, label: relative(repository, file), lenient: false });
  }
  return { files, roots };
}

function compilerOptions(): ts.CompilerOptions {
  const { config } = ts.readConfigFile(marblesConfig, ts.sys.readFile);
  const { options } = ts.parseJsonConfigFileContent(
    config,
    ts.sys,
    dirname(marblesConfig)
  );
  return {
    ...options,
    noEmit: true,
    noUnusedLocals: false,
    paths: {
      "@foundry.sh/marbles/sdk": [
        resolve(repository, "apps/marbles/src/entries/sdk.ts"),
      ],
      ...options.paths,
    },
  };
}

function directoriesOf(files: Iterable<string>): Set<string> {
  const directories = new Set<string>();
  for (const file of files) {
    let directory = dirname(file);
    while (directory.startsWith(virtualRoot) && !directories.has(directory)) {
      directories.add(directory);
      directory = dirname(directory);
    }
  }
  return directories;
}

function isSiblingModule(diagnostic: ts.Diagnostic): boolean {
  const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, "");
  return (
    diagnostic.code === unresolvedModule && relativeSpecifier.test(message)
  );
}

function typeErrors(files: Map<string, string>, roots: Root[]): string[] {
  const options = compilerOptions();
  const host = ts.createCompilerHost(options);
  const directories = directoriesOf(files.keys());
  const { directoryExists, fileExists, readFile } = host;
  host.fileExists = (file) => files.has(file) || fileExists(file);
  host.readFile = (file) => files.get(file) ?? readFile(file);
  host.directoryExists = (directory) =>
    directories.has(directory) ||
    (directoryExists?.(directory) ?? ts.sys.directoryExists(directory));
  const program = ts.createProgram(
    roots.map((root) => root.file),
    options,
    host
  );
  return roots.flatMap((root) => {
    const file = program.getSourceFile(root.file);
    if (!file) {
      return [`${root.label}: not loaded`];
    }
    return [
      ...program.getSyntacticDiagnostics(file),
      ...program.getSemanticDiagnostics(file),
    ]
      .filter((diagnostic) => !(root.lenient && isSiblingModule(diagnostic)))
      .map((diagnostic) => {
        const { line } = file.getLineAndCharacterOfPosition(
          diagnostic.start ?? 0
        );
        const message = ts.flattenDiagnosticMessageText(
          diagnostic.messageText,
          "\n"
        );
        return `${root.label}:${line + 1} ${message}`;
      });
  });
}

test("Marbles documentation examples typecheck against the authoring API", () => {
  const all = markdownFiles(pages).map(readPage);
  const incomplete = all
    .filter((page) => page.complete)
    .flatMap((page) =>
      page.blocks
        .map((item, index) => ({ index, item }))
        .filter(
          ({ item }) =>
            item.included === undefined && !moduleImport.test(item.source)
        )
        .map(({ index }) => `${page.name} block ${index + 1}`)
    );
  const { files, roots } = layout(all);

  expect(roots.length, "examples found").toBeGreaterThan(0);
  expect(incomplete, "blocks without an import").toEqual([]);
  expect(duplicateDeclarations(all), "files declared twice").toEqual([]);
  expect(typeErrors(files, roots), "type errors").toEqual([]);
}, 120_000);
