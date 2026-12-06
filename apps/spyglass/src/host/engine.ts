import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { SpyglassWasmWorkspace } from "../wasm/runtime";

export const WASM_PATH = resolve(
  import.meta.dirname,
  import.meta.filename.endsWith(".ts")
    ? "../../dist/wasm/spyglass_wasm.wasm"
    : "../wasm/spyglass_wasm.wasm"
);

let cachedModule: WebAssembly.Module | undefined;

export function loadWasmModule(): WebAssembly.Module {
  if (cachedModule !== undefined) {
    return cachedModule;
  }
  if (!existsSync(WASM_PATH)) {
    throw new Error(
      `The Spyglass WASM engine is missing from ${WASM_PATH}. Reinstall the package, or run build:wasm first when running from source.`
    );
  }
  cachedModule = new WebAssembly.Module(readFileSync(WASM_PATH));
  return cachedModule;
}

export function createWasmWorkspace(): SpyglassWasmWorkspace {
  return SpyglassWasmWorkspace.fromModule(loadWasmModule());
}
