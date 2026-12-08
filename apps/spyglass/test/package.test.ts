import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "bun";
import {
  isCallExpression,
  isExportDeclaration,
  isImportDeclaration,
  isImportTypeNode,
  isLiteralTypeNode,
  isStringLiteral,
  type Node,
  SyntaxKind,
} from "typescript/ast";
import { API } from "typescript/async";
import { afterAll, beforeAll, expect, test } from "vitest";
import { installFromLockedCache } from "./helpers/local-registry";
import {
  LIBRARY_SCRIPT,
  NODE_SCRIPT,
  TYPES_CONFIG,
  TYPES_SOURCE,
  VALUE_EXPORTS,
} from "./helpers/package-consumer";

const NO_DATASET = /^No dataset found for /;
const PACKAGE_ROOT = resolve(import.meta.dirname, "..");
const REPO_ROOT = resolve(PACKAGE_ROOT, "../..");
const FIXTURE = join(PACKAGE_ROOT, "test/fixtures/semantics");
const SERVER_URL = /Spyglass: (http:\/\/\S+)/;
const SERVER_TIMEOUT_MS = 20_000;
const TEST_TIMEOUT_MS = 300_000;
const COMMAND_TIMEOUT_MS = 300_000;
const MAX_RELEASE_WASM_BYTES = 13 * 1024 * 1024;

let parserApi: API | undefined;

function getParserApi(): API {
  if (parserApi === undefined) {
    parserApi = new API({ cwd: PACKAGE_ROOT });
  }
  return parserApi;
}

async function importedModules(
  source: string,
  fileName = "package.ts"
): Promise<string[]> {
  const imports: string[] = [];
  function inspect(node: Node) {
    let specifier: Node | undefined;
    if (isImportDeclaration(node) || isExportDeclaration(node)) {
      specifier = node.moduleSpecifier;
    } else if (isImportTypeNode(node) && isLiteralTypeNode(node.argument)) {
      specifier = node.argument.literal;
    } else if (
      isCallExpression(node) &&
      node.expression.kind === SyntaxKind.ImportKeyword
    ) {
      [specifier] = node.arguments;
    }
    if (specifier && isStringLiteral(specifier)) {
      imports.push(specifier.text);
    }
    node.forEachChild(inspect);
  }
  const retained = await getParserApi().createSourceFile(fileName, source);
  try {
    inspect(retained.sourceFile);
  } finally {
    await retained.dispose();
  }
  return imports;
}

async function privateImports(
  source: string,
  fileName = "package.ts"
): Promise<string[]> {
  return (await importedModules(source, fileName)).filter(
    (specifier) =>
      specifier.startsWith("@foundry/") || specifier.startsWith("~/")
  );
}

test("package import inspection checks declarations and dynamic imports, not config source strings", async () => {
  expect(
    await privateImports(
      'import type { T } from "@foundry/private"; type X = import("@foundry/query").X; import("~/dynamic");'
    )
  ).toEqual(["@foundry/private", "@foundry/query", "~/dynamic"]);
  expect(
    await privateImports(
      'const config = `import { step } from "@foundry/marbles";`;'
    )
  ).toEqual([]);
});

function run(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  try {
    return execFileSync(command, args, {
      cwd,
      encoding: "utf8",
      env,
      timeout: COMMAND_TIMEOUT_MS,
    });
  } catch (error) {
    if (error && typeof error === "object" && "stdout" in error) {
      process.stderr.write(String(error.stdout));
    }
    if (error && typeof error === "object" && "stderr" in error) {
      process.stderr.write(String(error.stderr));
    }
    throw error;
  }
}

async function expectSelfContained(
  packageDirectory: string,
  manifest: { dependencies: Record<string, string> }
) {
  expect(
    Object.keys(manifest.dependencies).filter((name) =>
      name.startsWith("@foundry/")
    )
  ).toEqual([]);
  const built = readdirSync(join(packageDirectory, "dist"), {
    encoding: "utf8",
    recursive: true,
  });
  expect(built.filter((file) => file.endsWith(".map"))).toEqual([]);
  for (const file of built) {
    if (file.endsWith(".js") || file.endsWith(".d.ts")) {
      expect(
        await privateImports(
          readFileSync(join(packageDirectory, "dist", file), "utf8"),
          file
        )
      ).toEqual([]);
    }
  }
}

async function readServerUrl(
  stream: ReadableStream<Uint8Array>
): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + SERVER_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    text += decoder.decode(value, { stream: true });
    const url = SERVER_URL.exec(text)?.[1];
    if (url) {
      reader.releaseLock();
      return url;
    }
  }
  reader.releaseLock();
  throw new Error(`Server did not print its URL:\n${text}`);
}

const EXPORTS = {
  ".": { default: "./dist/lib/index.js", types: "./dist/lib/index.d.ts" },
};
const NEEDS_BUN = "Spyglass serve needs Bun (>=1.3.14).";

let consumer = "";
let installed = "";
let cli = "";
let workspace = "";

beforeAll(async () => {
  consumer = mkdtempSync(join(tmpdir(), "spyglass-package-"));
  installed = join(consumer, "node_modules/@foundry.sh/spyglass");
  cli = join(consumer, "node_modules/.bin/spyglass");
  workspace = join(consumer, "workspace");
  const archive = process.env.PACKAGE_TARBALL ?? join(consumer, "package.tgz");
  if (!process.env.PACKAGE_TARBALL) {
    run(
      "bun",
      ["pm", "pack", "--ignore-scripts", "--filename", archive],
      PACKAGE_ROOT
    );
  }
  writeFileSync(
    join(consumer, "package.json"),
    JSON.stringify({
      dependencies: { "@foundry.sh/spyglass": `file:${archive}` },
      name: "spyglass-package-consumer",
      private: true,
      type: "module",
    })
  );
  await installFromLockedCache(consumer, REPO_ROOT);
  cpSync(FIXTURE, workspace, { recursive: true });
  mkdirSync(join(workspace, ".foundry/spyglass"), { recursive: true });
  writeFileSync(
    join(workspace, ".foundry/spyglass/config.json"),
    JSON.stringify({
      exclude: ["packages/docs-only"],
      rules: [
        { effect: "require", operator: "internalize", subject: "packages/a" },
      ],
    })
  );
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  await parserApi?.close();
  parserApi = undefined;
  if (consumer) {
    rmSync(consumer, { force: true, recursive: true });
  }
});

test(
  "the tarball installs and its bin scans, reports, exports, and serves a workspace",
  async () => {
    const manifest = JSON.parse(
      readFileSync(join(installed, "package.json"), "utf8")
    );
    expect(manifest.private).toBe(false);
    expect(manifest.repository.directory).toBe("apps/spyglass");
    expect(manifest.exports).toEqual(EXPORTS);
    expect(Object.keys(manifest.exports["."])).toEqual(["types", "default"]);
    expect(manifest.bin).toEqual({ spyglass: "./dist/lib/spyglass.js" });
    expect(readdirSync(installed)).not.toContain("src");
    expect(readdirSync(join(installed, "dist")).sort()).toEqual([
      "lib",
      "wasm",
      "web",
    ]);
    for (const file of ["spyglass.js", "index.js", "index.d.ts"]) {
      expect(existsSync(join(installed, "dist/lib", file))).toBe(true);
    }
    const wasmPath = join(installed, "dist/wasm/spyglass_wasm.wasm");
    expect(existsSync(wasmPath)).toBe(true);
    expect(statSync(wasmPath).size).toBeLessThan(MAX_RELEASE_WASM_BYTES);
    expect(existsSync(join(installed, "dist/web/index.html"))).toBe(true);
    await expectSelfContained(installed, manifest);
    expect(
      await importedModules(
        readFileSync(join(installed, "dist/lib/index.d.ts"), "utf8"),
        "index.d.ts"
      )
    ).toEqual([]);

    expect(run(cli, ["--help"], consumer)).toContain("spyglass scan [path]");
    const state = join(consumer, "state");
    const scanned = run(
      process.execPath,
      [cli, "scan", workspace, "--state", state],
      consumer,
      { ...process.env, PATH: "" }
    );
    expect(scanned).toContain("Dataset saved to ");
    const output = scanned.split("Dataset saved to ")[1]?.trim() ?? "";
    const dataset = JSON.parse(
      readFileSync(join(output, "manifest.json"), "utf8")
    );
    expect(dataset.schemaVersion).toBe(5);
    expect(dataset.coverage).toBe("complete");
    expect(
      dataset.packages
        .filter((entry: { status: string }) => entry.status === "complete")
        .map((entry: { id: string }) => entry.id)
    ).toEqual(["@s/a", "@s/b", "@s/c"]);
    expect(dataset.discovery.unitsSkipped).toContainEqual({
      name: "@s/docs-only",
      path: "packages/docs-only",
      reason: "excluded",
    });
    expect(existsSync(join(output, "internals"))).toBe(true);
    expect(existsSync(join(output, "dependencies/inventory.json"))).toBe(true);

    expect(
      run(cli, ["report", "@s/a", workspace, "--state", state], consumer)
    ).toContain("Target  @s/a");
    const site = join(consumer, "site");
    expect(
      run(cli, ["export", site, workspace, "--state", state], consumer)
    ).toBe(`Static viewer saved to ${site}\n`);
    expect(existsSync(join(site, "index.html"))).toBe(true);
    expect(readFileSync(join(site, "data/manifest.json"), "utf8")).toBe(
      readFileSync(join(output, "manifest.json"), "utf8")
    );

    const server = spawn(
      [cli, "serve", workspace, "--state", state, "--port", "0", "--no-open"],
      { cwd: consumer, stderr: "pipe", stdout: "pipe" }
    );
    try {
      const url = await readServerUrl(server.stdout);
      const index = await fetch(url);
      expect(index.status).toBe(200);
      expect(await index.text()).toContain("<html");
      const served = await fetch(new URL("data/manifest.json", url));
      expect(served.status).toBe(200);
      expect(await served.text()).toBe(
        readFileSync(join(output, "manifest.json"), "utf8")
      );
    } finally {
      server.kill();
      await server.exited;
    }
  },
  TEST_TIMEOUT_MS
);

test(
  "the installed library scans, reads back, and serves a workspace",
  () => {
    writeFileSync(join(consumer, "library.js"), LIBRARY_SCRIPT);
    const state = join(consumer, "library-state");
    const result = JSON.parse(
      run(
        process.execPath,
        ["library.js", workspace, state, join(consumer, "empty-state")],
        consumer,
        { ...process.env, PATH: "" }
      )
    );
    expect(result.exports).toEqual(VALUE_EXPORTS);
    expect(result.full).toMatchObject({
      internals: "@s/a",
      packages: ["@s/a:complete", "@s/b:complete", "@s/c:complete"],
      report: "@s/a",
      schemaVersion: 5,
      workspacePackages: 3,
    });
    expect(result.level).toEqual({
      internals: false,
      keys: ["manifest", "output"],
    });
    expect(result.replaced).toBe(true);
    expect(result.package).toEqual([
      "locality",
      "primitives",
      "responsibilities",
      "review",
      "rewiring",
      "topology",
    ]);
    expect(result.served.index).toBe(200);
    expect(result.served.manifest).toBe(
      readFileSync(join(result.full.output, "manifest.json"), "utf8")
    );
    expect(result.missing.notFound).toBe(true);
    expect(result.missing.message).toMatch(NO_DATASET);
  },
  TEST_TIMEOUT_MS
);

test(
  "a TypeScript consumer typechecks against the installed declarations",
  () => {
    writeFileSync(join(consumer, "types.ts"), TYPES_SOURCE);
    writeFileSync(
      join(consumer, "tsconfig.json"),
      JSON.stringify(TYPES_CONFIG)
    );
    run(
      join(REPO_ROOT, "node_modules/.bin/tsc"),
      ["--project", "tsconfig.json"],
      consumer
    );
  },
  TEST_TIMEOUT_MS
);

test(
  "Node imports the installed library and scans natively via WASM without bun on PATH",
  () => {
    const nodeBin = execFileSync("which", ["node"], {
      encoding: "utf8",
    }).trim();
    const result = JSON.parse(
      run(nodeBin, ["--input-type=module", "--eval", NODE_SCRIPT], consumer, {
        ...process.env,
        PATH: "",
        SPYGLASS_STATE: join(consumer, "node-state"),
        SPYGLASS_WORKSPACE: workspace,
      })
    );
    expect(result).toEqual({
      errors: ["DatasetNotFoundError", "DatasetReplacedError"],
      exports: VALUE_EXPORTS,
      scanned: "complete",
      serve: NEEDS_BUN,
    });
  },
  TEST_TIMEOUT_MS
);

test(
  "the installed bin names the missing viewer before it scans or serves",
  () => {
    const state = join(consumer, "state");
    const viewer = join(realpathSync(installed), "dist/web");
    rmSync(viewer, { force: true, recursive: true });
    const missingViewer = `Spyglass: The viewer's files are missing from ${viewer}. Reinstall the package, or build it first when running from source.\n`;
    const unserved = spawnSync(
      [cli, "serve", workspace, "--state", state, "--port", "0", "--no-open"],
      {
        cwd: consumer,
        stderr: "pipe",
        stdout: "pipe",
        timeout: SERVER_TIMEOUT_MS,
      }
    );
    expect(unserved.exitCode).toBe(1);
    expect(unserved.stderr.toString()).toBe(missingViewer);
    const unscanned = spawnSync(
      [cli, workspace, "--state", join(consumer, "fresh-state"), "--no-open"],
      {
        cwd: consumer,
        stderr: "pipe",
        stdout: "pipe",
        timeout: SERVER_TIMEOUT_MS,
      }
    );
    expect(unscanned.exitCode).toBe(1);
    expect(unscanned.stderr.toString()).toBe(missingViewer);
    expect(unscanned.stdout.toString()).not.toContain("saved to");
  },
  TEST_TIMEOUT_MS
);
