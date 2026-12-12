import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { nonEmpty, record } from "../harness/payload";

export const DEFAULT_CURSOR_BACKEND_URL = "https://api.cursor.com";

export interface StoredCursorCredentials {
  readonly apiKey: string;
  readonly apiKeyExpiresAtMs?: number;
  readonly backendUrl: string;
  readonly createdAtMs: number;
  readonly email?: string;
  readonly version: 1;
}

export interface CursorLoginOptions {
  readonly apiKeyName?: string;
  readonly backendUrl?: string;
  readonly credentialsPath?: string;
  readonly onLoginUrl?: (url: string) => void;
  readonly openBrowser?: boolean;
  readonly signal?: AbortSignal;
}

export interface CursorLoginResult {
  readonly apiKey: string;
  readonly apiKeyExpiresAtMs: number;
  readonly email?: string;
}

export interface ResolvedCursorCredentials {
  readonly apiKey: string;
  readonly backendUrl?: string;
  readonly source: "env" | "stored";
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const TRAILING_SLASHES = /\/+$/;

export function validateCursorBackendUrl(raw?: string): string {
  const value = raw?.trim() || DEFAULT_CURSOR_BACKEND_URL;
  const parsed = URL.parse(value);
  if (parsed === null) {
    throw new Error(`Invalid Cursor backend URL: "${value}".`);
  }
  const isHttps = parsed.protocol === "https:";
  const isLoopbackHttp =
    parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname);
  if (!(isHttps || isLoopbackHttp)) {
    throw new Error(
      `Cursor backend URL must use HTTPS (or loopback HTTP for local testing): "${value}".`
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error("Cursor backend URL must not embed credentials.");
  }
  if (parsed.search || parsed.hash) {
    throw new Error(
      "Cursor backend URL must not include query or fragment parameters."
    );
  }
  return parsed.href.replace(TRAILING_SLASHES, "");
}

export function isDefaultCursorBackendUrl(endpoint: string): boolean {
  const normalized = validateCursorBackendUrl(endpoint);
  const parsed = new URL(normalized);
  const defaultUrl = new URL(DEFAULT_CURSOR_BACKEND_URL);
  return (
    parsed.origin === defaultUrl.origin &&
    (parsed.pathname === "/" || parsed.pathname === "")
  );
}

export function cursorApiKey(
  env?: Readonly<Record<string, string | undefined>>
): string | undefined {
  return nonEmpty(env?.CURSOR_API_KEY) ?? nonEmpty(env?.GROK_BUILD_API_KEY);
}

export function defaultCursorCredentialsPath(
  env?: Readonly<Record<string, string | undefined>>
): string {
  const home = nonEmpty(env?.HOME) ?? homedir();
  return join(home, ".cursor", "sdk", "auth.json");
}

function parseStoredCredentials(
  raw: unknown
): StoredCursorCredentials | undefined {
  const data = record(raw);
  if (data.version !== 1) {
    return undefined;
  }
  const apiKey = nonEmpty(data.apiKey);
  const backendUrl = nonEmpty(data.backendUrl);
  const createdAtMs =
    typeof data.createdAtMs === "number" && Number.isFinite(data.createdAtMs)
      ? data.createdAtMs
      : undefined;
  if (!(apiKey && backendUrl && createdAtMs !== undefined)) {
    return undefined;
  }
  const apiKeyExpiresAtMs =
    typeof data.apiKeyExpiresAtMs === "number" &&
    Number.isFinite(data.apiKeyExpiresAtMs)
      ? data.apiKeyExpiresAtMs
      : undefined;
  const email = nonEmpty(data.email);
  return {
    apiKey,
    ...(apiKeyExpiresAtMs === undefined ? {} : { apiKeyExpiresAtMs }),
    backendUrl,
    createdAtMs,
    ...(email === undefined ? {} : { email }),
    version: 1,
  };
}

export async function readStoredCursorCredentials(
  options: {
    readonly credentialsPath?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly now?: () => number;
  } = {}
): Promise<StoredCursorCredentials | undefined> {
  const filePath =
    options.credentialsPath ?? defaultCursorCredentialsPath(options.env);
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const credentials = parseStoredCredentials(parsed);
  if (credentials === undefined) {
    return undefined;
  }
  const now = (options.now ?? Date.now)();
  if (
    credentials.apiKeyExpiresAtMs !== undefined &&
    credentials.apiKeyExpiresAtMs <= now
  ) {
    return undefined;
  }
  return credentials;
}

export async function resolveCursorApiKey(
  options: {
    readonly credentialsPath?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly now?: () => number;
  } = {}
): Promise<ResolvedCursorCredentials | undefined> {
  const direct = cursorApiKey(options.env);
  if (direct !== undefined) {
    return { apiKey: direct, source: "env" };
  }
  const stored = await readStoredCursorCredentials(options);
  if (stored === undefined) {
    return undefined;
  }
  let backendUrl: string;
  try {
    backendUrl = validateCursorBackendUrl(stored.backendUrl);
  } catch {
    return undefined;
  }
  return {
    apiKey: stored.apiKey,
    backendUrl,
    source: "stored",
  };
}

export function resolveBoundCursorBackendUrl(
  resolved: ResolvedCursorCredentials,
  env?: Readonly<Record<string, string | undefined>>
): string | undefined {
  if (resolved.source !== "stored" || resolved.backendUrl === undefined) {
    return undefined;
  }
  const configured = nonEmpty(env?.CURSOR_BACKEND_URL);
  if (configured !== undefined) {
    const normalized = validateCursorBackendUrl(configured);
    if (normalized !== resolved.backendUrl) {
      throw new Error(
        "Refusing to send stored Grok Build credentials to a different backend URL."
      );
    }
  }
  return resolved.backendUrl;
}

export async function loginCursorSdk(
  options: CursorLoginOptions = {}
): Promise<CursorLoginResult> {
  options.signal?.throwIfAborted();
  const backendUrl =
    options.backendUrl === undefined
      ? undefined
      : validateCursorBackendUrl(options.backendUrl);
  const { Cursor, FileCredentialStore } = await import("@cursor/sdk");
  options.signal?.throwIfAborted();
  const store = new FileCredentialStore(options.credentialsPath);
  const result = await Cursor.auth.login({
    ...(options.apiKeyName === undefined
      ? {}
      : { apiKeyName: options.apiKeyName }),
    ...(backendUrl === undefined ? {} : { backendUrl }),
    ...(options.onLoginUrl === undefined
      ? {}
      : { onLoginUrl: options.onLoginUrl }),
    openBrowser: options.openBrowser ?? false,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    store,
  });
  return {
    apiKey: result.apiKey,
    apiKeyExpiresAtMs: result.apiKeyExpiresAtMs,
    ...(result.email === undefined ? {} : { email: result.email }),
  };
}
