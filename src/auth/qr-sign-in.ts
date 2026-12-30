import { type TokenSet, isTokenSet } from "../core/_internal/tokens";
import { UnifiedError } from "../core/errors";
import type { AccessScope } from "../resources/declare";

export interface QrPrompt {
  /**
   * Draw `url` as a QR code, with any QR library. Called again with a new one
   * whenever the last ran out unscanned (every 2 minutes), so replace it.
   */
  readonly onCode: (url: string) => void;
  /** The phone has the code and is asking its owner. `initials` are theirs. */
  readonly onScanned?: (initials: string) => void;
  /** Shown on the phone beside the app's name, e.g. "Studio Mac". */
  readonly deviceName?: string;
}

export interface QrSignInArgs extends QrPrompt {
  readonly clientId: string;
  /** The same two addresses as `signInWithBrowser`. */
  readonly authorizeUrl: string;
  readonly tokenUrl: string;
  readonly fetch?: typeof globalThis.fetch;
  /** As for `signInWithBrowser`: the scopes of a first-use request. */
  readonly scope?: readonly AccessScope[];
  /** Stops waiting and drops the code; rejects with `aborted`. */
  readonly signal?: AbortSignal;
  /** Time between checks. Default 2000. */
  readonly pollMs?: number;
}

// Codes shown before giving up: about 12 minutes of nobody scanning.
const MAX_CODES = 6;
// A request that never answers must not stop the checks for good.
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * Sign in by scanning a QR code with a phone that is signed in to Wolu. For
 * screens without a browser or a keyboard at hand: a CLI over SSH, a TV, a
 * desktop app. The phone shows the app's registered name and asks; the answer is
 * a token set for `clientId`, the same as `signInWithBrowser` returns.
 *
 * Rejects with `auth_user_cancelled` (declined on the phone), `auth_timeout`
 * (nobody scanned) or `aborted`.
 */
export async function signInWithQr(args: QrSignInArgs): Promise<TokenSet> {
  const { clientId, signal, pollMs = 2000 } = args;
  const fetchImpl = args.fetch ?? globalThis.fetch;
  const requests = args.tokenUrl.replace(/\/oauth\/token\/?$/, "/auth/qr");

  /** The answer, or its status when there is none to read. 0: not reached. */
  const post = async (path: string, body: object): Promise<{ status: number; data?: unknown }> => {
    try {
      const res = await fetchImpl(requests + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      return { status: res.status, data: await res.json() };
    } catch {
      return { status: 0 };
    }
  };

  for (let shown = 0; shown < MAX_CODES; shown++) {
    if (signal?.aborted) throw aborted();
    const made = await post("", {
      client: "app",
      client_id: clientId,
      ...(args.deviceName && { device_name: args.deviceName.slice(0, 128) }),
      ...(args.scope?.length && { scope: args.scope.join(" ") }),
    });
    const { id, secret } = (made.data ?? {}) as { id?: unknown; secret?: unknown };
    if (made.status !== 200 || typeof id !== "string" || typeof secret !== "string") {
      throw failed("could not get a sign-in code", made.status);
    }

    let done = false;
    let scanned = false;
    try {
      if (signal?.aborted) throw aborted();
      args.onCode(new URL(`/qr/${id}`, args.authorizeUrl).toString());
      waiting: for (;;) {
        await sleep(pollMs, signal);
        const { status, data } = await post(`/${id}/status`, { secret });
        // Offline, busy or restarting: the code still stands, so ask again.
        if (status === 0 || status === 429 || status >= 500) continue;
        const seen = (status === 200 ? data : {}) as {
          status?: string;
          approver_initials?: string;
        };
        switch (seen.status) {
          case "pending":
            break;
          case "scanned":
            if (!scanned) args.onScanned?.(seen.approver_initials ?? "");
            scanned = true;
            break;
          case "approved": {
            if (signal?.aborted) throw aborted();
            const claim = await post(`/${id}/claim`, { secret });
            done = true; // spent, whatever came back
            if (claim.status !== 200 || !isTokenSet(claim.data)) {
              throw failed("could not finish the sign-in", claim.status);
            }
            return claim.data;
          }
          case "denied":
            done = true;
            throw new UnifiedError("auth_user_cancelled", "sign-in declined on the phone");
          default: // expired, or gone
            done = true;
            break waiting;
        }
      }
    } finally {
      // So that a code nobody waits for can't be approved.
      if (!done) void post(`/${id}/cancel`, { secret });
    }
  }
  throw new UnifiedError("auth_timeout", "nobody scanned the sign-in code");
}

const aborted = () => new UnifiedError("aborted", "sign-in aborted");
const failed = (what: string, status: number) =>
  new UnifiedError(
    "auth_token_exchange_failed",
    status ? `${what}: the server answered ${status}` : `${what}: the server is unreachable`,
    status || undefined,
  );

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(aborted());
    const stop = () => {
      clearTimeout(timer);
      reject(aborted());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve();
    }, ms);
    signal?.addEventListener("abort", stop, { once: true });
  });
}
