import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_NAME = "@foundry.sh/marbles";
const SKILL_DIRECTORY = join("skills", "marbles");
const INDEXED_DOC =
  /^- \[(.+?)\]\(skills\/marbles\/references\/(.+?)\.md\): (.+)$/gm;
const FRONTMATTER = /^---\n([\s\S]*?)\n---\n/;
const FIELD = /^(\s*)([\w-]+):\s*(.*)$/;
const QUOTED = /^(["'])(.*)\1$/;

type BundledDocKind = "recipe" | "reference";

export interface BundledDoc {
  readonly kind: BundledDocKind;
  readonly path: string;
  readonly summary: string;
  readonly title: string;
  readonly topic: string;
}

export interface BundledDocContent extends BundledDoc {
  readonly content: string;
}

export interface BundledSkill {
  readonly body: string;
  readonly description: string;
  readonly name: string;
  readonly path: string;
  readonly raw: string;
  readonly version?: string;
}

export class MissingKnowledgeError extends Error {
  override readonly name = "MissingKnowledgeError";

  constructor(root: string) {
    super(
      `${PACKAGE_NAME} at ${root} has no bundled docs or skill; build it with \`bun run build\` or reinstall the package`
    );
  }
}

export class UnknownDocError extends Error {
  override readonly name = "UnknownDocError";
  readonly topics: readonly string[];

  constructor(topic: string, topics: readonly string[]) {
    super(`no bundled doc "${topic}"; choose one of: ${topics.join(", ")}`);
    this.topics = topics;
  }
}

function packageNameAt(directory: string): string {
  try {
    const { name } = JSON.parse(
      readFileSync(join(directory, "package.json"), "utf8")
    ) as { name?: string };
    return name ?? "";
  } catch {
    return "";
  }
}

export function resolvePackageRoot(
  from: string = fileURLToPath(import.meta.url)
): string {
  let directory = dirname(from);
  while (packageNameAt(directory) !== PACKAGE_NAME) {
    const parent = dirname(directory);
    if (parent === directory) {
      throw new Error(`${from} is not inside ${PACKAGE_NAME}`);
    }
    directory = parent;
  }
  return directory;
}

export function getBundledVersion(root = resolvePackageRoot()): string {
  return (
    JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      version: string;
    }
  ).version;
}

export function resolveBundledSkillDir(
  root = resolvePackageRoot()
): string | undefined {
  const directory = join(root, SKILL_DIRECTORY);
  return existsSync(join(directory, "SKILL.md")) ? directory : undefined;
}

function bundled(root: string, path: string): string {
  if (!existsSync(path)) {
    throw new MissingKnowledgeError(root);
  }
  return path;
}

export function llmsPath(root = resolvePackageRoot()): string {
  return bundled(root, join(root, "llms.txt"));
}

export function skillPath(root = resolvePackageRoot()): string {
  return bundled(root, join(root, SKILL_DIRECTORY, "SKILL.md"));
}

export function readLlmsIndex(root = resolvePackageRoot()): string {
  return readFileSync(llmsPath(root), "utf8");
}

function unquote(value: string): string {
  return value.replace(QUOTED, "$2");
}

function fieldsOf(frontmatter: string): Map<string, string> {
  const fields = new Map<string, string>();
  let parent = "";
  for (const line of frontmatter.split("\n")) {
    const [, indent = "", key = "", value = ""] = FIELD.exec(line) ?? [];
    if (key === "") {
      continue;
    }
    if (indent === "") {
      parent = key;
      fields.set(key, unquote(value));
    } else {
      fields.set(`${parent}.${key}`, unquote(value));
    }
  }
  return fields;
}

export function readSkill(root = resolvePackageRoot()): BundledSkill {
  const path = skillPath(root);
  const raw = readFileSync(path, "utf8");
  const frontmatter = FRONTMATTER.exec(raw);
  const fields = fieldsOf(frontmatter?.[1] ?? "");
  const version = fields.get("metadata.version");
  return {
    body: raw.slice(frontmatter?.[0].length ?? 0),
    description: fields.get("description") ?? "",
    name: fields.get("name") ?? "",
    path,
    raw,
    ...(version === undefined ? {} : { version }),
  };
}

function docsIn(root: string, index: string): BundledDoc[] {
  const references = join(root, SKILL_DIRECTORY, "references");
  return [...index.matchAll(INDEXED_DOC)].map(
    ([, title = "", file = "", summary = ""]) => ({
      kind: file.startsWith("recipes/") ? "recipe" : "reference",
      path: join(references, `${file}.md`),
      summary,
      title,
      topic: file.toLowerCase(),
    })
  );
}

export function listDocs(root = resolvePackageRoot()): BundledDoc[] {
  return docsIn(root, readLlmsIndex(root));
}

function contentOf(root: string, doc: BundledDoc): BundledDocContent {
  return { ...doc, content: readFileSync(bundled(root, doc.path), "utf8") };
}

export function readDocs(
  root = resolvePackageRoot(),
  index = readLlmsIndex(root)
): BundledDocContent[] {
  return docsIn(root, index).map((doc) => contentOf(root, doc));
}

export function readDoc(
  topic: string,
  root = resolvePackageRoot()
): BundledDocContent {
  const docs = listDocs(root);
  const doc = docs.find((each) => each.topic === topic.toLowerCase());
  if (doc === undefined) {
    throw new UnknownDocError(
      topic,
      docs.map((each) => each.topic)
    );
  }
  return contentOf(root, doc);
}
