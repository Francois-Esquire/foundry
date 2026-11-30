import {
  ModuleGatewayError,
  type ModulePrincipal,
} from "@foundry/modules/gateway";
import type { WorksExecution } from "~/main/execution/contract";
import { denied } from "~/main/gateway/provider-kit";
import type { Vault } from "~/main/vault/vault";
import { WORKS_TASKS } from "~/shared/execution";
import { findVaultField, type VaultOwnerId } from "~/shared/vault";

export const SECRET_PROXY_METHODS = [
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
] as const;

type SecretProxyMethod = (typeof SECRET_PROXY_METHODS)[number];

export const SECRET_PROXY_LIMITS = Object.freeze({
  maxHosts: 16,
  maxInjections: 4,
  maxRequestBodyBytes: 1_048_576,
  maxResponseBodyBytes: 2 * 1024 * 1024,
  maxSecrets: 16,
});

export interface SecretProxyPolicy {
  readonly hosts: readonly string[];
  readonly methods: readonly SecretProxyMethod[];
  readonly secrets: readonly string[];
}

interface SecretHeaderInjection {
  readonly header: string;
  readonly prefix?: string;
  readonly secret: string;
}

interface SecretFetchInput {
  readonly body?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly inject: readonly SecretHeaderInjection[];
  readonly method?: SecretProxyMethod;
  readonly url: string;
}

interface SecretFetchResult {
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly status: number;
  readonly truncated: boolean;
}

const FORBIDDEN_REQUEST_HEADERS = new Set([
  "connection",
  "content-length",
  "host",
  "keep-alive",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const SCRUBBED_RESPONSE_HEADERS = new Set([
  "authorization",
  "proxy-authenticate",
  "set-cookie",
  "www-authenticate",
]);

const HEADER_NAME = /^[A-Za-z0-9-]+$/;
const IPV4_LITERAL = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

export function isBlockedHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".local") ||
    lower === "::1" ||
    lower === "::" ||
    lower.startsWith("fc") ||
    lower.startsWith("fd") ||
    lower.startsWith("fe80:") ||
    lower.includes(":")
  ) {
    return true;
  }
  const ipv4 = IPV4_LITERAL.exec(lower);
  if (!ipv4) {
    return false;
  }
  const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

export function parseSecretRef(
  ref: string
): { readonly key: string; readonly ownerId: VaultOwnerId } | null {
  const separator = ref.indexOf(":");
  if (separator <= 0 || separator === ref.length - 1) {
    return null;
  }
  const ownerId = ref.slice(0, separator);
  const key = ref.slice(separator + 1);
  const found = findVaultField(ownerId, key);
  if (found?.field.kind !== "secret") {
    return null;
  }
  return { key, ownerId: found.owner.id };
}

function validateTargetUrl(rawUrl: string, policy: SecretProxyPolicy): URL {
  const parsed = URL.parse(rawUrl);
  if (parsed === null) {
    throw new ModuleGatewayError("invalid-input", "url must be a valid URL");
  }
  if (parsed.protocol !== "https:") {
    throw new ModuleGatewayError(
      "invalid-input",
      "works.secrets.fetch requires https:// URLs"
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new ModuleGatewayError(
      "invalid-input",
      "Embedded URL credentials are not allowed"
    );
  }
  const hostname = parsed.hostname.toLowerCase();
  if (isBlockedHostname(hostname)) {
    throw denied(`Host "${hostname}" is blocked by Secret Proxy SSRF policy`);
  }
  if (!policy.hosts.includes(hostname)) {
    throw denied(
      `Host "${hostname}" is not in this Module's approved Secret Proxy host allowlist`
    );
  }
  return parsed;
}

function buildRequestHeaders(
  callerHeaders: Readonly<Record<string, string>> | undefined,
  injections: readonly { readonly header: string; readonly value: string }[]
): Headers {
  const headers = new Headers();
  const injectedNames = new Set(
    injections.map((entry) => entry.header.toLowerCase())
  );
  for (const [name, value] of Object.entries(callerHeaders ?? {})) {
    const lower = name.toLowerCase();
    if (!HEADER_NAME.test(name)) {
      throw new ModuleGatewayError(
        "invalid-input",
        `Invalid HTTP header name "${name}"`
      );
    }
    if (FORBIDDEN_REQUEST_HEADERS.has(lower)) {
      throw new ModuleGatewayError(
        "invalid-input",
        `Header "${name}" cannot be set by a Module`
      );
    }
    if (injectedNames.has(lower)) {
      throw new ModuleGatewayError(
        "invalid-input",
        `Header "${name}" conflicts with a host-injected secret header`
      );
    }
    headers.set(name, value);
  }
  for (const entry of injections) {
    headers.set(entry.header, entry.value);
  }
  return headers;
}

async function readBoundedResponse(
  response: Response,
  secretValues: readonly string[]
): Promise<{ readonly body: string; readonly truncated: boolean }> {
  const raw = await response.arrayBuffer();
  const truncated = raw.byteLength > SECRET_PROXY_LIMITS.maxResponseBodyBytes;
  const slice = truncated
    ? Buffer.from(raw, 0, SECRET_PROXY_LIMITS.maxResponseBodyBytes)
    : Buffer.from(raw);
  let body = slice.toString("utf8");
  for (const secret of secretValues) {
    if (secret.length >= 6 && body.includes(secret)) {
      body = body.replaceAll(secret, "[REDACTED]");
    }
  }
  return { body, truncated };
}

function scrubResponseHeaders(headers: Headers): Record<string, string> {
  const output: Record<string, string> = {};
  headers.forEach((value, key) => {
    if (!SCRUBBED_RESPONSE_HEADERS.has(key.toLowerCase())) {
      output[key] = value;
    }
  });
  return output;
}

export class SecretProxy {
  readonly #execution: Pick<WorksExecution, "dispatch">;
  readonly #fetch: typeof fetch;
  readonly #vault: Pick<Vault, "resolve">;

  constructor(options: {
    readonly execution: Pick<WorksExecution, "dispatch">;
    readonly fetch?: typeof fetch;
    readonly vault: Pick<Vault, "resolve">;
  }) {
    this.#execution = options.execution;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#vault = options.vault;
  }

  async fetch(
    principal: ModulePrincipal,
    input: SecretFetchInput,
    policy: SecretProxyPolicy,
    signal: AbortSignal
  ): Promise<SecretFetchResult> {
    const method = input.method ?? "GET";
    if (!policy.methods.includes(method)) {
      throw denied(
        `HTTP method "${method}" is not allowed by this Module's Secret Proxy grant`
      );
    }
    const targetUrl = validateTargetUrl(input.url, policy);

    if (
      input.body !== undefined &&
      Buffer.byteLength(input.body, "utf8") >
        SECRET_PROXY_LIMITS.maxRequestBodyBytes
    ) {
      throw new ModuleGatewayError(
        "invalid-input",
        `Request body exceeds the ${SECRET_PROXY_LIMITS.maxRequestBodyBytes}-byte limit`
      );
    }

    const resolvedInjections: {
      readonly header: string;
      readonly secretValue: string;
      readonly value: string;
    }[] = [];
    for (const injection of input.inject) {
      if (!HEADER_NAME.test(injection.header)) {
        throw new ModuleGatewayError(
          "invalid-input",
          `Invalid injection header name "${injection.header}"`
        );
      }
      if (!policy.secrets.includes(injection.secret)) {
        throw denied(
          `Vault secret "${injection.secret}" is not in this Module's approved secret allowlist`
        );
      }
      const parsedRef = parseSecretRef(injection.secret);
      if (!parsedRef) {
        throw new ModuleGatewayError(
          "invalid-input",
          `Unknown Vault secret reference "${injection.secret}"`
        );
      }
      const secretValue = this.#vault.resolve(parsedRef.ownerId, parsedRef.key);
      if (secretValue === null || secretValue.length === 0) {
        throw new ModuleGatewayError(
          "provider-failure",
          `Vault secret "${injection.secret}" is not configured in Settings`
        );
      }
      resolvedInjections.push({
        header: injection.header,
        secretValue,
        value: `${injection.prefix ?? ""}${secretValue}`,
      });
    }

    const headers = buildRequestHeaders(input.headers, resolvedInjections);
    const secretValues = resolvedInjections.map((entry) => entry.secretValue);

    return await this.#execution.dispatch(
      WORKS_TASKS.secretFetch,
      {
        correlation: {
          host: targetUrl.hostname.toLowerCase(),
          installationId: principal.installationId,
          method,
          moduleId: principal.moduleId,
          runtimeInstanceId: principal.runtimeInstanceId,
          secrets: input.inject.map((entry) => entry.secret).join(","),
        },
        queue: { kind: "workflows", moduleId: principal.moduleId },
        signal,
      },
      async (context) => {
        const response = await this.#fetch(targetUrl.toString(), {
          ...(input.body === undefined ? {} : { body: input.body }),
          headers,
          method,
          redirect: "manual",
          signal: context.signal,
        });
        const { body, truncated } = await readBoundedResponse(
          response,
          secretValues
        );
        return {
          body,
          headers: scrubResponseHeaders(response.headers),
          status: response.status,
          truncated,
        };
      }
    );
  }
}
