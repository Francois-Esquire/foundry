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

function isPromiseLike<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
  return (
    typeof value === "object" &&
    value !== null &&
    "then" in value &&
    typeof value.then === "function"
  );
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

export function resolveHeaders(
  apiKey: string | undefined,
  headers: HttpHeaderSource | undefined
): Record<string, string> | Promise<Record<string, string>> {
  const base: Record<string, string> = apiKey?.trim()
    ? { Authorization: `Bearer ${apiKey}` }
    : {};
  if (headers === undefined) {
    return base;
  }
  if (typeof headers === "function") {
    const resolved = headers();
    return isPromiseLike(resolved)
      ? resolved.then((extra) => ({ ...base, ...extra }))
      : { ...base, ...resolved };
  }
  return { ...base, ...headers };
}

export function composeDiscoverySignal(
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

export function fetchWithDynamicHeaders(
  getHeaders: () =>
    | Readonly<Record<string, string>>
    | Promise<Readonly<Record<string, string>>>,
  baseFetch?: HttpFetch
): typeof globalThis.fetch {
  const wrapped = async (
    input: RequestInfo | URL,
    init?: RequestInit
  ): Promise<Response> => {
    const dynamic = await getHeaders();
    const merged = new Headers(
      input instanceof Request ? input.headers : undefined
    );
    if (init?.headers !== undefined) {
      new Headers(init.headers).forEach((value, key) => {
        merged.set(key, value);
      });
    }
    for (const [key, value] of Object.entries(dynamic)) {
      merged.set(key, value);
    }
    const transport = baseFetch ?? globalThis.fetch;
    return transport(input, { ...init, headers: merged });
  };
  return wrapped as typeof globalThis.fetch;
}
