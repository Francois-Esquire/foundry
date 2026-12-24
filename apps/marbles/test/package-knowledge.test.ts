import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, test } from "vitest";
import {
  readPublicExports,
  renderExportIndex,
} from "../scripts/knowledge/exports";
import {
  GENERATED_REFERENCES,
  INDEX_FILE,
  PACKAGE_NAME,
  SKILL_DIRECTORY,
  SKILL_FILE,
  SKILL_FILES,
} from "../scripts/knowledge/manifest";
import { codeBlocks } from "../scripts/knowledge/markdown";
import {
  apiProblems,
  includeProblems,
  linkProblems,
} from "../scripts/knowledge/validate";
import { testHome } from "./helpers/home";
import { installPackedConsumer, PACKAGE_ROOT, run } from "./helpers/package";

const KNOWLEDGE = [
  INDEX_FILE,
  ...SKILL_FILES.map((file) => `${SKILL_DIRECTORY}/${file}`),
];
const PACKED_FILE =
  /^(?:package\.json|README\.md|LICENSE(?:\.vendors)?|CHANGELOG\.md|llms\.txt|bin\/marbles|dist\/.+\.(?:js|d\.ts)|dist\/migrations\/.+\.(?:sql|json)|skills\/marbles\/.+\.md)$/;
const TARBALL_BUDGET_BYTES = 2_000_000;
const KNOWLEDGE_BUDGET_BYTES = 400_000;
const PRIVATE_TEXT =
  /\/Users\/|\/home\/[a-z]|sk-[A-Za-z0-9]{20}|ghp_[A-Za-z0-9]{20}|AKIA[0-9A-Z]{16}|PRIVATE KEY/;
const TYPESCRIPT = new Set(["ts", "tsx", "typescript"]);
const MARBLES_IMPORT = /from\s+["']@foundry\.sh\/marbles/;
const RELATIVE_IMPORT = /from\s+["']\.\.?\//;
const EXAMPLE_SOURCES = [
  SKILL_FILE.file,
  "references/API.md",
  "references/patterns.md",
  "references/recipes/",
];

function writeExamples(
  knowledge: ReadonlyMap<string, string>,
  directory: string
): string[] {
  mkdirSync(directory, { recursive: true });
  return SKILL_FILES.filter((file) =>
    EXAMPLE_SOURCES.some((source) => file.startsWith(source))
  ).flatMap((file) =>
    codeBlocks(knowledge.get(`${SKILL_DIRECTORY}/${file}`) ?? "")
      .filter(
        ({ code, language }) =>
          TYPESCRIPT.has(language) &&
          MARBLES_IMPORT.test(code) &&
          !RELATIVE_IMPORT.test(code)
      )
      .map(({ code }, index) => {
        const example = join(
          directory,
          `${file.replaceAll("/", "-").replace(".md", "")}-${index}.ts`
        );
        writeFileSync(example, code);
        return example;
      })
  );
}

test("the tarball carries version-matched agent knowledge that works offline", async () => {
  const consumer = mkdtempSync(join(tmpdir(), "marbles-knowledge-"));
  try {
    const { archive, installed } = await installPackedConsumer(
      consumer,
      "marbles-knowledge-consumer",
      { zod: "^4.4.3" }
    );
    const packed = run("tar", ["-tzf", archive], consumer)
      .trim()
      .split("\n")
      .map((entry) => entry.replace("package/", ""));
    expect(
      packed.filter((entry) => !PACKED_FILE.test(entry)),
      "files outside the published set"
    ).toEqual([]);
    expect(packed, "bundled knowledge").toEqual(
      expect.arrayContaining(KNOWLEDGE)
    );
    expect(statSync(archive).size, "tarball size").toBeLessThan(
      TARBALL_BUDGET_BYTES
    );

    const knowledge = new Map(
      KNOWLEDGE.map(
        (file) => [file, readFileSync(join(installed, file), "utf8")] as const
      )
    );
    const read = (file: string) => knowledge.get(file) ?? "";
    const { version } = JSON.parse(
      readFileSync(join(installed, "package.json"), "utf8")
    ) as { version: string };
    expect(read(INDEX_FILE), "index version").toContain(
      `# ${PACKAGE_NAME} ${version}\n`
    );
    expect(read(`${SKILL_DIRECTORY}/SKILL.md`), "skill version").toContain(
      `metadata:\n  version: "${version}"`
    );
    expect(
      GENERATED_REFERENCES.map(
        ({ file }) => `${SKILL_DIRECTORY}/${file}`
      ).filter(
        (file) =>
          !read(file).includes(
            `> Bundled with ${PACKAGE_NAME} ${version} for offline use`
          )
      ),
      "references without the version stamp"
    ).toEqual([]);
    expect(
      [...knowledge.values()].reduce((total, text) => total + text.length, 0),
      "knowledge size"
    ).toBeLessThan(KNOWLEDGE_BUDGET_BYTES);
    expect(
      KNOWLEDGE.filter((file) => PRIVATE_TEXT.test(read(file))),
      "private paths or credentials"
    ).toEqual([]);
    expect(includeProblems(knowledge), "unexpanded includes").toEqual([]);
    expect(
      linkProblems(knowledge),
      "links that do not resolve offline"
    ).toEqual([]);

    const exports = readPublicExports(installed);
    const skill = new Map(
      SKILL_FILES.map(
        (file) => [file, read(`${SKILL_DIRECTORY}/${file}`)] as const
      )
    );
    expect(apiProblems(skill, exports), "documented API").toEqual([]);
    expect(
      read(`${SKILL_DIRECTORY}/references/API.md`),
      "export index"
    ).toContain(renderExportIndex(exports));

    const examples = writeExamples(knowledge, join(consumer, "examples"));
    expect(examples.length, "examples found").toBeGreaterThan(10);
    run(
      "bun",
      [
        resolve(PACKAGE_ROOT, "../../node_modules/typescript/bin/tsc"),
        "--ignoreConfig",
        "--noEmit",
        "--strict",
        "--skipLibCheck",
        "--target",
        "esnext",
        "--module",
        "preserve",
        "--moduleResolution",
        "bundler",
        "--types",
        "node",
        ...examples,
      ],
      consumer
    );

    const cli = join(consumer, "node_modules/.bin/marbles");
    const home = testHome();
    const env = {
      ...home.env,
      HOME: home.path,
      PATH: dirname(process.execPath),
    };
    const marbles = (...args: string[]) => run(cli, args, consumer, env);
    const listing = marbles("docs");
    expect(listing, "docs").toContain(`Marbles ${version} docs`);
    expect(listing).toContain("recipes/software-factory");
    expect(marbles("docs", "api"), "docs api").toContain("## Export index");
    expect(
      marbles("docs", "primitives").startsWith("# Primitives\n"),
      "docs primitives"
    ).toBe(true);
    expect(marbles("skill"), "skill").toContain(`marbles skill ${version}:`);
    expect(marbles("skill", "path").trim(), "skill path").toBe(
      realpathSync(join(installed, SKILL_DIRECTORY, "SKILL.md"))
    );
    expect(marbles("skill", "install"), "skill install").toContain(
      `Installed marbles skill ${version} (local)`
    );
    expect(marbles("skill", "install", "--global"), "global install").toContain(
      join(home.path, ".claude/skills/marbles")
    );
    for (const base of [consumer, home.path]) {
      for (const folder of [".agents", ".claude"]) {
        expect(
          readFileSync(join(base, folder, "skills/marbles/SKILL.md"), "utf8"),
          `${base} ${folder}`
        ).toBe(read(`${SKILL_DIRECTORY}/SKILL.md`));
      }
    }
  } finally {
    rmSync(consumer, { force: true, recursive: true });
  }
}, 180_000);
