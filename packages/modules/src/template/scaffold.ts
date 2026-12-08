import { formatJson } from "./json";

export interface ModuleProjectIdentity {
  readonly displayName: string;
  readonly id: string;
  readonly packageName: string;
}

export const PACKAGE_MANAGER = "bun@1.1.42";

export const WORKSPACE_SCRIPTS: Readonly<Record<string, string>> = {
  build: "turbo run build",
  check: "turbo run typecheck lint format",
  dev: "turbo run dev",
  format: "turbo run format",
  "format:fix": "turbo run format:fix",
  generate: "turbo run generate",
  lint: "turbo run lint",
  "lint:fix": "turbo run lint:fix",
  start: "NODE_ENV=production bun packages/server/dist/index.js",
  typecheck: "turbo run typecheck",
  validate: "bun run format:fix && bun run check && bun run build",
};

export const ROOT_DEV_DEPENDENCIES: Readonly<Record<string, string>> = {
  "@types/bun": "1.3.14",
  "@types/react": "19.2.17",
  "@types/react-dom": "19.2.3",
  oxlint: "1.94.0",
  prettier: "^3.9.4",
  turbo: "^2.10.3",
  typescript: "7.1.0-beta",
};

const PACKAGE_CHECK_SCRIPTS = {
  format: "prettier --check . --ignore-path ../../.prettierignore",
  "format:fix": "prettier --write . --ignore-path ../../.prettierignore",
  lint: "oxlint src",
  "lint:fix": "oxlint src --fix",
  typecheck: "tsc --noEmit -p tsconfig.json",
} as const;

export const APP_PACKAGE_SCRIPTS: Readonly<Record<string, string>> = {
  build: "bunx vite build",
  dev: "bunx vite --host 0.0.0.0",
  generate: "bunx graphql-codegen --config codegen.ts",
  ...PACKAGE_CHECK_SCRIPTS,
};

export const APP_DEPENDENCIES: Readonly<Record<string, string>> = {
  "@graphql-typed-document-node/core": "3.2.0",
};

export const APP_DEV_DEPENDENCIES: Readonly<Record<string, string>> = {
  "@graphql-codegen/cli": "7.2.0",
  "@graphql-codegen/client-preset": "6.1.2",
  "@module/server": "workspace:*",
  graphql: "16.11.0",
};

export const BUN_BUILD_SCRIPT =
  "bun build src/index.ts --outdir dist --target bun";

const SERVER_BUILD_SCRIPT = `${BUN_BUILD_SCRIPT} && rm -rf dist/drizzle && cp -R ../database/drizzle dist/drizzle`;

export const SERVER_PACKAGE_SCRIPTS: Readonly<Record<string, string>> = {
  build: SERVER_BUILD_SCRIPT,
  dev: "bun --watch src/index.ts",
  generate: "bun scripts/generate-schema.ts",
  ...PACKAGE_CHECK_SCRIPTS,
};

export const DATABASE_PACKAGE_SCRIPTS: Readonly<Record<string, string>> = {
  build: BUN_BUILD_SCRIPT,
  ...PACKAGE_CHECK_SCRIPTS,
};

export function moduleProjectReadme(project: ModuleProjectIdentity): string {
  return `# ${project.displayName}

This is a standard Bun, React, Vite, and Turbo workspace. The root only
orchestrates package scripts; package source and build output stay with the
package that owns them.

## Packages

- \`packages/app\`: React and Vite application. Vite proxies \`/_module\` and
  \`/_foundry\` to the server during development.
- \`packages/server\`: Bun program and Module HTTP boundary. It imports the
  database and the Module SDK through workspace dependencies.
- \`packages/database\`: Drizzle schema, migrations, and SQLite ownership.
- \`packages/module-sdk\`: the release-pinned Module SDK supplied by the host.

The supported flow is \`app -> server -> database\`. The app's
\`src/module-api.ts\` is the default request seam. Do not import database code
into the app or move generated output to the workspace root.

## Commands

- \`bun run dev\`: run every required package development process through Turbo.
- \`bun run build\`: ask each buildable package to produce its own \`dist\`.
- \`bun run typecheck\`, \`bun run lint\`, and \`bun run format\`: run the
  corresponding package checks.
- \`bun run validate\`: format source, run checks, and build. Tests are
  intentionally separate.

## Release output

Each package owns \`packages/<name>/dist/**\`. The host preserves those paths
unchanged in the Release and starts the program entry declared by
\`foundry.module.json\`. There is no root generation directory or implicit
cross-package output remapping.
`;
}

export const PRETTIER_IGNORE_SOURCE = `.tmp/
.turbo/
node_modules/
**/dist/
packages/*/generated/
packages/module-sdk/
bun.lock
*.sqlite*
`;

export const TURBO_CONFIGURATION_SOURCE = formatJson({
  $schema: "https://turbo.build/schema.json",
  globalEnv: [
    "FOUNDRY_FILES_PATH",
    "FOUNDRY_MODULE_CATALOG_PATH",
    "FOUNDRY_MODULE_DATA_PATH",
    "PORT",
    "VITE_PORT",
  ],
  tasks: {
    build: { dependsOn: ["generate", "^build"], outputs: ["dist/**"] },
    dev: { cache: false, dependsOn: ["generate"], persistent: true },
    format: { outputs: [] },
    "format:fix": { cache: false, outputs: [] },
    generate: { dependsOn: ["^generate"], outputs: ["generated/**"] },
    lint: { outputs: [] },
    "lint:fix": { cache: false, outputs: [] },
    typecheck: { dependsOn: ["generate"], outputs: [] },
  },
  ui: "stream",
});

export const ESLINT_CONFIGURATION_SOURCE = `import eslint from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/.tmp/**",
      "**/.turbo/**",
      "**/dist/**",
      "**/generated/**",
      "**/node_modules/**",
    ],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
);
`;

export const OXLINT_CONFIGURATION_SOURCE = formatJson({
  $schema: "./node_modules/oxlint/configuration_schema.json",
  categories: {
    correctness: "off",
  },
  ignorePatterns: [
    "**/.tmp/**",
    "**/.turbo/**",
    "**/dist/**",
    "**/generated/**",
    "**/node_modules/**",
  ],
  overrides: [
    {
      files: ["**/*.ts", "**/*.tsx", "**/*.mts", "**/*.cts"],
      rules: {
        "constructor-super": "off",
        "getter-return": "off",
        "no-class-assign": "off",
        "no-const-assign": "off",
        "no-dupe-class-members": "off",
        "no-dupe-keys": "off",
        "no-func-assign": "off",
        "no-import-assign": "off",
        "no-new-native-nonconstructor": "off",
        "no-obj-calls": "off",
        "no-redeclare": "off",
        "no-setter-return": "off",
        "no-this-before-super": "off",
        "no-undef": "off",
        "no-unreachable": "off",
        "no-unsafe-negation": "off",
        "no-var": "error",
        "no-with": "off",
        "prefer-const": "error",
        "prefer-rest-params": "error",
        "prefer-spread": "error",
      },
    },
  ],
  plugins: ["typescript"],
  rules: {
    "constructor-super": "error",
    "for-direction": "error",
    "getter-return": "error",
    "no-array-constructor": "error",
    "no-async-promise-executor": "error",
    "no-case-declarations": "error",
    "no-class-assign": "error",
    "no-compare-neg-zero": "error",
    "no-cond-assign": "error",
    "no-const-assign": "error",
    "no-constant-binary-expression": "error",
    "no-constant-condition": "error",
    "no-control-regex": "error",
    "no-debugger": "error",
    "no-delete-var": "error",
    "no-dupe-class-members": "error",
    "no-dupe-else-if": "error",
    "no-dupe-keys": "error",
    "no-duplicate-case": "error",
    "no-empty": "error",
    "no-empty-character-class": "error",
    "no-empty-pattern": "error",
    "no-empty-static-block": "error",
    "no-ex-assign": "error",
    "no-extra-boolean-cast": "error",
    "no-fallthrough": "error",
    "no-func-assign": "error",
    "no-global-assign": "error",
    "no-import-assign": "error",
    "no-invalid-regexp": "error",
    "no-irregular-whitespace": "error",
    "no-loss-of-precision": "error",
    "no-misleading-character-class": "error",
    "no-new-native-nonconstructor": "error",
    "no-nonoctal-decimal-escape": "error",
    "no-obj-calls": "error",
    "no-prototype-builtins": "error",
    "no-redeclare": "error",
    "no-regex-spaces": "error",
    "no-self-assign": "error",
    "no-setter-return": "error",
    "no-shadow-restricted-names": "error",
    "no-sparse-arrays": "error",
    "no-this-before-super": "error",
    "no-unassigned-vars": "error",
    "no-undef": "error",
    "no-unexpected-multiline": "error",
    "no-unreachable": "error",
    "no-unsafe-finally": "error",
    "no-unsafe-negation": "error",
    "no-unsafe-optional-chaining": "error",
    "no-unused-expressions": "error",
    "no-unused-labels": "error",
    "no-unused-private-class-members": "error",
    "no-unused-vars": "error",
    "no-useless-assignment": "error",
    "no-useless-backreference": "error",
    "no-useless-catch": "error",
    "no-useless-escape": "error",
    "no-with": "error",
    "preserve-caught-error": "error",
    "require-yield": "error",
    "typescript/ban-ts-comment": "error",
    "typescript/no-duplicate-enum-values": "error",
    "typescript/no-empty-object-type": "error",
    "typescript/no-explicit-any": "error",
    "typescript/no-extra-non-null-assertion": "error",
    "typescript/no-misused-new": "error",
    "typescript/no-namespace": "error",
    "typescript/no-non-null-asserted-optional-chain": "error",
    "typescript/no-require-imports": "error",
    "typescript/no-this-alias": "error",
    "typescript/no-unnecessary-type-constraint": "error",
    "typescript/no-unsafe-declaration-merging": "error",
    "typescript/no-unsafe-function-type": "error",
    "typescript/no-wrapper-object-types": "error",
    "typescript/prefer-as-const": "error",
    "typescript/prefer-namespace-keyword": "error",
    "typescript/triple-slash-reference": "error",
    "use-isnan": "error",
    "valid-typeof": "error",
  },
});

export const MODULE_VITE_CONFIGURATION_SOURCE =
  `import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const program = ` +
  // biome-ignore lint/suspicious/noTemplateCurlyInString: emits a template literal into the generated vite.config.ts
  '`http://127.0.0.1:${process.env.PORT ?? "3000"}`' +
  `;

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host: "0.0.0.0",
    port: Number(process.env.VITE_PORT ?? 5173),
    strictPort: true,
    proxy: {
      "/_foundry": { target: program, ws: true },
      "/_module": { target: program, ws: true },
    },
  },
});
`;

export const DEVELOPMENT_DATABASE_IMPORTS = `import { mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { Database } from "bun:sqlite";`;

export const LEGACY_DATABASE_PATH_SOURCE =
  'const path = process.env.FOUNDRY_MODULE_DATA_PATH ?? "/foundry/data/data.sqlite";';

export const DEVELOPMENT_DATABASE_PATH_SOURCE = `const configuredPath =
  process.env.FOUNDRY_MODULE_DATA_PATH;
const path =
  configuredPath ??
  fileURLToPath(new URL("../.data/data.sqlite", import.meta.url));
mkdirSync(dirname(path), { recursive: true });`;

const DATABASE_RECOVERY_SOURCE = `let client: Database;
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
`;

export const INLINE_SCHEMA_DATABASE_INDEX_SOURCE = `${DEVELOPMENT_DATABASE_IMPORTS}
import { drizzle } from "drizzle-orm/bun-sqlite";

import * as schema from "./schema";

${DEVELOPMENT_DATABASE_PATH_SOURCE}
function openDatabase(): Database {
  const client = new Database(path);
  client.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL)");
  return client;
}

${DATABASE_RECOVERY_SOURCE}
export const db = drizzle({ client, schema });
`;

export const DATABASE_INDEX_SOURCE = `import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";

import * as schema from "./schema";

// The host mounts the Installation's files directory. Hosts older than that
// directory handed over the database path itself.
const filesPath = process.env.FOUNDRY_FILES_PATH;
const configuredPath =
  filesPath === undefined
    ? process.env.FOUNDRY_MODULE_DATA_PATH
    : join(filesPath, "data.sqlite");
const path =
  configuredPath ??
  fileURLToPath(new URL("../.data/data.sqlite", import.meta.url));
mkdirSync(dirname(path), { recursive: true });

// Copied beside the built Program; beside this source during development.
const migrationsFolder = ["./drizzle", "../drizzle"]
  .map((candidate) => fileURLToPath(new URL(candidate, import.meta.url)))
  .find((candidate) => existsSync(candidate));
if (migrationsFolder === undefined) {
  throw new Error("Module database migrations are missing");
}

function openDatabase(): Database {
  const client = new Database(path);
  client.exec("PRAGMA journal_mode=WAL");
  return client;
}

${DATABASE_RECOVERY_SOURCE}
export const db = drizzle({ client, schema });

// Importing this package migrates, so the Program never listens, and the host
// never sees it ready, on a database older than its code.
migrate(db, { migrationsFolder });
`;

export const INLINE_SCHEMA_NOTES_MIGRATION_SOURCE = `CREATE TABLE \`notes\` (
  \`id\` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  \`body\` text NOT NULL
);
`;

export const NOTES_MIGRATION_SOURCE = `CREATE TABLE IF NOT EXISTS \`notes\` (
  \`id\` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  \`body\` text NOT NULL
);
`;

export const DATABASE_PACKAGE_FILES: Readonly<Record<string, string>> = {
  "packages/database/drizzle/0000_notes.sql": NOTES_MIGRATION_SOURCE,
  "packages/database/drizzle/meta/_journal.json": formatJson({
    dialect: "sqlite",
    entries: [
      {
        breakpoints: true,
        idx: 0,
        tag: "0000_notes",
        version: "6",
        when: 0,
      },
    ],
    version: "7",
  }),
  "packages/database/package.json": formatJson({
    dependencies: { "drizzle-orm": "0.45.2" },
    exports: {
      ".": "./src/index.ts",
      "./build": "./src/build.ts",
    },
    name: "@module/database",
    private: true,
    scripts: DATABASE_PACKAGE_SCRIPTS,
    type: "module",
  }),
  "packages/database/src/build.ts": `import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";

import * as schema from "./schema";

/**
 * A Drizzle instance carrying the schema and no Data Space, for tooling that
 * derives artifacts from the table definitions. The Release build runs before
 * any Installation exists, so it has no database file to open.
 */
export function createSchemaOnlyDatabase() {
  return drizzle({ client: new Database(":memory:"), schema });
}
`,
  "packages/database/src/index.ts": DATABASE_INDEX_SOURCE,
  "packages/database/src/schema.ts": `import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const notes = sqliteTable("notes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  body: text("body").notNull(),
});
`,
};

export const PROGRAM_STATIC_IMPORTS = `import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";`;

export const PROGRAM_STATIC_CONFIGURATION = `const appRoot = resolve(
  process.env.FOUNDRY_MODULE_APP_PATH ??
    fileURLToPath(new URL("../../app/dist", import.meta.url)),
);
// Bracket lookup: bun build inlines dot-access NODE_ENV at bundle time, which
// would freeze the built Program in development mode.
const developmentAppOrigin =
  process.env["NODE_ENV"] === "production"
    ? undefined
    : "http://127.0.0.1:" + (process.env.VITE_PORT ?? "5173");

async function serveApplication(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (developmentAppOrigin !== undefined) {
    // Assigned, not resolved: a path starting with "//" would otherwise
    // name another host.
    const target = new URL(developmentAppOrigin);
    target.pathname = url.pathname;
    target.search = url.search;
    try {
      return await fetch(target, {
        method: request.method,
        headers: request.headers,
        body:
          request.method === "GET" || request.method === "HEAD"
            ? undefined
            : await request.arrayBuffer(),
        redirect: "manual",
      });
    } catch {
      return new Response("Vite development server is not ready", {
        status: 503,
      });
    }
  }
  let relative: string;
  try {
    relative =
      decodeURIComponent(url.pathname).replace(/^\\/+/, "") || "index.html";
  } catch {
    return new Response("Bad request", { status: 400 });
  }
  const requested = resolve(appRoot, relative);
  if (requested !== appRoot && !requested.startsWith(appRoot + sep)) {
    return new Response("Not found", { status: 404 });
  }
  const file = Bun.file(requested);
  if (await file.exists()) return new Response(file);
  if (relative.includes(".")) return new Response("Not found", { status: 404 });
  const fallback = Bun.file(resolve(appRoot, "index.html"));
  return (await fallback.exists())
    ? new Response(fallback)
    : new Response("Module application has not been built", { status: 503 });
}`;

export const PROGRAM_GATEWAY_HEARTBEAT_SOURCE = `        if (
          typeof frame === "object" && frame !== null &&
          "kind" in frame && frame.kind === "heartbeat" &&
          gatewayModes.has(socket)
        ) {
          socket.send(JSON.stringify({
            kind: "heartbeat",
            sequence: (frame as { sequence?: unknown }).sequence,
          }));
          return;
        }`;

export const GENERATE_SCHEMA_SOURCE = `import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { buildSchema } from "drizzle-graphql";
import { printSchema } from "graphql";

import { createSchemaOnlyDatabase } from "@module/database/build";

const output = "generated/schema.graphql";
await mkdir(dirname(output), { recursive: true });
await writeFile(
  output,
  printSchema(buildSchema(createSchemaOnlyDatabase()).schema),
);
`;

export const SERVER_PACKAGE_FILES: Readonly<Record<string, string>> = {
  "packages/server/package.json": formatJson({
    dependencies: {
      "@foundry/module-sdk": "workspace:*",
      "@module/database": "workspace:*",
      "drizzle-graphql": "0.8.5",
      graphql: "16.11.0",
      "graphql-yoga": "5.21.2",
    },
    name: "@module/server",
    private: true,
    scripts: SERVER_PACKAGE_SCRIPTS,
    type: "module",
  }),
  "packages/server/scripts/generate-schema.ts": GENERATE_SCHEMA_SOURCE,
  "packages/server/src/index.ts": `${PROGRAM_STATIC_IMPORTS}

import { buildSchema } from "drizzle-graphql";
import { createYoga } from "graphql-yoga";
import type { Plugin } from "graphql-yoga";
import {
  NoSchemaIntrospectionCustomRule,
  specifiedRules,
  validate,
} from "graphql";

import {
  createProgramGateway,
  MODULE_THEME_PATH,
  relayModuleTheme,
} from "@foundry/module-sdk";
import { db } from "@module/database";

${PROGRAM_STATIC_CONFIGURATION}

const port = Number(process.env.PORT ?? 3000);
const productionPlugins =
  process.env["NODE_ENV"] === "production"
    ? [{
        onValidate({ params, setResult }) {
          const errors = validate(params.schema, params.documentAST, [
            ...specifiedRules,
            NoSchemaIntrospectionCustomRule,
          ]);
          if (errors.length > 0) setResult(errors);
        },
      } satisfies Plugin]
    : [];
const yoga = createYoga({
  schema: buildSchema(db).schema,
  graphqlEndpoint: "/_module/graphql",
  graphiql: false,
  landingPage: false,
  plugins: productionPlugins,
});

// The host connects to the Gateway socket; the Module SDK owns its protocol.
const gateway = createProgramGateway();

Bun.serve({
  port,
  async fetch(request, server) {
    const url = new URL(request.url);
    if (url.pathname === "/_foundry/module-gateway" && server.upgrade(request)) return;
    if (url.pathname === "/_foundry/health") return Response.json({ status: "ready" });
    if (url.pathname.startsWith("/_foundry/")) return new Response("Not found", { status: 404 });
    // The host theme for this app's views. Select works.system.theme under the
    // alias "theme" in foundry.module.json; until Access approves it the relay
    // answers with an error and views keep their CSS appearance.
    if (url.pathname === MODULE_THEME_PATH) {
      server.timeout(request, 0);
      return relayModuleTheme(gateway, request);
    }
    if (url.pathname.startsWith("/_module/")) return yoga.fetch(request);
    return serveApplication(request);
  },
  websocket: gateway.websocket,
});
`,
};

export const MODULE_CLIENT_SOURCE = `export {
  CreateModuleNoteDocument,
  ModuleHealthDocument,
  ModuleNotesDocument,
} from "../generated/client/graphql";
`;

export const LEGACY_MODULE_CLIENT_SOURCE = `export {
  CreateModuleNoteDocument,
  ModuleHealthDocument,
  ModuleNotesDocument,
} from "../../../.foundry/generated/client/graphql";
`;

export const PACKAGE_WIRING_FILES: Readonly<Record<string, string>> = {
  "packages/app/codegen.ts": `import type { CodegenConfig } from "@graphql-codegen/cli";

const config: CodegenConfig = {
  schema: "../server/generated/schema.graphql",
  documents: ["src/**/*.{ts,tsx,graphql}"],
  generates: {
    "generated/client/": { preset: "client", plugins: [] },
  },
};

export default config;
`,
  "packages/app/src/module-api.ts": `interface ModuleResponse<Data> {
  readonly data?: Data;
  readonly errors?: readonly { readonly message: string }[];
}

export async function requestModule<Data>(
  query: string,
  variables?: Readonly<Record<string, unknown>>,
): Promise<Data> {
  const response = await fetch("/_module/graphql", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  const result = (await response.json()) as ModuleResponse<Data>;
  if (!response.ok || result.data === undefined || result.errors !== undefined) {
    throw new Error(
      result.errors?.map((error) => error.message).join("; ") ??
        \`Module request failed with status \${response.status}\`,
    );
  }
  return result.data;
}
`,
  "packages/app/src/module-client.ts": MODULE_CLIENT_SOURCE,
  "packages/app/src/module.graphql": `query ModuleHealth { __typename }

mutation CreateModuleNote($values: NotesInsertInput!) {
  insertIntoNotesSingle(values: $values) {
    id
    body
  }
}

query ModuleNotes {
  notes {
    id
    body
  }
}
`,
  "packages/app/tsconfig.json": formatJson({
    compilerOptions: { types: ["vite/client", "react", "react-dom"] },
    extends: "../../tsconfig.json",
    include: ["src", "generated", "vite.config.ts"],
  }),
  "packages/database/tsconfig.json": formatJson({
    compilerOptions: { types: ["bun"] },
    extends: "../../tsconfig.json",
    include: ["src"],
  }),
  "packages/server/tsconfig.json": formatJson({
    compilerOptions: { types: ["bun"] },
    extends: "../../tsconfig.json",
    include: ["src"],
  }),
};
