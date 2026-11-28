import {
  createGateway,
  extractReasoningMiddleware,
  wrapLanguageModel,
} from "ai";
import type { ModelKind, ProviderModelDefinition } from "../model-definition";
import type { Provider } from "../provider";
import {
  composeDiscoverySignal,
  fetchWithDynamicHeaders,
  type HttpDiscoveryOptions,
  type HttpFetch,
  type HttpHeaderSource,
  hasConfiguredHeaders,
  resolveHeaders,
} from "./http";
import { parseVercelRest } from "./vercel/listing";

export type { HttpDiscoveryOptions, HttpFetch, HttpHeaderSource } from "./http";

export interface VercelProviderConfig {
  apiKey?: string;
  available?: boolean;
  baseURL?: string;
  fetch?: HttpFetch;
  headers?: HttpHeaderSource;
  timeoutMs?: number;
}

export interface VercelProviderOptions {
  config?: VercelProviderConfig;
  defaults?: Partial<Record<ModelKind, string>>;
  id?: string;
  models?: ProviderModelDefinition[];
}

const VERCEL_GATEWAY_BASE_URL = "https://ai-gateway.vercel.sh/v1";
const TRAILING_SLASHES = /\/+$/;

export async function vercelModels(
  config: VercelProviderConfig = {},
  options: HttpDiscoveryOptions = {}
): Promise<ProviderModelDefinition[]> {
  const url = new URL(config.baseURL ?? VERCEL_GATEWAY_BASE_URL);
  url.pathname = `${url.pathname.replace(TRAILING_SLASHES, "")}/models`;
  const fetchImpl = options.fetch ?? config.fetch ?? globalThis.fetch;
  const signal = composeDiscoverySignal(
    options.signal,
    options.timeoutMs ?? config.timeoutMs
  );
  const headers = await resolveHeaders(config.apiKey, config.headers);
  const response = await fetchImpl(url.toString(), {
    headers,
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) {
    throw new Error(`GET /models answered ${response.status}`);
  }
  const payload: unknown = await response.json().catch(() => undefined);
  options.signal?.throwIfAborted();
  signal?.throwIfAborted();
  const models = parseVercelRest(payload);
  if (models === undefined) {
    throw new Error("GET /models answered without a valid Vercel model list");
  }
  return models;
}

export function vercelProvider(options: VercelProviderOptions = {}): Provider {
  const config = options.config ?? {};
  const client = build(config);

  return {
    get available() {
      if (config.available !== undefined) {
        return config.available;
      }
      return (
        Boolean(config.apiKey?.trim()) || hasConfiguredHeaders(config.headers)
      );
    },
    ...(options.defaults ? { defaults: options.defaults } : {}),
    embeddingModel: (modelId) => client.embeddingModel(modelId),
    id: options.id ?? "vercel",
    imageModel: (modelId) => client.imageModel(modelId),
    languageModel: (modelId) =>
      wrapLanguageModel({
        middleware: extractReasoningMiddleware({ tagName: "think" }),
        model: client.languageModel(modelId),
      }),
    models: options.models ?? [],
  };
}

function build(config: VercelProviderConfig) {
  const fetch =
    typeof config.headers === "function"
      ? fetchWithDynamicHeaders(config.headers, config.fetch)
      : (config.fetch as typeof globalThis.fetch | undefined);
  return createGateway({
    apiKey: config.apiKey,
    baseURL: config.baseURL,
    ...(fetch ? { fetch } : {}),
    ...(config.headers !== undefined && typeof config.headers !== "function"
      ? { headers: { ...config.headers } }
      : {}),
  });
}
