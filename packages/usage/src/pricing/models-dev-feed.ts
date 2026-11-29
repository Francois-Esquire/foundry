import type { ModelsDevCatalog } from "./models-dev";
import { modelsDevCatalog } from "./models-dev";

const DEFAULT_SOURCE = "https://models.dev/catalog.json";
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_RETRY_FIRST_MS = 30_000;
const DEFAULT_RETRY_MAX_MS = 600_000;

export interface ModelsDevFeedOptions {
  readonly fetch?: typeof globalThis.fetch;
  readonly retryFirstMs?: number;
  readonly retryMaxMs?: number;
  readonly timeoutMs?: number;
  readonly url?: string;
}

export interface PriceFeed {
  readonly current: () => ModelsDevCatalog | undefined;
  dispose(): void;
  readonly loaded: Promise<ModelsDevCatalog | undefined>;
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    const candidate = timer as { unref?: () => void };
    candidate.unref?.();
  }
}

export function createModelsDevFeed(
  options: ModelsDevFeedOptions = {}
): PriceFeed {
  const url = options.url ?? DEFAULT_SOURCE;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const retryFirstMs = options.retryFirstMs ?? DEFAULT_RETRY_FIRST_MS;
  const retryMaxMs = options.retryMaxMs ?? DEFAULT_RETRY_MAX_MS;

  let cached: ModelsDevCatalog | undefined;
  let disposed = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let retryMs = retryFirstMs;
  let controller: AbortController | undefined;

  const cancelRetry = () => {
    if (retry !== undefined) {
      clearTimeout(retry);
      retry = undefined;
    }
  };

  const fetchOnce = async (
    signal: AbortSignal
  ): Promise<ModelsDevCatalog | undefined> => {
    const response = await fetchImpl(url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    }).catch(() => undefined);
    const catalog = response?.ok
      ? modelsDevCatalog(await response.json().catch(() => undefined))
      : undefined;
    if (signal.aborted || disposed) {
      return undefined;
    }
    if (catalog) {
      cached = catalog;
    }
    return catalog;
  };

  const start = (): Promise<ModelsDevCatalog | undefined> => {
    cancelRetry();
    const next = new AbortController();
    controller = next;
    return fetchOnce(next.signal).then((catalog) => {
      if (controller === next) {
        controller = undefined;
      }
      if (!(catalog || disposed)) {
        retry = setTimeout(() => {
          retry = undefined;
          if (!disposed) {
            start();
          }
        }, retryMs);
        unrefTimer(retry);
        retryMs = Math.min(retryMs * 2, retryMaxMs);
      }
      return catalog;
    });
  };

  const loaded = url ? start() : Promise.resolve(undefined);

  return {
    current: () => cached,
    dispose: () => {
      if (disposed) {
        return;
      }
      disposed = true;
      cancelRetry();
      controller?.abort();
      controller = undefined;
    },
    loaded,
  };
}
