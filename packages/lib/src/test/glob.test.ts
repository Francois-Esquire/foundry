import { globToRegExp } from "@foundry/lib/glob";
import { expect, it } from "vitest";

const COMPILED_SOURCE = /^src\/(?:[^/]+\/)*[^/]*\.(?:ts|tsx)$/;

const CASES = [
  ["**/{CLAUDE,AGENTS}.md", "CLAUDE.md", true],
  ["**/{CLAUDE,AGENTS}.md", "packages/ui/AGENTS.md", true],
  ["**/{CLAUDE,AGENTS}.md", "packages/ui/README.md", false],
  ["*.md", "README.md", true],
  ["*.md", "docs/README.md", false],
  ["*.md", "README.md.bak", false],
  ["docs/**", "docs/a/b.txt", true],
  ["src/**/index.ts", "src/index.ts", true],
  ["src/**/index.ts", "src/a/b/index.ts", true],
  ["file?.ts", "file1.ts", true],
  ["file?.ts", "file12.ts", false],
  ["file?.ts", "file/.ts", false],
  ["*.{js,{ts,tsx}}", "app.tsx", true],
  ["*.{js,{ts,tsx}}", "app.css", false],
  ["{literal}", "{literal}", true],
  ["{literal}", "literal", false],
  ["a{b", "a{b", true],
  ["a}b", "a}b", true],
  ["a,b", "a,b", true],
  ["a[0]+(b).ts", "a[0]+(b).ts", true],
  ["a[0]+(b).ts", "a0b.ts", false],
  ["", "", true],
] as const;

it("matches workspace paths as a RegExp whose source agrees with its matching", () => {
  expect(
    CASES.map(([pattern, path]) => [
      pattern,
      path,
      globToRegExp(pattern).test(path),
    ]),
    "matches"
  ).toEqual(CASES);

  const sources = globToRegExp("src/**/*.{ts,tsx}");
  expect(sources, "a RegExp").toBeInstanceOf(RegExp);
  expect(sources.source, "source").toBe(COMPILED_SOURCE.source);
  expect(sources.exec("src/a/b.ts"), "exec").toEqual(
    Object.assign(["src/a/b.ts"], {
      groups: undefined,
      index: 0,
      input: "src/a/b.ts",
    })
  );
  expect(sources.exec("src/a/b.css"), "exec miss").toBeNull();
  expect("src/b.tsx".match(sources)?.index, "String#match").toBe(0);
  expect("x".split(sources), "String#split").toEqual(["x"]);
  expect(
    ["src/a.ts", "lib/a.ts", "src/x/y.tsx"].filter((path) =>
      sources.test(path)
    ),
    "filter"
  ).toEqual(["src/a.ts", "src/x/y.tsx"]);

  const markdown = globToRegExp("*.md");
  expect(() => markdown.compile("x"), "recompile").toThrow(TypeError);
  expect(
    [markdown.source, markdown.test("README.md")],
    "after recompile"
  ).toEqual(["^[^/]*\\.md$", true]);
});
