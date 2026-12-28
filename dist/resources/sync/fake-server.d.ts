import { MemoryGrantStore } from "../_kv/sharing.js";
/** One live socket, on one document (`room` names it). */
interface FakePeer {
    sock: FakeSocketLike;
    clientId: string;
    room: string;
    presence: unknown;
}
interface FakeSocketLike {
    deliver(frame: unknown): void;
    drop(code: number): void;
}
export interface FakeSyncServerOptions {
    /** Workspace ids that reject blob ops with 400 `blobs_not_supported_in_shared_workspaces`. */
    sharedWorkspaces?: string[];
    /** Base url the SDK is pointed at (cosmetic; routing is by path). */
    baseUrl?: string;
    /**
     * Caller's `plans.id`. `PLAN_FREE_ID` (0) makes bootstrap/delta/apply
     * return 403 `plan_required`. Omit (default) to leave the caller entitled
     * — existing tests keep working. Local UnifiedApp sets this from the
     * desktop session; it does not call production billing.
     */
    cloudPlanId?: number;
    /**
     * Share this grant table with `MemoryBackend` / `UnifiedAI({ grantStore })`
     * in the same local host process. Omit to create a private table.
     */
    grants?: MemoryGrantStore;
}
/** An in-memory `/api/v1/sync/*` server exposed as a `fetch` implementation. */
export declare class FakeSyncServer {
    readonly baseUrl: string;
    /** Inspectable grant table (same contract as MemoryBackend.grants). */
    readonly grants: MemoryGrantStore;
    private readonly shared;
    private readonly workspaces;
    private readonly meta;
    private failApply;
    private offline;
    private cloudPlanId;
    /** Number of requests served — for asserting no redundant round-trips. */
    requestCount: number;
    private readonly peers;
    private peerCounter;
    private socketsRefused;
    private loseAnswer;
    private loseBroadcast;
    private stallAppend;
    /** Frames the fake socket received, for assertions. */
    readonly socketLog: Array<{
        clientId: string;
        frame: Record<string, unknown>;
    }>;
    /**
     * A WebSocket class bound to this server, for
     * `sdk.sync.workspace(id, { webSocket: server.WebSocket })`. Speaks the same
     * frames as the live hub, asynchronously (one macrotask per hop).
     */
    readonly WebSocket: typeof WebSocket;
    constructor(opts?: FakeSyncServerOptions);
    /**
     * Close every open fake socket, by default as a deploy or network drop would.
     * Code 4403 is how the hub ends access.
     */
    dropSockets(code?: number): void;
    /** While on, new fake sockets fail (with `dropSockets()`: the live layer is down). */
    refuseSockets(on: boolean): void;
    /** From now on nothing arrives on the sockets there are, and none closes: their network went without a word. */
    silenceSockets(): void;
    /** Store the next append, then fail its request instead of answering. */
    loseNextAnswer(): void;
    /** Store the next append without telling any socket. */
    loseNextBroadcast(): void;
    /** Never answer the next append, and don't store it; only an abort ends the request. */
    stallNextAppend(): void;
    /** Number of open fake sockets. */
    get socketCount(): number;
    /** A document log's raw state, for assertions. */
    docLog(workspaceId: string, ns: string, collection: string, id: string): {
        seq: number;
        snapshotSeq: number;
        updates: number;
    } | null;
    /** @internal — the fake socket's server half. */
    _socketOpen(url: string, sock: FakeSocketLike): FakePeer | null;
    /** @internal */
    _socketClose(peer: FakePeer): void;
    /** @internal */
    _socketMessage(peer: FakePeer, text: string): void;
    private presenceFrame;
    private setPresence;
    /** To every socket on the document, the author's included. */
    private publishDoc;
    private docAppend;
    /** Where the log is, when it is not the one the client names. Never written: no log, id null. */
    private otherLog;
    private docCompact;
    /** One page of the log after `after`; `more` when it stops before the head. */
    private docRead;
    /** Server-side append (bypassing HTTP), broadcast to the document's sockets like a real write. */
    appendDoc(workspaceId: string, ns: string, collection: string, id: string, data: Uint8Array): number;
    private docRoute;
    /** Override the caller's plan for the Pro gate (`0` = Free). */
    setCloudPlanId(id: number | undefined): void;
    /** Bump the epoch so the next bootstrap/delta with an older cursor → 409. */
    bumpEpoch(workspaceId: string): void;
    /**
     * Register a workspace's membership metadata so it surfaces from
     * `GET /sync/workspaces`. Also materializes the workspace state (so its
     * bootstrap/delta endpoints answer even before any write).
     */
    registerWorkspace(workspaceId: string, meta?: {
        name?: string;
        kind?: "personal" | "team";
        role?: "owner" | "member";
    }): void;
    /** Directly seed records (bypassing HTTP) for test setup. Advances `sync_id`. */
    seed(workspaceId: string, records: Array<{
        ns: string;
        collection: string;
        id: string;
        metadata: Record<string, unknown>;
    }>): void;
    /** Apply arbitrary wire-shaped ops server-side (bypassing HTTP), advancing `sync_id`. */
    applyOps(workspaceId: string, ops: Array<Record<string, unknown>>): void;
    /** Server-side delete (tombstone) of a record. */
    remove(workspaceId: string, ns: string, collection: string, id: string): void;
    /** When on, `/apply` returns 500. */
    setApplyFailing(on: boolean): void;
    /** When on, `/bootstrap`, `/delta` and every document route return 503 (simulating an outage). */
    setOffline(on: boolean): void;
    /** The `fetch` implementation to pass as `new UnifiedAI({ fetch: server.fetch })`. */
    fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
    private listWorkspaces;
    private bootstrap;
    private delta;
    private apply;
    private applyOne;
    private ws;
    private limit;
    private maxSyncId;
    private planGate;
    /**
     * Unscoped callers (no `x-unified-app`) are treated as first-party and see
     * every namespace — matching existing tests and the desktop host. A stamped
     * app identity is grant-filtered.
     */
    private nsVisible;
    private handleGrants;
}
export {};
//# sourceMappingURL=fake-server.d.ts.map