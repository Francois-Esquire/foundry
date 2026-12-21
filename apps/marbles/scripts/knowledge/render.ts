import { existsSync, readFileSync } from "node:fs";
import { extname, join, posix } from "node:path";
import { type EntryExports, renderExportIndex } from "./exports";
import {
  AUTHORED_REFERENCES,
  DOCS_ROOT,
  DOCUMENTATION_SITE,
  GENERATED_REFERENCES,
  type GeneratedReference,
  INCLUDES_ROOT,
  INDEXED_RECIPES,
  INDEXED_REFERENCES,
  type KnowledgeFile,
  PACKAGE_NAME,
  SKILL_DIRECTORY,
  SKILL_FILE,
  SKILL_ROOT,
} from "./manifest";
import { mapProse, slug } from "./markdown";

export type RenderTarget =
  | { readonly kind: "bundle"; readonly version: string }
  | { readonly kind: "repo" };

export type SkillFiles = ReadonlyMap<string, string>;

interface Page {
  readonly body: string;
  readonly source: string;
  readonly title: string;
}

interface Placement {
  readonly anchor?: string;
  readonly reference: GeneratedReference;
}

const FRONTMATTER = /^---\n([\s\S]*?)\n---\n/;
const TITLE = /^title:\s*["']?(.+?)["']?\s*$/m;
const HEADING = /^(#{1,5}) /;
const SITE_LINK = /\]\((\/[^)\s]*)\)/g;
const MARBLES_PAGE = /^\/marbles\/?/;
const TRAILING_SLASH = /\/$/;
const INCLUDE = /^\s*<include>\/_shared\/(.+?)<\/include>\s*$/;
const INDENTED = /^\s/;
const METADATA_VERSION = /^\s+version:/;
const LANGUAGES: Readonly<Record<string, string>> = {
  ".json": "json",
  ".md": "md",
  ".sh": "sh",
  ".ts": "ts",
  ".tsx": "tsx",
  ".yaml": "yaml",
  ".yml": "yaml",
};

function docsFile(source: string): string {
  const path = join(DOCS_ROOT, source);
  if (!existsSync(path)) {
    throw new Error(
      `apps/documentation/marbles/${source} is listed in scripts/knowledge/manifest.ts but does not exist`
    );
  }
  return readFileSync(path, "utf8");
}

function expandInclude(line: string, source: string): string {
  const included = INCLUDE.exec(line)?.[1];
  if (included === undefined) {
    return line;
  }
  const path = join(INCLUDES_ROOT, included);
  if (!existsSync(path)) {
    throw new Error(`${source} includes ${included}, which does not exist`);
  }
  const language = LANGUAGES[extname(path)] ?? "text";
  return `\`\`\`${language}\n${readFileSync(path, "utf8").trimEnd()}\n\`\`\``;
}

function readPage(source: string): Page {
  const text = docsFile(source);
  const frontmatter = FRONTMATTER.exec(text);
  const title = frontmatter?.[1] && TITLE.exec(frontmatter[1])?.[1];
  if (!title) {
    throw new Error(`${source} has no title in its frontmatter`);
  }
  const body = text.slice(frontmatter[0].length).trim();
  return {
    body: mapProse(body, (line) => expandInclude(line, source)),
    source,
    title,
  };
}

function pageOf(sitePath: string): string | undefined {
  const page = sitePath.replace(MARBLES_PAGE, "").replace(TRAILING_SLASH, "");
  return [`${page}.md`, page === "" ? "index.md" : `${page}/index.md`].find(
    (candidate) => existsSync(join(DOCS_ROOT, candidate))
  );
}

function placementsOf(
  pages: ReadonlyMap<GeneratedReference, readonly Page[]>
): ReadonlyMap<string, Placement> {
  return new Map(
    [...pages].flatMap(([reference, referencePages]) =>
      referencePages.map((page) => [
        page.source,
        referencePages.length > 1
          ? { anchor: slug(page.title), reference }
          : { reference },
      ])
    )
  );
}

function rewriteLink(
  target: string,
  from: GeneratedReference,
  placements: ReadonlyMap<string, Placement>
): string {
  const [path = "", hash] = target.split("#");
  const page = path.startsWith("/marbles") ? pageOf(path) : undefined;
  const placement = page === undefined ? undefined : placements.get(page);
  if (placement === undefined) {
    return `${DOCUMENTATION_SITE}${path}${hash === undefined ? "" : `#${hash}`}`;
  }
  const fragment = hash ?? placement.anchor;
  if (placement.reference === from) {
    return `#${fragment ?? slug(from.title)}`;
  }
  const relative = posix.relative(
    posix.dirname(from.file),
    placement.reference.file
  );
  return fragment === undefined ? relative : `${relative}#${fragment}`;
}

function adapt(
  body: string,
  reference: GeneratedReference,
  demote: boolean,
  placements: ReadonlyMap<string, Placement>
): string {
  return mapProse(body, (line) =>
    (demote ? line.replace(HEADING, "#$1 ") : line).replace(
      SITE_LINK,
      (_, target: string) => `](${rewriteLink(target, reference, placements)})`
    )
  );
}

function header(sources: readonly string[], target: RenderTarget): string {
  if (target.kind === "bundle") {
    return `> Bundled with ${PACKAGE_NAME} ${target.version} for offline use; it describes exactly this version.`;
  }
  const origin = sources
    .map((source) => `\`apps/documentation/marbles/${source}\``)
    .join(", ");
  return `> Generated for offline use from ${origin}. Do not edit this copy; edit the documentation and run \`bun run --cwd apps/marbles knowledge:sync\`.`;
}

function renderReference(
  reference: GeneratedReference,
  pages: readonly Page[],
  exports: readonly EntryExports[],
  placements: ReadonlyMap<string, Placement>,
  target: RenderTarget
): string {
  const single = pages.length === 1;
  const sections = pages.map((page) => {
    const body = adapt(page.body, reference, !single, placements);
    return single ? body : `## ${page.title}\n\n${body}`;
  });
  return [
    `# ${reference.title}`,
    header(reference.sources, target),
    ...sections,
    ...(reference.exportIndex ? [renderExportIndex(exports)] : []),
  ]
    .join("\n\n")
    .concat("\n");
}

function stampVersion(skill: string, version: string): string {
  const frontmatter = FRONTMATTER.exec(skill);
  if (frontmatter?.[1] === undefined) {
    throw new Error(`${SKILL_FILE.file} has no frontmatter`);
  }
  const lines = frontmatter[1].split("\n");
  const metadata = lines.indexOf("metadata:");
  const stamp = ["metadata:", `  version: "${version}"`];
  let merged = [...lines, ...stamp];
  if (metadata !== -1) {
    const after = lines
      .slice(metadata + 1)
      .findIndex((line) => !INDENTED.test(line));
    const end = after === -1 ? lines.length : metadata + 1 + after;
    merged = [
      ...lines.slice(0, metadata),
      ...stamp,
      ...lines
        .slice(metadata + 1, end)
        .filter((line) => !METADATA_VERSION.test(line)),
      ...lines.slice(end),
    ];
  }
  return `---\n${merged.join("\n")}\n---\n${skill.slice(frontmatter[0].length)}`;
}

export function renderSkill(
  exports: readonly EntryExports[],
  target: RenderTarget
): SkillFiles {
  const pages = new Map(
    GENERATED_REFERENCES.map((reference) => [
      reference,
      reference.sources.map(readPage),
    ])
  );
  const placements = placementsOf(pages);
  const skill = readFileSync(join(SKILL_ROOT, SKILL_FILE.file), "utf8");
  return new Map([
    [
      SKILL_FILE.file,
      target.kind === "bundle" ? stampVersion(skill, target.version) : skill,
    ],
    ...AUTHORED_REFERENCES.map(
      ({ file }) =>
        [file, readFileSync(join(SKILL_ROOT, file), "utf8")] as const
    ),
    ...[...pages].map(
      ([reference, referencePages]) =>
        [
          reference.file,
          renderReference(
            reference,
            referencePages,
            exports,
            placements,
            target
          ),
        ] as const
    ),
  ]);
}

function renderLink({ file, summary, title }: KnowledgeFile): string {
  return `- [${title}](${SKILL_DIRECTORY}/${file}): ${summary}`;
}

export function renderLlms(version: string): string {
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
    ...INDEXED_REFERENCES.map(renderLink),
    "",
    "## Recipes",
    "",
    ...INDEXED_RECIPES.map(renderLink),
    "",
    "## Optional",
    "",
    `- [Online documentation](${DOCUMENTATION_SITE}/marbles/): the latest release, which may differ from ${version}`,
    "",
  ].join("\n");
}
