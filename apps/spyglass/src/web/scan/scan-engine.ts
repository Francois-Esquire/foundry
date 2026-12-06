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

export interface ScanWorkerHost {
  loadModule: () => Promise<WebAssembly.Module>;
  post: (message: ScanWorkerResponse) => void;
}

export function createScanWorkerHandler({
  loadModule,
  post,
}: ScanWorkerHost): (request: ScanWorkerRequest) => Promise<void> {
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
    post({ id, phase: "loading-wasm", type: "progress" });
    const load = (async () => {
      const compiled = await loadModule();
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

  return async function handleMessage(
    request: ScanWorkerRequest
  ): Promise<void> {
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
          post({
            id: request.id,
            phase,
            type: "progress",
            ...(detail !== undefined && { detail }),
          });
        });
        activeWorkspace = workspace;
        post({
          id: request.id,
          summary,
          type: "scan-done",
        });
        return;
      }

      if (activeWorkspace === undefined) {
        post({
          id: request.id,
          type: "read-done",
          value: undefined,
        });
        return;
      }
      const raw = activeWorkspace.readFile(request.path);
      post({
        id: request.id,
        type: "read-done",
        value: raw === undefined ? undefined : (JSON.parse(raw) as unknown),
      });
    } catch (error) {
      post({
        id: request.id,
        message: error instanceof Error ? error.message : String(error),
        type: "error",
      });
    }
  };
}
