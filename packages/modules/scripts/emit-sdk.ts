import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { MODULE_SDK_ENTRYPOINT } from "../src/sdk/entrypoint-source";

export interface ModuleSdkEmit {
  readonly declarations: string;
  readonly esm: string;
  readonly generatorDeclarations: string;
  readonly generatorEsm: string;
}

const require = createRequire(import.meta.url);
const TSC_PATH = path.join(
  path.dirname(require.resolve("typescript/package.json")),
  "bin/tsc"
);
const NODE_TYPE_ROOT = path.dirname(
  path.dirname(require.resolve("@types/node/package.json"))
);
const SDK_AUTHORED_DIRECTORY = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../src/sdk"
);
const MODULE_SDK_GENERATOR_CORE = path.join(
  SDK_AUTHORED_DIRECTORY,
  "generator-core.ts"
);

export function buildModuleSdkGeneratorSource(): string {
  const core = readFileSync(MODULE_SDK_GENERATOR_CORE, "utf8").trim();
  return `import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

${core}

export async function writeModuleGatewayClient(input: { readonly root: string; readonly catalog: GatewayCatalog }): Promise<string> {
  const root = path.resolve(input.root);
  const manifest = JSON.parse(await readFile(path.join(root, "foundry.module.json"), "utf8")) as unknown;
  const source = generateModuleGatewayClient({ manifest, catalog: input.catalog });
  const output = path.join(root, MODULE_GATEWAY_GENERATED_PATH);
  await mkdir(path.dirname(output), { recursive: true });
  const temporary = output + ".tmp";
  await writeFile(temporary, source, "utf8");
  await rename(temporary, output);
  return source;
}
`;
}

function readOptionalFile(filePath: string): string | undefined {
  try {
    return readFileSync(filePath, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

function readOutputStream(value: unknown): string {
  if (typeof value === "string") {
    return value.trim();
  }
  if (Buffer.isBuffer(value)) {
    return value.toString("utf8").trim();
  }
  return "";
}

function formatCompilerFailure(error: unknown): string {
  if (error instanceof Error) {
    const record = error as { stdout?: unknown; stderr?: unknown };
    const parts = [
      readOutputStream(record.stdout),
      readOutputStream(record.stderr),
    ].filter((text) => text.length > 0);
    if (parts.length > 0) {
      return parts.join("\n");
    }
    return error.message;
  }
  return "unknown compiler error";
}

export function emitModuleSdk(): ModuleSdkEmit {
  const generatorSource = buildModuleSdkGeneratorSource();
  const root = mkdtempSync(path.join(tmpdir(), "foundry-module-sdk-"));
  try {
    const srcDir = path.join(root, "src");
    const distDir = path.join(root, "dist");
    const tsconfigPath = path.join(root, "tsconfig.json");
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(path.join(srcDir, "index.ts"), MODULE_SDK_ENTRYPOINT, "utf8");
    writeFileSync(path.join(srcDir, "generate.ts"), generatorSource, "utf8");
    writeFileSync(
      tsconfigPath,
      JSON.stringify({
        compilerOptions: {
          declaration: true,
          module: "esnext",
          moduleResolution: "bundler",
          noEmitOnError: true,
          outDir: "./dist",
          rootDir: "./src",
          skipLibCheck: true,
          strict: true,
          target: "es2022",
          typeRoots: [NODE_TYPE_ROOT],
          types: ["node"],
        },
        files: ["src/index.ts", "src/generate.ts"],
      }),
      "utf8"
    );

    try {
      execFileSync(process.execPath, [TSC_PATH, "-p", tsconfigPath], {
        cwd: root,
        encoding: "utf8",
        stdio: "pipe",
      });
    } catch (error) {
      throw new Error(
        `Module SDK source could not be emitted: ${formatCompilerFailure(error)}`,
        { cause: error }
      );
    }

    const esm = readOptionalFile(path.join(distDir, "index.js"));
    const declarations = readOptionalFile(path.join(distDir, "index.d.ts"));
    const generatorEsm = readOptionalFile(path.join(distDir, "generate.js"));
    const generatorDeclarations = readOptionalFile(
      path.join(distDir, "generate.d.ts")
    );
    if (
      esm === undefined ||
      declarations === undefined ||
      generatorEsm === undefined ||
      generatorDeclarations === undefined
    ) {
      throw new Error(
        "Module SDK compiler did not emit its package entrypoint"
      );
    }
    return Object.freeze({
      declarations,
      esm,
      generatorDeclarations,
      generatorEsm,
    });
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}

export function renderModuleSdkEmit(emit: ModuleSdkEmit): string {
  const members = Object.entries(emit).map(
    ([name, value]) => `  ${name}: ${JSON.stringify(value)},`
  );
  return [
    "export const MODULE_SDK_EMITTED = {",
    ...members,
    "} as const;",
    "",
  ].join("\n");
}

export function renderModuleSdkGeneratorSource(source: string): string {
  return [
    `export const MODULE_SDK_GENERATOR_ENTRYPOINT = ${JSON.stringify(source)};`,
    "",
  ].join("\n");
}

if (process.argv[1] !== undefined && import.meta.url.startsWith("file:")) {
  const self = fileURLToPath(import.meta.url);
  if (path.resolve(process.argv[1]) === self) {
    const output = path.join(SDK_AUTHORED_DIRECTORY, "emitted.generated.ts");
    const generatorOutput = path.join(
      SDK_AUTHORED_DIRECTORY,
      "generator-entrypoint.generated.ts"
    );
    await Promise.all([
      writeFile(output, renderModuleSdkEmit(emitModuleSdk()), "utf8"),
      writeFile(
        generatorOutput,
        renderModuleSdkGeneratorSource(buildModuleSdkGeneratorSource()),
        "utf8"
      ),
    ]);
  }
}
