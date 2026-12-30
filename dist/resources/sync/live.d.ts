import type { Core } from "../../core/core.js";
export declare const HIDDEN_CLOSE_MS = 60000;
export type LiveFrame = {
    type: string;
    [k: string]: unknown;
};
export interface LiveSocketOptions {
    wsBaseUrl?: string;
    /** Injected for tests / node; defaults to `globalThis.WebSocket`. */
    webSocket?: typeof WebSocket;
    /**
     * A socket for one shared item (`<app>/<type>/<id>`, each part encoded), as a
     * guest opens it. When the server closes it with 4403 it stays closed.
     */
    item?: string;
    onAccessEnded?: () => void;
}
export type Listener = (frame: LiveFrame) => void;
export declare function liveSocketUrl(client: Core, workspaceId: string, explicit?: string, item?: string): string;
export declare class LiveSocket {
    private readonly client;
    private readonly workspaceId;
    private readonly opts;
    /** Server-assigned id for this connection (from `hello`); null while closed. */
    clientId: string | null;
    private ws;
    private refused;
    private holders;
    private readonly listeners;
    private readonly connectListeners;
    private backoff;
    private retryTimer;
    private hiddenTimer;
    private readonly WS;
    private readonly onVisibility;
    /** Joined doc rooms with how many local handles hold each (one server join per room). */
    private readonly joins;
    constructor(client: Core, workspaceId: string, opts?: LiveSocketOptions);
    /** True once the server said `hello` on the current connection. */
    get connected(): boolean;
    /** Keep the socket open. Returns the release function. */
    retain(): () => void;
    onFrame(listener: Listener): () => void;
    /** Fires `true` after each `hello` (so holders re-join and resend) and `false` on each drop. */
    onConnection(listener: (connected: boolean) => void): () => void;
    /** Join a doc room (refcounted across local handles; re-joined after each reconnect). */
    join(key: string, doc: unknown): void;
    leave(key: string): void;
    /**
     * Hand a frame to every local listener except `from` — so another handle on
     * the same document (the server skips this whole socket) still sees an
     * update this one stored.
     */
    echo(frame: LiveFrame, from: Listener): void;
    /** Send when connected; false means the caller should use HTTP instead. */
    send(frame: LiveFrame): boolean;
    /** The server can be reached again: don't sit out the rest of a long wait. */
    wake(): void;
    private hidden;
    private visibilityChanged;
    private connect;
    private scheduleRetry;
    private disconnect;
}
//# sourceMappingURL=live.d.ts.map