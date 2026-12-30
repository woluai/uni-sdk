export interface Claims {
    jti: string;
    exp: number;
    sha256: string;
}
export declare class KeysUnavailableError extends Error {
}
/** The public keys at `url` by key id, cached. Null for a key Wolu doesn't publish. */
export declare function keySet(url: string): (kid: string) => Promise<CryptoKey | null>;
/** The claims of a signature that is Wolu's, for `app`, and still good; else null. */
export declare function verifySignature(token: string, app: string, key: (kid: string) => Promise<CryptoKey | null>): Promise<Claims | null>;
//# sourceMappingURL=verify.d.ts.map