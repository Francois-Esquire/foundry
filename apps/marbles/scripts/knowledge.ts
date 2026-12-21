import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import {
  createProgram,
  isTypeOnlyImportOrExportDeclaration,
  SymbolFlags,
  type Symbol as TsSymbol,
  type TypeChecker,
} from "typescript";
import {
  AUTHORED_REFERENCES,
  DOCUMENTATION_SITE,
  GENERATED_REFERENCES,
  type GeneratedReference,
  type KnowledgeFile,
  SKILL_FILE,
} from "./knowledge-manifest";

const PACKAGE_NAME = "@foundry.sh/marbles";
const SKILL_DIRECTORY = "skills/marbles";

export const PACKAGE_ROOT = resolve(import.meta.dirname, "..");
const REPO_ROOT = resolve(PACKAGE_ROOT, "../..");
const DOCS_ROOT = join(REPO_ROOT, "apps/documentation/marbles");
const SKILL_ROOT = join(REPO_ROOT, SKILL_DIRECTORY);

export interface EntryExports {
  readonly classes: readonly string[];
  readonly entry: string;
  readonly functions: readonly string[];
  readonly types: readonly string[];
  readonly values: readonly string[];
}

type ExportKind = Exclude<keyof EntryExports, "entry">;

export type SkillFiles = ReadonlyMap<string, string>;

interface Page {
  readonly body: string;
  readonly title: string;
}

const FRONTMATTER = /^---\n([\s\S]*?)\n---\n/;
const TITLE = /^title:\s*["']?(.+?)["']?\s*$/m;
const FENCE = /^\s*(```|~~~)/;
const HEADING = /^(#{1,5}) /;
const SITE_LINK = /\]\((\/[^)\s]*)\)/g;
const CODE_BLOCK = /```(?:ts|tsx|typescript)\n([\s\S]*?)```/g;
const NAMED_IMPORT =
  /import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+["']([^"']+)["']/g;
const ANY_IMPORT = /from\s+["']([^"']+)["']/g;
const PRIVATE_SPECIFIER = /^(?:@foundry\/|~\/)/;
const MARBLES_PAGE = /^\/marbles\/?/;
const TRAILING_SLASH = /\/$/;
const TYPE_MODIFIER = /^type\s+/;
const IMPORT_ALIAS = /\s+as\s+/;
const INLINE_CODE = /`([^`\n]+)`/g;

function sourcesOf(reference: GeneratedReference): readonly string[] {
  const { preferred, sources } = reference;
  return preferred?.every((source) => existsSync(join(DOCS_ROOT, source)))
    ? preferred
    : sources;
}

function readPage(source: string): Page {
  const path = join(DOCS_ROOT, source);
  if (!existsSync(path)) {
    throw new Error(
      `apps/documentation/marbles/${source} is listed in scripts/knowledge-manifest.ts but does not exist`
    );
  }
  const text = readFileSync(path, "utf8");
  const frontmatter = FRONTMATTER.exec(text);
  const title = frontmatter?.[1] && TITLE.exec(frontmatter[1])?.[1];
  if (!title) {
    throw new Error(`${source} has no title in its frontmatter`);
  }
  return { body: text.slice(frontmatter[0].length).trim(), title };
}

function pageOf(sitePath: string): string | undefined {
  const page = sitePath.replace(MARBLES_PAGE, "").replace(TRAILING_SLASH, "");
  return [`${page}.md`, page === "" ? "index.md" : `${page}/index.md`].find(
    (candidate) => existsSync(join(DOCS_ROOT, candidate))
  );
}

function bundledPages(): ReadonlyMap<string, string> {
  return new Map(
    GENERATED_REFERENCES.flatMap((reference) =>
      sourcesOf(reference).map((source) => [source, reference.file] as const)
    )
  );
}

function rewriteLink(
  target: string,
  file: string,
  bundled: ReadonlyMap<string, string>
): string {
  const [path = "", anchor] = target.split("#");
  const page = path.startsWith("/marbles") ? pageOf(path) : undefined;
  const destination = page === undefined ? undefined : bundled.get(page);
  const hash = anchor === undefined ? "" : `#${anchor}`;
  if (destination === undefined) {
    return `${DOCUMENTATION_SITE}${path}${hash}`;
  }
  if (destination === file && hash !== "") {
    return hash;
  }
  return `${posix.relative(posix.dirname(file), destination)}${hash}`;
}

function adapt(
  body: string,
  file: string,
  demote: boolean,
  bundled: ReadonlyMap<string, string>
): string {
  let fenced = false;
  return body
    .split("\n")
    .map((line) => {
      if (FENCE.test(line)) {
        fenced = !fenced;
        return line;
      }
      if (fenced) {
        return line;
      }
      const heading = demote ? line.replace(HEADING, "#$1 ") : line;
      return heading.replace(
        SITE_LINK,
        (_, target: string) => `](${rewriteLink(target, file, bundled)})`
      );
    })
    .join("\n");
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

function provenance(sources: readonly string[]): string {
  const origin = sources
    .map((source) => `\`apps/documentation/marbles/${source}\``)
    .join(", ");
  return `> Generated for offline use from ${origin}. Do not edit this copy; edit the documentation and run \`bun run --cwd apps/marbles knowledge:sync\`.`;
}

function bundledNote(version: string): string {
  return `> Bundled with ${PACKAGE_NAME} ${version} for offline use; it describes exactly this version.`;
}

function renderReference(
  reference: GeneratedReference,
  exports: readonly EntryExports[],
  bundled: ReadonlyMap<string, string>
): string {
  const sources = sourcesOf(reference);
  const pages = sources.map(readPage);
  const single = pages.length === 1;
  const sections = pages.map((page) => {
    const body = adapt(page.body, reference.file, !single, bundled);
    return single ? body : `## ${page.title}\n\n${body}`;
  });
  return [
    `# ${reference.title}`,
    provenance(sources),
    ...sections,
    ...(reference.exportIndex ? [renderExportIndex(exports)] : []),
  ]
    .join("\n\n")
    .concat("\n");
}

export function renderSkill(exports: readonly EntryExports[]): SkillFiles {
  const bundled = bundledPages();
  return new Map([
    ...[SKILL_FILE, ...AUTHORED_REFERENCES].map(
      ({ file }) =>
        [file, readFileSync(join(SKILL_ROOT, file), "utf8")] as const
    ),
    ...GENERATED_REFERENCES.map(
      (reference) =>
        [reference.file, renderReference(reference, exports, bundled)] as const
    ),
  ]);
}

function filesUnder(root: string, prefix = ""): string[] {
  return readdirSync(join(root, prefix), { withFileTypes: true }).flatMap(
    (entry) => {
      const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      return entry.isDirectory() ? filesUnder(root, path) : [path];
    }
  );
}

export function skillDrift(files: SkillFiles): string[] {
  const committed = filesUnder(SKILL_ROOT);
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
    ...committed
      .filter((file) => !files.has(file))
      .map((file) => `${SKILL_DIRECTORY}/${file} is not in the manifest`),
  ];
}

export function writeSkill(files: SkillFiles): void {
  for (const file of filesUnder(SKILL_ROOT)) {
    if (!files.has(file)) {
      rmSync(join(SKILL_ROOT, file));
    }
  }
  for (const [file, text] of files) {
    mkdirSync(dirname(join(SKILL_ROOT, file)), { recursive: true });
    writeFileSync(join(SKILL_ROOT, file), text);
  }
}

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
  if (is(target, SymbolFlags.Function)) {
    return "functions";
  }
  return is(target, SymbolFlags.Value) ? "values" : "types";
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

function importsIn(text: string): { names: string[]; specifier: string }[] {
  return [...text.matchAll(CODE_BLOCK)].flatMap(([, code = ""]) => [
    ...[...code.matchAll(NAMED_IMPORT)].map(
      ([, names = "", specifier = ""]) => ({
        names: names
          .split(",")
          .map(
            (name) =>
              name.trim().replace(TYPE_MODIFIER, "").split(IMPORT_ALIAS)[0] ??
              ""
          )
          .filter((name) => name !== ""),
        specifier,
      })
    ),
    ...[...code.matchAll(ANY_IMPORT)]
      .map(([, specifier = ""]) => ({ names: [], specifier }))
      .filter(({ specifier }) => PRIVATE_SPECIFIER.test(specifier)),
  ]);
}

function mentions(text: string, name: string): boolean {
  const identifier = new RegExp(
    `(?<![\\w$])${name.replaceAll("$", "\\$")}(?![\\w$])`
  );
  return [...text.matchAll(INLINE_CODE)].some(([, code = ""]) =>
    identifier.test(code)
  );
}

export function apiProblems(
  files: SkillFiles,
  exports: readonly EntryExports[]
): string[] {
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
  const api = files.get("references/API.md") ?? "";
  const documented = api.slice(0, api.indexOf("## Export index"));
  const authoring = exports.find((entry) => entry.entry === PACKAGE_NAME);
  const undocumented = [
    ...(authoring?.functions ?? []),
    ...(authoring?.classes ?? []),
    ...(authoring?.values ?? []),
  ].filter((name) => !mentions(documented, name));
  return [
    ...undocumented.map(
      (name) => `references/API.md does not document ${PACKAGE_NAME}'s ${name}`
    ),
    ...[...files].flatMap(([file, text]) =>
      importsIn(text).flatMap(({ names, specifier }) => {
        if (PRIVATE_SPECIFIER.test(specifier)) {
          return [`${file} imports the private module ${specifier}`];
        }
        if (!specifier.startsWith(PACKAGE_NAME)) {
          return [];
        }
        const exported = byEntry.get(specifier);
        if (exported === undefined) {
          return [
            `${file} imports ${specifier}, which the package does not export`,
          ];
        }
        return names
          .filter((name) => !exported.has(name))
          .map(
            (name) =>
              `${file} imports ${name}, which ${specifier} does not export`
          );
      })
    ),
  ];
}

function renderLink({ file, summary, title }: KnowledgeFile): string {
  return `- [${title}](${SKILL_DIRECTORY}/${file}): ${summary}`;
}

function renderLlms(version: string): string {
  const recipes = GENERATED_REFERENCES.filter(({ file }) =>
    file.startsWith("references/recipes/")
  );
  const references = [
    ...GENERATED_REFERENCES.filter((reference) => !recipes.includes(reference)),
    ...AUTHORED_REFERENCES,
  ];
  return [
    `# ${PACKAGE_NAME} ${version}`,
    "",
    `> Marbles runs TypeScript workspace automations (steps, workflows, triggers, and coding agents) from \`.foundry/marbles/\`. These files ship inside ${PACKAGE_NAME}@${version} and describe exactly this version; prefer them to documentation fetched online.`,
    "",
    "Run `marbles docs` to list these references and `marbles docs <topic>` to print one. Run `marbles skill install` to copy the skill into `.agents/skills/marbles` and `.claude/skills/marbles`.",
    "",
    "## Skill",
    "",
    renderLink(SKILL_FILE),
    "",
    "## References",
    "",
    ...references.map(renderLink),
    "",
    "## Recipes",
    "",
    ...recipes.map(renderLink),
    "",
    "## Optional",
    "",
    `- [Online documentation](${DOCUMENTATION_SITE}/marbles/): the latest release, which may differ from ${version}`,
    "",
  ].join("\n");
}

function stampSkill(file: string, text: string, version: string): string {
  return file === SKILL_FILE.file ? stampVersion(text, version) : text;
}

function stampVersion(skill: string, version: string): string {
  const end = skill.indexOf("\n---\n", 4);
  if (!skill.startsWith("---\n") || end === -1) {
    throw new Error("SKILL.md has no frontmatter");
  }
  return `${skill.slice(0, end)}\nmetadata:\n  version: "${version}"${skill.slice(end)}`;
}

export function writeBundle(
  packageRoot: string,
  files: SkillFiles,
  version: string
): void {
  const skill = join(packageRoot, SKILL_DIRECTORY);
  rmSync(join(packageRoot, "skills"), { force: true, recursive: true });
  const generated = new Map(
    GENERATED_REFERENCES.map((reference) => [reference.file, reference])
  );
  for (const [file, text] of files) {
    const reference = generated.get(file);
    mkdirSync(dirname(join(skill, file)), { recursive: true });
    writeFileSync(
      join(skill, file),
      reference === undefined
        ? stampSkill(file, text, version)
        : text.replace(provenance(sourcesOf(reference)), bundledNote(version))
    );
  }
  writeFileSync(join(packageRoot, "llms.txt"), renderLlms(version));
}
