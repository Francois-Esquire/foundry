import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { step, workspace } from "@foundry.sh/marbles";
import { spawnSync } from "bun";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Catalog } from "~/authoring/catalog";
import {
  globalExecutionDefaults,
  loadSettings,
  saveSettings,
  settingsPath,
} from "~/cli/settings";
import { createEngine } from "~/create";
import type { SettingsChange } from "~/model/settings";

import { bindLaunch, launch } from "./helpers/launch";

let dir: string;

beforeEach(async () => {
  dir = await realpath(
    await mkdtemp(join(tmpdir(), "marbles-global-defaults-"))
  );
});

afterEach(async () => {
  await rm(dir, { force: true, recursive: true });
});

function initGitRepo(root: string): void {
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: root,
  });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
  execFileSync("git", ["commit", "--allow-empty", "-q", "-m", "init"], {
    cwd: root,
  });
}

it("round-trips global defaults, merges keys, omits when empty, and warns on invalid values", async () => {
  const path = settingsPath(dir);
  expect(globalExecutionDefaults(dir), "before file exists").toEqual({});

  const first = saveSettings(path, {
    defaults: { sandbox: true },
    theme: "light",
  });
  expect(first, "after saving sandbox").toEqual({
    defaults: { sandbox: true },
    theme: "light",
  });
  expect(
    globalExecutionDefaults(dir),
    "globalExecutionDefaults after sandbox"
  ).toEqual({
    sandbox: true,
  });

  const merged = saveSettings(path, { defaults: { worktree: false } });
  expect(merged, "after merging worktree").toEqual({
    defaults: { sandbox: true, worktree: false },
    theme: "light",
  });

  const nonPersisted: SettingsChange = {
    defaults: { sandbox: null },
    providerAction: { id: "codex", kind: "enable" },
    workspaceConfig: { sandbox: "inherit" },
  };
  const afterUnsetOne = saveSettings(path, nonPersisted);
  expect(afterUnsetOne, "after unsetting sandbox with null").toEqual({
    defaults: { worktree: false },
    theme: "light",
  });
  expect(
    JSON.parse(await readFile(path, "utf8")),
    "non-persisted SettingsChange fields are not written"
  ).toEqual({
    defaults: { worktree: false },
    theme: "light",
  });

  const afterUnsetAll = saveSettings(path, {
    defaults: { worktree: undefined },
  });
  expect(afterUnsetAll, "after unsetting last default").toEqual({
    theme: "light",
  });
  expect(
    JSON.parse(await readFile(path, "utf8")),
    "empty defaults omitted from settings.json"
  ).toEqual({
    theme: "light",
  });

  await writeFile(
    path,
    JSON.stringify({
      defaults: { sandbox: "yes", worktree: true },
      theme: "light",
    })
  );
  const partialInvalid = loadSettings(path);
  expect(partialInvalid.settings, "valid sibling and theme preserved").toEqual({
    defaults: { worktree: true },
    theme: "light",
  });
  expect(partialInvalid.problem, "warns on invalid defaults.sandbox").toContain(
    "defaults.sandbox"
  );

  await writeFile(
    path,
    JSON.stringify({ defaults: "not-an-object", theme: "light" })
  );
  const nonObject = loadSettings(path);
  expect(
    nonObject.settings,
    "theme preserved when defaults is not an object"
  ).toEqual({
    theme: "light",
  });
  expect(nonObject.problem, "warns on non-object defaults").toContain(
    "invalid defaults"
  );
});

it("reads and writes defaults.sandbox and defaults.worktree via the settings CLI", () => {
  const cli = (...args: string[]) =>
    spawnSync([process.execPath, "src/cli.ts", "settings", ...args], {
      env: { ...process.env, FOUNDRY_ROOT: dir },
    });

  expect(cli("get", "defaults.sandbox").stdout.toString().trim()).toBe("unset");
  expect(
    JSON.parse(cli("get", "defaults.sandbox", "--json").stdout.toString())
  ).toEqual({ key: "defaults.sandbox", value: null });

  const setSandbox = cli("set", "defaults.sandbox", "true");
  expect(setSandbox.exitCode).toBe(0);
  expect(setSandbox.stdout.toString().trim()).toBe("true");

  const setWorktree = cli("set", "defaults.worktree", "false", "--json");
  expect(setWorktree.exitCode).toBe(0);
  expect(JSON.parse(setWorktree.stdout.toString())).toEqual({
    key: "defaults.worktree",
    value: false,
  });

  expect(cli("get", "defaults.sandbox").stdout.toString().trim()).toBe("true");
  expect(cli("get", "defaults.worktree").stdout.toString().trim()).toBe(
    "false"
  );
  expect(cli().stdout.toString().trim()).toBe(
    ["theme: dark", "defaults.sandbox: true", "defaults.worktree: false"].join(
      "\n"
    )
  );
  expect(JSON.parse(cli("--json").stdout.toString())).toEqual({
    defaults: { sandbox: true, worktree: false },
    theme: "dark",
  });

  const unsetSandbox = cli("set", "defaults.sandbox", "unset", "--json");
  expect(unsetSandbox.exitCode).toBe(0);
  expect(JSON.parse(unsetSandbox.stdout.toString())).toEqual({
    key: "defaults.sandbox",
    value: null,
  });
  expect(cli("get", "defaults.sandbox").stdout.toString().trim()).toBe("unset");

  const bad = cli("set", "defaults.sandbox", "maybe");
  expect(bad.exitCode).toBe(1);
  expect(bad.stderr.toString()).toContain("expected true, false, or unset");
}, 15_000);

it("applies execution defaults precedence: global < workspace index.ts < options.defaults", async () => {
  const stateRoot = join(dir, "state");
  const repoRoot = join(dir, "repo");
  await mkdir(repoRoot, { recursive: true });
  initGitRepo(repoRoot);

  saveSettings(settingsPath(stateRoot), { defaults: { worktree: true } });

  const where = step("where").do(() => workspace.current.root);

  const inheritedEngine = createEngine({
    catalog: new Catalog(),
    plugins: [],
    print: () => undefined,
    providers: [],
    root: repoRoot,
    stateDir: join(stateRoot, "ws-inherited"),
    stateRoot,
    workspaceId: "ws-inherited",
  });
  try {
    bindLaunch(inheritedEngine.bindings);
    const inheritedRoot = await launch<string>(where);
    expect(inheritedRoot, "global worktree: true inherited").not.toBe(repoRoot);
  } finally {
    await inheritedEngine.dispose();
  }

  const workspaceCatalog = new Catalog();
  workspaceCatalog.configure("index.ts", { worktree: false });
  const workspaceEngine = createEngine({
    catalog: workspaceCatalog,
    plugins: [],
    print: () => undefined,
    providers: [],
    root: repoRoot,
    stateDir: join(stateRoot, "ws-override"),
    stateRoot,
    workspaceId: "ws-override",
  });
  try {
    bindLaunch(workspaceEngine.bindings);
    const workspaceRoot = await launch<string>(where);
    expect(workspaceRoot, "workspace worktree: false overrides global").toBe(
      repoRoot
    );
  } finally {
    await workspaceEngine.dispose();
  }

  const explicitEngine = createEngine({
    catalog: workspaceCatalog,
    defaults: { worktree: true },
    plugins: [],
    print: () => undefined,
    providers: [],
    root: repoRoot,
    stateDir: join(stateRoot, "ws-explicit"),
    stateRoot,
    workspaceId: "ws-explicit",
  });
  try {
    bindLaunch(explicitEngine.bindings);
    const explicitRoot = await launch<string>(where);
    expect(
      explicitRoot,
      "options.defaults worktree: true overrides workspace"
    ).not.toBe(repoRoot);
  } finally {
    await explicitEngine.dispose();
  }

  const unhostedEngine = createEngine({
    catalog: new Catalog(),
    plugins: [],
    print: () => undefined,
    providers: [],
    root: repoRoot,
    workspaceId: "ws-unhosted",
  });
  try {
    bindLaunch(unhostedEngine.bindings);
    const unhostedRoot = await launch<string>(where);
    expect(unhostedRoot, "unhosted engine without stateRoot unaffected").toBe(
      repoRoot
    );
  } finally {
    await unhostedEngine.dispose();
  }
}, 20_000);
