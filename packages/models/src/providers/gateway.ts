import {
  OpenAICompatibleChatLanguageModel,
  OpenAICompatibleEmbeddingModel,
  OpenAICompatibleImageModel,
} from "@ai-sdk/openai-compatible";
import type { ModelKind, ProviderModelDefinition } from "../model-definition";
import { type Provider, providerTextGenerator } from "../provider";
import {
  composeAbortSignal,
  fetchWithHeaders,
  type HttpDiscoveryOptions,
  type HttpFetch,
  type HttpHeaderSource,
  hasConfiguredHeaders,
  parseOrigin,
  resolveHeaders,
} from "./http";

export type { HttpDiscoveryOptions, HttpFetch, HttpHeaderSource } from "./http";

export interface GatewayProviderConfig {
  apiKey?: string;
  available?: boolean;
  baseURL: string;
  fetch?: HttpFetch;
  headers?: HttpHeaderSource;
  queryParams?: Record<string, string>;
  timeoutMs?: number;
}

export interface GatewayProviderOptions {
  config: GatewayProviderConfig;
  defaults?: Partial<Record<ModelKind, string>>;
  id?: string;
  models: ProviderModelDefinition[];
}

const TRAILING_SLASHES = /\/+$/;

function urlFor(config: GatewayProviderConfig, path: string): string {
  const base = config.baseURL.replace(TRAILING_SLASHES, "");
  const target = new URL(`${base}${path}`);
  for (const [key, value] of Object.entries(config.queryParams ?? {})) {
    target.searchParams.set(key, value);
  }
  return target.toString();
}

export async function gatewayModels(
  config: GatewayProviderConfig,
  options: HttpDiscoveryOptions = {}
): Promise<ProviderModelDefinition[]> {
  const fetchImpl = options.fetch ?? config.fetch ?? globalThis.fetch;
  const signal = composeAbortSignal(
    options.signal,
    options.timeoutMs ?? config.timeoutMs
  );
  const headers = await resolveHeaders(config.apiKey, config.headers, signal);
  signal?.throwIfAborted();
  const response = await fetchImpl(urlFor(config, "/models"), {
    headers,
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) {
    throw new Error(`GET /models answered ${response.status}`);
  }
  const body: unknown = await response.json().catch(() => undefined);
  signal?.throwIfAborted();
  const data = (body as { data?: unknown } | undefined)?.data;
  if (!Array.isArray(data)) {
    throw new Error("GET /models answered without a model list");
  }
  const ids = data.map((model: unknown) => {
    const id = (model as { id?: unknown } | null)?.id;
    if (typeof id !== "string" || id === "") {
      throw new Error("GET /models answered a model without an id");
    }
    return id;
  });
  return [...new Set(ids)].map((id) => ({ id, kind: "text", modelId: id }));
}

export function gatewayProvider(options: GatewayProviderOptions): Provider {
  const id = options.id ?? "gateway";
  const { config } = options;

  const url = ({ path }: { path: string }) => urlFor(config, path);
  const dynamicHeaders =
    typeof config.headers === "function" ? config.headers : undefined;
  const staticHeaders = dynamicHeaders ? undefined : config.headers;
  const headers = () => resolveHeaders(config.apiKey, staticHeaders);
  const fetch =
    dynamicHeaders !== undefined || config.timeoutMs !== undefined
      ? fetchWithHeaders({
          allowedOrigin: parseOrigin(config.baseURL),
          baseFetch: config.fetch,
          headers: dynamicHeaders,
          timeoutMs: config.timeoutMs,
        })
      : (config.fetch as typeof globalThis.fetch | undefined);

  const settings = () => ({
    ...(fetch ? { fetch } : {}),
    headers,
    includeUsage: true,
    provider: id,
    url,
  });

  const languageModel = (modelId: string) =>
    new OpenAICompatibleChatLanguageModel(modelId, settings());

  return {
    get available() {
      if (!config.baseURL.trim()) {
        return false;
      }
      if (config.available !== undefined) {
        return config.available;
      }
      return (
        Boolean(config.apiKey?.trim()) || hasConfiguredHeaders(config.headers)
      );
    },
    ...(options.defaults ? { defaults: options.defaults } : {}),
    embeddingModel: (modelId) =>
      new OpenAICompatibleEmbeddingModel(modelId, settings()),
    id,
    imageModel: (modelId) =>
      new OpenAICompatibleImageModel(modelId, settings()),
    languageModel,
    models: options.models,
    textGenerator: providerTextGenerator(
      { defaults: options.defaults, id, models: options.models },
      languageModel
    ),
  };
}
