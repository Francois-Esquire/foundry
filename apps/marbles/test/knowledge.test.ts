import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "~/cli/index";
import {
  getBundledVersion,
  listDocs,
  MissingKnowledgeError,
  readDoc,
  readLlmsIndex,
  readSkill,
  resolveBundledSkillDir,
  resolvePackageRoot,
  UnknownDocError,
} from "~/knowledge";
import { inspectSkillsSetup, installMarblesSkill } from "~/setup/skills";
import { version } from "../package.json";
import { captureIo } from "./helpers/cli";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

async function marbles(...argv: string[]) {
  const captured = captureIo();
  const previous = process.exitCode;
  process.exitCode = 0;
  await runCli(argv, undefined, { interactive: false, io: captured.io });
  const { exitCode } = process;
  process.exitCode = previous;
  return { exitCode, stderr: captured.stderr(), stdout: captured.stdout() };
}

function filesUnder(directory: string): string[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(directory.length))
    .sort();
}

describe("bundled agent knowledge", () => {
  let workspace: string;
  let home: string;
  let previousCwd: string;

  beforeEach(() => {
    previousCwd = process.cwd();
    workspace = mkdtempSync(join(tmpdir(), "marbles-knowledge-"));
    home = mkdtempSync(join(tmpdir(), "marbles-knowledge-home-"));
    vi.stubEnv("HOME", home);
    process.chdir(workspace);
  });

  afterEach(() => {
    process.chdir(previousCwd);
    vi.unstubAllEnvs();
    rmSync(workspace, { force: true, recursive: true });
    rmSync(home, { force: true, recursive: true });
  });

  it("bundles curated docs and skill, serves them via CLI, and installs offline", async () => {
    const root = resolvePackageRoot();
    const bundled = resolveBundledSkillDir(root);
    if (bundled === undefined) {
      throw new Error("build the package before running unit tests");
    }

    // 1. prepare-distribution output: version-stamped copy, unstamped source, curated llms.txt
    expect(getBundledVersion(root), "version").toBe(version);
    expect(readLlmsIndex(root), "index header").toContain(
      `# @foundry.sh/marbles ${version}`
    );
    const skill = readSkill(root);
    expect(skill, "skill metadata").toMatchObject({ name: "marbles", version });
    expect(skill.description, "description").not.toBe("");
    expect(skill.raw.endsWith(skill.body), "body slice").toBe(true);
    expect(skill.body.startsWith("---"), "frontmatter stripped").toBe(false);
    expect(
      readFileSync(join(REPO_ROOT, "skills/marbles/SKILL.md"), "utf8"),
      "repo source stays unstamped"
    ).not.toContain(`version: "${version}"`);

    const docs = listDocs(root);
    expect(
      docs.map((doc) => doc.topic),
      "curated topics"
    ).toEqual(["api", "patterns"]);
    expect(readDoc("API", root).content, "case-insensitive lookup").toContain(
      "Marbles Authoring API Reference"
    );
    expect(() => readDoc("nope", root), "unknown topic").toThrow(
      UnknownDocError
    );

    // 2. `marbles docs` CLI
    const listing = await marbles("docs");
    expect(listing.stdout, "docs listing").toContain(`Marbles ${version} docs`);
    expect(listing.stdout, "docs lists api").toContain("  api ");
    expect(listing.stdout, "docs lists patterns").toContain("  patterns ");

    const docsJson = JSON.parse((await marbles("docs", "--json")).stdout) as {
      docs: { path: string; topic: string }[];
      version: string;
    };
    expect(docsJson.version, "docs json version").toBe(version);
    expect(
      docsJson.docs.find((doc) => doc.topic === "api")?.path,
      "docs json path"
    ).toBe(join(root, "skills/marbles/references/api.md"));

    const apiPrint = await marbles("docs", "api");
    expect(apiPrint.exitCode, "docs api exit").toBe(0);
    expect(apiPrint.stdout, "docs api body").toContain(
      "# Marbles Authoring API Reference"
    );

    const unknown = await marbles("docs", "nope");
    expect(unknown.exitCode, "unknown doc exit").toBe(1);
    expect(unknown.stderr, "unknown doc topics").toContain(
      "choose one of: api, patterns"
    );

    // 3. `marbles skill` CLI + offline install
    const summary = await marbles("skill");
    expect(summary.stdout, "skill summary").toContain(
      `marbles skill ${version}:`
    );
    expect((await marbles("skill", "path")).stdout.trim(), "skill path").toBe(
      join(bundled, "SKILL.md")
    );
    expect(
      inspectSkillsSetup({ homeDir: home, root: workspace }).command,
      "setup command"
    ).toEqual(["marbles", "skill", "install"]);

    const local = await marbles("skill", "install");
    expect(local.exitCode, local.stderr).toBe(0);
    for (const folder of [".agents", ".claude"]) {
      const installed = join(workspace, folder, "skills/marbles");
      expect(filesUnder(installed), `${folder} files`).toEqual(
        filesUnder(bundled)
      );
      expect(
        readFileSync(join(installed, "SKILL.md"), "utf8"),
        `${folder} version`
      ).toContain(`version: "${version}"`);
    }

    const global = await marbles(
      "skill",
      "install",
      "--global",
      "--target",
      "claude"
    );
    expect(global.exitCode, global.stderr).toBe(0);
    expect(readdirSync(home), "global claude only").toEqual([".claude"]);
    expect(
      inspectSkillsSetup({ homeDir: home, root: workspace }),
      "setup sees local and global"
    ).toMatchObject({
      global: { installed: true },
      installed: true,
      local: { installed: true },
    });

    const badTarget = await marbles("skill", "install", "--target", "cursor");
    expect(badTarget.exitCode, "unknown target exit").toBe(1);
    expect(badTarget.stderr, "unknown target hint").toContain(
      "--target is agents, claude, or all"
    );
    expect(
      (await marbles("skill", "path", "--global")).exitCode,
      "flag on wrong action"
    ).toBe(1);
  });

  it("refuses symlink escapes and reports a missing bundle without network access", async () => {
    const elsewhere = mkdtempSync(join(tmpdir(), "marbles-elsewhere-"));
    const bare = mkdtempSync(join(tmpdir(), "marbles-unbuilt-"));
    try {
      mkdirSync(join(workspace, ".claude"));
      symlinkSync(elsewhere, join(workspace, ".claude/skills"));
      const symlinked = await marbles("skill", "install");
      expect(symlinked.exitCode, "symlink exit").toBe(1);
      expect(symlinked.stderr, "symlink refusal").toContain(
        "Refusing to install through"
      );
      expect(readdirSync(elsewhere), "nothing written outside").toEqual([]);

      expect(resolveBundledSkillDir(bare), "no bundle").toBeUndefined();
      expect(() => readSkill(bare), "missing skill").toThrow(
        MissingKnowledgeError
      );
      expect(() => readLlmsIndex(bare), "missing index").toThrow(
        MissingKnowledgeError
      );
      const result = await installMarblesSkill({
        packageRoot: bare,
        root: workspace,
        scope: "local",
      });
      expect(result.installed, "missing bundle installed").toBe(false);
      expect(result.message, "missing bundle message").toContain(
        "has no bundled docs or skill"
      );
    } finally {
      rmSync(elsewhere, { force: true, recursive: true });
      rmSync(bare, { force: true, recursive: true });
    }
  });
});
