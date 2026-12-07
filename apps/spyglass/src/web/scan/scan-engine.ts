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
  let modulePromise: Promise<WebAssembly.Module> | undefined;
  let activeWorkspace: SpyglassWasmWorkspace | undefined;

  function ensureModule(id: number): Promise<WebAssembly.Module> {
    if (modulePromise === undefined) {
      post({ id, phase: "loading-wasm", type: "progress" });
      const load = loadModule().catch((error: unknown) => {
        if (modulePromise === load) {
          modulePromise = undefined;
        }
        throw error;
      });
      modulePromise = load;
    }
    return modulePromise;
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
