import type {
  SpyglassSourceTreeInput,
  SpyglassWorkspaceSummary,
} from "../../wasm/runtime";
import type { DatasetTransport } from "../data/dataset-reader";
import { DatasetReplacedError } from "../data/dataset-reader";
import type {
  GitHubLoadOptions,
  RepositoryAcquisitionProgress,
} from "./github-loader";
import { loadGitHubRepository } from "./github-loader";
import type { GitHubRepositoryInput } from "./github-request";
import { parseGitHubRepositoryInput } from "./github-request";
import type { ScanWorkerRequest, ScanWorkerResponse } from "./scan-engine";
import type { BrowserScanSummary } from "./types";

export type BrowserScanProgress =
  | RepositoryAcquisitionProgress
  | { detail?: string; phase: "engine"; step: string };

interface BrowserScanOptions {
  readonly fetch?: typeof fetch;
  readonly limits?: GitHubLoadOptions["limits"];
  readonly onProgress?: (progress: BrowserScanProgress) => void;
  readonly readGeneratedJavaScript?: boolean;
  readonly signal?: AbortSignal;
}

interface BrowserScanResult {
  acquisitionTiming: { downloadMs: number; listMs: number; resolveMs: number };
  dataset: {
    transport: DatasetTransport;
  };
  summary: BrowserScanSummary;
}

export interface BrowserScanner {
  reset(): void;
  scanGitHubRepository(
    input: GitHubRepositoryInput & { readonly now?: Date },
    options?: BrowserScanOptions
  ): Promise<BrowserScanResult>;
}

const HISTORY_DETAIL = "Git history was not fetched in the browser scan.";

function abortError(): Error {
  const error = new Error("The scan was cancelled.");
  error.name = "AbortError";
  return error;
}

interface PendingCall {
  onProgress?: (phase: string, detail?: string) => void;
  reject: (error: Error) => void;
  resolve: (value: unknown) => void;
}

type ScanWorkerPayload =
  | {
      input: SpyglassSourceTreeInput;
      type: "scan";
    }
  | {
      path: string;
      type: "read";
    };

export interface ScanWorker {
  addEventListener(
    type: "message",
    listener: (event: MessageEvent<ScanWorkerResponse>) => void
  ): void;
  addEventListener(type: "error", listener: (event: ErrorEvent) => void): void;
  postMessage(request: ScanWorkerRequest): void;
  terminate(): void;
}

export interface BrowserScannerDefaults {
  readonly fetch?: typeof fetch;
  readonly spawnWorker?: () => ScanWorker;
}

export function createBrowserScanner(
  defaults: BrowserScannerDefaults = {}
): BrowserScanner {
  let worker: ScanWorker | undefined;
  let scanning = false;
  let generation = 0;
  let controller: AbortController | undefined;
  let nextId = 0;
  const pending = new Map<number, PendingCall>();

  const rejectAllPending = (error: Error) => {
    for (const call of pending.values()) {
      call.reject(error);
    }
    pending.clear();
  };

  const dropWorker = (error: Error) => {
    generation += 1;
    if (worker !== undefined) {
      worker.terminate();
      worker = undefined;
    }
    scanning = false;
    rejectAllPending(error);
  };

  const ensureWorker = (): ScanWorker => {
    if (worker !== undefined) {
      return worker;
    }
    const created: ScanWorker =
      defaults.spawnWorker === undefined
        ? new Worker(new URL("./wasm-worker.ts", import.meta.url), {
            type: "module",
          })
        : defaults.spawnWorker();
    created.addEventListener(
      "message",
      (event: MessageEvent<ScanWorkerResponse>) => {
        const message = event.data;
        const call = pending.get(message.id);
        if (call === undefined) {
          return;
        }
        if (message.type === "progress") {
          call.onProgress?.(message.phase, message.detail);
          return;
        }
        if (message.type === "scan-done") {
          setTimeout(() => {
            if (!pending.delete(message.id)) {
              return;
            }
            scanning = false;
            call.resolve(message.summary);
          }, 0);
          return;
        }
        pending.delete(message.id);
        if (message.type === "read-done") {
          call.resolve(message.value);
          return;
        }
        scanning = false;
        call.reject(new Error(message.message));
      }
    );
    created.addEventListener("error", (event: ErrorEvent) => {
      dropWorker(
        new Error(event.message || "The Spyglass analysis worker failed.")
      );
    });
    worker = created;
    return created;
  };

  const callWorker = <T>(
    request: ScanWorkerPayload,
    onProgress?: (phase: string, detail?: string) => void
  ): Promise<T> => {
    const active = ensureWorker();
    nextId += 1;
    const id = nextId;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, {
        onProgress,
        reject,
        resolve: resolve as (value: unknown) => void,
      });
      active.postMessage({ ...request, id } as ScanWorkerRequest);
    });
  };

  const reset = (): void => {
    const reason = abortError();
    controller?.abort(reason);
    controller = undefined;
    if (scanning) {
      dropWorker(reason);
    } else {
      generation += 1;
      rejectAllPending(new DatasetReplacedError());
      if (worker !== undefined) {
        worker.postMessage({ type: "clear" } satisfies ScanWorkerRequest);
      }
    }
  };

  const scanGitHubRepository: BrowserScanner["scanGitHubRepository"] = async (
    input,
    options = {}
  ) => {
    const parsed = parseGitHubRepositoryInput(input);
    reset();
    const scanGeneration = generation;
    const localController = new AbortController();
    controller = localController;
    const signal =
      options.signal === undefined
        ? localController.signal
        : AbortSignal.any([options.signal, localController.signal]);

    const onAbort = () => {
      if (scanning) {
        dropWorker(abortError());
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      const resolvedFetch = options.fetch ?? defaults.fetch;
      const loaded = await loadGitHubRepository(parsed, {
        ...(resolvedFetch !== undefined && { fetch: resolvedFetch }),
        ...(options.limits !== undefined && { limits: options.limits }),
        ...(options.readGeneratedJavaScript !== undefined && {
          readGeneratedJavaScript: options.readGeneratedJavaScript,
        }),
        onProgress: (progress) => options.onProgress?.(progress),
        signal,
      });
      signal.throwIfAborted();

      const sourceTree: SpyglassSourceTreeInput = {
        files: loaded.files,
        gitUnavailableReason: "not-git-repository",
        options: {
          analyzedAt: (input.now ?? new Date()).toISOString(),
          includeInternals: true,
          includeModuleEdges: true,
        },
        root: loaded.root,
      };

      scanning = true;
      const wsSummary = await callWorker<SpyglassWorkspaceSummary>(
        { input: sourceTree, type: "scan" },
        (step, detail) => {
          options.onProgress?.({
            phase: "engine",
            step,
            ...(detail !== undefined && { detail }),
          });
        }
      );
      signal.throwIfAborted();

      const transport: DatasetTransport = (path) => {
        if (generation !== scanGeneration || worker === undefined) {
          return Promise.reject(new DatasetReplacedError());
        }
        return callWorker<unknown>({ path, type: "read" });
      };

      return {
        acquisitionTiming: loaded.timing,
        dataset: { transport },
        summary: {
          acquisition: loaded.acquisition,
          diagnostics: wsSummary.diagnostics,
          historyDetail: HISTORY_DETAIL,
          modules: wsSummary.modules,
          packages: wsSummary.packages.length,
          repository: loaded.repository,
          root: loaded.root,
        },
      };
    } finally {
      signal.removeEventListener("abort", onAbort);
      if (controller === localController) {
        controller = undefined;
      }
    }
  };

  return {
    reset,
    scanGitHubRepository,
  };
}
