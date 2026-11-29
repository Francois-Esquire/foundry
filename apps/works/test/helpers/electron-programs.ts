import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { onTestFinished } from "vitest";

const APP_ROOT = path.resolve(import.meta.dirname, "../..");
const PROGRAMS = [
  "vault-stream",
  "module-library",
  "module-preview",
  "module-build",
];

type Exit = number | NodeJS.Signals | null;

function childEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        !(
          name === "NODE_ENV" ||
          name.startsWith("VITEST") ||
          name === "ELECTRON_RENDERER_URL" ||
          name === "ELECTRON_RUN_AS_NODE"
        )
    )
  );
}

function run(command: string, args: string[], deadline?: number) {
  return new Promise<Exit>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: APP_ROOT,
      env: childEnv(),
      stdio: "inherit",
    });
    const timeout =
      deadline &&
      setTimeout(() => {
        child.kill();
        reject(new Error(`${args.join(" ")} exceeded its deadline`));
      }, deadline);
    child.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timeout);
      resolve(code ?? signal);
    });
  });
}

async function bun(args: string[]): Promise<void> {
  const exit = await run("bun", args);
  if (exit !== 0) {
    throw new Error(`bun ${args[0]} failed with ${exit}`);
  }
}

export async function buildElectronPrograms(): Promise<void> {
  await bun(["run", "build"]);
  await bun([
    "build",
    ...PROGRAMS.map((name) => `./test/fixtures/${name}.smoke.ts`),
    "--target=node",
    "--format=cjs",
    "--define=import.meta.dirname=SMOKE_MAIN_DIR",
    '--banner=const SMOKE_MAIN_DIR = require("node:path").resolve(__dirname, "../../dist/main");',
    "--external=electron",
    "--external=microsandbox",
    "--outdir=.cache/electron",
    "--entry-naming=[name].cjs",
  ]);
}

export function runElectronProgram(
  entry: string,
  args: string[] = [],
  deadline = 60_000
): Promise<Exit> {
  const executable: unknown = createRequire(import.meta.url)("electron");
  if (typeof executable !== "string") {
    throw new Error("Electron's launcher did not return its executable path");
  }
  return run(
    executable,
    [path.join(APP_ROOT, ".cache/electron", entry), ...args],
    deadline
  );
}

export async function temporaryProfile(): Promise<string> {
  const userData = await mkdtemp(path.join(tmpdir(), "works-module-smoke-"));
  onTestFinished(() =>
    rm(userData, {
      force: true,
      maxRetries: 3,
      recursive: true,
      retryDelay: 100,
    })
  );
  return userData;
}
