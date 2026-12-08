import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";

import { buildModuleSdkPack, type ModuleSdkPack } from "@foundry/modules/sdk";
import {
  composeModuleTemplate,
  type ModuleProjectIdentity,
  type ModuleTemplate,
} from "@foundry/modules/template";
import { ScriptTarget } from "typescript/ast";
import { API } from "typescript/sync";

import { reactModuleBase } from "./module-base";

export type WorkspaceFiles = Readonly<Record<string, string>>;

export const SERVER_PATH = "packages/server/src/index.ts";
export const DATABASE_INDEX_PATH = "packages/database/src/index.ts";
export const NOTES_MIGRATION_PATH = "packages/database/drizzle/0000_notes.sql";
const SDK_ENTRY_PATH = "packages/module-sdk/dist/index.js";

export const LEGACY_ESLINT_CONFIG = `import eslint from "@eslint/js";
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

export const weatherProject: ModuleProjectIdentity = {
  displayName: "Weather Module",
  id: "weather-module",
  packageName: "weather-module",
};

export async function composeReactWorkspace(
  sdk?: ModuleSdkPack
): Promise<ModuleTemplate> {
  return await composeModuleTemplate({
    base: reactModuleBase,
    project: weatherProject,
    sdk: sdk ?? (await buildModuleSdkPack()),
  });
}

export function fileOf(files: WorkspaceFiles, filePath: string): string {
  const source = files[filePath];
  if (source === undefined) {
    throw new Error(`Workspace has no ${filePath}`);
  }
  return source;
}

export function jsonOf<T>(files: WorkspaceFiles, filePath: string): T {
  return JSON.parse(fileOf(files, filePath)) as T;
}

export function withProvenanceFormat(
  files: WorkspaceFiles,
  generation: number
): Record<string, string> {
  const provenance = jsonOf<Record<string, unknown>>(
    files,
    ".foundry/provenance.json"
  );
  return {
    ...files,
    ".foundry/provenance.json": `${JSON.stringify(
      { ...provenance, format: `foundry.module-template/${generation}` },
      null,
      2
    )}\n`,
  };
}

export function lineIndex(source: string, line: string): number {
  const index = source.split("\n").indexOf(line);
  if (index < 0) {
    throw new Error(`Source has no line ${JSON.stringify(line)}`);
  }
  return index;
}

export function linesAround(
  source: string,
  line: string,
  before: number,
  after: number
): string {
  const lines = source.split("\n");
  const index = lineIndex(source, line);
  return `${lines.slice(index - before, index + after + 1).join("\n")}\n`;
}

export function replaceLines(
  source: string,
  from: string,
  before: number,
  until: string,
  replacement: readonly string[]
): string {
  const lines = source.split("\n");
  const start = lineIndex(source, from) - before;
  const end = lines.indexOf(until, start);
  if (end < 0) {
    throw new Error(`Source has no line ${JSON.stringify(until)}`);
  }
  return [...lines.slice(0, start), ...replacement, ...lines.slice(end)].join(
    "\n"
  );
}

interface RecordingSocket {
  close(code?: number, reason?: string): void;
  readonly closes: { readonly code?: number; readonly reason?: string }[];
  readonly readyState: number;
  send(data: string): void;
  readonly sent: unknown[];
}

function recordingSocket(): RecordingSocket {
  const sent: unknown[] = [];
  const closes: { code?: number; reason?: string }[] = [];
  return {
    close(code, reason) {
      closes.push({ code, reason });
    },
    closes,
    readyState: 1,
    send(data) {
      sent.push(JSON.parse(data));
    },
    sent,
  };
}

export interface GatewaySocketHandler {
  message(socket: RecordingSocket, message: string): void;
  open?(socket: RecordingSocket): void;
}

interface HeartbeatExchange {
  readonly bound: RecordingSocket;
  readonly unbound: RecordingSocket;
}

export function exchangeHeartbeats(
  handler: GatewaySocketHandler,
  mode: string
): HeartbeatExchange {
  const bound = recordingSocket();
  handler.open?.(bound);
  handler.message(bound, JSON.stringify({ kind: "hello", mode, protocol: 1 }));
  const unbound = recordingSocket();
  handler.open?.(unbound);
  handler.message(unbound, JSON.stringify({ kind: "heartbeat", sequence: 1 }));
  for (const sequence of [1, 2, 3]) {
    handler.message(bound, JSON.stringify({ kind: "heartbeat", sequence }));
  }
  return { bound, unbound };
}

export function heartbeatTranscript(mode: string): unknown[] {
  return [
    { kind: "ready", mode, protocol: 1 },
    { kind: "heartbeat", sequence: 1 },
    { kind: "heartbeat", sequence: 2 },
    { kind: "heartbeat", sequence: 3 },
  ];
}

interface ComposedSdk {
  createProgramGateway(): { readonly websocket: GatewaySocketHandler };
}

export async function importComposedSdk(
  files: WorkspaceFiles
): Promise<ComposedSdk> {
  const directory = await mkdtemp(path.join(tmpdir(), "template-sdk-"));
  try {
    const file = path.join(directory, "index.mjs");
    await writeFile(file, fileOf(files, SDK_ENTRY_PATH));
    return (await import(pathToFileURL(file).href)) as ComposedSdk;
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}

export function inlineProgramGateway(
  server: string,
  from: string
): GatewaySocketHandler {
  let handler: GatewaySocketHandler | undefined;
  const start = server.indexOf(from);
  if (start < 0) {
    throw new Error(`Program has no ${from}`);
  }
  const api = new API();
  let outputText: string;
  try {
    ({ outputText } = api.transpileModule(server.slice(start), {
      compilerOptions: { target: ScriptTarget.ESNext },
    }));
  } finally {
    api.close();
  }
  runInNewContext(outputText, {
    Bun: {
      serve(options: { websocket: GatewaySocketHandler }) {
        handler = options.websocket;
      },
    },
    port: 3000,
  });
  if (handler === undefined) {
    throw new Error("Program did not register its gateway");
  }
  return handler;
}

export const BUN_API_INDEX = `const server = Bun.serve({
  port: 3111,
  hostname: "0.0.0.0",
  fetch(req) {
    const url = new URL(req.url)
    if (url.pathname === "/") return Response.json({ hello: "bun", runtime: Bun.version })
    if (url.pathname === "/health") return Response.json({ status: "ok" })
    return new Response("Not Found", { status: 404 })
  },
})
console.log(\`Listening on \${server.url}\`)`;

const BUN_API_PACKAGE = `${JSON.stringify(
  { name: "bun-api", scripts: { start: "bun run index.ts" } },
  null,
  2
)}`;

export function generationSixBunApiWorkspace(): Record<string, string> {
  const applicationPackage = JSON.parse(BUN_API_PACKAGE) as Record<
    string,
    unknown
  >;
  return {
    ".foundry/provenance.json": JSON.stringify({
      base: { id: "bun-api" },
      format: "foundry.module-template/6",
    }),
    "foundry.module.json": JSON.stringify({
      format: "foundry.module/1",
      views: { home: { path: "/", title: "Repaired Module" } },
    }),
    "package.json": JSON.stringify({
      name: "repaired-module",
      scripts: {
        dev: "bun run generate && bun packages/server/scripts/watch.ts",
      },
    }),
    "packages/app/index.ts": BUN_API_INDEX,
    "packages/app/package.json": `${JSON.stringify(
      {
        ...applicationPackage,
        dependencies: { "@foundry/module-sdk": "workspace:*" },
        name: "repaired-module-app",
        private: true,
      },
      null,
      2
    )}\n`,
  };
}

export function generationNineWorkspace(
  current: WorkspaceFiles
): Record<string, string> {
  const rootPackage = jsonOf<{ devDependencies: Record<string, string> }>(
    current,
    "package.json"
  );
  rootPackage.devDependencies["@eslint/js"] = "^10.0.1";
  rootPackage.devDependencies["@parcel/watcher"] = "2.5.1";
  rootPackage.devDependencies.eslint = "^10.7.0";
  Reflect.deleteProperty(rootPackage.devDependencies, "oxlint");
  rootPackage.devDependencies.typescript = "^6.0.3";
  rootPackage.devDependencies["typescript-eslint"] = "^8.62.1";
  const legacyDatabase = `import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";

import * as schema from "./schema";

const path = process.env.FOUNDRY_MODULE_DATA_PATH ?? "/foundry/data/data.sqlite";
const client = new Database(path);
`;
  const workspace: Record<string, string> = {
    ...current,
    ".foundry/provenance.json": JSON.stringify({
      format: "foundry.module-template/9",
    }),
    "eslint.config.js": LEGACY_ESLINT_CONFIG,
    "package.json": `${JSON.stringify(rootPackage, null, 2)}\n`,
    "packages/database/src/index.ts": legacyDatabase,
    "packages/server/scripts/watch.ts": `export {};
const commands = [
  ["bunx", "graphql-codegen", "--config", "codegen.ts", "--watch"],
];
`,
  };
  Reflect.deleteProperty(workspace, ".oxlintrc.json");
  return workspace;
}
