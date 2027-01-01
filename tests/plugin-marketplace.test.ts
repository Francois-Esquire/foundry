import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { REPO_ROOT } from "./helpers/scan";

it("publishes only the verified plugins tree and skips unchanged or outdated builds", ({
  onTestFinished,
}) => {
  const cwd = mkdtempSync(join(tmpdir(), "foundry-plugins-"));
  onTestFinished(() => rmSync(cwd, { force: true, recursive: true }));
  const origin = join(cwd, "origin.git");
  const env = { HOME: cwd, PATH: process.env.PATH };
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env,
      stdio: "pipe",
    }).trim();
  const publish = () =>
    execFileSync("bash", [join(REPO_ROOT, "scripts/publish-plugins.sh")], {
      cwd,
      env,
      stdio: "pipe",
    });
  const published = (revision: string) =>
    git("--git-dir", origin, "rev-parse", revision);

  git("init", "--bare", origin);
  git("init", "-b", "main");
  git("config", "user.name", "Foundry");
  git("config", "user.email", "test@example.org");
  git("remote", "add", "origin", origin);
  cpSync(join(REPO_ROOT, "plugins"), join(cwd, "plugins"), { recursive: true });
  writeFileSync(join(cwd, "README.md"), "Main only");
  git("add", "plugins", "README.md");
  git("commit", "-m", "First plugin");
  git("push", "origin", "main");

  publish();
  const first = published("plugin-marketplace");
  expect(published("plugin-marketplace^{tree}")).toBe(
    git("rev-parse", "HEAD:plugins")
  );
  expect(published("plugin-marketplace:.claude-plugin/marketplace.json")).toBe(
    git("rev-parse", "HEAD:plugins/.claude-plugin/marketplace.json")
  );

  git("commit", "--allow-empty", "-m", "Unrelated change");
  git("push", "origin", "main");
  publish();
  expect(published("plugin-marketplace"), "unchanged").toBe(first);

  writeFileSync(join(cwd, "plugins/chronicles/README.md"), "Updated");
  git("commit", "-am", "Update Chronicles");
  git("push", "origin", "main");
  publish();
  const second = published("plugin-marketplace");
  expect(published("plugin-marketplace^"), "previous release").toBe(first);
  expect(published("plugin-marketplace^{tree}")).toBe(
    git("rev-parse", "HEAD:plugins")
  );

  git("checkout", "--detach", "HEAD^");
  publish();
  expect(published("plugin-marketplace"), "older build").toBe(second);
});
