import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { makeRoot, type Tree } from "./disk";

const exec = promisify(execFile);

const GIT_FIXTURE_ENV: NodeJS.ProcessEnv = {
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_AUTHOR_NAME: "Workspace Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Workspace Fixture",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};

export async function runGit(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec("git", args, {
    cwd,
    env: { ...process.env, ...GIT_FIXTURE_ENV },
  });
  return stdout.trim();
}

export async function makeRepository(tree: Tree): Promise<string> {
  const root = await makeRoot(tree);
  await runGit(root, "init", "-q", "-b", "main");
  await runGit(root, "add", "-A");
  await runGit(root, "commit", "-q", "-m", "first");
  return root;
}
