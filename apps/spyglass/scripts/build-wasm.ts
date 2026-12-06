import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join, resolve } from "node:path";

const appRoot = resolve(import.meta.dirname, "..");
const repoRoot = resolve(appRoot, "../..");
const outDir = resolve(appRoot, "dist/wasm");
const outFile = join(outDir, "spyglass_wasm.wasm");
const stampDir = resolve(appRoot, ".cache");
const stampFile = join(stampDir, "wasm-build.json");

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

interface BuildStamp {
  bytes: number;
  mtimeMs: number;
  outBytes: number;
  outMtimeMs: number;
  profile: WasmProfile;
}

function matchesOptStamp(expected: {
  bytes: number;
  mtimeMs: number;
  profile: WasmProfile;
}): boolean {
  if (!(existsSync(outFile) && existsSync(stampFile))) {
    return false;
  }
  try {
    const parsed = JSON.parse(
      readFileSync(stampFile, "utf8")
    ) as Partial<BuildStamp>;
    const outStat = statSync(outFile);
    return (
      parsed.profile === expected.profile &&
      parsed.bytes === expected.bytes &&
      parsed.mtimeMs === expected.mtimeMs &&
      parsed.outBytes === outStat.size &&
      parsed.outMtimeMs === outStat.mtimeMs
    );
  } catch {
    return false;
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

const inputStat = statSync(wasmInput);
const useWasmOpt = profile === "wasm" && hasTool("wasm-opt");

if (useWasmOpt) {
  const inputStamp = {
    bytes: inputStat.size,
    mtimeMs: inputStat.mtimeMs,
    profile,
  };
  if (!matchesOptStamp(inputStamp)) {
    rmSync(outDir, { force: true, recursive: true });
    mkdirSync(outDir, { recursive: true });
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
    const outStat = statSync(outFile);
    mkdirSync(stampDir, { recursive: true });
    writeFileSync(
      stampFile,
      `${JSON.stringify({ ...inputStamp, outBytes: outStat.size, outMtimeMs: outStat.mtimeMs })}\n`
    );
  }
} else {
  rmSync(outDir, { force: true, recursive: true });
  mkdirSync(outDir, { recursive: true });
  if (profile === "wasm") {
    process.stderr.write(
      "warning: wasm-opt not found on PATH; copying unoptimized spyglass_wasm.wasm\n"
    );
  }
  copyFileSync(wasmInput, outFile);
}

const bytes = statSync(outFile).size;
process.stdout.write(
  `Built spyglass-wasm (${profile}) -> ${outFile} (${(bytes / 1024 / 1024).toFixed(2)} MB)\n`
);
