import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

interface KnowledgeDocument {
  readonly path: string;
  readonly text: string;
}

export interface WizardKnowledge {
  readonly documents: readonly KnowledgeDocument[];
  readonly origin: "bundled" | "fallback";
}

export interface WizardKnowledgeSource {
  load(): Promise<WizardKnowledge>;
}

const SKILL = join("skills", "marbles", "SKILL.md");
const REFERENCES = join("skills", "marbles", "references");
const LLMS = "llms.txt";
const HEADING = /^#{1,3} /;
const WORD = /[a-z][a-z0-9-]{2,}/g;
const SECTION_LINES = 14;
const SECTIONS = 3;

const FALLBACK_TEXT = `# Marbles

## Steps and workflows
A step is a name and a function: \`export const build = step("build", () => run.exec(["bun", "run", "build"]))\`. A workflow composes steps. Export every declaration you want Marbles to register.

## Agents and providers
\`agent({ name, prompt })\` declares an agent; it needs an enabled provider (Claude Code, Codex, Pi, Gateway, Vercel). Run \`marbles setup providers\` to enable one.

## Schedules, monitors and observers
\`schedule\`, \`monitor\` and \`observe\` start work on a clock, on a change, or on a workspace event. Each must be exported.

## Pools
\`export default defineConfig({ pools: { review: 2 }, pool: "review" })\` limits how many runs share a pool. A definition may only name a pool some defineConfig declares.
`;

export const FALLBACK_KNOWLEDGE: WizardKnowledge = {
  documents: [{ path: "built-in", text: FALLBACK_TEXT }],
  origin: "fallback",
};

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

export function bundledKnowledge(
  from = dirname(fileURLToPath(import.meta.url))
): WizardKnowledgeSource {
  return {
    async load() {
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
    },
  };
}

function sectionsOf(document: KnowledgeDocument): readonly string[] {
  const sections: string[][] = [];
  for (const line of document.text.split("\n")) {
    if (HEADING.test(line) || sections.length === 0) {
      sections.push([]);
    }
    sections.at(-1)?.push(line);
  }
  return sections.map((lines) => lines.join("\n").trim()).filter(Boolean);
}

function score(section: string, words: readonly string[]): number {
  const [heading = "", ...body] = section.toLowerCase().split("\n");
  const text = body.join("\n");
  return words.reduce(
    (total, word) =>
      total + (heading.includes(word) ? 3 : 0) + (text.includes(word) ? 1 : 0),
    0
  );
}

export function excerpt(
  knowledge: WizardKnowledge,
  topic: string
): readonly string[] {
  const words = [...new Set(topic.toLowerCase().match(WORD) ?? [])];
  if (words.length === 0) {
    return [];
  }
  return knowledge.documents
    .flatMap(sectionsOf)
    .map((section) => ({ score: score(section, words), section }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, SECTIONS)
    .map(({ section }) =>
      section.split("\n").slice(0, SECTION_LINES).join("\n")
    );
}
