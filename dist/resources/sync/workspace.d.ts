import type { Core } from "../../core/core.js";
import { type DocItem, SyncDoc } from "./doc.js";
import type { DocRef, SnapshotBackend, SyncApplyResult, SyncCollection, SyncOp, SyncStatusObservable, WorkspaceSyncOptions } from "./types.js";
export interface SyncTiming {
    now(): number;
    sleep(ms: number, signal?: AbortSignal): Promise<void>;
}
export declare const defaultTiming: SyncTiming;
/**
 * A live-first sync engine for one workspace. Obtain via
 * `sdk.sync.workspace(workspaceId, opts)` (which caches one instance per id).
 */
export declare class WorkspaceSync {
    private readonly client;
    private readonly workspaceId;
    private readonly backend;
    private readonly timing;
    /** Observable engine status. Mirrors the `session`-style get/subscribe shape. */
    readonly status: SyncStatusObservable;
    private readonly pollIntervalMs;
    private readonly store;
    private readonly seenSyncId;
    private readonly collectionListeners;
    private readonly statusObs;
    private cursor;
    private bootstrapped;
    private running;
    private failures;
    private startPromise;
    private syncInflight;
    private saveTimer;
    private abort;
    private readonly live;
    private socketOpts;
    private liveSocket;
    private releaseLive;
    private readonly docs;
    constructor(client: Core, workspaceId: string, backend?: SnapshotBackend | null, opts?: WorkspaceSyncOptions, timing?: SyncTiming);
    /**
     * Start the engine. Resolves once local hydration (from a snapshot, if a
     * backend is present) has been applied and rows are synchronously readable via
     * `collection().list()/get()`. Catch-up (delta or bootstrap) and polling
     * continue in the BACKGROUND after this resolves ("hydrate-then-delta").
     */
    start(): Promise<void>;
    /**
     * Stop polling and (if a backend is present) flush a final snapshot
     * synchronously. Safe to call more than once.
     */
    stop(): Promise<void>;
    /**
     * Force a catch-up now (bootstrap if not yet done, then drain deltas to head).
     * Single-flighted with the background poller. Throws the SDK's typed error on
     * failure (an epoch mismatch is handled internally: state is discarded and a
     * re-bootstrap runs).
     */
    sync(): Promise<void>;
    /**
     * A handle on the document log for one record (PROTOCOL.md "Sync
     * documents"). Each call returns a new handle; handles on the same record
     * share the workspace socket and see each other's updates. Call `load()`
     * first and `close()` when done. Opening one opens the live socket.
     */
    doc(ref: DocRef, item?: DocItem): SyncDoc;
    /** The workspace's live socket, created on first use. */
    private socket;
    /** A read handle to one `(ns, collection)` within the local view. */
    collection(ns: string, collection: string): SyncCollection;
    /**
     * Optimistically apply a batch of 1..200 ops: mirror the expected result into
     * the local view (and notify subscribers) BEFORE the network round-trip, POST
     * to `/apply`, then stamp the server `syncId`/`version`. On any failure —
     * including offline — every touched record is rolled back to its captured
     * pre-image and the typed error is rethrown (no retry queue).
     */
    apply(ops: SyncOp[]): Promise<SyncApplyResult[]>;
    private doStart;
    private pollLoop;
    private recordFailure;
    private runCatchUp;
    private bootstrap;
    /**
     * Drop pre-existing local rows a completed full bootstrap did not re-list —
     * they were deleted server-side during an offline window (bootstrap carries no
     * tombstone to signal it). Touched collections are recorded for notification.
     */
    private reconcileStale;
    private deltaDrain;
    private ingest;
    private applyOpLocally;
    private applySnapshot;
    private scheduleSnapshotSave;
    private flushSnapshot;
    private setStatus;
    private getRecord;
    private setRecord;
    private removeRecord;
    private listCollection;
    private allLiveRecords;
    private clearStore;
    private notifyCollections;
    private notifyAllSubscribers;
    private fireCollection;
    private path;
}
//# sourceMappingURL=workspace.d.ts.map