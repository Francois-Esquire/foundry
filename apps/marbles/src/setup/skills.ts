import { execFile } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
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

  return {
    command: [SKILLS_COMMAND, ...SKILLS_BASE_ARGS],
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
  readonly root: string;
  readonly runner?: SetupCommandRunner;
  readonly scope: SetupScope;
  readonly signal?: AbortSignal;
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

export async function installMarblesSkill(
  options: InstallMarblesSkillOptions
): Promise<SkillInstallResult> {
  const args = skillInstallArgs(options.scope);
  const cwd =
    options.scope === "global"
      ? (options.homeDir ?? process.env.HOME ?? homedir())
      : options.root;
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
