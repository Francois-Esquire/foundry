import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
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
import { isRecord } from "~/storage/json";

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

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
    for (const path of paths) {
      mkdirSync(dirname(path), { recursive: true });
      rmSync(path, { force: true, recursive: true });
      cpSync(source, path, { recursive: true });
    }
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
