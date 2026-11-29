const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
]);

const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal"];
const IPV4_OCTET = /^\d{1,3}$/;
const IPV6_GROUP = /^[0-9a-f]{1,4}$/;

/**
 * Lexical pre-flight guard for remote MCP URLs (scheme, credentials, and
 * literal/hostname private-host checks). Because this module is Web-standard
 * portable, DNS-resolved IP / rebinding enforcement belongs at the host
 * `fetch` or egress layer.
 */
export function validateRemoteMcpUrl(
  rawUrl: string,
  options: { readonly allowPrivateHosts?: boolean } = {}
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    // biome-ignore lint/style/useErrorCause: Original URL parse error may include credentials from rawUrl.
    throw new Error("Invalid MCP URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Unsupported MCP URL scheme "${parsed.protocol}"; only http: and https: are allowed.`
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("MCP URL must not embed credentials.");
  }
  if (options.allowPrivateHosts === true) {
    return parsed;
  }
  const hostname = normalizeHostname(parsed.hostname);
  if (isBlockedHost(hostname)) {
    throw new Error(
      `Blocked private or metadata MCP host "${parsed.hostname}"; pass allowPrivateHosts: true to permit it explicitly.`
    );
  }
  return parsed;
}

function normalizeHostname(hostname: string): string {
  const lower = hostname.toLowerCase();
  const unbracketed =
    lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower;
  return unbracketed.endsWith(".") ? unbracketed.slice(0, -1) : unbracketed;
}

function isBlockedHost(hostname: string): boolean {
  if (
    hostname.length === 0 ||
    BLOCKED_HOSTNAMES.has(hostname) ||
    BLOCKED_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
  ) {
    return true;
  }
  const ipv4 = parseIpv4(hostname);
  if (ipv4 !== undefined) {
    return isBlockedIpv4(ipv4);
  }
  if (hostname.includes(":")) {
    return isBlockedIpv6(hostname);
  }
  return false;
}

function parseIpv4(
  host: string
): readonly [number, number, number, number] | undefined {
  const parts = host.split(".");
  if (parts.length !== 4) {
    return undefined;
  }
  const octets: number[] = [];
  for (const part of parts) {
    if (!IPV4_OCTET.test(part)) {
      return undefined;
    }
    const n = Number(part);
    if (n < 0 || n > 255) {
      return undefined;
    }
    octets.push(n);
  }
  return [
    octets[0] as number,
    octets[1] as number,
    octets[2] as number,
    octets[3] as number,
  ];
}

function isBlockedIpv4(
  octets: readonly [number, number, number, number]
): boolean {
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) {
    return true;
  }
  if (a === 169 && b === 254) {
    return true;
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return true;
  }
  if (a === 192 && b === 168) {
    return true;
  }
  if (a === 100 && b >= 64 && b <= 127) {
    return true;
  }
  if (a === 198 && b >= 18 && b <= 19) {
    return true;
  }
  return a >= 224;
}

function embeddedIpv4(
  hi: number,
  lo: number
): readonly [number, number, number, number] {
  return [
    Math.floor(hi / 256) % 256,
    hi % 256,
    Math.floor(lo / 256) % 256,
    lo % 256,
  ];
}

function parseIpv6Half(side: string): number[] | undefined {
  if (side.length === 0) {
    return [];
  }
  const tokens = side.split(":");
  const groups: number[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? "";
    if (token.includes(".")) {
      if (index !== tokens.length - 1) {
        return undefined;
      }
      const ipv4 = parseIpv4(token);
      if (ipv4 === undefined) {
        return undefined;
      }
      groups.push(ipv4[0] * 256 + ipv4[1], ipv4[2] * 256 + ipv4[3]);
      continue;
    }
    if (!IPV6_GROUP.test(token)) {
      return undefined;
    }
    groups.push(Number.parseInt(token, 16));
  }
  return groups;
}

function parseIpv6(
  host: string
):
  | readonly [number, number, number, number, number, number, number, number]
  | undefined {
  const zoneStripped = host.split("%")[0] ?? host;
  const halves = zoneStripped.split("::");
  if (halves.length > 2) {
    return undefined;
  }
  if (halves.length === 1) {
    const full = parseIpv6Half(halves[0] ?? "");
    if (full?.length !== 8) {
      return undefined;
    }
    return full as unknown as readonly [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
  }
  const left = parseIpv6Half(halves[0] ?? "");
  const right = parseIpv6Half(halves[1] ?? "");
  if (left === undefined || right === undefined) {
    return undefined;
  }
  const missing = 8 - left.length - right.length;
  if (missing < 1) {
    return undefined;
  }
  const expanded = [...left, ...new Array<number>(missing).fill(0), ...right];
  return expanded as unknown as readonly [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
}

type Ipv6Groups = readonly [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];

function extractEmbeddedIpv4(
  groups: Ipv6Groups
): readonly [number, number, number, number] | undefined {
  const [h0, h1, h2, h3, h4, h5, h6, h7] = groups;
  const zeroHigh4 = h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0;
  if (
    zeroHigh4 &&
    ((h4 === 0 && (h5 === 0 || h5 === 0xff_ff)) || (h4 === 0xff_ff && h5 === 0))
  ) {
    return embeddedIpv4(h6, h7);
  }
  if (
    h0 === 0x00_64 &&
    h1 === 0xff_9b &&
    h2 === 0 &&
    h3 === 0 &&
    h4 === 0 &&
    h5 === 0
  ) {
    return embeddedIpv4(h6, h7);
  }
  if (h0 === 0x20_02) {
    return embeddedIpv4(h1, h2);
  }
  return undefined;
}

function isBlockedIpv6(host: string): boolean {
  const groups = parseIpv6(host);
  if (groups === undefined) {
    return true;
  }
  const [h0, h1, h2, h3, h4, h5, h6, h7] = groups;
  if (
    h0 === 0 &&
    h1 === 0 &&
    h2 === 0 &&
    h3 === 0 &&
    h4 === 0 &&
    h5 === 0 &&
    h6 === 0 &&
    (h7 === 0 || h7 === 1)
  ) {
    return true;
  }
  const embedded = extractEmbeddedIpv4(groups);
  if (embedded !== undefined) {
    return isBlockedIpv4(embedded);
  }
  if (h0 === 0x00_64 && h1 === 0xff_9b && h2 === 0x00_01) {
    return true;
  }
  return (
    (h0 >= 0xfc_00 && h0 <= 0xfd_ff) ||
    (h0 >= 0xfe_80 && h0 <= 0xfe_bf) ||
    (h0 >= 0xfe_c0 && h0 <= 0xfe_ff) ||
    (h0 >= 0xff_00 && h0 <= 0xff_ff)
  );
}
