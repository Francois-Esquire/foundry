import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { inspectSkillsSetup } from "~/setup/skills";
import { version } from "../package.json";
import {
  apiProblems,
  PACKAGE_ROOT,
  readPublicExports,
  renderSkill,
  skillDrift,
} from "../scripts/knowledge";
import { captureIo } from "./helpers/cli";

const TOPICS = [
  "api",
  "configuration",
  "operations",
  "patterns",
  "primitives",
  "recipes/component-factory",
  "recipes/evaluation",
  "recipes/skill-evolution",
  "recipes/software-factory",
  "troubleshooting",
];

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
    const files = renderSkill(exports);
    expect(
      skillDrift(files),
      "run bun run --cwd apps/marbles knowledge:sync"
    ).toEqual([]);
    expect(apiProblems(files, exports), "documented API").toEqual([]);
  });

  it("serves one version-matched index, skill, and set of references to every reader", () => {
    const root = resolvePackageRoot();
    expect(getBundledVersion(root), "version").toBe(version);
    expect(readLlmsIndex(root), "index").toContain(
      `# @foundry.sh/marbles ${version}`
    );
    expect(readSkill(root), "skill").toContain(`version: "${version}"`);
    expect(
      listDocs(root).map((doc) => doc.topic),
      "topics"
    ).toEqual(TOPICS);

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
      "choose one of: api, configuration"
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
    expect(symlinked.stdout).toContain("Refusing to install");
    expect(readdirSync(elsewhere), "nothing written through the link").toEqual(
      []
    );
  });
});
