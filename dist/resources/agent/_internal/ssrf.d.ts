/**
 * True when `host` is loopback, RFC1918, link-local, or cloud metadata, in any
 * spelling: a trailing dot, or an IPv6 address that carries a private IPv4 one.
 * Also rejects `localhost` and IPv6 loopback/ULA/link-local.
 *
 * Checks the name only: a public hostname whose DNS record points at a private
 * address is not detected here.
 */
export declare function isPrivateOrMetadataHost(host: string): boolean;
/**
 * Validate a URL string for `web_fetch`. Returns the parsed URL on success, or
 * an error message suitable for the tool result.
 */
export declare function assertSafeFetchUrl(raw: string): {
    ok: true;
    url: URL;
} | {
    ok: false;
    error: string;
};
//# sourceMappingURL=ssrf.d.ts.map