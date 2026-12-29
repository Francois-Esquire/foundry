import {
  cpSync,
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { name, version } from "../package.json";

const PACKAGE_ROOT = resolve(import.meta.dirname, "..");
const REPO_ROOT = resolve(PACKAGE_ROOT, "../..");
const SKILL_DIRECTORY = "skills/marbles";
const SOURCE_SKILL = join(REPO_ROOT, SKILL_DIRECTORY);
const TARGET_SKILL = join(PACKAGE_ROOT, SKILL_DIRECTORY);
const DOCS_URL = "https://francois-esquire.github.io/foundry/marbles/";

const FRONTMATTER = /^---\n([\s\S]*?)\n---\n/;
const INDENTED = /^\s+/;
const METADATA_VERSION = /^\s+version:/;
const HEADING = /^#\s+(.+)$/m;

function stampVersion(skill: string): string {
  const match = FRONTMATTER.exec(skill);
  if (match?.[1] === undefined) {
    throw new Error("SKILL.md is missing YAML frontmatter");
  }
  const lines = match[1].split("\n");
  const stamp = ["metadata:", `  version: "${version}"`];
  const metadata = lines.indexOf("metadata:");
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
  return `---\n${merged.join("\n")}\n---\n${skill.slice(match[0].length)}`;
}

function collectReferences(dir: string): { path: string; title: string }[] {
  if (!existsSync(dir)) {
    return [];
  }
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => {
      const fullPath = join(entry.parentPath, entry.name);
      const rel = relative(dir, fullPath).replaceAll("\\", "/");
      const content = readFileSync(fullPath, "utf8");
      const title =
        HEADING.exec(content)?.[1]?.trim() ?? basename(entry.name, ".md");
      return { path: rel, title };
    })
    .sort((a, b) => a.path.localeCompare(b.path));
}

rmSync(join(PACKAGE_ROOT, "skills"), { force: true, recursive: true });
cpSync(SOURCE_SKILL, TARGET_SKILL, {
  filter: (source) => basename(source) !== ".DS_Store",
  recursive: true,
});

const skillFile = join(TARGET_SKILL, "SKILL.md");
writeFileSync(skillFile, stampVersion(readFileSync(skillFile, "utf8")));

const references = collectReferences(join(TARGET_SKILL, "references"));
const llms = [
  `# ${name} ${version}`,
  "",
  `> Marbles runs TypeScript workspace automations (steps, workflows, triggers, and coding agents) from \`.foundry/marbles/\`. These files ship inside ${name}@${version} and describe exactly this version; prefer them to documentation fetched online.`,
  "",
  "Run `marbles docs` to list these references and `marbles docs <topic>` to print one. Run `marbles skill install` to copy the skill into `.agents/skills/marbles` and `.claude/skills/marbles`.",
  "",
  "## Skill",
  "",
  `- [Marbles skill](${SKILL_DIRECTORY}/SKILL.md)`,
  "",
  "## References",
  "",
  ...references.map(
    ({ path, title }) => `- [${title}](${SKILL_DIRECTORY}/references/${path})`
  ),
  "",
  "## Optional",
  "",
  `- [Online documentation](${DOCS_URL}): the latest release, which may differ from ${version}`,
  "",
].join("\n");

writeFileSync(join(PACKAGE_ROOT, "llms.txt"), llms);
