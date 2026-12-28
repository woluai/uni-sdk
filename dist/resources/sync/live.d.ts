import type { Core } from "../../core/core.js";
export type LiveFrame = {
    type: string;
    [k: string]: unknown;
};
export interface LiveSocketOptions {
    wsBaseUrl?: string;
    /** Injected for tests / node; defaults to `globalThis.WebSocket`. */
    webSocket?: typeof WebSocket;
}
/** Wait before try `tries` (from 1): `minMs` up to a doubling cap, spread so clients don't return at once. */
export declare function retryDelay(tries: number, maxMs: number, minMs?: number): number;
export declare function pageHidden(): boolean;
/** `path` is the route below the API prefix, e.g. `/sync/:ws/docs/…/live`. */
export declare function liveSocketUrl(client: Core, path: string, explicit?: string): string;
export declare class LiveSocket {
    private readonly client;
    private readonly path;
    private readonly opts;
    private readonly onFrame;
    /** `true` after each `hello`, `false` on each drop. */
    private readonly onConnection;
    /** Server-assigned id for this connection (from `hello`); null while down. */
    clientId: string | null;
    /** How many frames have come. */
    heard: number;
    private ws;
    private opened;
    /** The server ended our access: stay away until `allow()`. */
    private barred;
    /** Someone looks at the page again, and we were barred: connect as soon as we may. */
    private awaited;
    private tries;
    private retryTimer;
    private readonly WS;
    constructor(client: Core, path: string, opts: LiveSocketOptions, onFrame: (frame: LiveFrame) => void, 
    /** `true` after each `hello`, `false` on each drop. */
    onConnection: (connected: boolean) => void);
    /** True once the server said `hello` on the current connection. */
    get connected(): boolean;
    open(): void;
    close(): void;
    /** Connect now instead of waiting out the backoff (the page is visible again). */
    wake(): void;
    /** A read succeeded, so a socket the server closed for lost access may come back. */
    allow(): void;
    /**
     * The server knows connection `clientId`, so the next drop starts the backoff anew. It said
     * so on the connection too: if that doesn't come soon, the connection is dead. `before`: what
     * `heard` was when the renewal was asked for.
     */
    renewed(clientId: string, before: number): void;
    /** Connection `clientId` is of no use any more: replace it. */
    drop(clientId: string): void;
    /** Send if connected; otherwise the frame is dropped. */
    send(frame: LiveFrame): void;
    private connect;
    private scheduleRetry;
    private disconnect;
}
//# sourceMappingURL=live.d.ts.map