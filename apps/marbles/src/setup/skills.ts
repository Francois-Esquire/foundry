import { execFile } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import {
  getBundledVersion,
  resolveBundledSkillDir,
  resolvePackageRoot,
} from "~/knowledge";
import type {
  SetupCommandResult,
  SetupCommandRunner,
  SetupScope,
  SkillInstallResult,
  SkillsSetupState,
} from "~/setup/types";
import { isRecord } from "~/state/json";

const SKILLS_COMMAND = "npx";
const SKILLS_BASE_ARGS = [
  "--yes",
  "skills",
  "add",
  "Francois-Esquire/foundry",
  "--skill",
  "marbles",
] as const;

export type SkillTarget = "agents" | "claude";

export const SKILL_TARGETS: readonly SkillTarget[] = ["agents", "claude"];

export function skillInstallArgs(scope: SetupScope): readonly string[] {
  return scope === "global"
    ? [...SKILLS_BASE_ARGS, "-g", "-y"]
    : [...SKILLS_BASE_ARGS, "-y"];
}

function defaultCommandRunner(
  command: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly signal?: AbortSignal }
): Promise<SetupCommandResult> {
  if (options.signal?.aborted) {
    return Promise.resolve({
      code: 130,
      stderr: "Skill installation aborted.",
      stdout: "",
    });
  }
  return new Promise((resolve) => {
    execFile(
      command,
      [...args],
      {
        cwd: options.cwd,
        encoding: "utf8",
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        timeout: 120_000,
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ code: 0, stderr: stderr ?? "", stdout: stdout ?? "" });
          return;
        }
        const exitCode =
          typeof (error as { code?: unknown }).code === "number"
            ? (error as { code: number }).code
            : 1;
        resolve({
          code: exitCode,
          stderr: stderr || error.message,
          stdout: stdout ?? "",
        });
      }
    );
  });
}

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
  readonly packageRoot?: string;
  readonly root: string;
}

export function inspectSkillsSetup(
  options: InspectSkillsOptions
): SkillsSetupState {
  const home = options.homeDir ?? process.env.HOME ?? homedir();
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

  const bundled = resolveBundledSkillDir(
    options.packageRoot ?? resolvePackageRoot()
  );
  return {
    command:
      bundled === undefined
        ? [SKILLS_COMMAND, ...SKILLS_BASE_ARGS]
        : ["marbles", "skill", "install"],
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

export interface InstallMarblesSkillOptions {
  readonly homeDir?: string;
  readonly packageRoot?: string;
  readonly root: string;
  readonly runner?: SetupCommandRunner;
  readonly scope: SetupScope;
  readonly signal?: AbortSignal;
  readonly targets?: readonly SkillTarget[];
}

function findSkillsBinInAncestors(startDir: string): string | undefined {
  let current = resolvePath(startDir);
  for (;;) {
    const binDir = join(current, "node_modules", ".bin");
    for (const candidate of ["skills", "skills.cmd", "skills.ps1"]) {
      const fullPath = join(binDir, candidate);
      if (existsSync(fullPath)) {
        return fullPath;
      }
    }
    const parent = dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

function installBase(options: InstallMarblesSkillOptions): string {
  return options.scope === "global"
    ? (options.homeDir ?? process.env.HOME ?? homedir())
    : options.root;
}

function symlinkedFolder(
  base: string,
  target: SkillTarget
): string | undefined {
  return [join(base, `.${target}`), join(base, `.${target}`, "skills")].find(
    (path) => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()
  );
}

function copyBundledSkill(
  source: string,
  version: string,
  options: InstallMarblesSkillOptions
): SkillInstallResult {
  const targets = options.targets ?? SKILL_TARGETS;
  const args = [
    "skill",
    "install",
    `--${options.scope}`,
    "--target",
    targets.length < SKILL_TARGETS.length ? targets.join(",") : "all",
  ];
  const failed = (stderr: string): SkillInstallResult => ({
    args,
    command: "marbles",
    installed: false,
    message: `Failed to install marbles skill (${options.scope}): ${stderr}`,
    scope: options.scope,
    stderr,
    stdout: "",
  });
  if (options.signal?.aborted) {
    return failed("Skill installation aborted.");
  }
  const base = installBase(options);
  const symlinked =
    options.scope === "local"
      ? targets
          .map((target) => symlinkedFolder(base, target))
          .find((path) => path !== undefined)
      : undefined;
  if (symlinked !== undefined) {
    return failed(
      `Refusing to install into ${symlinked}, a symlink that may lead outside the workspace.`
    );
  }
  const paths = targets.map((target) =>
    join(base, `.${target}`, "skills", "marbles")
  );
  try {
    for (const path of paths) {
      rmSync(path, { force: true, recursive: true });
      mkdirSync(dirname(path), { recursive: true });
      cpSync(source, path, { recursive: true });
    }
  } catch (error) {
    return failed(error instanceof Error ? error.message : String(error));
  }
  return {
    args,
    command: "marbles",
    installed: true,
    message: `Installed marbles skill ${version} (${options.scope}) into ${paths.join(", ")}.`,
    scope: options.scope,
    stderr: "",
    stdout: `${paths.join("\n")}\n`,
  };
}

export async function installMarblesSkill(
  options: InstallMarblesSkillOptions
): Promise<SkillInstallResult> {
  const packageRoot = options.packageRoot ?? resolvePackageRoot();
  const bundled = resolveBundledSkillDir(packageRoot);
  if (bundled !== undefined) {
    return copyBundledSkill(bundled, getBundledVersion(packageRoot), options);
  }
  const args = skillInstallArgs(options.scope);
  const cwd = installBase(options);
  const shadowedBin = findSkillsBinInAncestors(cwd);
  if (shadowedBin !== undefined) {
    const message = `Refusing to run npx skills in ${cwd} because ${shadowedBin} would shadow the npm package.`;
    return {
      args,
      command: SKILLS_COMMAND,
      installed: false,
      message,
      scope: options.scope,
      stderr: message,
      stdout: "",
    };
  }
  const runner = options.runner ?? defaultCommandRunner;
  const result = await runner(SKILLS_COMMAND, args, {
    cwd,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  const installed = result.code === 0;
  return {
    args,
    command: SKILLS_COMMAND,
    installed,
    message: installed
      ? `Installed marbles skill (${options.scope}).`
      : `Failed to install marbles skill (${options.scope}): ${result.stderr.trim() || `exit code ${String(result.code)}`}`,
    scope: options.scope,
    stderr: result.stderr,
    stdout: result.stdout,
  };
}
