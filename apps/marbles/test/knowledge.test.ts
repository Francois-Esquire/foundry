import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const renames = vi.hoisted(() => ({ refuse: "" }));

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    renameSync: (from: string, to: string) => {
      if (renames.refuse !== "" && from === renames.refuse) {
        throw new Error(`refused to move ${from}`);
      }
      fs.renameSync(from, to);
    },
  };
});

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
import { readPublicExports } from "../scripts/knowledge/exports";
import {
  INDEXED_RECIPES,
  INDEXED_REFERENCES,
  PACKAGE_ROOT,
} from "../scripts/knowledge/manifest";
import { renderSkill } from "../scripts/knowledge/render";
import {
  apiProblems,
  includeProblems,
  linkProblems,
  skillDrift,
} from "../scripts/knowledge/validate";
import { captureIo } from "./helpers/cli";

const REFERENCE = /^references\/(.+)\.md$/;
const INDEXED = [
  ...INDEXED_REFERENCES.map((doc) => ({ ...doc, kind: "reference" })),
  ...INDEXED_RECIPES.map((doc) => ({ ...doc, kind: "recipe" })),
].map(({ file, kind, summary, title }) => ({
  kind,
  summary,
  title,
  topic: (REFERENCE.exec(file)?.[1] ?? file).toLowerCase(),
}));
const TOPICS = INDEXED.map(({ topic }) => topic);
const RUNNING_AS_ROOT = process.getuid?.() === 0;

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
  });

  it("keeps the committed skill in step with the docs and the declarations the build ships", () => {
    const exports = readPublicExports(PACKAGE_ROOT);
    const files = renderSkill(exports, { kind: "repo" });
    expect(
      skillDrift(files),
      "run bun run --cwd apps/marbles knowledge:sync"
    ).toEqual([]);
    expect(apiProblems(files, exports), "documented API").toEqual([]);
    expect(includeProblems(files), "expanded includes").toEqual([]);
    expect(linkProblems(files), "links and anchors").toEqual([]);
  });

  it("serves one version-matched index, skill, and set of references to every reader", () => {
    const root = resolvePackageRoot();
    expect(getBundledVersion(root), "version").toBe(version);
    expect(readLlmsIndex(root), "index").toContain(
      `# @foundry.sh/marbles ${version}`
    );
    const skill = readSkill(root);
    expect(skill, "skill").toMatchObject({ name: "marbles", version });
    expect(skill.description, "description").not.toBe("");
    expect(skill.raw.endsWith(skill.body), "body").toBe(true);
    expect(skill.body.startsWith("---"), "frontmatter stripped").toBe(false);
    expect(
      listDocs(root).map(({ kind, summary, title, topic }) => ({
        kind,
        summary,
        title,
        topic,
      })),
      "docs"
    ).toEqual(INDEXED);

    const api = readDoc("API", root);
    expect(api.title, "topics ignore case").toBe("API reference");
    expect(api.content, "export index").toContain(
      "### `@foundry.sh/marbles/lib`"
    );
    expect(() => readDoc("nope", root), "unknown topic").toThrow(
      UnknownDocError
    );

    const bare = mkdtempSync(join(tmpdir(), "marbles-unbuilt-"));
    expect(resolveBundledSkillDir(bare), "no bundle").toBeUndefined();
    expect(() => readSkill(bare), "missing skill").toThrow(
      MissingKnowledgeError
    );
    expect(() => readLlmsIndex(bare), "missing index").toThrow(
      MissingKnowledgeError
    );
  });

  it("lists and prints the bundled docs from the CLI", async () => {
    const listing = await marbles("docs");
    expect(listing.stdout, "listing").toContain(`Marbles ${version} docs`);
    for (const topic of TOPICS) {
      expect(listing.stdout, topic).toContain(`  ${topic} `);
    }

    const json = JSON.parse((await marbles("docs", "--json")).stdout) as {
      docs: { path: string; topic: string }[];
      version: string;
    };
    expect(json.version, "json version").toBe(version);
    expect(
      json.docs.find((doc) => doc.topic === "primitives")?.path,
      "json path"
    ).toBe(
      join(resolvePackageRoot(), "skills/marbles/references/primitives.md")
    );

    const recipe = await marbles("docs", "recipes/software-factory");
    expect(
      recipe.stdout.startsWith("# Recipe: Software Factory\n"),
      "recipe"
    ).toBe(true);

    const unknown = await marbles("docs", "nope");
    expect(unknown.exitCode, "unknown exit").toBe(1);
    expect(unknown.stderr, "unknown names the topics").toContain(
      `choose one of: ${TOPICS.join(", ")}`
    );
  });

  it("describes, locates, and installs the bundled skill offline", async () => {
    const bundled = resolveBundledSkillDir();
    if (bundled === undefined) {
      throw new Error("build the package before its unit tests");
    }
    const summary = await marbles("skill");
    expect(summary.stdout, "summary").toContain(`marbles skill ${version}:`);
    expect(summary.stdout, "install hint").toContain("marbles skill install");
    expect((await marbles("skill", "path")).stdout.trim(), "path").toBe(
      join(bundled, "SKILL.md")
    );
    expect(
      inspectSkillsSetup({ homeDir: home, root: workspace }).command,
      "setup offers the offline install"
    ).toEqual(["marbles", "skill", "install"]);

    const local = await marbles("skill", "install");
    expect(local.exitCode, local.stderr).toBe(0);
    for (const folder of [".agents", ".claude"]) {
      const installed = join(workspace, folder, "skills/marbles");
      expect(filesUnder(installed), `${folder} copy`).toEqual(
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
    expect(global.stdout, "global").toContain(
      join(home, ".claude/skills/marbles")
    );
    expect(readdirSync(home), "claude only").toEqual([".claude"]);
    expect(
      inspectSkillsSetup({ homeDir: home, root: workspace }),
      "setup sees both installs"
    ).toMatchObject({
      global: { installed: true },
      installed: true,
      local: { installed: true },
    });

    const refused = await marbles("skill", "install", "--target", "cursor");
    expect(refused.exitCode, "unknown target").toBe(1);
    expect(refused.stderr).toContain("--target is agents, claude, or all");
    expect((await marbles("skill", "path", "--global")).exitCode).toBe(1);

    const elsewhere = mkdtempSync(join(tmpdir(), "marbles-elsewhere-"));
    const linked = mkdtempSync(join(tmpdir(), "marbles-linked-"));
    mkdirSync(join(linked, ".claude"));
    symlinkSync(elsewhere, join(linked, ".claude/skills"));
    process.chdir(linked);
    const symlinked = await marbles("skill", "install");
    expect(symlinked.exitCode, "symlinked skills folder").toBe(1);
    expect(symlinked.stderr).toContain("Refusing to install through");
    expect(readdirSync(elsewhere), "nothing written through the link").toEqual(
      []
    );
  });

  it("reports a missing bundle instead of reaching for the network", async () => {
    const bare = mkdtempSync(join(tmpdir(), "marbles-unbuilt-"));
    const result = await installMarblesSkill({
      packageRoot: bare,
      root: workspace,
      scope: "local",
    });
    expect(result.installed, "installed").toBe(false);
    expect(result.message).toContain("has no bundled docs or skill");
    expect(readdirSync(workspace), "nothing written").toEqual([]);
  });

  it("keeps the installed skill when copying the new one fails", async () => {
    await installMarblesSkill({ root: workspace, scope: "local" });
    const before = {
      agents: filesUnder(join(workspace, ".agents/skills/marbles")),
      claude: filesUnder(join(workspace, ".claude/skills/marbles")),
    };
    const broken = mkdtempSync(join(tmpdir(), "marbles-broken-"));
    cpSync(PACKAGE_ROOT, broken, {
      filter: (path) =>
        path === PACKAGE_ROOT ||
        path === join(PACKAGE_ROOT, "package.json") ||
        path.startsWith(join(PACKAGE_ROOT, "skills")),
      recursive: true,
    });
    execFileSync("mkfifo", [join(broken, "skills/marbles/references/pipe")]);

    const result = await installMarblesSkill({
      packageRoot: broken,
      root: workspace,
      scope: "local",
    });
    expect(result.installed, "installed").toBe(false);
    expect(result.message, "copy error").not.toContain("has no bundled");
    expect(
      {
        agents: filesUnder(join(workspace, ".agents/skills/marbles")),
        claude: filesUnder(join(workspace, ".claude/skills/marbles")),
      },
      "previous install"
    ).toEqual(before);
    for (const folder of [".agents", ".claude"]) {
      expect(
        readdirSync(join(workspace, folder, "skills")),
        `${folder} leftovers`
      ).toEqual(["marbles"]);
    }
  });

  it.skipIf(RUNNING_AS_ROOT)(
    "leaves every target untouched when a later target cannot be written",
    async () => {
      const agents = join(workspace, ".agents/skills/marbles");
      mkdirSync(agents, { recursive: true });
      writeFileSync(join(agents, "SKILL.md"), "previous");
      const claude = join(workspace, ".claude/skills");
      mkdirSync(claude, { recursive: true });
      chmodSync(claude, 0o500);
      try {
        const result = await installMarblesSkill({
          root: workspace,
          scope: "local",
        });
        expect(result.installed, "installed").toBe(false);
      } finally {
        chmodSync(claude, 0o700);
      }
      expect(readFileSync(join(agents, "SKILL.md"), "utf8")).toBe("previous");
      expect(
        readdirSync(join(workspace, ".agents/skills")),
        "staging removed"
      ).toEqual(["marbles"]);
      expect(readdirSync(claude), "claude untouched").toEqual([]);
    }
  );

  it("puts every target back when swapping a later one fails", async () => {
    const agents = join(workspace, ".agents/skills/marbles");
    const claude = join(workspace, ".claude/skills/marbles");
    for (const target of [agents, claude]) {
      mkdirSync(target, { recursive: true });
      writeFileSync(join(target, "SKILL.md"), "previous");
    }
    renames.refuse = claude;
    try {
      const result = await installMarblesSkill({
        root: workspace,
        scope: "local",
      });
      expect(result.installed, "installed").toBe(false);
      expect(result.message).toContain(`refused to move ${claude}`);
    } finally {
      renames.refuse = "";
    }
    for (const target of [agents, claude]) {
      expect(readFileSync(join(target, "SKILL.md"), "utf8"), target).toBe(
        "previous"
      );
      expect(readdirSync(join(target, "..")), `${target} leftovers`).toEqual([
        "marbles",
      ]);
    }
  });
});
