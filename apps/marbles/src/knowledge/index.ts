import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_NAME = "@foundry.sh/marbles";
const SKILL_DIRECTORY = join("skills", "marbles");
const REFERENCES = "references";
const MARKDOWN = /\.md$/;
const TITLE = /^# (.+)$/m;

export interface BundledDoc {
  readonly path: string;
  readonly title: string;
  readonly topic: string;
}

export interface BundledDocContent extends BundledDoc {
  readonly content: string;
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

function packageNameAt(directory: string): string | undefined {
  const manifest = join(directory, "package.json");
  if (!existsSync(manifest)) {
    return;
  }
  return (JSON.parse(readFileSync(manifest, "utf8")) as { name?: string }).name;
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

function bundledSkillDir(root: string): string {
  const directory = resolveBundledSkillDir(root);
  if (directory === undefined) {
    throw new MissingKnowledgeError(root);
  }
  return directory;
}

export function readLlmsIndex(root = resolvePackageRoot()): string {
  const path = join(root, "llms.txt");
  if (!existsSync(path)) {
    throw new MissingKnowledgeError(root);
  }
  return readFileSync(path, "utf8");
}

export function readSkill(root = resolvePackageRoot()): string {
  return readFileSync(join(bundledSkillDir(root), "SKILL.md"), "utf8");
}

function markdownUnder(directory: string, prefix = ""): string[] {
  return readdirSync(join(directory, prefix), { withFileTypes: true })
    .flatMap((entry) => {
      const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        return markdownUnder(directory, path);
      }
      return MARKDOWN.test(entry.name) ? [path] : [];
    })
    .sort();
}

export function listDocs(root = resolvePackageRoot()): BundledDoc[] {
  const references = join(bundledSkillDir(root), REFERENCES);
  return markdownUnder(references).map((file) => {
    const path = join(references, file);
    const topic = file.replace(MARKDOWN, "").toLowerCase();
    return {
      path,
      title: TITLE.exec(readFileSync(path, "utf8"))?.[1] ?? topic,
      topic,
    };
  });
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
  return { ...doc, content: readFileSync(doc.path, "utf8") };
}
