import type { ModelsDevCatalog } from "./models-dev";
import { modelsDevCatalog } from "./models-dev";

export const MODELS_DEV_CATALOG_URL = "https://models.dev/catalog.json";
const DEFAULT_TIMEOUT_MS = 15_000;
const RETRY_FIRST_MS = 30_000;
const RETRY_MAX_MS = 600_000;

export type ModelsDevFetch = (
  input: RequestInfo | URL,
  init?: RequestInit
) => Promise<Response>;

export interface FetchModelsDevCatalogOptions {
  readonly fetch?: ModelsDevFetch;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly url?: string;
}

export interface ModelsDevHold {
  readonly loaded: Promise<ModelsDevCatalog | undefined>;
  release(): void;
}

interface Attempt {
  readonly controller: AbortController;
  readonly loaded: Promise<ModelsDevCatalog | undefined>;
}

let loaded: ModelsDevCatalog | undefined;
let holds = 0;
let attempt: Attempt | undefined;
let retry: ReturnType<typeof setTimeout> | undefined;
let retryMs = RETRY_FIRST_MS;

export async function fetchModelsDevCatalog(
  options: FetchModelsDevCatalogOptions = {}
): Promise<ModelsDevCatalog | undefined> {
  const url = options.url ?? MODELS_DEV_CATALOG_URL;
  if (!url) {
    return;
  }
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timeout =
    timeoutMs > 0 && Number.isFinite(timeoutMs)
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
  const signal =
    options.signal && timeout
      ? AbortSignal.any([options.signal, timeout])
      : (options.signal ?? timeout);
  const response = await fetchImpl(url, signal ? { signal } : {}).catch(
    () => undefined
  );
  if (options.signal?.aborted) {
    return;
  }
  const catalog = response?.ok
    ? modelsDevCatalog(await response.json().catch(() => undefined))
    : undefined;
  if (options.signal?.aborted) {
    return;
  }
  return catalog;
}

async function fetchHeldCatalog(
  url: string,
  signal: AbortSignal
): Promise<ModelsDevCatalog | undefined> {
  const catalog = await fetchModelsDevCatalog({ signal, url });
  if (signal.aborted) {
    return;
  }
  if (catalog) {
    loaded = catalog;
  }
  return catalog;
}

function cancelRetry(): void {
  clearTimeout(retry);
  retry = undefined;
}

function start(url: string): Attempt {
  cancelRetry();
  const controller = new AbortController();
  const current: Attempt = {
    controller,
    loaded: fetchHeldCatalog(url, controller.signal).then((catalog) => {
      if (attempt !== current) {
        return catalog;
      }
      attempt = undefined;
      if (!catalog && holds > 0) {
        retry = setTimeout(() => {
          retry = undefined;
          attempt = start(url);
        }, retryMs);
        retry.unref?.();
        retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
      }
      return catalog;
    }),
  };
  return current;
}

export function holdModelsDev(): ModelsDevHold {
  const url =
    (typeof process === "undefined"
      ? undefined
      : process.env.FOUNDRY_MODELS_DEV_URL) ?? MODELS_DEV_CATALOG_URL;
  if (loaded || !url) {
    return { loaded: Promise.resolve(loaded), release: () => undefined };
  }
  attempt ??= start(url);
  holds += 1;
  let held = true;
  return {
    loaded: attempt.loaded,
    release: () => {
      if (!held) {
        return;
      }
      held = false;
      holds -= 1;
      if (holds === 0) {
        cancelRetry();
        retryMs = RETRY_FIRST_MS;
        attempt?.controller.abort();
        attempt = undefined;
      }
    },
  };
}

export function loadedModelsDev(): ModelsDevCatalog | undefined {
  return loaded;
}
