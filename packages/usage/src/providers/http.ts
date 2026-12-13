import { withAbort } from "@foundry/lib/abort";

export const MAX_TIMEOUT_MS = 2_147_483_647;
const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;

export type UsageFetch = (
  input: Parameters<typeof fetch>[0],
  init?: RequestInit
) => Promise<Response>;

const cancelBody = (response: Response): void => {
  response.body?.cancel().catch(() => undefined);
};

async function readBoundedJson(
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

export async function fetchJson(options: {
  readonly body?: string | undefined;
  readonly fetch?: UsageFetch | undefined;
  readonly headers?: Record<string, string> | undefined;
  readonly maxBytes?: number | undefined;
  readonly method: "GET" | "POST";
  readonly onResponse?: ((response: Response) => void) | undefined;
  readonly oversizedMessage?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMessage?: string | undefined;
  readonly timeoutMs: number;
  readonly url: string;
}): Promise<unknown> {
  options.signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(
    Math.max(1, Math.min(Math.ceil(options.timeoutMs), MAX_TIMEOUT_MS))
  );
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeout])
    : timeout;
  const transport = options.fetch ?? globalThis.fetch;
  try {
    const response = await withAbort(
      Promise.resolve().then(() =>
        transport(options.url, {
          body: options.body,
          headers: options.headers,
          method: options.method,
          redirect: "error",
          signal,
        })
      ),
      signal
    );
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
    if (timeout.aborted && options.timeoutMessage !== undefined) {
      throw new Error(options.timeoutMessage, { cause: error });
    }
    throw error;
  }
}
