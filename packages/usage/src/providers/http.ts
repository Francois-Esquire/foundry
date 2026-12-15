import { withAbort } from "@foundry/lib/abort";

const MAX_TIMEOUT_MS = 2_147_483_647;
export const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;
const BEARER_TOKEN_PATTERN = /^[\x21-\x7e]+$/;

export function bearer(token: string, label = "Authorization token"): string {
  const trimmed = token.trim();
  if (!(trimmed && BEARER_TOKEN_PATTERN.test(trimmed))) {
    throw new Error(`${label} is missing or invalid.`);
  }
  return `Bearer ${trimmed}`;
}

export type UsageFetch = (
  input: Parameters<typeof fetch>[0],
  init?: RequestInit
) => Promise<Response>;

const cancelBody = (response: Response): void => {
  response.body?.cancel().catch(() => undefined);
};

export async function readBoundedJson(
  response: Response,
  signal: AbortSignal,
  maxBytes: number,
  oversizedMessage: string
): Promise<unknown> {
  signal.throwIfAborted();
  const declared = Number(response.headers.get("content-length") ?? "NaN");
  if (Number.isFinite(declared) && declared > maxBytes) {
    cancelBody(response);
    throw new Error(oversizedMessage);
  }
  if (response.body === null) {
    const buffer = await withAbort(response.arrayBuffer(), signal);
    signal.throwIfAborted();
    if (buffer.byteLength > maxBytes) {
      throw new Error(oversizedMessage);
    }
    return JSON.parse(new TextDecoder("utf-8").decode(buffer));
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let completed = false;
  try {
    for (
      let step = await withAbort(reader.read(), signal);
      !step.done;
      step = await withAbort(reader.read(), signal)
    ) {
      if (step.value !== undefined) {
        total += step.value.byteLength;
        if (total > maxBytes) {
          throw new Error(oversizedMessage);
        }
        chunks.push(step.value);
      }
    }
    completed = true;
  } finally {
    if (completed) {
      reader.releaseLock();
    } else {
      reader
        .cancel(signal.reason)
        .then(
          () => reader.releaseLock(),
          () => reader.releaseLock()
        )
        .catch(() => undefined);
    }
  }
  signal.throwIfAborted();
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder("utf-8").decode(combined));
}

export function createDeadline(
  ms: number,
  timeoutReason: () => unknown,
  signal?: AbortSignal
) {
  signal?.throwIfAborted();
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new RangeError("Timeout must be a positive finite number.");
  }
  const controller = new AbortController();
  let expired = false;
  const onAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(
    () => {
      expired = true;
      controller.abort(timeoutReason());
    },
    Math.max(1, Math.min(Math.ceil(ms), MAX_TIMEOUT_MS))
  );
  return {
    cleanup: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
    signal: controller.signal,
    timedOut: () => expired,
  };
}

export async function fetchJson(options: {
  readonly body?: string | undefined;
  readonly fetch?: UsageFetch | undefined;
  readonly headers?: Record<string, string> | undefined;
  readonly maxBytes?: number | undefined;
  readonly method: "GET" | "POST";
  readonly onResponse?: ((response: Response) => void) | undefined;
  readonly oversizedMessage?: string | undefined;
  readonly redirectMessage?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMessage?: string | undefined;
  readonly timeoutMs: number;
  readonly url: string;
}): Promise<unknown> {
  const deadline = createDeadline(
    options.timeoutMs,
    () =>
      options.timeoutMessage === undefined
        ? new DOMException("The operation timed out.", "TimeoutError")
        : new Error(options.timeoutMessage),
    options.signal
  );
  const { signal } = deadline;
  const transport = options.fetch ?? globalThis.fetch;
  try {
    let responsePromise: Promise<Response>;
    try {
      responsePromise = Promise.resolve(
        transport(options.url, {
          body: options.body,
          headers: options.headers,
          method: options.method,
          redirect: "error",
          signal,
        })
      );
    } catch (error) {
      responsePromise = Promise.reject(error);
    }
    let response: Response;
    try {
      response = await withAbort(responsePromise, signal);
    } catch (error) {
      responsePromise.then(cancelBody, () => undefined);
      throw error;
    }
    if (
      response.redirected ||
      (response.status >= 300 && response.status < 400)
    ) {
      cancelBody(response);
      throw new Error(
        options.redirectMessage ??
          "Usage request refused an HTTP redirect to protect credentials."
      );
    }
    try {
      options.onResponse?.(response);
    } catch (error) {
      cancelBody(response);
      throw error;
    }
    return await readBoundedJson(
      response,
      signal,
      options.maxBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
      options.oversizedMessage ??
        "Usage response exceeded maximum allowed size."
    );
  } catch (error) {
    if (options.signal?.aborted) {
      throw options.signal.reason ?? error;
    }
    if (deadline.timedOut() && options.timeoutMessage !== undefined) {
      throw new Error(options.timeoutMessage, { cause: error });
    }
    throw error;
  } finally {
    deadline.cleanup();
  }
}
