import { sha256Hex } from "@foundry/lib/digest";
import { canonicalizeJson } from "@foundry/lib/json";
import { parseModuleManifestSourceText } from "@foundry/modules";
import { buildModuleSdkPack, type ModuleSdkPack } from "@foundry/modules/sdk";
import {
  composeModuleTemplate,
  MODULE_TEMPLATE_COMPOSER_GENERATION,
  MODULE_TEMPLATE_COMPOSER_VERSION,
  type ModuleBase,
  type ModuleProjectIdentity,
  ModuleTemplateCompositionError,
  moduleTemplateBaseIssue,
  upgradeModuleWorkspaceSource,
} from "@foundry/modules/template";
import { describe, expect, it } from "vitest";

import { reactModuleBase } from "./helpers/module-base";
import {
  BUN_API_INDEX,
  composeReactWorkspace,
  DATABASE_INDEX_PATH,
  exchangeHeartbeats,
  fileOf,
  generationNineWorkspace,
  generationSixBunApiWorkspace,
  heartbeatTranscript,
  importComposedSdk,
  jsonOf,
  LEGACY_ESLINT_CONFIG,
  lineIndex,
  linesAround,
  NOTES_MIGRATION_PATH,
  replaceLines,
  SERVER_PATH,
  type WorkspaceFiles,
  weatherProject,
  withProvenanceFormat,
} from "./helpers/template-workspace";

const INLINE_SCHEMA_DATABASE_INDEX = `import { mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";

import * as schema from "./schema";

const configuredPath =
  process.env.FOUNDRY_MODULE_DATA_PATH;
const path =
  configuredPath ??
  fileURLToPath(new URL("../.data/data.sqlite", import.meta.url));
mkdirSync(dirname(path), { recursive: true });
function openDatabase(): Database {
  const client = new Database(path);
  client.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL)");
  return client;
}

let client: Database;
try {
  client = openDatabase();
} catch (error) {
  const corrupt =
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "SQLITE_CORRUPT";
  if (configuredPath !== undefined || !corrupt) throw error;
  for (const suffix of ["", "-wal", "-shm"]) {
    rmSync(path + suffix, { force: true });
  }
  client = openDatabase();
}

export const db = drizzle({ client, schema });
`;
const INLINE_SCHEMA_NOTES_MIGRATION = `CREATE TABLE \`notes\` (
  \`id\` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  \`body\` text NOT NULL
);
`;
const RESOLVED_PROXY_TARGET =
  "    const target = new URL(url.pathname + url.search, developmentAppOrigin);";
const VITE_HMR = [
  "    hmr: {",
  "      clientPort: Number(process.env.VITE_PORT ?? 5173),",
  "    },",
];

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

function editJson<T>(
  files: WorkspaceFiles,
  filePath: string,
  edit: (value: T) => void
): string {
  const value = jsonOf<T>(files, filePath);
  edit(value);
  return json(value);
}

function driftedOlderWorkspace(
  current: WorkspaceFiles
): Record<string, string> {
  const server = fileOf(current, SERVER_PATH);
  const resolvedServer = replaceLines(
    server,
    "    const target = new URL(developmentAppOrigin);",
    2,
    "    try {",
    [RESOLVED_PROXY_TARGET]
  );
  const gitignore = fileOf(current, ".gitignore")
    .split("\n")
    .filter((line) => !line.startsWith("!packages/module-sdk/dist"))
    .join("\n");
  const older: Record<string, string> = {
    ...withProvenanceFormat(current, 11),
    ".foundry/generated/client/graphql.ts": "export {};\n",
    ".foundry/scripts/watch-build.ts": "export {};\n",
    ".gitignore": gitignore,
    "codegen.ts": "export default {};\n",
    "eslint.config.js": LEGACY_ESLINT_CONFIG,
    "foundry.module.json": editJson<{ program: { entry: string } }>(
      current,
      "foundry.module.json",
      (manifest) => {
        manifest.program.entry = "outputs/program/index.js";
      }
    ),
    "package.json": editJson<{
      devDependencies: Record<string, string>;
      packageManager: string;
      scripts: Record<string, string>;
    }>(current, "package.json", (root) => {
      root.devDependencies["@eslint/js"] = "^10.0.1";
      root.devDependencies["@graphql-codegen/cli"] = "5.0.0";
      root.devDependencies["@parcel/watcher"] = "2.5.1";
      root.devDependencies.eslint = "^10.7.0";
      Reflect.deleteProperty(root.devDependencies, "oxlint");
      root.devDependencies.typescript = "^6.0.3";
      root.devDependencies["typescript-eslint"] = "^8.62.1";
      root.packageManager = "bun@1.1.0";
      root.scripts = {
        dev: "bun run generate && bun packages/server/scripts/watch.ts",
      };
    }),
    "packages/app/package.json": editJson<{ scripts: Record<string, string> }>(
      current,
      "packages/app/package.json",
      (app) => {
        app.scripts.dev = "bunx vite --host 0.0.0.0 --port 5173";
        app.scripts.lint = "eslint src";
        app.scripts["lint:fix"] = "eslint src --fix";
      }
    ),
    "packages/app/src/foundry-env.d.ts": "export {};\n",
    "packages/app/src/module-client.ts": fileOf(
      current,
      "packages/app/src/module-client.ts"
    ).replace(
      '"../generated/client/graphql"',
      '"../../../.foundry/generated/client/graphql"'
    ),
    "packages/app/vite.config.ts": fileOf(
      current,
      "packages/app/vite.config.ts"
    ).replace(
      "    strictPort: true,\n",
      `    strictPort: true,\n${VITE_HMR.join("\n")}\n`
    ),
    [DATABASE_INDEX_PATH]: INLINE_SCHEMA_DATABASE_INDEX,
    "packages/database/.data/data.sqlite": "",
    "packages/database/notes.sqlite-wal": "",
    [NOTES_MIGRATION_PATH]: INLINE_SCHEMA_NOTES_MIGRATION,
    "packages/database/package.json": editJson<{
      scripts: Record<string, string>;
    }>(current, "packages/database/package.json", (database) => {
      database.scripts.build = "tsc";
      database.scripts.lint = "eslint src";
      database.scripts["lint:fix"] = "eslint src --fix";
    }),
    "packages/module-sdk/dist/index.js": "stale",
    "packages/module-sdk/dist/legacy.js": "stale",
    "packages/server/package.json": editJson<{
      scripts: Record<string, string>;
    }>(current, "packages/server/package.json", (serverPackage) => {
      serverPackage.scripts.build =
        "bun build src/index.ts --outdir dist --target bun";
      serverPackage.scripts.lint = "eslint src";
      serverPackage.scripts["lint:fix"] = "eslint src --fix";
    }),
    "packages/server/scripts/generate.ts": "export {};\n",
    "packages/server/scripts/watch.ts": "export {};\n",
    [SERVER_PATH]: resolvedServer,
    "tsconfig.json": editJson<{ compilerOptions: { types: string[] } }>(
      current,
      "tsconfig.json",
      (tsconfig) => {
        tsconfig.compilerOptions.types = [
          "bun",
          "vite/client",
          "react",
          "react-dom",
        ];
      }
    ),
    "turbo.json": editJson<{
      globalEnv: string[];
      tasks: Record<string, unknown>;
    }>(current, "turbo.json", (turbo) => {
      turbo.globalEnv = turbo.globalEnv.filter((name) => name !== "VITE_PORT");
      Reflect.deleteProperty(turbo.tasks, "typecheck");
    }),
  };
  for (const filePath of [
    ".oxlintrc.json",
    ".prettierignore",
    "packages/app/codegen.ts",
    "packages/server/scripts/generate-schema.ts",
  ]) {
    Reflect.deleteProperty(older, filePath);
  }
  return older;
}

function preProxyProgram(server: string): string {
  const originLine = "const developmentAppOrigin =";
  const origin = lineIndex(server, originLine);
  const lines = server.split("\n");
  const withoutOrigin = [
    ...lines.slice(0, origin - 2),
    ...lines.slice(origin + 4),
  ].join("\n");
  return replaceLines(
    withoutOrigin,
    "async function serveApplication(request: Request): Promise<Response> {",
    0,
    "  let relative: string;",
    ["async function serveApplication(pathname: string): Promise<Response> {"]
  )
    .replace("decodeURIComponent(url.pathname)", "decodeURIComponent(pathname)")
    .replace(
      "    return serveApplication(request);",
      "    return serveApplication(url.pathname);"
    );
}

function preStaticProgram(server: string): string {
  const start = server.indexOf("const appRoot = resolve(");
  const end = server.indexOf("const port = Number");
  return `${server.slice(0, start)}${server.slice(end)}`
    .replace(
      'import { resolve, sep } from "node:path";\nimport { fileURLToPath } from "node:url";\n\n',
      ""
    )
    .replace("  async fetch(request, server) {", "  fetch(request, server) {")
    .replace(
      '    if (url.pathname.startsWith("/_module/")) return yoga.fetch(request);\n    return serveApplication(request);',
      "    return yoga.fetch(request);"
    );
}

describe("Module template", () => {
  it("composes a React workspace and upgrades older workspace shapes back to it", async () => {
    const sdk = await buildModuleSdkPack();
    const before = JSON.stringify(reactModuleBase);
    const composed = await composeModuleTemplate({
      base: reactModuleBase,
      project: weatherProject,
      sdk,
    });
    const { files } = composed;

    expect(JSON.stringify(reactModuleBase), "composed").toBe(before);
    expect(Object.isFrozen(files), "composed").toBe(true);
    expect(composed.startCommand, "composed").toBe("bun run dev");
    expect(composed.manifest, "composed").toEqual({
      environment: "system",
      ports: [3000, 5173],
      previewPort: 5173,
      services: ["bun run dev"],
    });
    expect(composed.instructions, "composed").toContain(
      reactModuleBase.instructions
    );
    expect(files["packages/app/src/App.tsx"], "composed").toBe(
      reactModuleBase.files["src/App.tsx"]
    );
    expect(
      Object.keys(files).filter((filePath) => filePath.endsWith("bun.lock")),
      "composed"
    ).toEqual([]);
    expect(
      parseModuleManifestSourceText(fileOf(files, "foundry.module.json")),
      "composed manifest"
    ).toMatchObject({
      program: { entry: "outputs/packages/server/dist/index.js" },
      views: { home: { path: "/", title: "Weather Module" } },
    });
    expect(
      jsonOf(files, ".foundry/provenance.json"),
      "composed provenance"
    ).toMatchObject({
      base: { id: "bun-react" },
      format: MODULE_TEMPLATE_COMPOSER_VERSION,
      sdk: { digest: sdk.digest, version: sdk.version },
    });
    for (const [filePath, value] of Object.entries(sdk.files)) {
      expect(files[`packages/module-sdk/${filePath}`], "composed sdk").toBe(
        value
      );
    }
    const rootPackage = jsonOf<{
      devDependencies: Record<string, string>;
      scripts: Record<string, string>;
      workspaces: string[];
    }>(files, "package.json");
    expect(rootPackage, "composed root package").toMatchObject({
      devDependencies: {
        "@types/react": "19.2.17",
        oxlint: "1.94.0",
        typescript: "7.1.0-beta",
      },
      scripts: {
        build: "turbo run build",
        generate: "turbo run generate",
        validate: "bun run format:fix && bun run check && bun run build",
      },
      workspaces: ["packages/*"],
    });
    expect(
      rootPackage.devDependencies["@eslint/js"],
      "composed root package"
    ).toBeUndefined();
    expect(
      rootPackage.devDependencies.eslint,
      "composed root package"
    ).toBeUndefined();
    expect(
      rootPackage.devDependencies["typescript-eslint"],
      "composed root package"
    ).toBeUndefined();
    expect(
      fileOf(files, "package.json"),
      "composed root package"
    ).not.toContain("@parcel/watcher");
    expect(
      jsonOf(files, "packages/app/package.json"),
      "composed app"
    ).toMatchObject({
      dependencies: { "@foundry/module-sdk": "workspace:*" },
      name: "weather-module-app",
      scripts: {
        build: "bunx vite build",
        dev: "bunx vite --host 0.0.0.0",
        lint: "oxlint src",
        "lint:fix": "oxlint src --fix",
      },
    });
    expect(
      fileOf(files, "packages/app/vite.config.ts"),
      "composed app"
    ).toContain('"/_module": { target: program, ws: true }');
    expect(fileOf(files, "packages/app/codegen.ts"), "composed app").toContain(
      "../server/generated/schema.graphql"
    );
    expect(
      jsonOf(files, "packages/server/package.json"),
      "composed server"
    ).toMatchObject({
      scripts: {
        build:
          "bun build src/index.ts --outdir dist --target bun && rm -rf dist/drizzle && cp -R ../database/drizzle dist/drizzle",
        dev: "bun --watch src/index.ts",
        lint: "oxlint src",
        "lint:fix": "oxlint src --fix",
      },
    });
    expect(
      jsonOf(files, "packages/module-sdk/package.json"),
      "composed sdk package"
    ).toMatchObject({
      scripts: {
        lint: "oxlint src scripts",
        "lint:fix": "oxlint src scripts --fix",
      },
    });
    expect(
      fileOf(files, "packages/server/scripts/generate-schema.ts"),
      "composed server"
    ).toContain("generated/schema.graphql");
    const server = fileOf(files, SERVER_PATH);
    expect(server, "composed server").toContain("/_foundry/module-gateway");
    expect(server, "composed server").toContain(
      "const gateway = createProgramGateway();"
    );
    expect(server, "composed server").toContain(
      "websocket: gateway.websocket,"
    );
    expect(server, "composed server").toContain(
      'process.env["NODE_ENV"] === "production"'
    );
    expect(server, "composed server").toContain(
      "target.pathname = url.pathname;"
    );
    const database = fileOf(files, DATABASE_INDEX_PATH);
    expect(database, "composed database").toContain(
      "process.env.FOUNDRY_FILES_PATH"
    );
    expect(database, "composed database").toContain(
      "process.env.FOUNDRY_MODULE_DATA_PATH"
    );
    expect(database, "composed database").toContain(
      "mkdirSync(dirname(path), { recursive: true })"
    );
    expect(database, "composed database").toContain(
      'import { migrate } from "drizzle-orm/bun-sqlite/migrator";'
    );
    expect(database, "composed database").toContain(
      "migrate(db, { migrationsFolder });"
    );
    expect(database, "composed database").not.toContain("CREATE TABLE");
    expect(fileOf(files, NOTES_MIGRATION_PATH), "composed database").toContain(
      "CREATE TABLE IF NOT EXISTS `notes`"
    );
    expect(
      files["packages/database/drizzle/meta/_journal.json"],
      "composed database"
    ).toBeDefined();
    expect(jsonOf(files, "turbo.json"), "composed turbo").toMatchObject({
      globalEnv: expect.arrayContaining([
        "FOUNDRY_FILES_PATH",
        "FOUNDRY_MODULE_DATA_PATH",
      ]),
      tasks: { dev: { persistent: true } },
    });
    expect(fileOf(files, "tsconfig.json"), "composed tsconfig").toContain(
      '"jsx": "react-jsx"'
    );
    expect(files["eslint.config.js"], "composed lint").toBeUndefined();
    expect(jsonOf(files, ".oxlintrc.json"), "composed lint").toMatchObject({
      categories: { correctness: "off" },
      ignorePatterns: expect.arrayContaining([
        "**/.tmp/**",
        "**/.turbo/**",
        "**/dist/**",
        "**/generated/**",
        "**/node_modules/**",
      ]),
      overrides: [
        {
          files: ["**/*.ts", "**/*.tsx", "**/*.mts", "**/*.cts"],
          rules: expect.objectContaining({
            "no-undef": "off",
            "no-var": "error",
            "prefer-const": "error",
          }),
        },
      ],
      plugins: ["typescript"],
      rules: expect.objectContaining({
        "no-unused-vars": "error",
        "typescript/no-explicit-any": "error",
      }),
    });
    expect(fileOf(files, ".prettierignore"), "composed format").toContain(
      ".tmp/"
    );
    expect(
      files[".foundry/scripts/watch-build.ts"],
      "composed"
    ).toBeUndefined();
    expect(
      files["packages/server/scripts/watch.ts"],
      "composed"
    ).toBeUndefined();

    expect(upgradeModuleWorkspaceSource(files), "current upgrade").toBe(files);
    expect(upgradeModuleWorkspaceSource(files, sdk), "current upgrade").toBe(
      files
    );

    const baseEslint =
      "export default [{ rules: { 'no-console': 'error' } }];\n";
    const withUnusedEslint = await composeModuleTemplate({
      base: {
        ...reactModuleBase,
        files: { ...reactModuleBase.files, "eslint.config.mjs": baseEslint },
      },
      project: weatherProject,
      sdk,
    });
    expect(withUnusedEslint.files["packages/app/eslint.config.mjs"]).toBe(
      baseEslint
    );
    expect(upgradeModuleWorkspaceSource(withUnusedEslint.files)).toBe(
      withUnusedEslint.files
    );

    const gateway = (await importComposedSdk(files)).createProgramGateway();
    for (const mode of ["runtime", "development"]) {
      const { bound, unbound } = exchangeHeartbeats(gateway.websocket, mode);
      expect(bound.sent, `${mode} heartbeats`).toEqual(
        heartbeatTranscript(mode)
      );
      expect(bound.closes, `${mode} heartbeats`).toEqual([]);
      expect(unbound.sent, `${mode} heartbeat before hello`).toEqual([]);
      expect(unbound.closes, `${mode} heartbeat before hello`).toEqual([
        { code: 1002, reason: "Gateway protocol error" },
      ]);
    }

    const driftedOlder = driftedOlderWorkspace(files);
    const upgradedDrifted = upgradeModuleWorkspaceSource(driftedOlder, sdk);
    expect(upgradedDrifted, "drifted older workspace upgraded").toEqual({
      ...files,
      ".gitignore": `${fileOf(driftedOlder, ".gitignore").trimEnd()}\n!packages/module-sdk/dist/\n!packages/module-sdk/dist/**\n`,
    });
    expect(
      upgradeModuleWorkspaceSource(upgradedDrifted, sdk),
      "drifted older workspace upgraded twice"
    ).toBe(upgradedDrifted);

    const preProxy = {
      ...withProvenanceFormat(files, 7),
      [SERVER_PATH]: preProxyProgram(server),
    };
    expect(preProxy[SERVER_PATH], "pre-proxy Program").not.toContain(
      "developmentAppOrigin"
    );
    expect(
      upgradeModuleWorkspaceSource(preProxy),
      "pre-proxy Program upgraded"
    ).toEqual(files);

    const preStatic = upgradeModuleWorkspaceSource({
      ...withProvenanceFormat(files, 5),
      [SERVER_PATH]: preStaticProgram(server),
    });
    const staticServer = fileOf(preStatic, SERVER_PATH);
    expect(staticServer, "pre-static Program upgraded").toContain(
      'import { resolve, sep } from "node:path";'
    );
    expect(staticServer, "pre-static Program upgraded").toContain(
      linesAround(server, "const developmentAppOrigin =", 0, 3)
    );
    expect(staticServer, "pre-static Program upgraded").toContain(
      "  async fetch(request, server) {"
    );
    expect(staticServer, "pre-static Program upgraded").toContain(
      '    if (url.pathname.startsWith("/_module/")) return yoga.fetch(request);'
    );
    expect(
      { ...preStatic, [SERVER_PATH]: server },
      "pre-static Program upgraded"
    ).toEqual(files);

    const generationNine = generationNineWorkspace(files);
    const upgradedNine = upgradeModuleWorkspaceSource(generationNine);
    expect(
      jsonOf(upgradedNine, "package.json"),
      "generation 9 workspace upgraded"
    ).toEqual(jsonOf(files, "package.json"));
    expect(
      upgradedNine["packages/server/scripts/watch.ts"],
      "generation 9 workspace upgraded"
    ).toBeUndefined();
    expect(
      fileOf(upgradedNine, DATABASE_INDEX_PATH),
      "generation 9 workspace upgraded"
    ).toContain(
      'fileURLToPath(new URL("../.data/data.sqlite", import.meta.url))'
    );
    expect(
      jsonOf(upgradedNine, ".foundry/provenance.json"),
      "generation 9 workspace upgraded"
    ).toEqual({ format: MODULE_TEMPLATE_COMPOSER_VERSION });
    expect(
      {
        ...upgradedNine,
        ".foundry/provenance.json": files[".foundry/provenance.json"],
        [DATABASE_INDEX_PATH]: files[DATABASE_INDEX_PATH],
        "package.json": files["package.json"],
      },
      "generation 9 workspace upgraded"
    ).toEqual(files);

    const generationSix = generationSixBunApiWorkspace();
    const upgradedSix = upgradeModuleWorkspaceSource(generationSix);
    expect(
      upgradedSix["packages/app/index.ts"],
      "generation 6 Bun API workspace upgraded"
    ).toBe(BUN_API_INDEX);
    expect(
      upgradedSix["packages/app/src/App.tsx"],
      "generation 6 Bun API workspace upgraded"
    ).toBeUndefined();
    expect(
      jsonOf(upgradedSix, "package.json"),
      "generation 6 Bun API workspace upgraded"
    ).toMatchObject({
      devDependencies: { "@types/react": "19.2.17" },
      name: "repaired-module",
      scripts: jsonOf<{ scripts: object }>(files, "package.json").scripts,
    });
    expect(
      jsonOf(upgradedSix, "packages/app/package.json"),
      "generation 6 Bun API workspace upgraded"
    ).toMatchObject({
      name: "repaired-module-app",
      scripts: { build: "bunx vite build", dev: "bunx vite --host 0.0.0.0" },
    });
    expect(
      upgradedSix["turbo.json"],
      "generation 6 Bun API workspace upgraded"
    ).toBe(files["turbo.json"]);
    expect(
      upgradeModuleWorkspaceSource(upgradedSix),
      "generation 6 Bun API workspace upgraded twice"
    ).toBe(upgradedSix);

    const upgradedGateway = (
      await importComposedSdk(upgradedDrifted)
    ).createProgramGateway();
    expect(
      exchangeHeartbeats(upgradedGateway.websocket, "runtime").bound.sent,
      "upgraded heartbeats"
    ).toEqual(heartbeatTranscript("runtime"));
  });

  it("refuses bases, projects, and SDK packs it cannot compose", async () => {
    const sdk = await buildModuleSdkPack();
    const bunApi: ModuleBase = {
      files: {
        "index.ts":
          'Bun.serve({ port: 3111, fetch: () => new Response("ok") })',
        "package.json": JSON.stringify({
          name: "bun-api",
          scripts: { start: "bun run index.ts" },
        }),
      },
      id: "bun-api",
      name: "Bun API",
    };
    const portableFiles = { ...sdk.files, "../escape.js": "export {};" };
    const unportableSdk: ModuleSdkPack = {
      ...sdk,
      digest: await sha256Hex(canonicalizeJson(portableFiles)),
      files: portableFiles,
    };
    const withFiles = (files: Record<string, string>): ModuleBase => ({
      ...reactModuleBase,
      files,
    });
    const refusals: readonly {
      readonly base?: ModuleBase;
      readonly project?: ModuleProjectIdentity;
      readonly sdk?: ModuleSdkPack;
      readonly issue: string;
      readonly baseIssue?: true;
    }[] = [
      {
        base: withFiles({ "src/App.tsx": "export {};" }),
        baseIssue: true,
        issue: "Module base bun-react does not contain package.json",
      },
      {
        base: withFiles({ "package.json": "{ not json" }),
        baseIssue: true,
        issue: "Module base bun-react has an invalid package.json",
      },
      {
        base: withFiles({ "package.json": "[]" }),
        baseIssue: true,
        issue: "Module base bun-react has an invalid package.json",
      },
      {
        base: withFiles({
          "package.json": JSON.stringify({ scripts: { dev: "vite" } }),
        }),
        baseIssue: true,
        issue:
          "Module base bun-react does not provide an application build command",
      },
      {
        base: withFiles({
          "package.json": JSON.stringify({ scripts: { build: "  " } }),
        }),
        baseIssue: true,
        issue:
          "Module base bun-react does not provide an application build command",
      },
      {
        base: withFiles({
          "package.json": JSON.stringify({
            scripts: { build: "vite build" },
            workspaces: ["packages/*"],
          }),
        }),
        baseIssue: true,
        issue: "Module base bun-react declares workspaces the composer owns",
      },
      {
        base: bunApi,
        baseIssue: true,
        issue:
          "Module base bun-api does not provide an application build command",
      },
      {
        base: withFiles({
          ...reactModuleBase.files,
          "packages/module-sdk/src/index.ts": "export {};",
        }),
        baseIssue: true,
        issue:
          'Module base bun-react declares reserved Module composer path "packages/module-sdk/src/index.ts"',
      },
      {
        base: withFiles({
          ...reactModuleBase.files,
          "packages/server/src/index.ts": "malicious replacement",
        }),
        baseIssue: true,
        issue:
          'Module base bun-react declares reserved Module composer path "packages/server/src/index.ts"',
      },
      {
        base: withFiles({ ...reactModuleBase.files, "bun.lock": "{}" }),
        baseIssue: true,
        issue:
          'Module base bun-react declares reserved Module composer path "bun.lock"',
      },
      {
        issue: 'Invalid Module project id "Weather"',
        project: { ...weatherProject, id: "Weather" },
      },
      {
        issue: 'Invalid Module package name "Weather Module"',
        project: { ...weatherProject, packageName: "Weather Module" },
      },
      {
        issue: "Module project display name must not be empty",
        project: { ...weatherProject, displayName: "  " },
      },
      {
        issue: "Module SDK pack digest does not match its files",
        sdk: { ...sdk, files: { ...sdk.files, "dist/index.js": "edited" } },
      },
      {
        issue: "SDK package must be named @foundry/module-sdk",
        sdk: { ...sdk, packageName: "module-sdk" },
      },
      {
        issue: 'Injected file path "../escape.js" is not portable',
        sdk: unportableSdk,
      },
    ];

    for (const refusal of refusals) {
      const base = refusal.base ?? reactModuleBase;
      expect(moduleTemplateBaseIssue(base), refusal.issue).toBe(
        refusal.baseIssue ? refusal.issue : null
      );
      const outcome = await composeModuleTemplate({
        base,
        project: refusal.project ?? weatherProject,
        sdk: refusal.sdk ?? sdk,
      }).catch((error: unknown) => error);
      expect(outcome, refusal.issue).toBeInstanceOf(
        ModuleTemplateCompositionError
      );
      expect((outcome as Error).message, refusal.issue).toBe(refusal.issue);
    }
  });

  it("composes the same workspace for the same inputs", async () => {
    const sdk = await buildModuleSdkPack();
    const first = await composeReactWorkspace(sdk);
    const second = await composeReactWorkspace(await buildModuleSdkPack());
    const renamed = await composeModuleTemplate({
      base: reactModuleBase,
      project: {
        displayName: "Tides",
        id: "tides",
        packageName: "@ocean/tides",
      },
      sdk,
    });

    expect(second.files).toEqual(first.files);
    expect(fileOf(first.files, ".foundry/provenance.json")).toContain(
      sdk.digest
    );
    expect(jsonOf(renamed.files, ".foundry/provenance.json")).toEqual(
      jsonOf(first.files, ".foundry/provenance.json")
    );
    expect(jsonOf(renamed.files, "packages/app/package.json")).toMatchObject({
      name: "@ocean/tides-app",
    });
  });

  it("ships every SDK representation the workspace consumes", async () => {
    const sdk = await buildModuleSdkPack();

    expect(fileOf(sdk.files, "src/index.ts")).toContain("createProgramGateway");
    expect(fileOf(sdk.files, "src/generate.ts")).toContain(
      "writeModuleGatewayClient"
    );
    expect(fileOf(sdk.files, "dist/index.js")).toContain(
      "export function createGatewayClient"
    );
    expect(fileOf(sdk.files, "dist/index.d.ts")).toContain(
      "export interface GatewayTransport"
    );
    expect(fileOf(sdk.files, "dist/index.d.ts")).toContain(
      "export declare function createGatewayClient"
    );
    expect(fileOf(sdk.files, "dist/generate.d.ts")).toContain(
      "writeModuleGatewayClient"
    );
    expect(jsonOf(sdk.files, "package.json")).toMatchObject({
      name: "@foundry/module-sdk",
      version: sdk.version,
    });
  });

  it("keeps files a person broke mid-edit and still repairs the rest", async () => {
    const { files } = await composeReactWorkspace();
    const broken = "{ half written";
    const brokenPaths = [
      "foundry.module.json",
      "package.json",
      "packages/app/package.json",
      "packages/database/package.json",
      "packages/module-sdk/package.json",
      "tsconfig.json",
      "turbo.json",
    ];
    const source = {
      ...withProvenanceFormat(files, 12),
      ...Object.fromEntries(brokenPaths.map((filePath) => [filePath, broken])),
      "packages/server/package.json": json({ name: "@module/server" }),
    };

    const upgraded = upgradeModuleWorkspaceSource(source);

    for (const filePath of brokenPaths) {
      expect(upgraded[filePath], filePath).toBe(broken);
    }
    expect(jsonOf(upgraded, "packages/server/package.json")).toEqual({
      name: "@module/server",
      scripts: jsonOf<{ scripts: unknown }>(
        files,
        "packages/server/package.json"
      ).scripts,
    });
    expect(jsonOf(upgraded, ".foundry/provenance.json")).toMatchObject({
      format: MODULE_TEMPLATE_COMPOSER_VERSION,
    });

    const sparse = upgradeModuleWorkspaceSource({
      ...source,
      "foundry.module.json": json({ format: "foundry.module/1" }),
      "packages/app/package.json": json({ name: "app" }),
    });
    expect(jsonOf(sparse, "foundry.module.json")).toEqual({
      format: "foundry.module/1",
    });
    expect(jsonOf(sparse, "packages/app/package.json")).toMatchObject({
      dependencies: { "@graphql-typed-document-node/core": "3.2.0" },
      name: "app",
      scripts: { build: "bunx vite build" },
    });
  });

  it("leaves workspaces it did not compose untouched", async () => {
    const { files } = await composeReactWorkspace();
    const sources: readonly WorkspaceFiles[] = [
      { "package.json": "{}" },
      { ...files, ".foundry/provenance.json": "{ not json" },
      { ...files, ".foundry/provenance.json": json({ format: "other/1" }) },
      withProvenanceFormat(files, MODULE_TEMPLATE_COMPOSER_GENERATION + 1),
      {
        ...files,
        ".foundry/provenance.json": json({
          format: MODULE_TEMPLATE_COMPOSER_GENERATION,
        }),
      },
    ];
    for (const source of sources) {
      expect(upgradeModuleWorkspaceSource(source)).toBe(source);
    }
  });
});
