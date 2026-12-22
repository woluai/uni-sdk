// SSRF guards for host-side `web_fetch`. Marketplace agents must not probe
// loopback, private networks, or cloud metadata endpoints.

/** True when the hostname is a bare IPv4 literal. */
function isIpv4Literal(host: string): boolean {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);
}

/** Parse a dotted IPv4 string into four octets, or null if invalid. */
function parseIpv4(host: string): [number, number, number, number] | null {
  if (!isIpv4Literal(host)) return null;
  const parts = host.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return parts as [number, number, number, number];
}

/** The eight 16-bit groups of an IPv6 literal (no brackets), or null if invalid. */
function parseIpv6(host: string): number[] | null {
  let canonical: string;
  try {
    // The URL parser validates, compresses, and turns a dotted IPv4 tail into hex groups.
    canonical = new URL(`http://[${host}]/`).hostname.slice(1, -1);
  } catch {
    return null;
  }
  const [head = [], tail = []] = canonical.split("::").map((s) => (s ? s.split(":") : []));
  const zeros = Array<string>(8 - head.length - tail.length).fill("0");
  return [...head, ...zeros, ...tail].map((g) => Number.parseInt(g, 16));
}

/** The IPv4 address an IPv6 address stands for, or null when it carries none. */
function embeddedIpv4(g: number[]): [number, number, number, number] | null {
  const prefix = g
    .slice(0, 6)
    .map((n) => n.toString(16))
    .join(":");
  let at: number;
  if (
    prefix === "0:0:0:0:0:ffff" || // ::ffff:a.b.c.d (IPv4-mapped)
    prefix === "0:0:0:0:ffff:0" || // ::ffff:0:a.b.c.d (IPv4-translated)
    prefix === "0:0:0:0:0:0" || // ::a.b.c.d (IPv4-compatible); also :: and ::1, as 0.0.0.x
    prefix === "64:ff9b:0:0:0:0" // 64:ff9b::a.b.c.d (NAT64)
  ) {
    at = 6;
  } else if (g[0] === 0x2002) {
    at = 1; // 2002:aabb:ccdd:: (6to4)
  } else {
    return null;
  }
  const [hi = 0, lo = 0] = g.slice(at, at + 2);
  return [hi >> 8, hi & 255, lo >> 8, lo & 255];
}

/**
 * True when `host` is loopback, RFC1918, link-local, or cloud metadata, in any
 * spelling: a trailing dot, or an IPv6 address that carries a private IPv4 one.
 * Also rejects `localhost` and IPv6 loopback/ULA/link-local.
 *
 * Checks the name only: a public hostname whose DNS record points at a private
 * address is not detected here.
 */
export function isPrivateOrMetadataHost(host: string): boolean {
  const h = host
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");

  if (h === "localhost" || h.endsWith(".localhost")) return true;

  let ip: [number, number, number, number] | null;
  if (h.includes(":")) {
    const groups = parseIpv6(h);
    if (!groups) return true; // not an address we can vouch for
    const [first = 0] = groups;
    if ((first & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
    if ((first & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
    ip = embeddedIpv4(groups);
  } else {
    ip = parseIpv4(h);
  }
  if (!ip) return false;
  const [a, b] = ip;

  // Loopback 127.0.0.0/8
  if (a === 127) return true;
  // RFC1918
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  // Link-local 169.254.0.0/16 (includes AWS/GCP/Azure metadata 169.254.169.254)
  if (a === 169 && b === 254) return true;
  // CGNAT 100.64.0.0/10
  if (a === 100 && b >= 64 && b <= 127) return true;
  // "This" network / broadcast
  if (a === 0) return true;
  if (a === 255 && b === 255 && ip[2] === 255 && ip[3] === 255) return true;

  return false;
}

/**
 * Validate a URL string for `web_fetch`. Returns the parsed URL on success, or
 * an error message suitable for the tool result.
 */
export function assertSafeFetchUrl(
  raw: string,
): { ok: true; url: URL } | { ok: false; error: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, error: `Invalid URL: ${raw}` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, error: `Blocked scheme: ${url.protocol} (only http/https allowed)` };
  }
  if (isPrivateOrMetadataHost(url.hostname)) {
    return {
      ok: false,
      error: `Blocked host: ${url.hostname} (private / metadata addresses are not allowed)`,
    };
  }
  return { ok: true, url };
}
