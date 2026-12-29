import type { Core } from "../../core/core.js";
import { type LiveSocketOptions } from "./live.js";
import { type DocRef, type DocUpdateInfo, type PresencePeer, type SyncDocLoad } from "./types.js";
/** How to store an update the log can't take: `append()`'s `orState`. */
export interface WholeState {
    /**
     * Stored in the update's place; a peer that gets it reads the snapshot (`readFrom(seq - 1)`).
     * Our own `onUpdate` gets zero bytes for it, in its place among the updates of others; or the
     * snapshot, if a read shows it first.
     */
    marker: Uint8Array;
    /**
     * The state to store: everything in `log` plus the update. `replaced`: `log` is not
     * the one the update was made for. Throw to have `append()` reject with that error.
     */
    state: (log: SyncDocLoad, replaced: boolean) => Uint8Array;
    /**
     * For an edit in several updates. `log` is what the log has now, from just before the first of
     * them or from a snapshot on. null if the edit is in it, else the updates to send instead.
     */
    again?: (log: SyncDocLoad) => Uint8Array[] | null;
}
export declare class SyncDoc {
    private readonly client;
    readonly ref: DocRef;
    private readonly onClose;
    /** Highest seq delivered (or loaded) without a gap. Goes down only when the log is replaced. */
    seq: number;
    /** The server's snapshot covers every update through this seq, as far as we know. */
    snapshotSeq: number;
    /** `close()` was called. */
    closed: boolean;
    private loaded;
    /** The log everything here is about. null until there is one: then `seq` is 0. */
    private logId;
    /** Something showed that the server has another log, and it is not read yet. */
    private stale;
    /** seq → bytes: none for our own marker, null for our own stored update (already applied locally). */
    private readonly ahead;
    private readonly pending;
    private reason;
    /** Why the server refused our last read, e.g. `not_a_member`. */
    private noAccess;
    private pumping;
    /** Ends the wait between two tries. */
    private wake;
    /** The last read of what's new timed out, so the next one gets longer. */
    private slow;
    /** Allowed for the upload of each character, on top of 15 s. Grows when that was too little. */
    private msPerChar;
    private readonly updateListeners;
    private readonly presenceListeners;
    private readonly peers;
    private myPresence;
    private gapTimer;
    private readTimer;
    private catchingUp;
    /** A read is wanted that starts after now. */
    private readWanted;
    /** Make the next read the socket's renewal too. */
    private renewWanted;
    private readonly socket;
    private readonly route;
    private readonly onVisibility;
    constructor(client: Core, workspaceId: string, ref: DocRef, socketOpts: LiveSocketOptions, onClose: () => void);
    /** First read: the snapshot (if any) and every update after it. Opens the live socket. */
    load(): Promise<SyncDocLoad>;
    /**
     * Read the log from `after` without moving this handle's position — e.g. to
     * get the snapshot stored with an update (`after` = its seq - 1) when a peer
     * signals a state change too large for one update.
     */
    readFrom(after?: number): Promise<SyncDocLoad>;
    /** Remote updates (and, after falling behind a compaction, a snapshot) in seq order. */
    onUpdate(listener: (data: Uint8Array, info: DocUpdateInfo) => void): () => void;
    /**
     * Store one update. Resolves with its seq once the server has committed it;
     * until then it is retried, also after `close()`. Rejects only when the server
     * refuses it, with the server's `code`: the caller then has the bytes back.
     * `expectSeq` makes it conditional on the log still being at that seq
     * (0 = only into an empty log); a mismatch rejects with `doc_seq_conflict`.
     * `snapshot` (needs `expectSeq`) is the whole state including this update,
     * stored in the same step; past an empty log only after `load()`. Like `snapshot()`,
     * build it and pass it in one step.
     * `orState` is for an update over 256 KiB, a full or replaced log, or an `expectSeq`
     * that didn't match: the log is read to its head and `state(log)` stored, on condition
     * that nobody wrote in between; else it is read and built again, as often as it takes.
     * Without it, an edit made for a log that was
     * replaced is held while `onUpdate` gives the new content (`replay`). It is sent if
     * its own log comes back, and rejects with `doc_log_replaced` on `close()`. An edit
     * made after the replay is for the new log, and is sent there.
     * `marker`: `data` is a marker by itself, so our own `onUpdate` is told of it as well.
     * An array is one edit in several updates, for one over 256 KiB. Each goes in like any
     * other, with whatever others store in between, so it needs no quiet moment. A reader puts
     * them together; a `snapshot()` must not cover one before the last is there. In case one did,
     * `orState.again` is asked at the end. Resolves with the seq of the last.
     */
    append(data: Uint8Array, opts?: {
        expectSeq?: number;
        snapshot?: Uint8Array;
        orState?: WholeState;
        marker?: boolean;
    }): Promise<{
        seq: number;
    }>;
    append(data: Uint8Array[], opts: {
        orState: Required<WholeState>;
    }): Promise<{
        seq: number;
    }>;
    /**
     * Edits not known to be stored yet, and why the last try failed (`null` while
     * none has): a server code, `sign_in_again`, `timeout`, `network_error`, or
     * `doc_log_replaced`: they are held (see `append()`), or the new log is not read
     * yet, which is also said with `count` 0. So is the code with which the server refuses to
     * let us read the document (e.g. `not_a_member`), until it does again: nothing arrives any
     * more. So everything is saved only when `count` is 0 and `reason` null. A refused edit is
     * not counted: `append()` gave it back.
     */
    get unsaved(): {
        count: number;
        reason: string | null;
    };
    private get held();
    /** It can't be sent: it was made for another log, and has no `orState` to merge it. */
    private isHeld;
    /**
     * Store a state covering every update through `seq`; the server drops those updates.
     * Build `state` and call this in one step, with nothing awaited in between: after a
     * replay (`onUpdate`) a state of the old log would replace the new log's updates.
     */
    snapshot(state: Uint8Array, seq: number): Promise<void>;
    /**
     * Short-lived state for this document (e.g. `{ name, color }`), at most 4,096
     * characters as JSON; `null` clears it.
     */
    setPresence(state: unknown): void;
    /** Everyone else here. Empty while the socket is down. */
    presence(): PresencePeer[];
    onPresence(listener: (peers: PresencePeer[]) => void): () => void;
    /** True while updates arrive over the socket (false = polling). */
    get live(): boolean;
    /**
     * Leave the document at once. Edits still unsaved keep being sent in the background;
     * those held for a replaced log reject with `doc_log_replaced`.
     */
    close(): void;
    private leavePage;
    private onFrame;
    private onConnection;
    /** Deliver the updates that are next in line. */
    private drain;
    /** `drain()`, then wait briefly on a gap (two broadcasts can cross) and read what is missing. */
    private arrived;
    /**
     * Read everything after `seq` over HTTP. Resolves when a read that started
     * after this call has ended, whether or not it worked: the next one tries again.
     */
    catchUp(): Promise<void>;
    private doCatchUp;
    /** Whether `logId` is the log we know. The first one there is becomes it. */
    private isOurs;
    /** The server has another log than ours, and `res` is all of it: that one is ours from now on. */
    private adopt;
    /** Once closed, nobody waits for the old log to come back. */
    private handBack;
    /** Hand on what a read returned past `seq`, or all of it (`replay`). */
    private deliver;
    /**
     * Poll while there is no socket, renew while there is one. Neither while the page is
     * hidden, unless edits are held: only a read shows that their log is back. Seldom once refused.
     */
    private scheduleReads;
    private refresh;
    /** `op` is stored at `seq`: the answer, a broadcast or a read said so. */
    private settle;
    /** Send `p` as these updates, from the first. */
    private startParts;
    /**
     * All parts are in the log. If something else is between them, or a snapshot has taken the
     * place of the first, readers may not have joined them: then the log itself is looked at.
     */
    private finish;
    /** Send the queue, one edit at a time, until nothing is left but held edits. */
    private pump;
    private fits;
    /**
     * The page may never run again: what waits for the edit before it goes now, and what is under
     * way goes once more, in requests that outlive the page. The queue goes on as well; `op` keeps
     * an edit from being stored twice. One that is too large for that has only the queue, and those
     * after it wait for it: they may build on it.
     */
    private sendAll;
    /** One request for `p`, and what its answer means. While the page is hidden it outlives it, if there is room. */
    private store;
    private drop;
    private trySend;
    /** Wait `ms`, or until the socket or the browser is back online. */
    private wait;
    /**
     * Read to the head, page by page, settling every edit of ours it shows. When the
     * server has another log than the one we know, that one is read, from its start.
     */
    private read;
    /** Store something in the log we know, and in no other. */
    private post;
    /** One request, given up after `ms` even if the transport ignores the signal. */
    private request;
    private emitUpdate;
    private emitPresence;
}
//# sourceMappingURL=doc.d.ts.map