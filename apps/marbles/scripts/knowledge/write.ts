import {
  mkdirSync,
  readdirSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  GENERATED_REFERENCES,
  INDEX_FILE,
  SKILL_DIRECTORY,
  SKILL_FILES,
  SKILL_ROOT,
} from "./manifest";
import { renderLlms, type SkillFiles } from "./render";
import { filesUnder } from "./validate";

function pruneEmptyDirectories(directory: string): boolean {
  const empty = readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => pruneEmptyDirectories(join(directory, entry.name)))
    .every(Boolean);
  if (empty && readdirSync(directory).length === 0) {
    rmdirSync(directory);
    return true;
  }
  return false;
}

export function writeSkill(files: SkillFiles): void {
  for (const file of filesUnder(SKILL_ROOT)) {
    if (!SKILL_FILES.includes(file)) {
      rmSync(join(SKILL_ROOT, file));
    }
  }
  pruneEmptyDirectories(SKILL_ROOT);
  for (const { file } of GENERATED_REFERENCES) {
    const text = files.get(file);
    if (text !== undefined) {
      mkdirSync(dirname(join(SKILL_ROOT, file)), { recursive: true });
      writeFileSync(join(SKILL_ROOT, file), text);
    }
  }
}

export function writeBundle(
  packageRoot: string,
  files: SkillFiles,
  version: string
): void {
  const skill = join(packageRoot, SKILL_DIRECTORY);
  rmSync(join(packageRoot, "skills"), { force: true, recursive: true });
  for (const [file, text] of files) {
    mkdirSync(dirname(join(skill, file)), { recursive: true });
    writeFileSync(join(skill, file), text);
  }
  writeFileSync(join(packageRoot, INDEX_FILE), renderLlms(version));
}
