import { record, text } from "../payload";

export const DEFAULT_CURSOR_API_ENDPOINT = "https://api2.cursor.sh";

const DEFAULT_EXCHANGE_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const TRAILING_SLASHES = /\/+$/;

export type CursorUsageFetch = (
  input: Parameters<typeof fetch>[0],
  init?: RequestInit
) => Promise<Response>;

export interface ExchangeCursorApiKeyOptions {
  readonly apiKey: string;
  readonly endpoint?: string;
  readonly fetch?: CursorUsageFetch;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export function normalizeCursorApiEndpoint(raw?: string): string {
  const value = raw?.trim() || DEFAULT_CURSOR_API_ENDPOINT;
  const parsed = URL.parse(value);
  if (parsed === null) {
    throw new Error(`Invalid Cursor API endpoint: "${value}".`);
  }
  const isHttps = parsed.protocol === "https:";
  const isLoopbackHttp =
    parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname);
  if (!(isHttps || isLoopbackHttp)) {
    throw new Error(`Unsupported Cursor API endpoint protocol: "${value}".`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Cursor API endpoint must not embed credentials.");
  }
  if (parsed.search || parsed.hash) {
    throw new Error(
      "Cursor API endpoint must not include query or fragment parameters."
    );
  }
  return parsed.href.replace(TRAILING_SLASHES, "");
}

export function isDefaultCursorApiEndpoint(endpoint: string): boolean {
  const normalized = normalizeCursorApiEndpoint(endpoint);
  const parsed = new URL(normalized);
  const defaultUrl = new URL(DEFAULT_CURSOR_API_ENDPOINT);
  return (
    parsed.origin === defaultUrl.origin &&
    (parsed.pathname === "/" || parsed.pathname === "")
  );
}

export function composeTimeoutSignal(
  signal: AbortSignal | undefined,
  timeoutMs: number
): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function createAbortRace(
  signal: AbortSignal | undefined,
  onAbort?: () => void
): {
  readonly cleanup: () => void;
  readonly promise: Promise<never>;
} {
  if (signal === undefined) {
    return {
      cleanup: () => undefined,
      promise: new Promise<never>(() => undefined),
    };
  }
  const abortError = (): Error =>
    signal.reason instanceof Error
      ? signal.reason
      : new Error("Cursor usage request aborted.");
  let listener: (() => void) | undefined;
  const promise = new Promise<never>((_resolve, reject) => {
    listener = () => {
      reject(abortError());
      onAbort?.();
    };
    if (signal.aborted) {
      listener();
      return;
    }
    signal.addEventListener("abort", listener, { once: true });
  });
  return {
    cleanup: () => {
      if (listener !== undefined) {
        signal.removeEventListener("abort", listener);
      }
    },
    promise,
  };
}

export async function readBoundedJson(
  response: Response,
  signal?: AbortSignal,
  maxBytes = MAX_RESPONSE_BYTES
): Promise<unknown> {
  signal?.throwIfAborted();
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error("Cursor usage response exceeded maximum allowed size.");
    }
  }
  if (response.body === null) {
    const abort = createAbortRace(signal);
    try {
      const buffer = await Promise.race([
        response.arrayBuffer(),
        abort.promise,
      ]);
      signal?.throwIfAborted();
      if (buffer.byteLength > maxBytes) {
        throw new Error("Cursor usage response exceeded maximum allowed size.");
      }
      return JSON.parse(new TextDecoder("utf-8").decode(buffer));
    } finally {
      abort.cleanup();
    }
  }
  const reader = response.body.getReader();
  const abort = createAbortRace(signal, () => {
    reader.cancel(signal?.reason).catch(() => undefined);
  });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    let step = await Promise.race([reader.read(), abort.promise]);
    while (!step.done) {
      if (step.value !== undefined) {
        total += step.value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Error(
            "Cursor usage response exceeded maximum allowed size."
          );
        }
        chunks.push(step.value);
      }
      step = await Promise.race([reader.read(), abort.promise]);
    }
  } finally {
    abort.cleanup();
    reader.releaseLock();
  }
  signal?.throwIfAborted();
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder("utf-8").decode(combined));
}

export async function exchangeCursorApiKey(
  options: ExchangeCursorApiKeyOptions
): Promise<string> {
  const apiKey = options.apiKey.trim();
  if (!apiKey) {
    throw new Error("Cursor API key must be non-empty.");
  }
  const endpoint = normalizeCursorApiEndpoint(options.endpoint);
  if (!isDefaultCursorApiEndpoint(endpoint)) {
    throw new Error(
      "Grok Build usage for an API key requires the default Cursor endpoint."
    );
  }
  const signal = composeTimeoutSignal(
    options.signal,
    options.timeoutMs ?? DEFAULT_EXCHANGE_TIMEOUT_MS
  );
  signal.throwIfAborted();
  const transport = options.fetch ?? globalThis.fetch;
  const response = await transport(`${endpoint}/auth/exchange_user_api_key`, {
    body: "{}",
    headers: {
      accept: "application/json",
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
    },
    method: "POST",
    redirect: "error",
    signal,
  });
  if (!response.ok) {
    throw new Error(
      `Cursor API key exchange failed with HTTP ${response.status}.`
    );
  }
  const payload = record(await readBoundedJson(response, signal));
  const accessToken = text(payload.accessToken);
  if (accessToken === undefined) {
    throw new Error("Cursor API key exchange did not return an accessToken.");
  }
  return accessToken;
}
