import type { ProviderModelDefinition } from "../../model-definition";
import { nonEmpty, record } from "../harness/payload";
import { composeAbortSignal, type HttpDiscoveryOptions } from "../http";
import {
  DEFAULT_CURSOR_BACKEND_URL,
  resolveCursorApiKey,
  validateCursorBackendUrl,
} from "./auth";

const DEFAULT_CATALOG_TIMEOUT_MS = 15_000;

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
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  return { body, status: response.status };
}

function apiErrorCode(body: unknown): string | undefined {
  const top = record(body);
  const nested = record(top.error);
  return nonEmpty(nested.code) ?? nonEmpty(top.code);
}

function apiErrorMessage(body: unknown, path: string, status: number): string {
  const top = record(body);
  const nested = record(top.error);
  return (
    nonEmpty(nested.message) ??
    nonEmpty(top.message) ??
    `Cursor ${path} returned HTTP ${status}.`
  );
}

async function requireCatalogApiKey(
  options: CursorCatalogOptions
): Promise<string> {
  const apiKey =
    nonEmpty(options.apiKey) ??
    (await resolveCursorApiKey({
      ...(options.credentialsPath === undefined
        ? {}
        : { credentialsPath: options.credentialsPath }),
      ...(options.env === undefined ? {} : { env: options.env }),
    }));
  if (apiKey === undefined) {
    throw new Error(
      "Cursor discovery requires CURSOR_API_KEY or a stored Grok Build login."
    );
  }
  return apiKey;
}

function resolveCatalogEndpoint(options: CursorCatalogOptions): string {
  const raw =
    nonEmpty(options.backendUrl) ??
    nonEmpty(options.env?.CURSOR_BACKEND_URL) ??
    DEFAULT_CURSOR_BACKEND_URL;
  return validateCursorBackendUrl(raw);
}

export async function fetchCursorUser(
  options: CursorCatalogOptions
): Promise<CursorCatalogUser | undefined> {
  const apiKey = await requireCatalogApiKey(options);
  const endpoint = resolveCatalogEndpoint(options);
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
    throw new Error(apiErrorMessage(body, "/v1/me", status));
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
  const apiKey = await requireCatalogApiKey(options);
  const endpoint = resolveCatalogEndpoint(options);
  const { body, status } = await cursorApiGet(
    endpoint,
    "/v1/models",
    apiKey,
    options
  );
  if (status < 200 || status >= 300) {
    throw new Error(apiErrorMessage(body, "/v1/models", status));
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
