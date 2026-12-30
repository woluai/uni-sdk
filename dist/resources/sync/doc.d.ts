import type { Core } from "../../core/core.js";
import type { LiveSocket } from "./live.js";
import type { DocRef, DocUpdateInfo, PresencePeer, SyncDocLoad } from "./types.js";
export declare class SyncDoc {
    private readonly client;
    private readonly workspaceId;
    readonly ref: DocRef;
    private readonly socket;
    private readonly onClose;
    /** Highest seq delivered (or loaded) without a gap. */
    seq: number;
    /** The server's snapshot covers every update through this seq (as of the last read). */
    snapshotSeq: number;
    private loaded;
    private closed;
    /** seq → bytes, or null for our own acked update (already applied locally). */
    private readonly ahead;
    private readonly pending;
    private readonly updateListeners;
    private readonly presenceListeners;
    private readonly peers;
    private myPresence;
    private gapTimer;
    private pollTimer;
    private catchingUp;
    private readonly unsubs;
    private release;
    private joined;
    private readonly key;
    private readonly frameListener;
    constructor(client: Core, workspaceId: string, ref: DocRef, socket: LiveSocket, onClose: () => void);
    /**
     * First read: the snapshot (if any) and every update after it. Joins the
     * live room BEFORE reading so nothing between the read and the join is lost.
     */
    load(): Promise<SyncDocLoad>;
    /**
     * Read the log from `after` without moving this handle's position — e.g. to
     * re-read everything (`after = 0`) when a peer signals a state change too
     * large for one update.
     */
    readFrom(after?: number): Promise<SyncDocLoad>;
    /** Remote updates (and, after falling behind a compaction, a snapshot) in seq order. */
    onUpdate(listener: (data: Uint8Array, info: DocUpdateInfo) => void): () => void;
    /**
     * Store one update. Resolves with its seq once the server has committed it.
     * `expectSeq` makes it conditional on the log still being at that seq
     * (0 = only into an empty log); a mismatch rejects with `doc_seq_conflict`.
     */
    append(data: Uint8Array, opts?: {
        expectSeq?: number;
    }): Promise<{
        seq: number;
    }>;
    /** Store a state covering every update through `seq`; the server drops those updates. */
    snapshot(state: Uint8Array, seq: number): Promise<void>;
    /** Short-lived state for this document (e.g. `{ name, color }`); `null` clears it. */
    setPresence(state: unknown): void;
    /** Everyone else here. Empty while the socket is down. */
    presence(): PresencePeer[];
    onPresence(listener: (peers: PresencePeer[]) => void): () => void;
    /** True while updates are flowing over the socket (false = polling). */
    get live(): boolean;
    close(): void;
    private sameDoc;
    private onFrame;
    private onConnection;
    private ownSeq;
    /** Deliver contiguous updates; wait briefly on a gap, then fill it from HTTP. */
    private drain;
    private dropAhead;
    /** Read everything after `seq` over HTTP. Single-flighted. */
    catchUp(): Promise<void>;
    private doCatchUp;
    private flushPending;
    /** Take out this one: a socket that came back meanwhile may have confirmed it, and the first is another by now. */
    private settled;
    private httpFlushing;
    private flushHttp;
    private syncPolling;
    private read;
    private path;
    private emitUpdate;
    private emitPresence;
}
//# sourceMappingURL=doc.d.ts.map