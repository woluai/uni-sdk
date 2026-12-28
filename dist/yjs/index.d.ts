import * as Y from "yjs";
import type { SyncDoc } from "../resources/sync/doc.js";
/** The transaction origin of updates that came from the server. */
export declare const REMOTE_ORIGIN: unique symbol;
export interface BindYDocOptions {
    /** A snapshot about every so many updates. Default 100. */
    compactEvery?: number;
    /**
     * First content for a document whose log is empty (e.g. a body saved before
     * it was collaborative). Called on a scratch Y.Doc; the result is stored
     * with `expectSeq: 0`, so when two clients seed at once only one lands and the
     * other takes the winner's content — never both. The same if the log is replaced
     * before the seed is stored.
     */
    seed?: (scratch: Y.Doc) => void;
    /**
     * Put what the Y.Doc lacks of the user's edits into it. Runs right before remote updates are
     * applied, and when the page is hidden, before what is unsaved is sent.
     */
    beforeRemote?: () => void;
    /**
     * The server refused an edit (e.g. plan_required). It is kept; see `unsaved`. Said once,
     * however often it is tried, until the edit is stored or refused for another reason. With
     * `doc_log_replaced` the server now has a different document under this id: nothing
     * is sent or received any more. To go on, copy what you need, and open the document
     * again with a new Y.Doc.
     */
    onError?: (err: unknown) => void;
}
export interface YDocBinding {
    /**
     * Stop syncing. Edits still unsent are handed to the SyncDoc, which keeps
     * sending them, also after its `close()`; so unbind first, then close.
     */
    unbind(): void;
    /**
     * Resolves once every local update so far has been stored. Rejects with the
     * server's `code` when it refuses one, and after `timeoutMs` (default 15 s)
     * with the reason the save is stuck, or `timeout`. The edits are kept either way.
     */
    flush(timeoutMs?: number): Promise<void>;
    /**
     * Like `SyncDoc.unsaved`, counting also what waits in the binding (typed during
     * a save, or refused). Everything is stored only when `count` is 0 and `reason` null.
     */
    readonly unsaved: {
        count: number;
        reason: string | null;
    };
    /** Hold remote updates (e.g. during IME composition) until `resume()`. */
    pause(): void;
    resume(): void;
}
/**
 * Load the log into `ydoc`, then keep the two in step until `unbind()`.
 * Resolves after the initial state (or the seed) is applied; edits made to
 * `ydoc` before that are not sent.
 */
export declare function bindYDoc(doc: SyncDoc, ydoc: Y.Doc, opts?: BindYDocOptions): Promise<YDocBinding>;
//# sourceMappingURL=index.d.ts.map