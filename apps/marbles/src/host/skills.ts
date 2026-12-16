import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { basename, join, relative, resolve, sep } from "node:path";
import type { Skill, SkillFile } from "@foundry/agents/skills";
import { defineSkill, skillPromptOf } from "@foundry/agents/skills";
import { globToRegExp } from "@foundry/lib/glob";
import { isPrompt } from "@foundry/prompts";
import { STOCK_DIALECT_LIST } from "@foundry/prompts/providers";

import type { SkillOp, SkillSet } from "~/lib/definitions/types";

export interface SkillRoots {
  readonly home: string;
  readonly workspace: string;
}

const HOME_SKILL_DIRS = [
  ...new Set([
    ".agents/skills",
    ...STOCK_DIALECT_LIST.flatMap((d) => d.locations.skills?.home ?? []),
    ".foundry/skills",
  ]),
];
const WORKSPACE_SKILL_DIRS = [
  ...new Set([
    ".agents/skills",
    ...STOCK_DIALECT_LIST.flatMap((d) => d.locations.skills?.workspace ?? []),
    "skills",
  ]),
];
const SKILL_MANIFEST = "SKILL.md";
const MAX_DEPTH = 8;
const SKIPPED = new Set(["node_modules", ".git"]);
const DOT_SLASH = /^\.\//;
const GLOB_SEGMENT = /[*?{[]/;

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });

function asSkillFile(bytes: Uint8Array): SkillFile {
  try {
    return STRICT_UTF8.decode(bytes);
  } catch {
    return bytes;
  }
}

async function collectFiles(root: string): Promise<Record<string, SkillFile>> {
  const files: Record<string, SkillFile> = {};
  async function walk(dir: string, prefix: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name.startsWith(".") || SKIPPED.has(entry.name)) {
        continue;
      }
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(join(dir, entry.name), rel);
        continue;
      }
      const bytes = await readFile(join(dir, entry.name)).catch(() => null);
      if (bytes !== null) {
        files[rel] = asSkillFile(new Uint8Array(bytes));
      }
    }
  }
  await walk(root, "");
  return files;
}

async function readSkillDir(dir: string): Promise<Skill | null> {
  const manifest = await readFile(join(dir, SKILL_MANIFEST), "utf8").catch(
    () => null
  );
  if (manifest === null) {
    return null;
  }
  return defineSkill({
    fallbackName: basename(dir),
    files: await collectFiles(dir),
    manifest,
  });
}

async function directoriesUnder(root: string, depth = 0): Promise<string[]> {
  if (depth > MAX_DEPTH) {
    return [];
  }
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const found: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || SKIPPED.has(entry.name)) {
      continue;
    }
    const dir = join(root, entry.name);
    found.push(dir, ...(await directoriesUnder(dir, depth + 1)));
  }
  return found;
}

function posix(path: string): string {
  return sep === "/" ? path : path.split(sep).join("/");
}

async function skillsIn(dirs: readonly string[]): Promise<Skill[]> {
  const read = await Promise.all(dirs.map((dir) => readSkillDir(dir)));
  return read.filter((skill): skill is Skill => skill !== null);
}

async function skillDirPaths(roots: SkillRoots): Promise<string[]> {
  const folders = [
    ...HOME_SKILL_DIRS.map((dir) => resolve(roots.home, dir)),
    ...WORKSPACE_SKILL_DIRS.map((dir) => resolve(roots.workspace, dir)),
  ];
  const dirs: string[] = [];
  for (const root of folders) {
    const entries = await readdir(root, { withFileTypes: true }).catch(
      () => []
    );
    const found = entries
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => entry.name)
      .sort()
      .map((name) => join(root, name));
    dirs.push(...found);
  }
  return dirs;
}

async function readSkillName(dir: string): Promise<string | null> {
  const manifest = await readFile(join(dir, SKILL_MANIFEST), "utf8").catch(
    () => null
  );
  if (manifest === null) {
    return null;
  }
  return defineSkill({ fallbackName: basename(dir), manifest }).name;
}

export async function discoverSkillNames(
  roots: SkillRoots
): Promise<ReadonlySet<string>> {
  const dirs = await skillDirPaths(roots);
  const names = await Promise.all(dirs.map((dir) => readSkillName(dir)));
  return new Set(
    names.filter((name): name is string => name !== null && name.length > 0)
  );
}

async function loadRoots(roots: SkillRoots): Promise<Skill[]> {
  return await skillsIn(await skillDirPaths(roots));
}

async function addGlob(glob: string, roots: SkillRoots): Promise<Skill[]> {
  const segments = posix(glob).replace(DOT_SLASH, "").split("/");
  const first = segments.findIndex((segment) => GLOB_SEGMENT.test(segment));
  const fixed = first === -1 ? segments : segments.slice(0, first);
  const base = resolve(roots.workspace, fixed.join("/") || ".");
  if (first === -1) {
    return skillsIn([base]);
  }
  const matcher = globToRegExp(segments.slice(first).join("/"));
  const dirs = (await directoriesUnder(base)).filter((dir) =>
    matcher.test(posix(relative(base, dir)))
  );
  return skillsIn(dirs);
}

export type SkillResolver = (
  set?: SkillSet,
  workspace?: string
) => Promise<Skill[]>;

function applyPick(skills: Map<string, Skill>, names: readonly string[]): void {
  const missing = names.filter((name) => !skills.has(name));
  if (missing.length > 0) {
    throw new Error(
      `skills.pick: unknown skill${missing.length > 1 ? "s" : ""} ${missing.join(", ")} (have: ${[...skills.keys()].join(", ") || "none"})`
    );
  }
  for (const name of [...skills.keys()]) {
    if (!names.includes(name)) {
      skills.delete(name);
    }
  }
}

async function applyOp(
  skills: Map<string, Skill>,
  op: SkillSet["ops"][number],
  roots: SkillRoots
): Promise<void> {
  if (op.kind === "pick") {
    applyPick(skills, op.names ?? []);
    return;
  }
  if (op.kind === "skill") {
    if (op.skill) {
      skills.set(op.skill.name, op.skill);
    }
    return;
  }
  const found =
    op.kind === "load"
      ? await loadRoots(roots)
      : await addGlob(op.glob ?? "", roots);
  for (const entry of found) {
    skills.set(entry.name, entry);
  }
}

function opKey(op: SkillOp): unknown {
  if (op.kind !== "skill" || !op.skill) {
    return op;
  }
  const { files = {}, ...rest } = op.skill;
  const digest = createHash("sha256");
  digest.update(JSON.stringify(rest));
  for (const [path, content] of Object.entries(files).sort(([a], [b]) =>
    a.localeCompare(b)
  )) {
    digest.update(`\0${path}\0`).update(content);
  }
  const authored = skillPromptOf(op.skill);
  const promptFingerprint = isPrompt(authored) ? authored.fingerprint : null;
  return {
    kind: "skill",
    name: op.skill.name,
    prompt: promptFingerprint,
    sha256: digest.digest("hex"),
  };
}

export function skillResolver(roots: SkillRoots): SkillResolver {
  const cache = new Map<string, Promise<Skill[]>>();
  async function resolveSet(
    set: SkillSet,
    workspace: string
  ): Promise<Skill[]> {
    const activeRoots: SkillRoots = { home: roots.home, workspace };
    const skills = new Map<string, Skill>();
    for (const op of set.ops) {
      await applyOp(skills, op, activeRoots);
    }
    return [...skills.values()];
  }
  return (set, workspace = roots.workspace) => {
    if (!set) {
      return Promise.resolve([]);
    }
    const key = JSON.stringify([workspace, set.ops.map(opKey)]);
    let pending = cache.get(key);
    if (!pending) {
      pending = resolveSet(set, workspace);
      cache.set(key, pending);
    }
    return pending;
  };
}
