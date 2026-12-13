import type { ProviderModelDefinition } from "../../model-definition";
import { nonEmpty, record } from "../harness/payload";
import { composeAbortSignal, type HttpDiscoveryOptions } from "../http";
import {
  DEFAULT_CURSOR_BACKEND_URL,
  isDefaultCursorBackendUrl,
  resolveCursorApiKey,
  validateCursorBackendUrl,
} from "./auth";

const DEFAULT_CATALOG_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const SAFE_ERROR_CODE_PATTERN = /^[a-z0-9_.-]{1,64}$/i;

export interface CursorCatalogUser {
  readonly apiKeyName: string;
  readonly createdAt: string;
  readonly userEmail?: string;
  readonly userFirstName?: string;
  readonly userId?: number;
  readonly userLastName?: string;
}

export interface CursorCatalogOptions extends HttpDiscoveryOptions {
  readonly apiKey?: string;
  readonly backendUrl?: string;
  readonly credentialsPath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

function inferVendor(modelId: string): string {
  const lower = modelId.toLowerCase();
  if (
    lower.includes("claude") ||
    lower.includes("opus") ||
    lower.includes("sonnet") ||
    lower.includes("haiku")
  ) {
    return "anthropic";
  }
  if (
    lower.includes("gpt") ||
    lower.startsWith("o1") ||
    lower.startsWith("o3") ||
    lower.startsWith("o4")
  ) {
    return "openai";
  }
  if (lower.includes("gemini")) {
    return "google";
  }
  if (lower.includes("grok")) {
    return "xai";
  }
  return "cursor";
}

async function readBoundedText(
  response: Response,
  maxBytes = MAX_RESPONSE_BYTES
): Promise<string> {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error("Cursor API response exceeded maximum allowed size.");
    }
  }
  if (response.body === null) {
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > maxBytes) {
      throw new Error("Cursor API response exceeded maximum allowed size.");
    }
    return new TextDecoder("utf-8").decode(buffer);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    let step = await reader.read();
    while (!step.done) {
      if (step.value !== undefined) {
        total += step.value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Error("Cursor API response exceeded maximum allowed size.");
        }
        chunks.push(step.value);
      }
      step = await reader.read();
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(combined);
}

async function cursorApiGet(
  endpoint: string,
  path: string,
  apiKey: string,
  options: HttpDiscoveryOptions
): Promise<{ readonly body: unknown; readonly status: number }> {
  const signal = composeAbortSignal(
    options.signal,
    options.timeoutMs ?? DEFAULT_CATALOG_TIMEOUT_MS
  );
  signal?.throwIfAborted();
  const transport = options.fetch ?? globalThis.fetch;
  const response = await transport(`${endpoint}${path}`, {
    headers: {
      accept: "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    method: "GET",
    redirect: "error",
    ...(signal === undefined ? {} : { signal }),
  });
  const rawText = await readBoundedText(response);
  let body: unknown;
  try {
    body = rawText.length > 0 ? JSON.parse(rawText) : undefined;
  } catch {
    body = undefined;
  }
  return { body, status: response.status };
}

function apiErrorCode(body: unknown): string | undefined {
  const top = record(body);
  const nested = record(top.error);
  const candidate = nonEmpty(nested.code) ?? nonEmpty(top.code);
  return candidate !== undefined && SAFE_ERROR_CODE_PATTERN.test(candidate)
    ? candidate
    : undefined;
}

function safeApiErrorMessage(
  body: unknown,
  path: string,
  status: number
): string {
  const code = apiErrorCode(body);
  return code === undefined
    ? `Cursor ${path} returned HTTP ${status}.`
    : `Cursor ${path} returned HTTP ${status} (${code}).`;
}

async function resolveCatalogAuthAndEndpoint(
  options: CursorCatalogOptions
): Promise<{ readonly apiKey: string; readonly endpoint: string }> {
  const explicitApiKey = nonEmpty(options.apiKey);
  const explicitBackendUrl = nonEmpty(options.backendUrl);
  const envBackendUrl = nonEmpty(options.env?.CURSOR_BACKEND_URL);

  if (explicitApiKey !== undefined) {
    if (explicitBackendUrl !== undefined) {
      return {
        apiKey: explicitApiKey,
        endpoint: validateCursorBackendUrl(explicitBackendUrl),
      };
    }
    const candidate = validateCursorBackendUrl(
      envBackendUrl ?? DEFAULT_CURSOR_BACKEND_URL
    );
    if (!isDefaultCursorBackendUrl(candidate)) {
      throw new Error(
        "Refusing to send Cursor credentials to a non-default backend URL without an explicit backendUrl option."
      );
    }
    return { apiKey: explicitApiKey, endpoint: candidate };
  }

  const resolved = await resolveCursorApiKey({
    ...(options.credentialsPath === undefined
      ? {}
      : { credentialsPath: options.credentialsPath }),
    ...(options.env === undefined ? {} : { env: options.env }),
  });
  if (resolved === undefined) {
    throw new Error(
      "Cursor discovery requires CURSOR_API_KEY or a stored Grok Build login."
    );
  }

  const requestedRaw = explicitBackendUrl ?? envBackendUrl;
  if (resolved.source === "stored" && resolved.backendUrl !== undefined) {
    if (requestedRaw === undefined) {
      return { apiKey: resolved.apiKey, endpoint: resolved.backendUrl };
    }
    const requested = validateCursorBackendUrl(requestedRaw);
    if (requested !== resolved.backendUrl) {
      throw new Error(
        "Refusing to send stored Grok Build credentials to a different backend URL."
      );
    }
    return { apiKey: resolved.apiKey, endpoint: requested };
  }

  const endpoint = validateCursorBackendUrl(
    requestedRaw ?? DEFAULT_CURSOR_BACKEND_URL
  );
  if (!isDefaultCursorBackendUrl(endpoint)) {
    throw new Error(
      "Refusing to send ambient Cursor credentials to a non-default backend URL."
    );
  }
  return { apiKey: resolved.apiKey, endpoint };
}

export async function fetchCursorUser(
  options: CursorCatalogOptions
): Promise<CursorCatalogUser | undefined> {
  const { apiKey, endpoint } = await resolveCatalogAuthAndEndpoint(options);
  const { body, status } = await cursorApiGet(
    endpoint,
    "/v1/me",
    apiKey,
    options
  );
  if (status === 403 && apiErrorCode(body) !== "plan_required") {
    return undefined;
  }
  if (status < 200 || status >= 300) {
    throw new Error(safeApiErrorMessage(body, "/v1/me", status));
  }
  const data = record(body);
  const apiKeyName = nonEmpty(data.apiKeyName);
  const createdAt = nonEmpty(data.createdAt);
  if (!(apiKeyName && createdAt)) {
    throw new Error("Cursor /v1/me returned an unexpected payload.");
  }
  const userId =
    typeof data.userId === "number" && Number.isFinite(data.userId)
      ? data.userId
      : undefined;
  const userEmail = nonEmpty(data.userEmail);
  const userFirstName = nonEmpty(data.userFirstName);
  const userLastName = nonEmpty(data.userLastName);
  return {
    apiKeyName,
    createdAt,
    ...(userEmail === undefined ? {} : { userEmail }),
    ...(userFirstName === undefined ? {} : { userFirstName }),
    ...(userId === undefined ? {} : { userId }),
    ...(userLastName === undefined ? {} : { userLastName }),
  };
}

export async function cursorModels(
  options: CursorCatalogOptions
): Promise<readonly ProviderModelDefinition[]> {
  options.signal?.throwIfAborted();
  const { apiKey, endpoint } = await resolveCatalogAuthAndEndpoint(options);
  const { body, status } = await cursorApiGet(
    endpoint,
    "/v1/models",
    apiKey,
    options
  );
  if (status < 200 || status >= 300) {
    throw new Error(safeApiErrorMessage(body, "/v1/models", status));
  }
  const { items } = record(body);
  if (!Array.isArray(items)) {
    throw new Error("Cursor /v1/models returned an unexpected payload.");
  }
  const seen = new Set<string>();
  const models: ProviderModelDefinition[] = [];
  for (const entry of items) {
    const item = record(entry);
    const id = nonEmpty(item.id);
    if (id === undefined || seen.has(id)) {
      continue;
    }
    seen.add(id);
    const label = nonEmpty(item.displayName) ?? id;
    models.push({
      capabilities: {
        functionCalling: true,
        reasoning: true,
        vision: true,
      },
      id,
      kind: "text",
      label,
      modelId: id,
      vendor: inferVendor(id),
    });
  }
  return models;
}
