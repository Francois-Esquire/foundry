import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import {
  getBundledVersion,
  MissingKnowledgeError,
  resolveBundledSkillDir,
  resolvePackageRoot,
} from "~/knowledge";
import type { SkillInstallResult, SkillsSetupState } from "~/setup/types";
import { isRecord } from "~/state/json";

export type SkillTarget = "agents" | "claude";

export const SKILL_TARGETS: readonly SkillTarget[] = ["agents", "claude"];

const INSTALL_COMMAND = ["marbles", "skill", "install"] as const;

function hasMarblesSkillInLockfile(lockPath: string): boolean {
  const stat = lstatSync(lockPath, { throwIfNoEntry: false });
  if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) {
    return false;
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(lockPath, "utf8"));
    if (!isRecord(parsed)) {
      return false;
    }
    if (isRecord(parsed.skills) && Object.hasOwn(parsed.skills, "marbles")) {
      return true;
    }
    return Object.hasOwn(parsed, "marbles");
  } catch {
    return false;
  }
}

export interface InspectSkillsOptions {
  readonly homeDir?: string;
  readonly root: string;
}

function homeOf(homeDir: string | undefined): string {
  return homeDir ?? process.env.HOME ?? homedir();
}

export function inspectSkillsSetup(
  options: InspectSkillsOptions
): SkillsSetupState {
  const home = homeOf(options.homeDir);
  const localCandidates = [
    join(options.root, ".agents", "skills", "marbles"),
    join(options.root, ".claude", "skills", "marbles"),
  ];
  const localPaths = localCandidates.filter((path) => existsSync(path));
  const lockPath = join(options.root, "skills-lock.json");
  if (hasMarblesSkillInLockfile(lockPath)) {
    localPaths.push(lockPath);
  }

  const globalCandidates = [
    join(home, ".agents", "skills", "marbles"),
    join(home, ".claude", "skills", "marbles"),
  ];
  const globalPaths = globalCandidates.filter((path) => existsSync(path));

  const localInstalled = localPaths.length > 0;
  const globalInstalled = globalPaths.length > 0;

  return {
    command: INSTALL_COMMAND,
    global: {
      installed: globalInstalled,
      paths: globalPaths,
      scope: "global",
    },
    installed: localInstalled || globalInstalled,
    local: {
      installed: localInstalled,
      paths: localPaths,
      scope: "local",
    },
  };
}

interface InstallSkillOptions {
  readonly homeDir?: string;
  readonly packageRoot?: string;
  readonly signal?: AbortSignal;
  readonly targets?: readonly SkillTarget[];
}

export type InstallMarblesSkillOptions = InstallSkillOptions &
  (
    | { readonly root: string; readonly scope: "local" }
    | { readonly root?: string; readonly scope: "global" }
  );

interface Placement {
  backup?: string;
  readonly path: string;
  placed: boolean;
  readonly staged: string;
}

function inside(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}${sep}`);
}

function escapingPath(base: string, destination: string): string | undefined {
  const root = realpathSync(base);
  let current = base;
  for (const part of relative(base, destination).split(sep)) {
    current = join(current, part);
    if (lstatSync(current, { throwIfNoEntry: false }) === undefined) {
      return;
    }
    if (!(existsSync(current) && inside(realpathSync(current), root))) {
      return current;
    }
  }
}

function stage(source: string, paths: readonly string[]): Placement[] {
  const placements: Placement[] = [];
  try {
    for (const path of paths) {
      mkdirSync(dirname(path), { recursive: true });
      const staged = mkdtempSync(join(dirname(path), ".marbles-skill-"));
      placements.push({ path, placed: false, staged });
      cpSync(source, staged, { recursive: true });
    }
    return placements;
  } catch (error) {
    for (const { staged } of placements) {
      rmSync(staged, { force: true, recursive: true });
    }
    throw error;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function restore(placement: Placement): void {
  if (placement.placed) {
    rmSync(placement.path, { force: true, recursive: true });
  }
  if (placement.backup !== undefined) {
    renameSync(placement.backup, placement.path);
  }
  rmSync(placement.staged, { force: true, recursive: true });
}

function restoreAll(placements: readonly Placement[]): unknown[] {
  return [...placements].reverse().flatMap((placement) => {
    try {
      restore(placement);
      return [];
    } catch (failure) {
      return [failure];
    }
  });
}

function swap(placements: readonly Placement[]): void {
  try {
    for (const placement of placements) {
      if (lstatSync(placement.path, { throwIfNoEntry: false }) !== undefined) {
        const backup = `${placement.staged}-previous`;
        renameSync(placement.path, backup);
        placement.backup = backup;
      }
      renameSync(placement.staged, placement.path);
      placement.placed = true;
    }
  } catch (error) {
    const failures = restoreAll(placements);
    if (failures.length > 0) {
      throw new Error(
        `${messageOf(error)}; restoring the previous skill also failed: ${failures.map(messageOf).join("; ")}`,
        { cause: error }
      );
    }
    throw error;
  }
  for (const { backup } of placements) {
    if (backup !== undefined) {
      rmSync(backup, { force: true, recursive: true });
    }
  }
}

function installBundledSkill(
  options: InstallMarblesSkillOptions
): SkillInstallResult {
  const targets = options.targets ?? SKILL_TARGETS;
  const args = [
    ...INSTALL_COMMAND.slice(1),
    `--${options.scope}`,
    "--target",
    targets.length < SKILL_TARGETS.length ? targets.join(",") : "all",
  ];
  const result = (installed: boolean, detail: string): SkillInstallResult => ({
    args,
    command: INSTALL_COMMAND[0],
    installed,
    message: installed
      ? detail
      : `Failed to install marbles skill (${options.scope}): ${detail}`,
    scope: options.scope,
    stderr: installed ? "" : detail,
    stdout: "",
  });
  const packageRoot = options.packageRoot ?? resolvePackageRoot();
  const source = resolveBundledSkillDir(packageRoot);
  if (source === undefined) {
    return result(false, new MissingKnowledgeError(packageRoot).message);
  }
  if (options.signal?.aborted) {
    return result(false, "Skill installation aborted.");
  }
  const base =
    options.scope === "global" ? homeOf(options.homeDir) : options.root;
  const paths = targets.map((target) =>
    join(base, `.${target}`, "skills", "marbles")
  );
  try {
    const escaping = paths
      .map((path) => escapingPath(base, path))
      .find((path) => path !== undefined);
    if (escaping !== undefined) {
      return result(
        false,
        `Refusing to install through ${escaping}, which leads outside ${base}.`
      );
    }
    swap(stage(source, paths));
  } catch (error) {
    return result(false, messageOf(error));
  }
  const success = result(
    true,
    `Installed marbles skill ${getBundledVersion(packageRoot)} (${options.scope}) into ${paths.join(", ")}.`
  );
  return { ...success, stdout: `${paths.join("\n")}\n` };
}

export function installMarblesSkill(
  options: InstallMarblesSkillOptions
): Promise<SkillInstallResult> {
  return Promise.resolve(installBundledSkill(options));
}
