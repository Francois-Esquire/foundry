import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join, resolve } from "node:path";

const appRoot = resolve(import.meta.dirname, "..");
const repoRoot = resolve(appRoot, "../..");
const outDir = resolve(appRoot, "dist/wasm");
const outFile = join(outDir, "spyglass_wasm.wasm");

const WASM_OPT_FLAGS = [
  "-Oz",
  "--strip-debug",
  "--strip-producers",
  "--enable-bulk-memory",
  "--enable-nontrapping-float-to-int",
  "--enable-sign-ext",
  "--enable-mutable-globals",
  "--enable-multivalue",
  "--enable-reference-types",
] as const;

type WasmProfile = "wasm" | "wasm-dev";

function resolveProfile(): WasmProfile {
  const raw = process.env.SPYGLASS_WASM_PROFILE ?? "wasm";
  if (raw === "wasm" || raw === "wasm-dev") {
    return raw;
  }
  throw new Error(
    `Unsupported SPYGLASS_WASM_PROFILE=${JSON.stringify(raw)}. Expected "wasm" or "wasm-dev".`
  );
}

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

function toolVersion(command: string): string | undefined {
  try {
    return execFileSync(command, ["--version"], {
      encoding: "utf8",
      env: toolEnv(),
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return undefined;
  }
}

const profile = resolveProfile();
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
  profile,
  "spyglass_wasm.wasm"
);
if (!existsSync(wasmInput)) {
  throw new Error(`Expected compiled WASM artifact at ${wasmInput}`);
}

let chosen = wasmInput;
if (profile === "wasm") {
  const wasmOptVersion = toolVersion("wasm-opt");
  if (wasmOptVersion === undefined) {
    process.stderr.write(
      "warning: wasm-opt not found on PATH; copying unoptimized spyglass_wasm.wasm\n"
    );
  } else {
    const optFile = join(
      targetDir,
      "wasm32-wasip1",
      profile,
      "spyglass_wasm.opt.wasm"
    );
    const optKeyFile = `${optFile}.key`;
    const optKey = `${wasmOptVersion}\n${WASM_OPT_FLAGS.join(" ")}\n`;
    const matchesKey =
      existsSync(optKeyFile) && readFileSync(optKeyFile, "utf8") === optKey;
    const needsOpt =
      !(existsSync(optFile) && matchesKey) ||
      statSync(optFile).mtimeMs < statSync(wasmInput).mtimeMs;
    if (needsOpt) {
      const tempOpt = `${optFile}.tmp`;
      run("wasm-opt", [...WASM_OPT_FLAGS, wasmInput, "-o", tempOpt]);
      renameSync(tempOpt, optFile);
      writeFileSync(optKeyFile, optKey);
    }
    chosen = optFile;
  }
}

mkdirSync(outDir, { recursive: true });
copyFileSync(chosen, outFile);

const bytes = statSync(outFile).size;
process.stdout.write(
  `Built spyglass-wasm (${profile}) -> ${outFile} (${(bytes / 1024 / 1024).toFixed(2)} MB)\n`
);
