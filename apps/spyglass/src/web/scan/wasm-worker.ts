import type {
  SpyglassSourceTreeInput,
  SpyglassWorkspaceSummary,
} from "../../wasm/runtime";
import { SpyglassWasmWorkspace } from "../../wasm/runtime";

export type ScanWorkerRequest =
  | {
      id: number;
      input: SpyglassSourceTreeInput;
      type: "scan";
    }
  | {
      id: number;
      path: string;
      type: "read";
    }
  | {
      type: "clear";
    };

export type ScanWorkerResponse =
  | {
      detail?: string;
      id: number;
      phase: string;
      type: "progress";
    }
  | {
      id: number;
      summary: SpyglassWorkspaceSummary;
      type: "scan-done";
    }
  | {
      id: number;
      type: "read-done";
      value: unknown;
    }
  | {
      id: number;
      message: string;
      type: "error";
    };

interface WorkerScope {
  addEventListener(
    type: "message",
    listener: (event: MessageEvent<ScanWorkerRequest>) => void
  ): void;
  postMessage(message: ScanWorkerResponse): void;
}

const workerScope = globalThis as unknown as WorkerScope;

let cachedModule: WebAssembly.Module | undefined;
let modulePromise: Promise<WebAssembly.Module> | undefined;
let activeWorkspace: SpyglassWasmWorkspace | undefined;

async function ensureModule(id: number): Promise<WebAssembly.Module> {
  if (cachedModule !== undefined) {
    return cachedModule;
  }
  if (modulePromise !== undefined) {
    return modulePromise;
  }
  workerScope.postMessage({ id, phase: "loading-wasm", type: "progress" });
  const load = (async () => {
    const wasmUrl = new URL(
      "../../../dist/wasm/spyglass_wasm.wasm",
      import.meta.url
    );
    const response = await fetch(wasmUrl);
    if (!response.ok) {
      throw new Error(
        `Failed to load the Spyglass WASM engine (${response.status}).`
      );
    }
    const compiled =
      typeof WebAssembly.compileStreaming === "function"
        ? await WebAssembly.compileStreaming(response.clone()).catch(async () =>
            WebAssembly.compile(await response.arrayBuffer())
          )
        : await WebAssembly.compile(await response.arrayBuffer());
    cachedModule = compiled;
    return compiled;
  })();
  modulePromise = load;
  try {
    return await load;
  } finally {
    if (modulePromise === load) {
      modulePromise = undefined;
    }
  }
}

async function handleMessage(request: ScanWorkerRequest): Promise<void> {
  if (request.type === "clear") {
    activeWorkspace = undefined;
    return;
  }
  try {
    if (request.type === "scan") {
      activeWorkspace = undefined;
      const module = await ensureModule(request.id);
      const workspace = SpyglassWasmWorkspace.fromModule(module);
      workspace.loadSourceTree(request.input);
      const summary = workspace.analyze((phase, detail) => {
        workerScope.postMessage({
          id: request.id,
          phase,
          type: "progress",
          ...(detail !== undefined && { detail }),
        });
      });
      activeWorkspace = workspace;
      workerScope.postMessage({
        id: request.id,
        summary,
        type: "scan-done",
      });
      return;
    }

    if (activeWorkspace === undefined) {
      workerScope.postMessage({
        id: request.id,
        type: "read-done",
        value: undefined,
      });
      return;
    }
    const raw = activeWorkspace.readFile(request.path);
    workerScope.postMessage({
      id: request.id,
      type: "read-done",
      value: raw === undefined ? undefined : (JSON.parse(raw) as unknown),
    });
  } catch (error) {
    workerScope.postMessage({
      id: request.id,
      message: error instanceof Error ? error.message : String(error),
      type: "error",
    });
  }
}

workerScope.addEventListener("message", (event) => {
  handleMessage(event.data).catch(() => undefined);
});
