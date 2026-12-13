import { defineProvider } from "../provider";
import {
  type CursorUsageFetch,
  DEFAULT_CURSOR_API_ENDPOINT,
} from "./cursor/api-key";
import { readCursorLimits } from "./cursor/limits";
import type { Env } from "./machine";
import { text } from "./payload";

// biome-ignore lint/performance/noBarrelFile: Provider subpath exposes stateless Grok Build / Cursor usage reader and helpers.
export {
  type CursorUsageFetch,
  DEFAULT_CURSOR_API_ENDPOINT,
  type ExchangeCursorApiKeyOptions,
  exchangeCursorApiKey,
  isDefaultCursorApiEndpoint,
  normalizeCursorApiEndpoint,
} from "./cursor/api-key";
export {
  decodeCursorUsageReading,
  type ReadCursorLimitsOptions,
  readCursorLimits,
} from "./cursor/limits";

export interface CursorOptions {
  readonly apiEndpoint?: string;
  readonly apiKey?: string;
  readonly authToken?: string;
  readonly env?: Env;
}

export interface CursorMachine {
  readonly apiEndpoint?: string;
  readonly env?: Env;
  readonly fetch?: CursorUsageFetch;
  readonly timeoutMs?: number;
}

interface CursorCredential {
  readonly allowCustomEndpoint: boolean;
  readonly apiEndpoint?: string;
  readonly apiKey?: string;
  readonly authToken?: string;
}

const DEFAULT_TIMEOUT_MS = 10_000;

export const createCursor = (machine: CursorMachine = {}) => {
  const envOf = (override?: Env): Env => override ?? machine.env ?? process.env;

  return defineProvider({
    credential: (options: CursorOptions): CursorCredential => {
      const env = envOf(options.env);
      const explicitEndpoint =
        text(options.apiEndpoint) ?? text(machine.apiEndpoint);
      const explicitAuthToken = text(options.authToken);
      const explicitApiKey = text(options.apiKey);
      const apiEndpoint = explicitEndpoint ?? text(env.CURSOR_API_ENDPOINT);
      const authToken =
        explicitAuthToken ??
        (explicitApiKey === undefined
          ? text(env.CURSOR_AUTH_TOKEN)
          : undefined);
      const apiKey =
        explicitApiKey ??
        (explicitAuthToken === undefined
          ? (text(env.CURSOR_API_KEY) ?? text(env.GROK_BUILD_API_KEY))
          : undefined);
      return {
        allowCustomEndpoint:
          explicitEndpoint !== undefined && explicitAuthToken !== undefined,
        ...(apiEndpoint === undefined ? {} : { apiEndpoint }),
        ...(apiKey === undefined ? {} : { apiKey }),
        ...(authToken === undefined ? {} : { authToken }),
      };
    },
    detect: async () => {
      const env = envOf();
      return text(env.CURSOR_AUTH_TOKEN) ||
        text(env.CURSOR_API_KEY) ||
        text(env.GROK_BUILD_API_KEY)
        ? {}
        : undefined;
    },
    id: "cursor",
    limits: async (credential, callOptions) => {
      callOptions?.signal?.throwIfAborted();
      return await readCursorLimits({
        allowCustomEndpoint: credential.allowCustomEndpoint,
        ...(credential.apiKey === undefined
          ? {}
          : { apiKey: credential.apiKey }),
        ...(credential.authToken === undefined
          ? {}
          : { authToken: credential.authToken }),
        endpoint: credential.apiEndpoint ?? DEFAULT_CURSOR_API_ENDPOINT,
        ...(machine.fetch === undefined ? {} : { fetch: machine.fetch }),
        ...(callOptions?.signal === undefined
          ? {}
          : { signal: callOptions.signal }),
        timeoutMs: machine.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      });
    },
  });
};

export type CursorProvider = ReturnType<typeof createCursor>;

export const cursor: CursorProvider = createCursor();
