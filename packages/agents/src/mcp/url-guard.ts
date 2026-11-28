const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
]);

const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal"];
const IPV4_OCTET = /^\d{1,3}$/;

export function validateRemoteMcpUrl(
  rawUrl: string,
  options: { readonly allowPrivateHosts?: boolean } = {}
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (cause) {
    throw new Error(`Invalid MCP URL: ${rawUrl}`, { cause });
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
  return a >= 224;
}

function isBlockedMappedIpv4(mapped: string): boolean | undefined {
  const ipv4 = parseIpv4(mapped);
  if (ipv4 !== undefined) {
    return isBlockedIpv4(ipv4);
  }
  const hexParts = mapped.split(":");
  if (hexParts.length !== 2) {
    return undefined;
  }
  const hi = Number.parseInt(hexParts[0] ?? "", 16);
  const lo = Number.parseInt(hexParts[1] ?? "", 16);
  if (!(Number.isFinite(hi) && Number.isFinite(lo))) {
    return undefined;
  }
  return isBlockedIpv4([
    Math.floor(hi / 256) % 256,
    hi % 256,
    Math.floor(lo / 256) % 256,
    lo % 256,
  ]);
}

function isBlockedIpv6(host: string): boolean {
  const zoneStripped = host.split("%")[0] ?? host;
  if (zoneStripped === "::" || zoneStripped === "::1") {
    return true;
  }
  if (zoneStripped.startsWith("::ffff:")) {
    const mapped = isBlockedMappedIpv4(zoneStripped.slice("::ffff:".length));
    if (mapped !== undefined) {
      return mapped;
    }
  }
  const firstSegment = zoneStripped.split(":")[0] ?? "";
  if (firstSegment.length === 0) {
    return zoneStripped === "::" || zoneStripped === "::1";
  }
  const first = Number.parseInt(firstSegment, 16);
  if (!Number.isFinite(first)) {
    return true;
  }
  // fc00::/7 (unique local), fe80::/10 (link-local), ff00::/8 (multicast)
  return (
    (first >= 0xfc_00 && first <= 0xfd_ff) ||
    (first >= 0xfe_80 && first <= 0xfe_bf) ||
    (first >= 0xff_00 && first <= 0xff_ff)
  );
}
