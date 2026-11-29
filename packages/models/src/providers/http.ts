import { withAbort } from "@foundry/lib/abort";

export type HttpFetch = (
  input: RequestInfo | URL,
  init?: RequestInit
) => Promise<Response>;

export type HttpHeaderSource =
  | Readonly<Record<string, string>>
  | (() =>
      | Readonly<Record<string, string>>
      | Promise<Readonly<Record<string, string>>>);

export interface HttpDiscoveryOptions {
  readonly fetch?: HttpFetch;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface FetchWithHeadersOptions {
  readonly allowedOrigin?: string;
  readonly baseFetch?: HttpFetch;
  readonly headers?: HttpHeaderSource;
  readonly timeoutMs?: number;
}

export function parseOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

export function hasConfiguredHeaders(headers?: HttpHeaderSource): boolean {
  if (headers === undefined) {
    return false;
  }
  if (typeof headers === "function") {
    return true;
  }
  return Object.values(headers).some((value) => value.trim().length > 0);
}

export function composeAbortSignal(
  signal?: AbortSignal,
  timeoutMs?: number
): AbortSignal | undefined {
  const timeout =
    timeoutMs !== undefined && timeoutMs > 0 && Number.isFinite(timeoutMs)
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
  if (signal && timeout) {
    return AbortSignal.any([signal, timeout]);
  }
  return signal ?? timeout;
}

async function resolveHeaderSource(
  source: HttpHeaderSource,
  signal?: AbortSignal
): Promise<Readonly<Record<string, string>>> {
  signal?.throwIfAborted();
  if (typeof source !== "function") {
    return source;
  }
  const pending = Promise.resolve().then(() => source());
  const resolved = signal ? await withAbort(pending, signal) : await pending;
  signal?.throwIfAborted();
  return resolved;
}

export async function resolveHeaders(
  apiKey: string | undefined,
  headers: HttpHeaderSource | undefined,
  signal?: AbortSignal
): Promise<Record<string, string>> {
  signal?.throwIfAborted();
  const merged = new Headers();
  const names = new Map<string, string>();
  const apply = (entries: Readonly<Record<string, string>>) => {
    for (const [key, value] of Object.entries(entries)) {
      merged.set(key, value);
      names.set(key.toLowerCase(), key);
    }
  };
  if (apiKey?.trim()) {
    apply({ Authorization: `Bearer ${apiKey}` });
  }
  if (headers !== undefined) {
    apply(await resolveHeaderSource(headers, signal));
  }
  signal?.throwIfAborted();
  const record: Record<string, string> = {};
  merged.forEach((value, lowerKey) => {
    record[names.get(lowerKey) ?? lowerKey] = value;
  });
  return record;
}

function mergeRequestHeaders(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  extra: Readonly<Record<string, string>> | undefined
): Headers {
  const merged = new Headers(
    input instanceof Request ? input.headers : undefined
  );
  if (init?.headers !== undefined) {
    new Headers(init.headers).forEach((value, key) => {
      merged.set(key, value);
    });
  }
  if (extra !== undefined) {
    for (const [key, value] of Object.entries(extra)) {
      merged.set(key, value);
    }
  }
  return merged;
}

function requestOrigin(input: RequestInfo | URL): string | undefined {
  if (input instanceof URL) {
    return input.origin;
  }
  const raw = typeof input === "string" ? input : input.url;
  try {
    return new URL(raw).origin;
  } catch {
    return undefined;
  }
}

export function fetchWithHeaders(
  options: FetchWithHeadersOptions
): typeof globalThis.fetch {
  const wrapped = async (
    input: RequestInfo | URL,
    init?: RequestInit
  ): Promise<Response> => {
    const transport = options.baseFetch ?? globalThis.fetch;
    if (
      options.allowedOrigin !== undefined &&
      requestOrigin(input) !== options.allowedOrigin
    ) {
      return transport(input, init);
    }
    const requestSignal =
      init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const headerSignal = composeAbortSignal(
      requestSignal ?? undefined,
      options.timeoutMs
    );
    headerSignal?.throwIfAborted();
    const extra =
      options.headers === undefined
        ? undefined
        : await resolveHeaderSource(options.headers, headerSignal);
    headerSignal?.throwIfAborted();
    const headers = mergeRequestHeaders(input, init, extra);
    return transport(input, {
      ...init,
      headers,
    });
  };
  return wrapped as typeof globalThis.fetch;
}
