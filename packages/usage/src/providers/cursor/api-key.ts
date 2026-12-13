import { fetchJson, type UsageFetch } from "../http";
import { record, text } from "../payload";

export const DEFAULT_CURSOR_API_ENDPOINT = "https://api2.cursor.sh";
export const CURSOR_OVERSIZED_MESSAGE =
  "Cursor usage response exceeded maximum allowed size.";

const DEFAULT_EXCHANGE_TIMEOUT_MS = 10_000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const TRAILING_SLASHES = /\/+$/;

export type CursorUsageFetch = UsageFetch;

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
  const payload = record(
    await fetchJson({
      body: "{}",
      fetch: options.fetch,
      headers: {
        accept: "application/json",
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
      },
      method: "POST",
      onResponse: (response) => {
        if (!response.ok) {
          throw new Error(
            `Cursor API key exchange failed with HTTP ${response.status}.`
          );
        }
      },
      oversizedMessage: CURSOR_OVERSIZED_MESSAGE,
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? DEFAULT_EXCHANGE_TIMEOUT_MS,
      url: `${endpoint}/auth/exchange_user_api_key`,
    })
  );
  const accessToken = text(payload.accessToken);
  if (accessToken === undefined) {
    throw new Error("Cursor API key exchange did not return an accessToken.");
  }
  return accessToken;
}
