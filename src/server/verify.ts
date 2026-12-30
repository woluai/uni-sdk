// Proof that a request is Wolu's: the `Wolu-Signature` header is an ES256 JWT over
// the hash of the exact body, signed with a key from Wolu's JWKS. Web Crypto and
// fetch only.
import { base64ToBytes } from "../core/_internal/base64";

/** Clock difference allowed between Wolu and this server. */
const SKEW_S = 30;
/** A signature is good for this long; one that claims more is refused. */
const LIFETIME_S = 60;
/** How long fetched keys are used before asking again (Wolu's own max-age). */
const KEYS_TTL_MS = 5 * 60_000;
/** An unknown key id asks again at most this often, so forged ids can't flood Wolu. */
const REFETCH_GAP_MS = 30_000;
/** Cached keys are still used this long while Wolu can't be reached. */
const KEYS_STALE_MS = 60 * 60_000;
const FETCH_TIMEOUT_MS = 5000;

export interface Claims {
  jti: string;
  exp: number;
  sha256: string;
}

export class KeysUnavailableError extends Error {}

const ES256 = { name: "ECDSA", namedCurve: "P-256" } as const;

/** The public keys at `url` by key id, cached. Null for a key Wolu doesn't publish. */
export function keySet(url: string): (kid: string) => Promise<CryptoKey | null> {
  let keys = new Map<string, CryptoKey>();
  let fetchedAt = Number.NEGATIVE_INFINITY;
  let triedAt = Number.NEGATIVE_INFINITY;

  async function load(): Promise<void> {
    const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) throw new KeysUnavailableError(`${url} answered ${res.status}`);
    const jwks = (await res.json()) as { keys: (JsonWebKey & { kid?: string })[] };
    const next = new Map<string, CryptoKey>();
    for (const { kid, kty, crv, x, y } of jwks.keys) {
      if (!kid || kty !== "EC" || crv !== "P-256" || !x || !y) continue;
      const jwk = { kty, crv, x, y };
      next.set(kid, await crypto.subtle.importKey("jwk", jwk, ES256, false, ["verify"]));
    }
    keys = next;
    fetchedAt = Date.now();
  }

  // No promise is shared between requests: a Cloudflare Worker can't await one
  // that another request's I/O will settle.
  return async (kid) => {
    const now = Date.now();
    const loaded = fetchedAt > Number.NEGATIVE_INFINITY;
    const wanted = !loaded || now - fetchedAt > KEYS_TTL_MS || !keys.has(kid);
    if (wanted && (!loaded || now - triedAt >= REFETCH_GAP_MS)) {
      triedAt = now;
      await load().catch((err) => console.error("wolu keys:", err));
    }
    if (Date.now() - fetchedAt > KEYS_STALE_MS) {
      throw new KeysUnavailableError("Wolu's keys can't be fetched");
    }
    return keys.get(kid) ?? null;
  };
}

const bytes = (b64url: string) => base64ToBytes(b64url.replace(/-/g, "+").replace(/_/g, "/"));
const json = (part: string) =>
  JSON.parse(new TextDecoder().decode(bytes(part))) as Record<string, unknown>;

/** The claims of a signature that is Wolu's, for `app`, and still good; else null. */
export async function verifySignature(
  token: string,
  app: string,
  key: (kid: string) => Promise<CryptoKey | null>,
): Promise<Claims | null> {
  const [head, body, signature, extra] = token.split(".");
  if (!head || !body || !signature || extra !== undefined) return null;
  try {
    const header = json(head);
    if (header.alg !== "ES256" || header.typ !== "wolu-action+jwt") return null;
    if (typeof header.kid !== "string") return null;
    const publicKey = await key(header.kid);
    if (!publicKey) return null;
    const signed = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      publicKey,
      bytes(signature) as BufferSource,
      new TextEncoder().encode(`${head}.${body}`),
    );
    if (!signed) return null;
    const { iss, aud, exp, jti, sha256 } = json(body);
    const now = Date.now() / 1000;
    if (iss !== "wolu" || aud !== `app:${app}`) return null;
    if (typeof exp !== "number" || exp + SKEW_S <= now || exp > now + LIFETIME_S + SKEW_S) {
      return null;
    }
    if (typeof jti !== "string" || !jti || typeof sha256 !== "string") return null;
    return { jti, exp: exp + SKEW_S, sha256 };
  } catch (err) {
    if (err instanceof KeysUnavailableError) throw err;
    return null; // not base64, not JSON, or not a signature
  }
}
