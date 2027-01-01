import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const SKILLS_ROOT = join(REPO_ROOT, "skills");
const MARKETPLACE_ROOT = join(REPO_ROOT, "plugins");
const PLUGIN_ROOT = join(MARKETPLACE_ROOT, "chronicles");
const PLUGIN_SKILLS_ROOT = join(PLUGIN_ROOT, "skills");

const CHRONICLES_COMPOSED_SKILLS = [
  "architecture",
  "audit",
  "documentation",
  "implementation",
  "modeling",
  "plan",
  "prototype",
  "requirements",
  "research",
  "specification",
  "visualization",
] as const;

const FRONTMATTER_REGEX = /^---\n([\s\S]*?)\n---/;
const SKILL_REF_REGEX = /^\s*-\s*chronicles:([a-z0-9-]+)\s*$/gm;

function collectFiles(directory: string, base = directory): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === ".DS_Store") {
      continue;
    }
    const fullPath = join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(
        `Unexpected symlink inside plugin directory: ${relative(REPO_ROOT, fullPath)}`
      );
    }
    if (entry.isDirectory()) {
      results.push(...collectFiles(fullPath, base));
    } else if (entry.isFile()) {
      results.push(relative(base, fullPath));
    }
  }
  return results.sort();
}

const chroniclesManifest = z.strictObject({
  $schema: z.literal(
    "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"
  ),
  author: z.strictObject({ name: z.string().min(1) }),
  description: z.string().min(1),
  extensions: z.object({
    "com.openai": z.object({
      interface: z.object({ displayName: z.string().min(1) }),
    }),
  }),
  keywords: z.array(z.string()),
  license: z.string(),
  name: z.literal("chronicles"),
  repository: z.url(),
  version: z.string().min(1),
});

function compatibilityFiles() {
  const { name, description, version, author, license, repository, keywords } =
    chroniclesManifest.parse(
      JSON.parse(readFileSync(join(PLUGIN_ROOT, "plugin.json"), "utf8"))
    );
  return [
    {
      content: {
        author,
        description,
        keywords,
        license,
        name,
        repository,
        version,
      },
      path: join(PLUGIN_ROOT, ".claude-plugin", "plugin.json"),
    },
    {
      content: {
        description:
          "Foundry plugins and composable engineering skills for coding agents.",
        name: "foundry",
        owner: author,
        plugins: [{ author, description, name, source: `./${name}`, version }],
      },
      path: join(MARKETPLACE_ROOT, ".claude-plugin", "marketplace.json"),
    },
  ];
}

function syncChroniclesSkills(): void {
  for (const skillName of CHRONICLES_COMPOSED_SKILLS) {
    const sourceDir = join(SKILLS_ROOT, skillName);
    const targetDir = join(PLUGIN_SKILLS_ROOT, skillName);
    if (!existsSync(join(sourceDir, "SKILL.md"))) {
      throw new Error(
        `Missing source skill: ${relative(REPO_ROOT, sourceDir)}`
      );
    }
    rmSync(targetDir, { force: true, recursive: true });
    cpSync(sourceDir, targetDir, {
      filter: (source) => !source.endsWith(".DS_Store"),
      recursive: true,
    });
  }
  process.stdout.write(
    `Synced ${CHRONICLES_COMPOSED_SKILLS.length} standalone skills into plugins/chronicles/skills/.\n`
  );
}

function checkNoSymlinks(directory: string, errors: string[]): void {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const fullPath = join(directory, entry.name);
    if (lstatSync(fullPath).isSymbolicLink()) {
      errors.push(
        `Symlink not allowed in packaged plugin: ${relative(REPO_ROOT, fullPath)}`
      );
      continue;
    }
    if (entry.isDirectory()) {
      checkNoSymlinks(fullPath, errors);
    }
  }
}

function checkComposedSkills(errors: string[]): void {
  for (const skillName of CHRONICLES_COMPOSED_SKILLS) {
    const sourceDir = join(SKILLS_ROOT, skillName);
    const targetDir = join(PLUGIN_SKILLS_ROOT, skillName);

    if (!existsSync(sourceDir)) {
      errors.push(`Missing source skill: ${relative(REPO_ROOT, sourceDir)}`);
      continue;
    }
    if (!existsSync(targetDir)) {
      errors.push(
        `Missing packaged skill: ${relative(REPO_ROOT, targetDir)} (run "bun run plugins:sync")`
      );
      continue;
    }
    if (lstatSync(targetDir).isSymbolicLink()) {
      continue;
    }

    const sourceFiles = collectFiles(sourceDir);
    const targetFiles = collectFiles(targetDir);

    if (
      sourceFiles.length !== targetFiles.length ||
      sourceFiles.some((file, index) => file !== targetFiles[index])
    ) {
      errors.push(
        `File list drift in plugins/chronicles/skills/${skillName} (run "bun run plugins:sync")`
      );
      continue;
    }

    for (const file of sourceFiles) {
      const sourceBytes = readFileSync(join(sourceDir, file));
      const targetBytes = readFileSync(join(targetDir, file));
      if (!sourceBytes.equals(targetBytes)) {
        errors.push(
          `Content drift in plugins/chronicles/skills/${skillName}/${file} (run "bun run plugins:sync")`
        );
      }
    }
  }
}

function checkAgents(errors: string[]): void {
  const agentsDir = join(PLUGIN_ROOT, "agents");
  for (const entry of readdirSync(agentsDir)) {
    if (!entry.endsWith(".md")) {
      continue;
    }
    const content = readFileSync(join(agentsDir, entry), "utf8");
    const frontmatter = content.match(FRONTMATTER_REGEX)?.[1] ?? "";
    for (const [, skillName] of frontmatter.matchAll(SKILL_REF_REGEX)) {
      if (!skillName) {
        continue;
      }
      const skillManifest = join(PLUGIN_SKILLS_ROOT, skillName, "SKILL.md");
      if (!existsSync(skillManifest)) {
        errors.push(
          `Agent plugins/chronicles/agents/${entry} references missing skill chronicles:${skillName}`
        );
      }
    }
  }
}

function checkManifests(errors: string[]): void {
  for (const { path, content } of compatibilityFiles()) {
    const actual = existsSync(path)
      ? JSON.parse(readFileSync(path, "utf8"))
      : undefined;
    if (!isDeepStrictEqual(actual, content)) {
      errors.push(
        `Missing or stale ${relative(REPO_ROOT, path)} (run "bun run plugins:sync")`
      );
    }
  }
}

function checkChroniclesPlugin(): void {
  const errors: string[] = [];
  checkNoSymlinks(MARKETPLACE_ROOT, errors);
  checkComposedSkills(errors);
  checkAgents(errors);
  checkManifests(errors);

  if (errors.length > 0) {
    for (const error of errors) {
      process.stderr.write(`Error: ${error}\n`);
    }
    process.exit(1);
  }

  process.stdout.write(
    `Verified plugins/chronicles (${CHRONICLES_COMPOSED_SKILLS.length} synced skills, agents, and manifests).\n`
  );
}

const checkOnly = process.argv.includes("--check");
if (checkOnly) {
  checkChroniclesPlugin();
} else {
  for (const { path, content } of compatibilityFiles()) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(content, null, 2)}\n`);
  }
  syncChroniclesSkills();
}
