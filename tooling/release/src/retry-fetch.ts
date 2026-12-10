import { setTimeout as delay } from "node:timers/promises";

const RETRYABLE_STATUSES = new Set([500, 502, 503, 504]);
const DEFAULT_MAX_RETRIES = 4;
const DEFAULT_BASE_DELAY_MS = 500;
const GRAPHQL_MUTATION = /\bmutation\b/i;

export interface RetryFetchOptions {
  readonly baseDelayMs?: number;
  readonly baseFetch?: typeof fetch;
  readonly maxRetries?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

function requestMethod(
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1]
): string {
  if (init?.method) {
    return init.method.toUpperCase();
  }
  if (input instanceof Request) {
    return input.method.toUpperCase();
  }
  return "GET";
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.href;
  }
  return input.url;
}

function isRetryableRequest(
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1]
): boolean {
  const method = requestMethod(input, init);
  if (method === "GET" || method === "HEAD") {
    return true;
  }
  if (method === "POST" && requestUrl(input).endsWith("/graphql")) {
    return typeof init?.body === "string" && !GRAPHQL_MUTATION.test(init.body);
  }
  return false;
}

export function createRetryFetch(
  options: RetryFetchOptions = {}
): typeof fetch {
  const baseFetch = options.baseFetch ?? globalThis.fetch;
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const sleep =
    options.sleep ??
    (async (ms: number) => {
      await delay(ms);
    });

  const retryFetch = async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1]
  ): Promise<Response> => {
    const canRetry = isRetryableRequest(input, init);
    for (let attempt = 0; ; attempt += 1) {
      try {
        const response = await baseFetch(input, init);
        if (
          !(
            canRetry &&
            attempt < maxRetries &&
            RETRYABLE_STATUSES.has(response.status)
          )
        ) {
          return response;
        }
        await response.body?.cancel();
      } catch (error) {
        if (
          !(canRetry && attempt < maxRetries) ||
          init?.signal?.aborted === true
        ) {
          throw error;
        }
      }
      await sleep(baseDelayMs * 2 ** attempt);
    }
  };

  return retryFetch as typeof fetch;
}
