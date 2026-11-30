import dns from "node:dns";
import net from "node:net";

export const DEFAULT_ALLOWED_PROXY_HOSTS: readonly string[] = [
  "generativelanguage.googleapis.com",
  "oauth2.googleapis.com",
  "accounts.google.com",
  "cloudcode-pa.googleapis.com",
  "daily-cloudcode-pa.googleapis.com",
  "www.googleapis.com",
  "cloudaicompanion.googleapis.com",
  "aiplatform.googleapis.com",
  "serviceusage.googleapis.com",
  "cloudresourcemanager.googleapis.com",
  "people.googleapis.com"
];

/** Anthropic hosts Claude Code needs (API, OAuth token exchange, feature flags). */
export const CLAUDE_ALLOWED_PROXY_HOSTS: readonly string[] = [
  "api.anthropic.com",
  "console.anthropic.com",
  "statsig.anthropic.com",
  "claude.ai"
];

/**
 * Egress hosts per agent provider. The proxy allows the union for the providers enabled in
 * PROXY_PROVIDERS (default: agy), so enabling Claude never opens Anthropic for nothing else.
 */
export const PROVIDER_EGRESS_HOSTS: Readonly<Record<string, readonly string[]>> = {
  agy: DEFAULT_ALLOWED_PROXY_HOSTS,
  claude: CLAUDE_ALLOWED_PROXY_HOSTS
};

/** Union of the egress hosts of the given provider ids; unknown ids throw. */
export function resolveProviderEgressHosts(providerIds: readonly string[]): string[] {
  const hosts = new Set<string>();
  for (const rawId of providerIds) {
    const id = rawId.trim().toLowerCase();
    if (!id) {
      continue;
    }
    const providerHosts = PROVIDER_EGRESS_HOSTS[id];
    if (!providerHosts) {
      throw new Error(
        `Unknown provider "${rawId}" in PROXY_PROVIDERS (known: ${Object.keys(PROVIDER_EGRESS_HOSTS).join(", ")})`
      );
    }
    for (const host of providerHosts) {
      hosts.add(host);
    }
  }
  return [...hosts];
}

/**
 * Plan 23: package registries, toolchain downloads and docs that ordinary development needs, for
 * any language. Read-mostly hosts only: no general object stores or paste sites anyone can upload
 * to. `*.domain` matches subdomains (not the domain itself). PROXY_DEVELOPER_HOSTS=off drops it.
 */
export const DEVELOPER_PROXY_HOSTS: readonly string[] = [
  // JavaScript
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "nodejs.org", // node-gyp headers, Node downloads
  // Python
  "pypi.org",
  "files.pythonhosted.org",
  // Go
  "proxy.golang.org",
  "sum.golang.org",
  // Rust
  "crates.io",
  "index.crates.io",
  "static.crates.io",
  "static.rust-lang.org",
  // Ruby
  "rubygems.org",
  "index.rubygems.org",
  // GitHub: clones, release downloads (prebuilt native modules), raw files
  "github.com",
  "api.github.com",
  "codeload.github.com",
  "*.githubusercontent.com",
  // Browsers for Playwright tests
  "cdn.playwright.dev",
  "playwright.download.prss.microsoft.com",
  // Docs
  "docs.python.org",
  "developer.mozilla.org",
  "pkg.go.dev",
  "docs.rs"
];

export const DEFAULT_ALLOWED_PROXY_PORTS: readonly number[] = [80, 443];

export interface ResolvedAddress {
  address: string;
  family: number;
}

export type LookupAll = (hostname: string) => Promise<readonly ResolvedAddress[]>;

export interface ValidateProxyDestinationOptions {
  host: string;
  port: number;
  allowedHosts?: ReadonlySet<string> | readonly string[];
  allowedPorts?: ReadonlySet<number> | readonly number[];
  lookupAll?: LookupAll;
  /** Plan 23 B2: asked about hosts outside the list (the relay may prompt the user). */
  askHost?: (hostname: string) => Promise<boolean>;
}

export interface ValidatedProxyDestination {
  hostname: string;
  ip: string;
  family: 4 | 6;
  port: number;
}

export class ProxyDeniedError extends Error {
  readonly statusCode = 403;

  constructor(message: string) {
    super(message);
    this.name = "ProxyDeniedError";
  }
}

interface CidrRange32 {
  network: number;
  mask: number;
}

function parseIpv4ToUint32(ip: string): number | null {
  if (net.isIPv4(ip) === false) {
    return null;
  }
  const parts = ip.split(".");
  if (parts.length !== 4) {
    return null;
  }
  let value = 0;
  for (const part of parts) {
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) {
      return null;
    }
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

function cidr32(baseIp: string, prefixLength: number): CidrRange32 {
  const network = parseIpv4ToUint32(baseIp);
  if (network === null || prefixLength < 0 || prefixLength > 32) {
    throw new Error(`Invalid IPv4 CIDR: ${baseIp}/${prefixLength}`);
  }
  const mask = prefixLength === 0 ? 0 : (~0 << (32 - prefixLength)) >>> 0;
  return { network: (network & mask) >>> 0, mask };
}

const BLOCKED_IPV4_CIDRS: readonly CidrRange32[] = [
  cidr32("0.0.0.0", 8), // Unspecified / "this" network
  cidr32("10.0.0.0", 8), // RFC1918 private
  cidr32("100.64.0.0", 10), // CGNAT / Tailscale shared address space
  cidr32("127.0.0.0", 8), // Loopback
  cidr32("169.254.0.0", 16), // Link-local / cloud metadata
  cidr32("172.16.0.0", 12), // RFC1918 private
  cidr32("192.0.0.0", 24), // IETF protocol assignments
  cidr32("192.0.2.0", 24), // TEST-NET-1
  cidr32("192.168.0.0", 16), // RFC1918 private
  cidr32("198.18.0.0", 15), // Benchmarking
  cidr32("198.51.100.0", 24), // TEST-NET-2
  cidr32("203.0.113.0", 24), // TEST-NET-3
  cidr32("224.0.0.0", 4), // Multicast
  cidr32("240.0.0.0", 4) // Reserved / broadcast
];

function isBlockedIpv4Uint32(ipInt: number): boolean {
  return BLOCKED_IPV4_CIDRS.some((range) => ((ipInt & range.mask) >>> 0) === range.network);
}

function parseIpv6Side(side: string): number[] | null {
  if (!side) {
    return [];
  }
  const parts = side.split(":");
  const result: number[] = [];

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part === undefined || part === "") {
      return null;
    }
    if (part.includes(".")) {
      if (i !== parts.length - 1) {
        return null;
      }
      const embeddedV4 = parseIpv4ToUint32(part);
      if (embeddedV4 === null) {
        return null;
      }
      result.push((embeddedV4 >>> 16) & 0xffff, embeddedV4 & 0xffff);
    } else {
      const hextet = Number.parseInt(part, 16);
      if (!Number.isInteger(hextet) || hextet < 0 || hextet > 0xffff) {
        return null;
      }
      result.push(hextet);
    }
  }

  return result;
}

function parseIpv6ToHextets(ip: string): number[] | null {
  if (ip.includes("%") || !net.isIPv6(ip)) {
    return null;
  }

  const compressionParts = ip.split("::");
  if (compressionParts.length > 2) {
    return null;
  }

  if (compressionParts.length === 2) {
    const left = parseIpv6Side(compressionParts[0] ?? "");
    const right = parseIpv6Side(compressionParts[1] ?? "");
    if (!left || !right) {
      return null;
    }
    const missingZeros = 8 - (left.length + right.length);
    if (missingZeros < 1) {
      return null;
    }
    return [...left, ...new Array<number>(missingZeros).fill(0), ...right];
  }

  const full = parseIpv6Side(ip);
  return full && full.length === 8 ? full : null;
}

function isBlockedIpv6Hextets(hextets: readonly number[]): boolean {
  const h0 = hextets[0] ?? 0;
  const h1 = hextets[1] ?? 0;
  const h2 = hextets[2] ?? 0;
  const h3 = hextets[3] ?? 0;
  const h4 = hextets[4] ?? 0;
  const h5 = hextets[5] ?? 0;
  const h6 = hextets[6] ?? 0;
  const h7 = hextets[7] ?? 0;

  // ::/96 covers ::/128 (unspecified), ::1/128 (loopback), and deprecated IPv4-compatible IPv6
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    return true;
  }

  // ::ffff:0:0/96 (IPv4-mapped IPv6) unwrapped and evaluated against IPv4 block rules
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
    const unwrappedIpv4 = ((h6 << 16) | h7) >>> 0;
    return isBlockedIpv4Uint32(unwrappedIpv4);
  }

  // 64:ff9b::/96 (well-known NAT64) and 64:ff9b:1::/48 (local-use NAT64)
  if (
    h0 === 0x0064 &&
    h1 === 0xff9b &&
    ((h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) || h2 === 0x0001)
  ) {
    return true;
  }

  // 100::/64 (Discard-Only IPv6, RFC 6666)
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) {
    return true;
  }

  // 2001::/32 (Teredo tunneling) and 2001:db8::/32 (Documentation)
  if (h0 === 0x2001 && (h1 === 0x0000 || h1 === 0x0db8)) {
    return true;
  }

  // 2002::/16 (6to4 tunneling)
  if (h0 === 0x2002) {
    return true;
  }

  // fc00::/7 (unique local IPv6)
  if ((h0 & 0xfe00) === 0xfc00) {
    return true;
  }

  // fe80::/10 (link-local IPv6)
  if ((h0 & 0xffc0) === 0xfe80) {
    return true;
  }

  // ff00::/8 (multicast IPv6)
  if ((h0 & 0xff00) === 0xff00) {
    return true;
  }

  return false;
}

/**
 * Checks whether an IPv4 or IPv6 address belongs to a blocked local, private, CGNAT,
 * link-local, multicast, or reserved range. Fails closed on malformed addresses.
 */
export function isBlockedIpAddress(rawIp: string): boolean {
  const ip = rawIp.trim();
  const ipv4Int = parseIpv4ToUint32(ip);
  if (ipv4Int !== null) {
    return isBlockedIpv4Uint32(ipv4Int);
  }

  const ipv6Hextets = parseIpv6ToHextets(ip);
  if (ipv6Hextets !== null) {
    return isBlockedIpv6Hextets(ipv6Hextets);
  }

  return true;
}

/** `*.example.com` only: one leading label, at least two labels after it. */
function assertValidWildcard(host: string): void {
  if (host.includes("*") && !/^\*\.[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) {
    throw new Error(`Invalid wildcard host "${host}" (use *.example.com)`);
  }
}

/**
 * Whether `host` is allowed: an exact entry, or a `*.domain` entry it is a subdomain of.
 * The comparison is on whole labels, so `evilexample.com` never matches `*.example.com`.
 */
export function isAllowedHost(
  host: string,
  allowedHosts: ReadonlySet<string> | readonly string[]
): boolean {
  const hostname = normalizeHostname(host);
  const set = allowedHosts instanceof Set ? allowedHosts : new Set(allowedHosts);
  if (set.has(hostname)) {
    return true;
  }
  for (let dot = hostname.indexOf("."); dot !== -1; dot = hostname.indexOf(".", dot + 1)) {
    if (set.has(`*${hostname.slice(dot)}`)) {
      return true;
    }
  }
  return false;
}

/** Parses and deduplicates a comma-separated list of proxy hostnames (`*.domain` allowed). */
export function parseAllowedProxyHosts(rawHosts: string): string[] {
  const seen = new Set<string>();
  const hosts: string[] = [];

  for (const part of rawHosts.split(",")) {
    const normalized = normalizeHostname(part);
    if (normalized) {
      assertValidWildcard(normalized);
    }
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      hosts.push(normalized);
    }
  }

  return hosts;
}

function normalizeHostname(rawHost: string): string {
  const trimmed = rawHost.trim().toLowerCase();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function toNormalizedHostSet(allowedHosts?: ReadonlySet<string> | readonly string[]): Set<string> {
  const source = allowedHosts ?? DEFAULT_ALLOWED_PROXY_HOSTS;
  const result = new Set<string>();
  for (const host of source) {
    const normalized = normalizeHostname(host);
    if (normalized) {
      result.add(normalized);
    }
  }
  return result;
}

function toAllowedPortSet(allowedPorts?: ReadonlySet<number> | readonly number[]): Set<number> {
  const source = allowedPorts ?? DEFAULT_ALLOWED_PROXY_PORTS;
  const result = new Set<number>();
  for (const port of source) {
    if (Number.isInteger(port) && port >= 1 && port <= 65535) {
      result.add(port);
    }
  }
  return result;
}

export function defaultLookupAll(hostname: string): Promise<readonly ResolvedAddress[]> {
  return dns.promises.lookup(hostname, { all: true, verbatim: true });
}

/**
 * Validates that a proxy destination matches the exact hostname allowlist, allowed port set,
 * and resolves exclusively to non-blocked public IP addresses, returning all validated
 * destinations sorted with IPv4 addresses preferred first.
 */
export async function validateProxyDestinations(
  options: ValidateProxyDestinationOptions
): Promise<ValidatedProxyDestination[]> {
  const hostname = normalizeHostname(options.host);
  if (!hostname || hostname.includes("%") || net.isIP(hostname) !== 0) {
    throw new ProxyDeniedError(`Target host is invalid or a raw IP literal: "${options.host}"`);
  }

  const allowedHostSet = toNormalizedHostSet(options.allowedHosts);
  const listed = isAllowedHost(hostname, allowedHostSet);
  if (!listed && !options.askHost) {
    throw new ProxyDeniedError(`Target host "${hostname}" is not in the outbound allowlist`);
  }

  const allowedPortSet = toAllowedPortSet(options.allowedPorts);
  if (!Number.isInteger(options.port) || !allowedPortSet.has(options.port)) {
    throw new ProxyDeniedError(`Target port "${options.port}" is not allowed`);
  }

  if (!listed && !(await options.askHost!(hostname).catch(() => false))) {
    throw new ProxyDeniedError(`Target host "${hostname}" was not approved for this session`);
  }

  const lookupAll = options.lookupAll ?? defaultLookupAll;
  const records = await lookupAll(hostname);
  if (records.length === 0) {
    throw new ProxyDeniedError(`DNS lookup returned no addresses for "${hostname}"`);
  }

  const ipv4Targets: ValidatedProxyDestination[] = [];
  const ipv6Targets: ValidatedProxyDestination[] = [];
  const seenIps = new Set<string>();

  for (const record of records) {
    if (isBlockedIpAddress(record.address)) {
      throw new ProxyDeniedError(
        `Target host "${hostname}" resolved to blocked IP address "${record.address}"`
      );
    }
    if (seenIps.has(record.address)) {
      continue;
    }
    seenIps.add(record.address);
    const family: 4 | 6 = net.isIP(record.address) === 6 ? 6 : 4;
    const destination: ValidatedProxyDestination = {
      hostname,
      ip: record.address,
      family,
      port: options.port
    };
    if (family === 4) {
      ipv4Targets.push(destination);
    } else {
      ipv6Targets.push(destination);
    }
  }

  return [...ipv4Targets, ...ipv6Targets];
}

/**
 * Validates that a proxy destination matches the exact hostname allowlist, allowed port set,
 * and resolves exclusively to non-blocked public IP addresses, returning the preferred pinned IP.
 */
export async function validateProxyDestination(
  options: ValidateProxyDestinationOptions
): Promise<ValidatedProxyDestination> {
  const destinations = await validateProxyDestinations(options);
  const preferred = destinations[0];
  if (!preferred) {
    throw new ProxyDeniedError(`DNS lookup returned no addresses for "${options.host}"`);
  }
  return preferred;
}
