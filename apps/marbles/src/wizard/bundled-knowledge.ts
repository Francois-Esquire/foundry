import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  FALLBACK_KNOWLEDGE,
  type KnowledgeDocument,
  type WizardKnowledge,
  type WizardKnowledgeSource,
} from "~/wizard/knowledge";

const SKILL = join("skills", "marbles", "SKILL.md");
const REFERENCES = join("skills", "marbles", "references");
const LLMS = "llms.txt";

function packageRoot(start: string): string | undefined {
  let current = start;
  while (!existsSync(join(current, "package.json"))) {
    const parent = dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
  return current;
}

async function readIfPresent(
  path: string
): Promise<KnowledgeDocument | undefined> {
  try {
    return { path, text: await readFile(path, "utf8") };
  } catch {
    return undefined;
  }
}

async function referencePaths(root: string): Promise<readonly string[]> {
  try {
    const entries = await readdir(join(root, REFERENCES));
    return entries
      .filter((entry) => entry.endsWith(".md"))
      .sort()
      .map((entry) => join(root, REFERENCES, entry));
  } catch {
    return [];
  }
}

async function loadFrom(from: string): Promise<WizardKnowledge> {
  const root = packageRoot(from);
  if (root === undefined) {
    return FALLBACK_KNOWLEDGE;
  }
  const paths = [
    join(root, LLMS),
    join(root, SKILL),
    ...(await referencePaths(root)),
  ];
  const documents = (await Promise.all(paths.map(readIfPresent))).filter(
    (document) => document !== undefined
  );
  return documents.length === 0
    ? FALLBACK_KNOWLEDGE
    : { documents, origin: "bundled" };
}

export function bundledKnowledge(
  from = dirname(fileURLToPath(import.meta.url))
): WizardKnowledgeSource {
  let loading: Promise<WizardKnowledge> | undefined;
  return {
    load() {
      loading ??= loadFrom(from);
      return loading;
    },
  };
}
