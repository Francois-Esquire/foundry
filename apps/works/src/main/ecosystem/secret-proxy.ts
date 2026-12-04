import type { LookupAddress, LookupOptions } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import https from "node:https";
import { isIP } from "node:net";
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
  maxSecretBytes: 64 * 1024,
  maxSecrets: 16,
});

export interface SecretProxyPolicy {
  readonly hosts: readonly string[];
  readonly methods: readonly SecretProxyMethod[];
  readonly secrets: readonly string[];
}

interface ResolvedHostAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export type HostLookup = (
  hostname: string
) => Promise<readonly ResolvedHostAddress[]>;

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

interface RawBoundedResponse {
  readonly bytes: Buffer;
  readonly headers: Headers;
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
const SURROUNDING_BRACKETS = /^\[|\]$/g;
const TRAILING_DOTS = /\.+$/;
const RFC3986_EXTRA = /[!'()*]/g;
const UPPERCASE_HEX_ESCAPE = /%[0-9A-F]{2}/g;
const REDACTED_MARKER = "[REDACTED]";

function isBlockedIpv4Octets(a: number, b: number, c: number): boolean {
  return (
    a === 0 ||
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) {
    return null;
  }
  const octets = parts.map((part) => Number(part));
  if (
    octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)
  ) {
    return null;
  }
  return [octets[0] ?? 0, octets[1] ?? 0, octets[2] ?? 0, octets[3] ?? 0];
}

function parseIpv6SegmentList(segment: string): number[] | null {
  if (segment === "") {
    return [];
  }
  const tokens = segment.split(":");
  const out: number[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? "";
    if (token.includes(".")) {
      if (index !== tokens.length - 1) {
        return null;
      }
      const octets = parseIpv4Octets(token);
      if (!octets) {
        return null;
      }
      out.push(octets[0] * 256 + octets[1], octets[2] * 256 + octets[3]);
      continue;
    }
    if (token.length === 0 || token.length > 4) {
      return null;
    }
    const parsed = Number.parseInt(token, 16);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 0xff_ff) {
      return null;
    }
    out.push(parsed);
  }
  return out;
}

function expandIpv6(ip: string): number[] | null {
  const halves = ip.split("::");
  if (halves.length > 2) {
    return null;
  }
  const left = parseIpv6SegmentList(halves[0] ?? "");
  if (!left) {
    return null;
  }
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseIpv6SegmentList(halves[1] ?? "");
  if (!right) {
    return null;
  }
  const missing = 8 - (left.length + right.length);
  if (missing < 1) {
    return null;
  }
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isBlockedIpv6(ip: string): boolean {
  const h = expandIpv6(ip);
  if (!h) {
    return true;
  }
  const h0 = h[0] ?? 0;
  const h1 = h[1] ?? 0;
  const h5 = h[5] ?? 0;
  const h6 = h[6] ?? 0;
  const h7 = h[7] ?? 0;
  const prefixZero5 =
    h0 === 0 && h1 === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0;

  if (prefixZero5 && h5 === 0) {
    // Unspecified (::), loopback (::1), and IPv4-compatible (::/96)
    return true;
  }
  if (prefixZero5 && h5 === 0xff_ff) {
    // IPv4-mapped IPv6 (::ffff:0:0/96)
    return isBlockedIpv4Octets(
      Math.floor(h6 / 256),
      h6 % 256,
      Math.floor(h7 / 256)
    );
  }
  if (
    h0 === 0x00_64 &&
    h1 === 0xff_9b &&
    h[2] === 0 &&
    h[3] === 0 &&
    h[4] === 0 &&
    h5 === 0
  ) {
    // NAT64 well-known prefix (64:ff9b::/96)
    return isBlockedIpv4Octets(
      Math.floor(h6 / 256),
      h6 % 256,
      Math.floor(h7 / 256)
    );
  }
  return (
    (h0 >= 0xfc_00 && h0 <= 0xfd_ff) || // ULA fc00::/7
    (h0 >= 0xfe_80 && h0 <= 0xfe_bf) || // Link-local fe80::/10
    (h0 >= 0xfe_c0 && h0 <= 0xfe_ff) || // Deprecated site-local fec0::/10
    h0 >= 0xff_00 || // Multicast ff00::/8
    (h0 === 0x20_01 && h1 === 0x0d_b8) // Documentation 2001:db8::/32
  );
}

function isBlockedIp(ip: string): boolean {
  const normalized = ip.toLowerCase().replace(SURROUNDING_BRACKETS, "");
  if (normalized.length === 0 || normalized.includes("%")) {
    return true;
  }
  const family = isIP(normalized);
  if (family === 4) {
    const octets = parseIpv4Octets(normalized);
    return octets === null
      ? true
      : isBlockedIpv4Octets(octets[0], octets[1], octets[2]);
  }
  if (family === 6) {
    return isBlockedIpv6(normalized);
  }
  return true;
}

export function isBlockedHostname(hostname: string): boolean {
  const normalized = hostname
    .toLowerCase()
    .replace(SURROUNDING_BRACKETS, "")
    .replace(TRAILING_DOTS, "");
  if (
    normalized.length === 0 ||
    normalized.includes("%") ||
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized.endsWith(".local") ||
    normalized.endsWith(".internal")
  ) {
    return true;
  }
  if (isIP(normalized) !== 0) {
    return isBlockedIp(normalized);
  }
  return normalized.includes(":");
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

async function defaultHostLookup(
  hostname: string
): Promise<readonly ResolvedHostAddress[]> {
  const records = await dnsLookup(hostname, { all: true, verbatim: true });
  return records.flatMap((record) =>
    record.family === 4 || record.family === 6
      ? [{ address: record.address, family: record.family }]
      : []
  );
}

async function resolveVerifiedAddress(
  hostname: string,
  lookup: HostLookup
): Promise<ResolvedHostAddress> {
  const stripped = hostname.toLowerCase().replace(SURROUNDING_BRACKETS, "");
  const literalFamily = isIP(stripped);
  if (literalFamily === 4 || literalFamily === 6) {
    if (isBlockedIp(stripped)) {
      throw denied(`Host "${hostname}" is blocked by Secret Proxy SSRF policy`);
    }
    return { address: stripped, family: literalFamily };
  }

  const resolved = await lookup(hostname);
  if (resolved.length === 0) {
    throw new ModuleGatewayError(
      "provider-failure",
      `DNS lookup for "${hostname}" returned no addresses`
    );
  }
  for (const record of resolved) {
    if (isBlockedIp(record.address)) {
      throw denied(
        `Host "${hostname}" resolved to blocked address "${record.address}"`
      );
    }
  }
  return resolved[0] as ResolvedHostAddress;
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

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    RFC3986_EXTRA,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function buildRedactionNeedles(
  secretValues: readonly string[]
): readonly string[] {
  const needles = new Set<string>();
  for (const secret of secretValues) {
    if (secret.length === 0) {
      continue;
    }
    const candidates = [
      secret,
      encodeURIComponent(secret),
      encodeRfc3986(secret),
      new URLSearchParams({ v: secret }).toString().slice(2),
    ];
    for (const candidate of candidates) {
      if (candidate.length === 0) {
        continue;
      }
      needles.add(candidate);
      const lowerHex = candidate.replace(UPPERCASE_HEX_ESCAPE, (hex) =>
        hex.toLowerCase()
      );
      if (lowerHex !== candidate) {
        needles.add(lowerHex);
      }
    }
  }
  return [...needles].sort((a, b) => b.length - a.length);
}

function redactSecrets(text: string, needles: readonly string[]): string {
  let output = text;
  for (const needle of needles) {
    if (output.includes(needle)) {
      output = output.replaceAll(needle, REDACTED_MARKER);
    }
  }
  return output;
}

function secretOverlapBytes(needles: readonly string[]): number {
  let maxBytes = 0;
  for (const needle of needles) {
    const bytes = Buffer.byteLength(needle, "utf8");
    if (bytes > maxBytes) {
      maxBytes = bytes;
    }
  }
  return maxBytes;
}

function utf8BoundaryIndex(encoded: Buffer, maxBytes: number): number {
  if (encoded.byteLength <= maxBytes) {
    return encoded.byteLength;
  }
  // Step back past any incomplete UTF-8 continuation bytes (0x80..0xBF) at the cut boundary.
  let end = maxBytes;
  while (end > 0) {
    const byte = encoded[end] ?? 0;
    if (byte < 0x80 || byte > 0xbf) {
      break;
    }
    end -= 1;
  }
  return end;
}

function truncateUtf8(text: string, maxBytes: number): string {
  const encoded = Buffer.from(text, "utf8");
  const end = utf8BoundaryIndex(encoded, maxBytes);
  return end === encoded.byteLength
    ? text
    : encoded.subarray(0, end).toString("utf8");
}

function collectBoundaryRedactions(
  decoded: string,
  cutIndex: number,
  needles: readonly string[]
): readonly { readonly end: number; readonly start: number }[] {
  const ranges: { readonly end: number; readonly start: number }[] = [];
  for (const needle of needles) {
    let from = 0;
    let found = decoded.indexOf(needle, from);
    while (found !== -1 && found < cutIndex) {
      const end = found + needle.length;
      const overlaps = ranges.some(
        (existing) => found < existing.end && end > existing.start
      );
      if (!overlaps) {
        ranges.push({ end, start: found });
      }
      from = overlaps ? found + 1 : end;
      found = decoded.indexOf(needle, from);
    }
  }
  return ranges.sort((a, b) => a.start - b.start);
}

function redactTruncatedPrefix(
  decoded: string,
  cutIndex: number,
  needles: readonly string[]
): string {
  const ranges = collectBoundaryRedactions(decoded, cutIndex, needles);
  if (ranges.length === 0) {
    return decoded.slice(0, cutIndex);
  }
  const parts: string[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (range.start > cursor) {
      parts.push(decoded.slice(cursor, range.start));
    }
    parts.push(REDACTED_MARKER);
    cursor = range.end;
    if (cursor >= cutIndex) {
      break;
    }
  }
  if (cursor < cutIndex) {
    parts.push(decoded.slice(cursor, cutIndex));
  }
  return parts.join("");
}

function finalizeBoundedResponse(
  raw: RawBoundedResponse,
  needles: readonly string[]
): SecretFetchResult {
  const decoded = raw.bytes.toString("utf8");
  const maxBytes = SECRET_PROXY_LIMITS.maxResponseBodyBytes;
  let body: string;
  if (raw.truncated) {
    const cutBytes = utf8BoundaryIndex(raw.bytes, maxBytes);
    const cutIndex = raw.bytes.subarray(0, cutBytes).toString("utf8").length;
    body = truncateUtf8(
      redactTruncatedPrefix(decoded, cutIndex, needles),
      maxBytes
    );
  } else {
    body = redactSecrets(decoded, needles);
  }
  return {
    body,
    headers: scrubResponseHeaders(raw.headers, needles),
    status: raw.status,
    truncated: raw.truncated,
  };
}

function scrubResponseHeaders(
  headers: Headers,
  needles: readonly string[]
): Record<string, string> {
  const output: Record<string, string> = {};
  headers.forEach((value, key) => {
    if (!SCRUBBED_RESPONSE_HEADERS.has(key.toLowerCase())) {
      output[key] = redactSecrets(value, needles);
    }
  });
  return output;
}

async function readBoundedFetchResponse(
  response: Response,
  overlapBytes: number
): Promise<RawBoundedResponse> {
  const maxBytes = SECRET_PROXY_LIMITS.maxResponseBodyBytes;
  const captureLimit = maxBytes + overlapBytes;
  if (response.body === null) {
    const raw = Buffer.from(await response.arrayBuffer());
    const truncated = raw.byteLength > maxBytes;
    return {
      bytes: truncated ? raw.subarray(0, captureLimit) : raw,
      headers: response.headers,
      status: response.status,
      truncated,
    };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let exceededCapture = false;

  try {
    let chunk = await reader.read();
    while (!chunk.done) {
      const { value } = chunk;
      if (value !== undefined && value.byteLength > 0) {
        const remaining = captureLimit - totalBytes;
        if (value.byteLength > remaining) {
          if (remaining > 0) {
            chunks.push(value.subarray(0, remaining));
            totalBytes += remaining;
          }
          exceededCapture = true;
          await reader.cancel().catch(() => undefined);
          break;
        }
        chunks.push(value);
        totalBytes += value.byteLength;
      }
      chunk = await reader.read();
    }
  } finally {
    reader.releaseLock();
  }

  return {
    bytes: Buffer.concat(chunks),
    headers: response.headers,
    status: response.status,
    truncated: exceededCapture || totalBytes > maxBytes,
  };
}

function createPinnedLookup(resolved: ResolvedHostAddress) {
  return (
    _hostname: string,
    options:
      | LookupOptions
      | ((
          error: NodeJS.ErrnoException | null,
          address: string,
          family: number
        ) => void),
    callback?: (
      error: NodeJS.ErrnoException | null,
      address: string | LookupAddress[],
      family?: number
    ) => void
  ): void => {
    if (typeof options === "function") {
      options(null, resolved.address, resolved.family);
      return;
    }
    if (options.all) {
      callback?.(null, [
        { address: resolved.address, family: resolved.family },
      ]);
      return;
    }
    callback?.(null, resolved.address, resolved.family);
  };
}

function pinnedHttpsRequest(
  targetUrl: URL,
  resolved: ResolvedHostAddress,
  options: {
    readonly body?: string;
    readonly headers: Headers;
    readonly method: SecretProxyMethod;
    readonly overlapBytes: number;
    readonly signal: AbortSignal;
  }
): Promise<RawBoundedResponse> {
  const maxBytes = SECRET_PROXY_LIMITS.maxResponseBodyBytes;
  const captureLimit = maxBytes + options.overlapBytes;
  const outgoingHeaders: Record<string, string> = {};
  options.headers.forEach((value, key) => {
    outgoingHeaders[key] = value;
  });
  if (options.body !== undefined) {
    outgoingHeaders["content-length"] = String(
      Buffer.byteLength(options.body, "utf8")
    );
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (outcome: RawBoundedResponse) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(outcome);
    };
    const fail = (error: unknown) => {
      if (settled) {
        return;
      }
      settled = true;
      reject(error);
    };

    const req = https.request(
      targetUrl,
      {
        headers: outgoingHeaders,
        lookup: createPinnedLookup(
          resolved
        ) as unknown as https.RequestOptions["lookup"],
        method: options.method,
        signal: options.signal,
      },
      (res) => {
        const headers = new Headers();
        for (const [key, rawValue] of Object.entries(res.headers)) {
          if (Array.isArray(rawValue)) {
            for (const entry of rawValue) {
              headers.append(key, entry);
            }
          } else if (rawValue !== undefined) {
            headers.set(key, rawValue);
          }
        }
        const status = res.statusCode ?? 0;
        const chunks: Buffer[] = [];
        let totalBytes = 0;

        res.on("data", (chunk: Buffer | string) => {
          if (settled) {
            return;
          }
          const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
          const remaining = captureLimit - totalBytes;
          if (buf.byteLength > remaining) {
            if (remaining > 0) {
              chunks.push(buf.subarray(0, remaining));
              totalBytes += remaining;
            }
            finish({
              bytes: Buffer.concat(chunks),
              headers,
              status,
              truncated: true,
            });
            res.destroy();
            req.destroy();
            return;
          }
          chunks.push(buf);
          totalBytes += buf.byteLength;
        });

        res.on("end", () => {
          finish({
            bytes: Buffer.concat(chunks),
            headers,
            status,
            truncated: totalBytes > maxBytes,
          });
        });

        res.on("close", () => {
          if (!(settled || res.complete)) {
            fail(new Error("Upstream HTTPS response closed prematurely"));
          }
        });

        res.on("error", fail);
      }
    );

    req.on("error", fail);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

export class SecretProxy {
  readonly #execution: Pick<WorksExecution, "dispatch">;
  readonly #fetch: typeof fetch | undefined;
  readonly #lookup: HostLookup;
  readonly #vault: Pick<Vault, "resolve">;

  constructor(options: {
    readonly execution: Pick<WorksExecution, "dispatch">;
    readonly fetch?: typeof fetch;
    readonly lookup?: HostLookup;
    readonly vault: Pick<Vault, "resolve">;
  }) {
    this.#execution = options.execution;
    this.#fetch = options.fetch;
    this.#lookup = options.lookup ?? defaultHostLookup;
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
      if (
        Buffer.byteLength(secretValue, "utf8") >
        SECRET_PROXY_LIMITS.maxSecretBytes
      ) {
        throw new ModuleGatewayError(
          "invalid-input",
          `Vault secret "${injection.secret}" exceeds the ${SECRET_PROXY_LIMITS.maxSecretBytes}-byte proxy limit`
        );
      }
      resolvedInjections.push({
        header: injection.header,
        secretValue,
        value: `${injection.prefix ?? ""}${secretValue}`,
      });
    }

    const headers = buildRequestHeaders(input.headers, resolvedInjections);
    const needles = buildRedactionNeedles(
      resolvedInjections.map((entry) => entry.secretValue)
    );
    const overlapBytes = secretOverlapBytes(needles);
    const resolvedAddress = await resolveVerifiedAddress(
      targetUrl.hostname,
      this.#lookup
    );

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
        signal,
      },
      async (context) => {
        const raw =
          this.#fetch === undefined
            ? await pinnedHttpsRequest(targetUrl, resolvedAddress, {
                ...(input.body === undefined ? {} : { body: input.body }),
                headers,
                method,
                overlapBytes,
                signal: context.signal,
              })
            : await readBoundedFetchResponse(
                await this.#fetch(targetUrl.toString(), {
                  ...(input.body === undefined ? {} : { body: input.body }),
                  headers,
                  method,
                  redirect: "manual",
                  signal: context.signal,
                }),
                overlapBytes
              );
        return finalizeBoundedResponse(raw, needles);
      }
    );
  }
}
