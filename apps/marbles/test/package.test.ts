import { execFileSync, spawnSync } from "node:child_process";
import {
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
import { dirname, join, relative, resolve } from "node:path";
import { Archive, JSONC, serve, sleep, spawn } from "bun";
import {
  createSourceFile,
  forEachChild,
  isCallExpression,
  isExportDeclaration,
  isExternalModuleReference,
  isIdentifier,
  isImportDeclaration,
  isImportEqualsDeclaration,
  isImportTypeNode,
  isLiteralTypeNode,
  isModuleDeclaration,
  isStringLiteral,
  type Node,
  ScriptTarget,
  SyntaxKind,
} from "typescript";
import { expect, test } from "vitest";
import { initializeDatabase } from "~/database/open";
import { DatabaseProviderStore } from "~/database/providers";
import { stateDatabase } from "~/layout";
import {
  apiProblems,
  readPublicExports,
  renderExportIndex,
} from "../scripts/knowledge";
import { type TestHome, testHome } from "./helpers/home";
import { rawMcpSession, strayLines } from "./helpers/mcp-stdio";
import { openTerminal } from "./helpers/screen";

const ACTIVITY_HEADING = /Activity \d+/;
const IN_PROGRESS_HEADING = /In progress \d+/;

async function inspectDashboard(
  cli: string,
  cwd: string,
  home: TestHome,
  cols: number,
  env = home.env
) {
  const terminal = openTerminal(home, [cli], { cols, cwd, env, rows: 40 });
  const { child } = terminal;
  try {
    const deadline = Date.now() + 20_000;
    while (
      !(
        (await terminal.shown("Open this workspace")) ||
        (await terminal.shown("Press Enter to enter"))
      )
    ) {
      if (Date.now() > deadline || child.exitCode !== null) {
        throw new Error(
          `Missing startup screen in terminal output: ${await terminal.text()}`
        );
      }
      await sleep(25);
    }
    if (await terminal.shown("Open this workspace")) {
      await terminal.send("\r");
    }
    await terminal.see("Press Enter to enter", 0, 15_000);
    await terminal.send("\r");
    await terminal.see("Tab In progress", 0, 15_000);
    const dashboard = await terminal.text();
    await terminal.send("\t");
    await terminal.see("Tab Activity");
    const afterTab = await terminal.text();
    await terminal.send("C");
    await terminal.see("1 Triggers");
    const catalog = await terminal.text();
    await terminal.send("q");
    await terminal.see("Quit Marbles?");
    await terminal.send("\x03");
    const closeDeadline = Date.now() + 8000;
    while (child.exitCode === null) {
      if (Date.now() > closeDeadline) {
        throw new Error("Packaged dashboard did not close");
      }
      await sleep(25);
    }
    return { afterTab, catalog, dashboard, exitCode: await child.exited };
  } finally {
    await terminal.dispose();
  }
}

interface LockfileShape {
  packages?: Record<string, unknown[]>;
}

function collectFiles(
  dir: string,
  prefix: string,
  out: Record<string, Uint8Array>
): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    const rel = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      collectFiles(full, rel, out);
    } else if (entry.isFile()) {
      out[rel] = readFileSync(full);
    }
  }
}

function findCachedPackageDir(
  cacheDir: string,
  name: string,
  version: string
): string | undefined {
  const defaultDir = join(cacheDir, `${name}@${version}@@@1`);
  if (existsSync(join(defaultDir, "package.json"))) {
    return defaultDir;
  }
  const slash = name.lastIndexOf("/");
  const parent = slash > 0 ? join(cacheDir, name.slice(0, slash)) : cacheDir;
  const base = slash > 0 ? name.slice(slash + 1) : name;
  if (!existsSync(parent)) {
    return undefined;
  }
  const prefix = `${base}@${version}@@@`;
  for (const entry of readdirSync(parent)) {
    if (entry.startsWith(prefix)) {
      const candidate = join(parent, entry);
      if (existsSync(join(candidate, "package.json"))) {
        return candidate;
      }
    }
  }
  return undefined;
}

function indexLockedPackages(
  repoRoot: string,
  cacheDir: string
): Map<string, Map<string, string>> {
  const lock = JSONC.parse(
    readFileSync(join(repoRoot, "bun.lock"), "utf8")
  ) as LockfileShape;
  const registry = new Map<string, Map<string, string>>();
  for (const entry of Object.values(lock.packages ?? {})) {
    const [id] = entry;
    if (typeof id !== "string" || id.includes("@workspace:")) {
      continue;
    }
    const at = id.lastIndexOf("@");
    if (at <= 0) {
      continue;
    }
    const name = id.slice(0, at);
    const version = id.slice(at + 1);
    const pkgCache = findCachedPackageDir(cacheDir, name, version);
    if (!pkgCache) {
      continue;
    }
    let versions = registry.get(name);
    if (versions === undefined) {
      versions = new Map();
      registry.set(name, versions);
    }
    versions.set(version, pkgCache);
  }
  return registry;
}

async function installFromLockedCache(
  consumerDir: string,
  repoRoot: string
): Promise<void> {
  const hostCacheDir = execFileSync("bun", ["pm", "cache"], {
    encoding: "utf8",
  }).trim();
  const registry = indexLockedPackages(repoRoot, hostCacheDir);
  const tarballs = new Map<string, Uint8Array>();

  const server = serve({
    async fetch(req) {
      const url = new URL(req.url);
      const path = decodeURIComponent(url.pathname);
      if (path.startsWith("/-/")) {
        const key = path.slice(3, -4);
        let bytes = tarballs.get(key);
        if (!bytes) {
          const split = key.lastIndexOf("/");
          const name = key.slice(0, split);
          const version = key.slice(split + 1);
          const pkgCache = registry.get(name)?.get(version);
          if (!pkgCache) {
            return new Response("Not found", { status: 404 });
          }
          const files: Record<string, Uint8Array> = {};
          collectFiles(pkgCache, "package", files);
          bytes = await new Archive(files, { compress: "gzip" }).bytes();
          tarballs.set(key, bytes);
        }
        return new Response(new Uint8Array(bytes), {
          headers: { "content-type": "application/gzip" },
        });
      }
      const name = path.slice(1);
      const versions = registry.get(name);
      if (!versions) {
        return new Response("Not found", { status: 404 });
      }
      const versionsObj: Record<string, unknown> = {};
      let latest = "";
      for (const [ver, pkgCache] of versions) {
        latest = ver;
        const manifest = JSON.parse(
          readFileSync(join(pkgCache, "package.json"), "utf8")
        ) as Record<string, unknown>;
        versionsObj[ver] = {
          ...manifest,
          dist: {
            tarball: `${url.origin}/-/${encodeURIComponent(name)}/${ver}.tgz`,
          },
        };
      }
      return Response.json({
        "dist-tags": { latest },
        name,
        versions: versionsObj,
      });
    },
    hostname: "127.0.0.1",
    port: 0,
  });

  const isolatedCache = mkdtempSync(join(tmpdir(), "bun-locked-cache-"));
  try {
    const proc = spawn(
      ["bun", "install", "--ignore-scripts", `--registry=${server.url.origin}`],
      {
        cwd: consumerDir,
        env: { ...process.env, BUN_INSTALL_CACHE_DIR: isolatedCache },
        stderr: "pipe",
        stdout: "pipe",
      }
    );
    const code = await proc.exited;
    if (code !== 0) {
      const stderr = await new Response(proc.stderr).text();
      throw new Error(
        `bun install failed with exit code ${code}:\n${stderr.trim()}`
      );
    }
  } finally {
    await server.stop(true);
    rmSync(isolatedCache, { force: true, recursive: true });
  }
}

const QUEUED_RUN_ID = /^rn-\S+$/;
const CURRENT_GENERATION = /engine generation \d+: pid \d+ · current/;

const PACKAGE_ROOT = resolve(import.meta.dirname, "..");
const REPO_ROOT = resolve(PACKAGE_ROOT, "../..");
const SCOPE_MARK = /^@/;
const REQUIRE_CALLS = new Set(["require", "__require"]);
function loadsModule(callee: Node): boolean {
  return (
    callee.kind === SyntaxKind.ImportKeyword ||
    (isIdentifier(callee) && REQUIRE_CALLS.has(callee.text))
  );
}

function specifierOf(node: Node): Node | undefined {
  if (isImportDeclaration(node) || isExportDeclaration(node)) {
    return node.moduleSpecifier;
  }
  if (
    isImportEqualsDeclaration(node) &&
    isExternalModuleReference(node.moduleReference)
  ) {
    return node.moduleReference.expression;
  }
  if (isImportTypeNode(node) && isLiteralTypeNode(node.argument)) {
    return node.argument.literal;
  }
  if (isModuleDeclaration(node)) {
    return node.name;
  }
  return isCallExpression(node) && loadsModule(node.expression)
    ? node.arguments[0]
    : undefined;
}

function moduleSpecifiers(source: string): string[] {
  const imports: string[] = [];
  function inspect(node: Node) {
    const specifier = specifierOf(node);
    if (specifier && isStringLiteral(specifier)) {
      imports.push(specifier.text);
    }
    forEachChild(node, inspect);
  }
  const file = createSourceFile(
    "package.ts",
    source,
    ScriptTarget.Latest,
    true
  );
  inspect(file);
  return [
    ...file.typeReferenceDirectives.map(({ fileName }) => fileName),
    ...imports,
  ];
}

function privateImports(source: string): string[] {
  return moduleSpecifiers(source).filter(
    (specifier) =>
      specifier.startsWith("@foundry/") || specifier.startsWith("~/")
  );
}

function importedPackages(source: string): string[] {
  return moduleSpecifiers(source).flatMap((specifier) => {
    if (specifier.startsWith(".") || specifier.startsWith("node:")) {
      return [];
    }
    const [scope = "", name = ""] = specifier.split("/");
    return [scope.startsWith("@") ? `${scope}/${name}` : scope];
  });
}

function undeclaredPackages(
  names: readonly string[],
  dependencies: Readonly<Record<string, string>>
): string[] {
  return names.filter(
    (name) =>
      !(
        Object.hasOwn(dependencies, name) ||
        Object.hasOwn(
          dependencies,
          `@types/${name.replace(SCOPE_MARK, "").replace("/", "__")}`
        )
      )
  );
}

const OPTIONAL_PROVIDER_SDKS = [
  "@anthropic-ai/claude-agent-sdk",
  "@anthropic-ai/sdk",
  "@cursor/sdk",
];

test("the direct Claude Agent SDK installs cleanly at the tested version", async () => {
  const consumer = mkdtempSync(join(tmpdir(), "marbles-claude-sdk-"));
  try {
    const { dependencies, devDependencies } = JSON.parse(
      readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8")
    );
    writeFileSync(
      join(consumer, "package.json"),
      JSON.stringify({
        dependencies: Object.fromEntries(
          [
            "@anthropic-ai/claude-agent-sdk",
            "@anthropic-ai/sdk",
            "@modelcontextprotocol/sdk",
            "zod",
          ].map((name) => [name, devDependencies[name] ?? dependencies[name]])
        ),
        private: true,
        type: "module",
      })
    );
    await installFromLockedCache(consumer, REPO_ROOT);
    const resolved = JSON.parse(
      run(
        "bun",
        [
          "-e",
          `import { createRequire } from "node:module";
          const require = createRequire(import.meta.dir + "/package.json");
          const directSdk = require.resolve("@anthropic-ai/claude-agent-sdk");
          console.log(JSON.stringify({ directSdk }));
          await import("@anthropic-ai/claude-agent-sdk");`,
        ],
        consumer
      )
    );
    expect(
      JSON.parse(
        readFileSync(join(dirname(resolved.directSdk), "package.json"), "utf8")
      ).version
    ).toBe("0.3.330");
  } finally {
    rmSync(consumer, { force: true, recursive: true });
  }
}, 120_000);

const PROVIDER_ENTRIES = [
  "providers/antigravity",
  "providers/claude-code",
  "providers/codex",
  "providers/cursor",
  "providers/gateway",
  "providers/hermes",
  "providers/opencode",
  "providers/pi",
  "providers/vercel",
];

const OPT_IN_MODELS: Record<string, string> = {
  "providers/gateway": "function gatewayModels(",
  "providers/vercel": "function vercelModels(",
};

const MODEL_FACTORY_ENTRIES = new Set(["engine", "lib"]);

const OPT_IN_MARKERS: Record<string, string> = {
  "providers/gateway": "OpenAI-compatible gateway",
  "providers/vercel": "Vercel AI Gateway",
};

function distFiles(dist: string, directory = dist): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((each) => {
    const path = join(directory, each.name);
    if (each.isDirectory()) {
      return each.name === "migrations" ? [] : distFiles(dist, path);
    }
    return [relative(dist, path)];
  });
}

function staticGraph(dist: string, entry: string): string[] {
  const seen = new Set<string>();
  function visit(file: string) {
    if (seen.has(file)) {
      return;
    }
    seen.add(file);
    const source = createSourceFile(
      file,
      readFileSync(join(dist, file), "utf8"),
      ScriptTarget.Latest,
      true
    );
    for (const node of source.statements) {
      if (
        (isImportDeclaration(node) || isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        isStringLiteral(node.moduleSpecifier) &&
        node.moduleSpecifier.text.startsWith(".")
      ) {
        visit(join(dirname(file), node.moduleSpecifier.text));
      }
    }
  }
  visit(entry);
  return [...seen];
}

function staticImports(dist: string, entry: string): string[] {
  const seen = new Set<string>();
  const specifiers = new Set<string>();
  function visit(file: string) {
    if (seen.has(file)) {
      return;
    }
    seen.add(file);
    const source = createSourceFile(
      file,
      readFileSync(join(dist, file), "utf8"),
      ScriptTarget.Latest,
      true
    );
    for (const node of source.statements) {
      if (
        (isImportDeclaration(node) || isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        isStringLiteral(node.moduleSpecifier)
      ) {
        const { text } = node.moduleSpecifier;
        if (text.startsWith(".")) {
          visit(join(dirname(file), text));
        } else {
          specifiers.add(text);
        }
      }
    }
  }
  visit(entry);
  return [...specifiers];
}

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
      timeout: 120_000,
    });
  } catch (error) {
    if (error && typeof error === "object" && "stdout" in error) {
      process.stderr.write(String(error.stdout));
    }
    throw error;
  }
}

test("consumer peer repairs omit development tooling and preserve the dashboard", async () => {
  const consumer = mkdtempSync(join(tmpdir(), "marbles-repaired-peers-"));
  try {
    const archive =
      process.env.PACKAGE_TARBALL ?? join(consumer, "package.tgz");
    if (!process.env.PACKAGE_TARBALL) {
      run(
        "bun",
        ["pm", "pack", "--ignore-scripts", "--filename", archive],
        PACKAGE_ROOT
      );
    }
    const { packageExtensions } = JSON.parse(
      readFileSync(resolve(PACKAGE_ROOT, "../../package.json"), "utf8")
    );
    writeFileSync(
      join(consumer, "package.json"),
      JSON.stringify({
        dependencies: { "@foundry.sh/marbles": `file:${archive}` },
        name: "marbles-repaired-peer-consumer",
        packageExtensions,
        private: true,
        type: "module",
      })
    );
    await installFromLockedCache(consumer, REPO_ROOT);
    for (const dependency of ["react-devtools-core", "typescript"]) {
      expect(existsSync(join(consumer, "node_modules", dependency))).toBe(
        false
      );
    }
    expect(existsSync(join(consumer, "node_modules/web-tree-sitter"))).toBe(
      true
    );
    writeFileSync(
      join(consumer, "marbles.config.ts"),
      'import { step } from "@foundry.sh/marbles"; export const repaired = step("repaired").do(() => "ready");'
    );
    const cli = join(consumer, "node_modules/.bin/marbles");
    const home = testHome();
    const env = { ...home.env, DEV: "false" };
    expect(run(cli, ["list"], consumer, env)).toContain("[step] repaired");
    const screens = await inspectDashboard(cli, consumer, home, 76, env);
    expect(screens.dashboard).toContain("Runs");
    expect(screens.dashboard).toMatch(ACTIVITY_HEADING);
    expect(screens.dashboard).not.toMatch(IN_PROGRESS_HEADING);
    expect(screens.afterTab).toMatch(IN_PROGRESS_HEADING);
    expect(screens.afterTab).not.toMatch(ACTIVITY_HEADING);
    expect(screens.catalog).toContain("1 Triggers");
    expect(screens.exitCode).toBe(0);
  } finally {
    rmSync(consumer, { force: true, recursive: true });
  }
}, 120_000);

test("the tarball installs and shares the library registry with the CLI", async () => {
  const consumer = mkdtempSync(join(tmpdir(), "marbles-package-"));
  const standalone = mkdtempSync(join(tmpdir(), "marbles-global-"));
  try {
    const archive =
      process.env.PACKAGE_TARBALL ?? join(consumer, "package.tgz");
    if (!process.env.PACKAGE_TARBALL) {
      run(
        "bun",
        ["pm", "pack", "--ignore-scripts", "--filename", archive],
        PACKAGE_ROOT
      );
    }
    const { packageExtensions } = JSON.parse(
      readFileSync(resolve(PACKAGE_ROOT, "../../package.json"), "utf8")
    );
    writeFileSync(
      join(consumer, "package.json"),
      JSON.stringify({
        dependencies: {
          "@foundry.sh/marbles": `file:${archive}`,
          zod: "^4.4.3",
        },
        name: "marbles-package-consumer",
        packageExtensions,
        private: true,
        type: "module",
      })
    );
    await installFromLockedCache(consumer, REPO_ROOT);
    const installed = join(consumer, "node_modules/@foundry.sh/marbles");
    const manifest = JSON.parse(
      readFileSync(join(installed, "package.json"), "utf8")
    );
    expect(readdirSync(installed)).not.toContain("src");
    expect(readdirSync(installed)).toContain("LICENSE.vendors");
    expect(
      readdirSync(join(installed, "dist", "migrations", "meta"))
    ).toContain("_journal.json");
    expect(
      Object.entries(manifest).filter(
        ([, value]) =>
          typeof value === "object" &&
          value !== null &&
          Object.hasOwn(value, "@fal-ai/client")
      ),
      "the manifest lists @fal-ai/client"
    ).toEqual([]);
    for (const file of distFiles(join(installed, "dist"))) {
      if (file.endsWith(".js") || file.endsWith(".d.ts")) {
        const source = readFileSync(join(installed, "dist", file), "utf8");
        expect(privateImports(source)).toEqual([]);
        expect(
          moduleSpecifiers(source).filter((specifier) =>
            specifier.startsWith("@fal-ai/")
          ),
          `${file} imports fal`
        ).toEqual([]);
      }
      if (file.endsWith(".d.ts")) {
        expect(
          undeclaredPackages(
            importedPackages(
              readFileSync(join(installed, "dist", file), "utf8")
            ),
            manifest.dependencies
          ),
          `${file} imports a package that is not a dependency`
        ).toEqual([]);
      }
    }
    writeFileSync(
      join(consumer, "marbles.config.ts"),
      `
import { step, workflow } from "@foundry.sh/marbles";
import { z } from "zod";
const named = z.object({ name: z.string() });
const greet = step("packed-greet").input(named).do((input) => ({ greeting: \`Hello \${input.name}\` }));
export const packedWorkflow = workflow("packed-workflow").input(named).next(greet);
`
    );
    writeFileSync(
      join(consumer, "types.ts"),
      `
import { step } from "@foundry.sh/marbles";
import { z } from "zod";
step("typed").input(z.object({ text: z.string() })).do((input) => input.text.length);
// @ts-expect-error Step names must be strings.
step(123);
`
    );
    writeFileSync(
      join(consumer, "host.ts"),
      `
import { packedWorkflow } from "./marbles.config";
import {
  CommandError,
  PromptError,
  step,
  TaskError,
  type TaskErrorCode,
  UsageError,
  type UsageErrorCode,
} from "@foundry.sh/marbles";
import {
  Artifacts,
  CommandError as LibCommandError,
  Engine,
  MemoryArtifactStore,
  MemoryRunOutputSink,
  MemorySessionStore,
  Models,
  PORTABLE_OWNER_LIVENESS,
  PromptError as LibPromptError,
  Sessions,
  TaskConflictError as LibTaskConflictError,
  TaskError as LibTaskError,
  Tasks,
  UsageError as LibUsageError,
} from "@foundry.sh/marbles/lib";
import type { SessionStore, SessionStoreWrite } from "@foundry.sh/marbles/lib";
import { piProvider } from "@foundry.sh/marbles/providers/pi";
import { Marbles, sqliteStore } from "@foundry.sh/marbles/sdk";
const root = ".";
const inner = new MemorySessionStore();
const sessions: SessionStore = {
  commit: (write: SessionStoreWrite) => inner.commit(write),
  getMessage: (id) => inner.getMessage(id),
  getSession: (id) => inner.getSession(id),
  listMessages: (sessionId) => inner.listMessages(sessionId),
  transaction: (work) => inner.transaction(work),
};
const written = new Sessions({ store: sessions });
await written.createSession({ id: "host" });
await written.appendMessage({ parts: [{ text: "hi", type: "text" }], role: "user", sessionId: "host" });
const instances = {
  artifacts: new Artifacts({ store: new MemoryArtifactStore() }),
  containers: () => Promise.reject(new Error("this host has no sandbox runtime")),
  models: new Models({ providers: [piProvider()] }),
  pools: { system: { limit: Number.POSITIVE_INFINITY } },
  sessions,
};
const engine = new Engine({ ...instances, root, workspaceId: "host" });
if (instances.models.providers.find((provider) => provider.id === "pi")?.available) throw new Error("Unconfigured Pi must stay unavailable");
if (typeof PORTABLE_OWNER_LIVENESS.identity !== "function" || !(new MemoryRunOutputSink())) throw new Error("Portable lib exports must be available");
// @ts-expect-error An engine needs every instance.
new Engine({ root, workspaceId: "host" });
engine.define(packedWorkflow);
engine.task<{ n: number }, number>({
  name: "host-save",
  pool: "system",
  run: (input, context) => {
    context.observe({ kind: "result", type: "save" });
    return input.n + 1;
  },
});
await engine.start();
const greeted = await engine.run<{ greeting: string }>("packed-workflow", { name: "host" });
const value = await engine.run<number>("host-save", { n: 1 });
const marbles = await new Marbles({
  definitions: [packedWorkflow],
  root,
  store: sqliteStore("./sdk-state/marbles.db"),
  workspaceId: "sdk",
}).start();
const viaSdk = await marbles.launch<{ greeting: string }>("packed-workflow", { name: "sdk" }, { key: "once" });
const sdkGreeted = await viaSdk.result;
const sdkRuns = await marbles.runs.list();
await marbles.dispose();
if (sdkGreeted.greeting !== greeted.greeting.replace("host", "sdk") || sdkRuns.length !== 1 || sdkRuns[0]?.id !== viaSdk.id) {
  throw new Error("The SDK entry must run and list a stored workflow");
}
const recorded = engine.executions.list().find((entry) => entry.name === "host-save");
const created = await new Tasks({ store: engine.taskStore }).create({ title: "Packed task" });
if (
  TaskError !== LibTaskError ||
  UsageError !== LibUsageError ||
  CommandError !== LibCommandError ||
  PromptError !== LibPromptError
) {
  throw new Error("Root error classes must be identical across @foundry.sh/marbles and @foundry.sh/marbles/lib");
}
const usageCodeCheck: UsageErrorCode = "account_not_found";
if (usageCodeCheck !== "account_not_found") {
  throw new Error("Expected UsageErrorCode type to resolve");
}
const duplicateError = await new Tasks({ store: engine.taskStore })
  .create({ id: created.id, title: "Duplicate packed task" })
  .catch((error: unknown) => error);
if (
  !(duplicateError instanceof TaskError) ||
  !(duplicateError instanceof LibTaskConflictError) ||
  !(duplicateError instanceof LibTaskError)
) {
  throw new Error("TaskError instanceof must hold across entry points");
}
const duplicateCode: TaskErrorCode = duplicateError.code;
if (duplicateCode !== "conflict") {
  throw new Error(\`Expected conflict error code, got \${duplicateCode}\`);
}
const listed = engine.definitions().map((entry) => entry.name).join(",");
await engine.stop();
await engine.dispose();
console.log(greeted.greeting, value, recorded?.pool, recorded?.status, recorded?.observations.length, created.title, listed);
console.log("host sessions", (await sessions.listMessages("host")).length, typeof sessions.transaction);
`
    );
    writeFileSync(
      join(consumer, "providers.ts"),
      `
import { defineProvider, type ProviderInstance, type ProviderPlugin, type ProviderSetup } from "@foundry.sh/marbles/providers";
import { antigravity } from "@foundry.sh/marbles/providers/antigravity";
import { claudeCode } from "@foundry.sh/marbles/providers/claude-code";
import { codex } from "@foundry.sh/marbles/providers/codex";
import { cursor } from "@foundry.sh/marbles/providers/cursor";
import { gateway } from "@foundry.sh/marbles/providers/gateway";
import { hermes } from "@foundry.sh/marbles/providers/hermes";
import { opencode } from "@foundry.sh/marbles/providers/opencode";
import { pi } from "@foundry.sh/marbles/providers/pi";
import { vercel } from "@foundry.sh/marbles/providers/vercel";
import { z } from "zod";
const settings = z.object({ region: z.string() });
function create({ id, models, settings: { region } }: ProviderSetup<z.infer<typeof settings>>): ProviderInstance {
  return { provider: { available: region !== "", id, languageModel: () => { throw new Error("offline"); }, models: [...models] } };
}
const acme: ProviderPlugin<z.infer<typeof settings>> = defineProvider({
  catalog: () => [{ id: "echo", kind: "text", modelId: "echo" }],
  create,
  id: "acme",
  label: "Acme",
  settings,
});
const all: readonly ProviderPlugin[] = [acme, antigravity, claudeCode, codex, cursor, gateway, hermes, opencode, pi, vercel];
// @ts-expect-error A provider needs create().
defineProvider({ catalog: () => [], id: "broken", label: "Broken", settings });
console.log(all.length);
`
    );
    writeFileSync(
      join(consumer, "prompt.ts"),
      `
import { type Prompt, prompt } from "@foundry.sh/marbles";
import { PromptError } from "@foundry.sh/marbles/lib";
const review: Prompt = prompt\`$code-review, then ask @"reviewer (agent)".\`;
const nested: Prompt = prompt\`\${review} Use @AGENTS.md.\`;
console.log(nested.text, "|", typeof PromptError === "function");
`
    );
    for (const sdk of OPTIONAL_PROVIDER_SDKS) {
      expect(manifest.dependencies).not.toHaveProperty(sdk);
      expect(manifest.optionalDependencies ?? {}).not.toHaveProperty(sdk);
      expect(manifest.peerDependencies).toHaveProperty(sdk);
      expect(manifest.peerDependenciesMeta[sdk]).toEqual({ optional: true });
      expect(existsSync(join(consumer, "node_modules", sdk))).toBe(false);
    }
    const entries = [
      "cli",
      "daemon",
      "generation",
      "index",
      "lib",
      "providers",
    ];
    for (const entry of [...entries, ...PROVIDER_ENTRIES]) {
      expect(
        staticImports(join(installed, "dist"), `${entry}.js`).filter(
          (specifier) => OPTIONAL_PROVIDER_SDKS.includes(specifier)
        ),
        `${entry} eagerly imports an optional provider SDK`
      ).toEqual([]);
    }
    const graphText = (entry: string) =>
      staticGraph(join(installed, "dist"), `${entry}.js`)
        .map((file) => readFileSync(join(installed, "dist", file), "utf8"))
        .join("\n");
    for (const [provider, marker] of Object.entries(OPT_IN_MODELS)) {
      expect(graphText(provider)).toContain(marker);
      for (const entry of [...entries, ...PROVIDER_ENTRIES].filter(
        (each) => each !== provider && !MODEL_FACTORY_ENTRIES.has(each)
      )) {
        expect(
          graphText(entry).includes(marker),
          `${entry} imports the models behind ${provider}`
        ).toBe(false);
      }
    }
    for (const [provider, marker] of Object.entries(OPT_IN_MARKERS)) {
      expect(graphText(provider), `${provider} holds its provider`).toContain(
        marker
      );
      for (const entry of [...entries, ...PROVIDER_ENTRIES]) {
        if (entry !== provider) {
          expect(
            graphText(entry).includes(marker),
            `${entry} imports ${provider}`
          ).toBe(false);
        }
      }
    }
    run(
      "bun",
      [
        resolve(PACKAGE_ROOT, "../../node_modules/typescript/bin/tsc"),
        "--noEmit",
        "--strict",
        "--skipLibCheck",
        "--target",
        "esnext",
        "--module",
        "preserve",
        "--moduleResolution",
        "bundler",
        "types.ts",
        "host.ts",
        "prompt.ts",
        "providers.ts",
      ],
      consumer
    );
    expect(run("bun", ["prompt.ts"], consumer)).toContain(
      '$code-review, then ask @"reviewer (agent)". Use @AGENTS.md. | true'
    );
    const hostOut = run("bun", ["host.ts"], consumer);
    expect(hostOut).toContain(
      "Hello host 2 system complete 1 Packed task packed-workflow"
    );
    expect(hostOut).toContain("host sessions 1 function");
    const cli = join(consumer, "node_modules/.bin/marbles");
    const home = testHome();
    const { state } = home.layout;
    const marbles = (args: string[], env = home.env) =>
      run(cli, args, consumer, env);
    try {
      const screens = await inspectDashboard(cli, consumer, home, 120);
      expect(screens.dashboard).toContain("Runs");
      expect(screens.dashboard).toMatch(ACTIVITY_HEADING);
      expect(screens.dashboard).toMatch(IN_PROGRESS_HEADING);
      expect(screens.afterTab).toContain("Tab Activity");
      expect(screens.catalog).toContain("1 Triggers");
      expect(screens.exitCode).toBe(0);
      writeFileSync(join(consumer, ".env"), "MARBLES_PACKAGE_PROBE=dotenv\n");
      expect(run(cli, ["--help"], consumer)).toContain(
        "programmable workspace automation"
      );
      expect(() =>
        execFileSync("bun", [cli, "--help"], { cwd: consumer, stdio: "pipe" })
      ).toThrow("Bun loaded .env");
      rmSync(join(consumer, ".env"));
      expect(marbles(["list"])).toContain("[workflow] packed-workflow");
      expect(
        marbles(["trigger", "packed-workflow", "--input", '{"name":"daemon"}'])
      ).toContain("Hello daemon");
      const queued = marbles([
        "trigger",
        "packed-workflow",
        "--async",
        "--input",
        '{"name":"queue"}',
        "--key",
        "packed",
      ]).trim();
      expect(queued).toMatch(QUEUED_RUN_ID);
      expect(marbles(["watch", queued])).toContain("Hello queue");
      expect(
        marbles([
          "trigger",
          "packed-workflow",
          "--async",
          "--key",
          "packed",
        ]).trim()
      ).toBe(queued);
      const status = marbles(["workspaces"]);
      expect(status).toContain("marbles process: pid");
      expect(status).toContain("(generation)");
      expect(status).toMatch(CURRENT_GENERATION);
      expect(readdirSync(state)).toContain("marbles.db");
      expect(status).toContain(consumer);
      const statusJson = JSON.parse(marbles(["workspaces", "--json"])) as {
        process: { alive: boolean } | null;
      };
      expect(statusJson.process?.alive).toBe(true);
      expect(marbles(["tasks", "create", "Through the generation"])).toContain(
        "Through the generation"
      );
    } finally {
      expect(marbles(["stop"])).toContain("stopped Marbles process");
    }
    expect(marbles(["workspaces"])).toContain(consumer);
    const listedTasks = (env: Record<string, string>) =>
      (
        JSON.parse(marbles(["tasks", "list", "--json"], env)).items as {
          title: string;
        }[]
      ).map((task) => task.title);
    expect(listedTasks(home.env)).toEqual(["Through the generation"]);
    const tasksHome = testHome();
    expect(marbles(["tasks", "create", "Packed"], tasksHome.env)).toContain(
      "Packed"
    );
    expect(readdirSync(tasksHome.layout.state)).toContain("marbles.db");
    expect(listedTasks(tasksHome.env)).toEqual(["Packed"]);
    const mcpHome = testHome();
    const session = await rawMcpSession(
      cli,
      ["mcp", "--source", join(consumer, "marbles.config.ts")],
      { cwd: consumer, env: mcpHome.env }
    );
    const listed = await session.request("tools/list");
    const ended = await session.close();
    expect(ended.code, ended.stderr).toBe(0);
    expect(listed).toMatchObject({
      result: {
        tools: expect.arrayContaining([
          expect.objectContaining({ name: "enqueue_workflow" }),
          expect.objectContaining({ name: "list" }),
        ]),
      },
    });
    expect(strayLines(ended.stdout)).toEqual([]);
    expect(marbles(["stop"], mcpHome.env)).toContain(
      "no Marbles process is running"
    );
    writeFileSync(join(standalone, "workspace-marker.txt"), "workspace root");
    const authoring = join(standalone, ".foundry", "marbles");
    mkdirSync(authoring, { recursive: true });
    writeFileSync(
      join(authoring, "inventory.ts"),
      `
import { step, workspace } from "@foundry.sh/marbles";

export const inventory = step("inventory").do(async () => ({ paths: (await workspace.current.files()).map((file) => file.path) }));
`
    );
    const standaloneHome = testHome();
    expect(run(cli, ["list"], standalone, standaloneHome.env)).toContain(
      "inventory"
    );
    try {
      const inventory = execFileSync(cli, ["trigger", "inventory"], {
        cwd: standalone,
        encoding: "utf8",
        env: { ...standaloneHome.env, PATH: dirname(process.execPath) },
        timeout: 30_000,
      });
      expect(inventory).toContain("workspace-marker.txt");
    } finally {
      run(cli, ["stop"], standalone, standaloneHome.env);
    }
    const providersHome = testHome();
    const machine = await initializeDatabase(
      stateDatabase(providersHome.layout.state)
    );
    try {
      await new DatabaseProviderStore({ database: machine.database }).update(
        undefined,
        () => ({
          machine: {
            providers: [
              {
                enabled: true,
                id: "vercel",
                plugin: "vercel",
                settings: {
                  apiKey: "MARBLES_PACKAGE_VERCEL_KEY",
                  baseURL: "http://127.0.0.1:9",
                },
              },
            ],
            version: 1,
          },
        })
      );
    } finally {
      machine.close();
    }
    const daemonLog = join(providersHome.layout.state, "daemon.log");
    let logOffset = 0;
    const rolled = () => {
      const result = spawnSync(cli, ["trigger", "inventory"], {
        cwd: standalone,
        encoding: "utf8",
        env: {
          ...providersHome.env,
          MARBLES_PACKAGE_VERCEL_KEY: "key",
          PATH: dirname(process.execPath),
        },
        timeout: 30_000,
      });
      expect(result.status, result.stderr).toBe(0);
      const log = readFileSync(daemonLog, "utf8");
      const fresh = log.slice(logOffset);
      logOffset = log.length;
      return `${result.stdout}${result.stderr}${fresh}`;
    };
    try {
      const undefinedVercel =
        'provider "vercel" is unavailable: this workspace does not define it';
      expect(rolled()).toContain(undefinedVercel);
      writeFileSync(
        join(authoring, "providers.ts"),
        `
import { defineProvider } from "@foundry.sh/marbles/providers";
import { claudeCode } from "@foundry.sh/marbles/providers/claude-code";
import { vercel } from "@foundry.sh/marbles/providers/vercel";

export const claudeProvider = defineProvider(claudeCode);
export const vercelProvider = defineProvider(vercel);
if (vercelProvider.id !== vercel.id) throw new Error("defineProvider returns its provider");
`
      );
      run(cli, ["stop"], standalone, providersHome.env);
      const defined = rolled();
      expect(defined).not.toContain(undefinedVercel);
      expect(defined).toContain('"vercel" has no models');
      expect(defined).toContain("workspace-marker.txt");
      rmSync(join(authoring, "providers.ts"));
    } finally {
      run(cli, ["stop"], standalone, providersHome.env);
    }
    for (const directory of [consumer, standalone]) {
      const config =
        directory === standalone
          ? join(authoring, "inventory.ts")
          : join(directory, "marbles.config.ts");
      const listHome = testHome();
      writeFileSync(config, 'import "@foundry.sh/marbles";');
      expect(run(cli, ["list"], directory, listHome.env)).not.toContain(
        "[step]"
      );
      writeFileSync(
        config,
        'import { step } from "@foundry.sh/marbles"; export const packedSummary = step("packed-summary").do(() => "packed");'
      );
      expect(
        run(cli, ["list"], directory, listHome.env)
          .split("\n")
          .filter((line) => line.startsWith("[step]"))
      ).toEqual(["[step] packed-summary"]);
    }
    for (const sdk of OPTIONAL_PROVIDER_SDKS) {
      rmSync(join(consumer, "node_modules", sdk), {
        force: true,
        recursive: true,
      });
    }
    const optionalFreeHome = testHome();
    expect(
      run("bun", ["--no-install", cli, "list"], consumer, optionalFreeHome.env)
    ).toContain("[step] packed-summary");
  } finally {
    rmSync(standalone, { force: true, recursive: true });
    rmSync(consumer, { force: true, recursive: true });
  }
}, 180_000);

const KNOWLEDGE = [
  "llms.txt",
  "skills/marbles/SKILL.md",
  "skills/marbles/references/API.md",
  "skills/marbles/references/configuration.md",
  "skills/marbles/references/operations.md",
  "skills/marbles/references/patterns.md",
  "skills/marbles/references/primitives.md",
  "skills/marbles/references/recipes/component-factory.md",
  "skills/marbles/references/recipes/evaluation.md",
  "skills/marbles/references/recipes/skill-evolution.md",
  "skills/marbles/references/recipes/software-factory.md",
  "skills/marbles/references/troubleshooting.md",
];
const PACKED_FILE =
  /^(?:package\.json|README\.md|LICENSE(?:\.vendors)?|CHANGELOG\.md|llms\.txt|bin\/marbles|dist\/.+\.(?:js|d\.ts)|dist\/migrations\/.+\.(?:sql|json)|skills\/marbles\/.+\.md)$/;
const TARBALL_BUDGET_BYTES = 2_000_000;
const KNOWLEDGE_BUDGET_BYTES = 400_000;
const PRIVATE_TEXT =
  /\/Users\/|\/home\/[a-z]|sk-[A-Za-z0-9]{20}|ghp_[A-Za-z0-9]{20}|AKIA[0-9A-Z]{16}|PRIVATE KEY/;
const MARKDOWN_LINK = /\]\(([^)\s]+)\)/g;
const EXTERNAL_LINK = /^(?:https?:|mailto:|#)/;
const TS_EXAMPLE = /```(?:ts|tsx|typescript)\n([\s\S]*?)```/g;
const MARBLES_IMPORT = /from\s+["']@foundry\.sh\/marbles/;
const RELATIVE_IMPORT = /from\s+["']\.\.?\//;
const EXAMPLE_SOURCES = [
  "skills/marbles/SKILL.md",
  "skills/marbles/references/API.md",
  "skills/marbles/references/patterns.md",
  "skills/marbles/references/recipes/",
];

function unresolvedLinks(installed: string, file: string): string[] {
  const text = readFileSync(join(installed, file), "utf8");
  return [...text.matchAll(MARKDOWN_LINK)]
    .map(([, target = ""]) => target)
    .filter((target) => !EXTERNAL_LINK.test(target))
    .filter((target) => {
      const [path = ""] = target.split("#");
      const resolved = resolve(installed, dirname(file), path);
      return !(resolved.startsWith(`${installed}/`) && existsSync(resolved));
    })
    .map((target) => `${file} -> ${target}`);
}

function writeExamples(installed: string, directory: string): string[] {
  mkdirSync(directory, { recursive: true });
  return KNOWLEDGE.filter((file) =>
    EXAMPLE_SOURCES.some((source) => file.startsWith(source))
  ).flatMap((file) =>
    [...readFileSync(join(installed, file), "utf8").matchAll(TS_EXAMPLE)]
      .map(([, code = ""]) => code)
      .filter(
        (code) => MARBLES_IMPORT.test(code) && !RELATIVE_IMPORT.test(code)
      )
      .map((code, index) => {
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
    const archive =
      process.env.PACKAGE_TARBALL ?? join(consumer, "package.tgz");
    if (!process.env.PACKAGE_TARBALL) {
      run(
        "bun",
        ["pm", "pack", "--ignore-scripts", "--filename", archive],
        PACKAGE_ROOT
      );
    }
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

    writeFileSync(
      join(consumer, "package.json"),
      JSON.stringify({
        dependencies: {
          "@foundry.sh/marbles": `file:${archive}`,
          zod: "^4.4.3",
        },
        name: "marbles-knowledge-consumer",
        packageExtensions: JSON.parse(
          readFileSync(resolve(REPO_ROOT, "package.json"), "utf8")
        ).packageExtensions,
        private: true,
        type: "module",
      })
    );
    await installFromLockedCache(consumer, REPO_ROOT);
    const installed = join(consumer, "node_modules/@foundry.sh/marbles");
    const { version } = JSON.parse(
      readFileSync(join(installed, "package.json"), "utf8")
    ) as { version: string };
    const read = (file: string) => readFileSync(join(installed, file), "utf8");

    expect(read("llms.txt"), "index version").toContain(
      `# @foundry.sh/marbles ${version}\n`
    );
    expect(read("skills/marbles/SKILL.md"), "skill version").toContain(
      `metadata:\n  version: "${version}"`
    );
    expect(
      KNOWLEDGE.filter(
        (file) =>
          file.startsWith("skills/marbles/references/") &&
          !file.endsWith("/patterns.md") &&
          !read(file).includes(
            `> Bundled with @foundry.sh/marbles ${version} for offline use`
          )
      ),
      "references without the version stamp"
    ).toEqual([]);
    expect(
      KNOWLEDGE.reduce((total, file) => total + read(file).length, 0),
      "knowledge size"
    ).toBeLessThan(KNOWLEDGE_BUDGET_BYTES);
    expect(
      KNOWLEDGE.filter((file) => PRIVATE_TEXT.test(read(file))),
      "private paths or credentials"
    ).toEqual([]);
    expect(
      KNOWLEDGE.flatMap((file) => unresolvedLinks(installed, file)),
      "links that do not resolve offline"
    ).toEqual([]);

    const exports = readPublicExports(installed);
    const skill = new Map(
      KNOWLEDGE.filter((file) => file.startsWith("skills/marbles/")).map(
        (file) => [file.slice("skills/marbles/".length), read(file)] as const
      )
    );
    expect(apiProblems(skill, exports), "documented API").toEqual([]);
    expect(read("skills/marbles/references/API.md"), "export index").toContain(
      renderExportIndex(exports)
    );

    const examples = writeExamples(installed, join(consumer, "examples"));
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
      realpathSync(join(installed, "skills/marbles/SKILL.md"))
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
        ).toBe(read("skills/marbles/SKILL.md"));
      }
    }
  } finally {
    rmSync(consumer, { force: true, recursive: true });
  }
}, 180_000);
