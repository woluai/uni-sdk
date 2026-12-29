import type { Core } from "../../core/core.js";
import { SyncDoc } from "./doc.js";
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
    /** pk → the rows with an edit out. The view has them with their edits. */
    private readonly edited;
    /**
     * Rows that are the last one the feed sent plus our own accepted edits. Another
     * device's change may be in between, and the feed sends a row only once, at its
     * newest syncId, so the one it sends next is always taken.
     */
    private readonly guessed;
    private readonly collectionListeners;
    private readonly statusObs;
    private cursor;
    private bootstrapped;
    private running;
    private failures;
    private stopped;
    private startPromise;
    private syncInflight;
    private loopPromise;
    private saveTimer;
    /** Ends the poll loop's current wait. */
    private nap;
    /** The next wait after a poll: doubles while polls bring nothing. */
    private quietMs;
    /** Something changed during the wait, so it is a short one after all. */
    private stirred;
    private readonly refusedListeners;
    private readonly socketOpts;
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
     * documents"). Each call returns a new handle with its own live socket. Call
     * `load()` first and `close()` when done.
     */
    doc(ref: DocRef): SyncDoc;
    /** A read handle to one `(ns, collection)` within the local view. */
    collection(ns: string, collection: string): SyncCollection;
    /**
     * Optimistically apply a batch of 1..200 ops: mirror the expected result into
     * the local view (and notify subscribers) BEFORE the network round-trip, POST
     * to `/apply`. On any failure — including offline — the batch is taken off the
     * local view again, which leaves the server's newest rows and the other edits
     * still out, and the typed error is rethrown (no retry queue). A batch the
     * server refused (4xx) also goes to `onRefused`.
     */
    apply(ops: SyncOp[]): Promise<SyncApplyResult[]>;
    /**
     * Some edit of this row was answered or failed: put the accepted ones into the
     * stored row, up to the first still out, and show the result. True when one was
     * left out, so that the view may have changed.
     */
    private settle;
    /** The server's row is now `stored`; edits still out stay on top of it. */
    private setStored;
    /**
     * Told of every `apply()` batch the server refused (4xx), with its ops and the
     * error: the local view no longer has them, so whoever listens is the one to
     * keep, show or resend the edit. `apply()` rejects as well. Returns an
     * unsubscribe function.
     */
    onRefused(listener: (refused: {
        ops: SyncOp[];
        error: unknown;
    }) => void): () => void;
    private doStart;
    /**
     * Poll, wait, repeat. The wait after a poll starts at `pollIntervalMs` and
     * doubles to 60 s while nothing changes; a change or a local write starts it
     * over, counted from that poll: writes in a row bring the next poll nearer, and
     * never put it off. No polls while the page is hidden, and one as soon as it is
     * shown.
     */
    private pollLoop;
    private doubled;
    private nextQuiet;
    /** Wait `ms`, then for as long as the page is hidden. */
    private rest;
    /** Something changed, here or on the server: more may follow, so polls come at the base interval again. */
    private stir;
    private readonly onVisibility;
    private pollNow;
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
    private applySnapshot;
    private scheduleSnapshotSave;
    private flushSnapshot;
    private setStatus;
    private getRecord;
    private setRecord;
    private viewKeys;
    private clearStore;
    private notifyCollections;
    private notifyRows;
    private notifyAllSubscribers;
    private fireCollection;
    private path;
}
//# sourceMappingURL=workspace.d.ts.map