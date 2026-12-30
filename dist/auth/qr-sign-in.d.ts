import { type TokenSet } from "../core/_internal/tokens.js";
import type { AccessScope } from "../resources/declare.js";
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
/**
 * Sign in by scanning a QR code with a phone that is signed in to Wolu. For
 * screens without a browser or a keyboard at hand: a CLI over SSH, a TV, a
 * desktop app. The phone shows the app's registered name and asks; the answer is
 * a token set for `clientId`, the same as `signInWithBrowser` returns.
 *
 * Rejects with `auth_user_cancelled` (declined on the phone), `auth_timeout`
 * (nobody scanned) or `aborted`.
 */
export declare function signInWithQr(args: QrSignInArgs): Promise<TokenSet>;
//# sourceMappingURL=qr-sign-in.d.ts.map