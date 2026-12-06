import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ScanWorker } from "../../src/web/scan/scan-client";
import {
  createScanWorkerHandler,
  type ScanWorkerRequest,
  type ScanWorkerResponse,
} from "../../src/web/scan/scan-engine";

export const WASM_PATH = resolve(
  import.meta.dirname,
  "../../dist/wasm/spyglass_wasm.wasm"
);

let cachedModule: WebAssembly.Module | undefined;

export function loadCompiledWasmModule(): WebAssembly.Module {
  if (cachedModule !== undefined) {
    return cachedModule;
  }
  if (!existsSync(WASM_PATH)) {
    throw new Error(
      `Missing compiled WASM binary at ${WASM_PATH}. Run \`bun run --cwd apps/spyglass build:wasm:dev\` first.`
    );
  }
  cachedModule = new WebAssembly.Module(readFileSync(WASM_PATH));
  return cachedModule;
}

export function createInProcessScanWorker(): ScanWorker {
  const messageListeners: ((
    event: MessageEvent<ScanWorkerResponse>
  ) => void)[] = [];
  let terminated = false;

  const handleMessage = createScanWorkerHandler({
    loadModule: () => Promise.resolve(loadCompiledWasmModule()),
    post: (message) => {
      if (terminated) {
        return;
      }
      for (const listener of messageListeners) {
        listener({ data: message } as MessageEvent<ScanWorkerResponse>);
      }
    },
  });

  return {
    addEventListener(type, listener) {
      if (type === "message") {
        messageListeners.push(
          listener as (event: MessageEvent<ScanWorkerResponse>) => void
        );
      }
    },
    postMessage(request: ScanWorkerRequest) {
      if (terminated) {
        return;
      }
      handleMessage(request).catch(() => undefined);
    },
    terminate() {
      terminated = true;
    },
  };
}
