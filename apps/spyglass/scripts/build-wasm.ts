import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";

const appRoot = resolve(import.meta.dirname, "..");
const repoRoot = resolve(appRoot, "../..");
const outDir = resolve(appRoot, "dist/wasm");
const outFile = join(outDir, "spyglass_wasm.wasm");

function toolEnv(): NodeJS.ProcessEnv {
  const home = process.env.HOME ?? "";
  const fallbackDirs = [
    ...(home === "" ? [] : [join(home, ".cargo", "bin")]),
    ...(process.platform === "darwin"
      ? ["/opt/homebrew/opt/rustup/bin", "/opt/homebrew/bin"]
      : []),
  ].filter((dir) => existsSync(dir));
  const current = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  const merged = [
    ...current,
    ...fallbackDirs.filter((dir) => !current.includes(dir)),
  ];
  return { ...process.env, PATH: merged.join(delimiter) };
}

function run(command: string, args: string[], cwd = repoRoot): void {
  execFileSync(command, args, {
    cwd,
    env: toolEnv(),
    stdio: "inherit",
  });
}

function hasTool(command: string): boolean {
  try {
    execFileSync(command, ["--version"], {
      env: toolEnv(),
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

const profile = process.argv.includes("--dev") ? "dev" : "wasm";
const targetSubdir = profile === "dev" ? "debug" : "wasm";
const targetDir = process.env.CARGO_TARGET_DIR
  ? resolve(repoRoot, process.env.CARGO_TARGET_DIR)
  : resolve(repoRoot, "target");

run("cargo", [
  "build",
  "--profile",
  profile,
  "--target",
  "wasm32-wasip1",
  "-p",
  "spyglass-wasm",
  "--locked",
]);

const wasmInput = join(
  targetDir,
  "wasm32-wasip1",
  targetSubdir,
  "spyglass_wasm.wasm"
);
if (!existsSync(wasmInput)) {
  throw new Error(`Expected compiled WASM artifact at ${wasmInput}`);
}

const upToDate =
  existsSync(outFile) &&
  statSync(outFile).mtimeMs >= statSync(wasmInput).mtimeMs;

if (!upToDate) {
  rmSync(outDir, { force: true, recursive: true });
  mkdirSync(outDir, { recursive: true });

  if (profile === "wasm" && hasTool("wasm-opt")) {
    run("wasm-opt", [
      "-Oz",
      "--strip-debug",
      "--strip-producers",
      "--enable-bulk-memory",
      "--enable-nontrapping-float-to-int",
      "--enable-sign-ext",
      "--enable-mutable-globals",
      "--enable-multivalue",
      "--enable-reference-types",
      wasmInput,
      "-o",
      outFile,
    ]);
  } else {
    if (profile === "wasm") {
      process.stderr.write(
        "warning: wasm-opt not found on PATH; copying unoptimized spyglass_wasm.wasm\n"
      );
    }
    copyFileSync(wasmInput, outFile);
  }
}

const bytes = statSync(outFile).size;
process.stdout.write(
  `Built spyglass-wasm (${profile}) -> ${outFile} (${(bytes / 1024 / 1024).toFixed(2)} MB)\n`
);
