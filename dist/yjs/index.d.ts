import * as Y from "yjs";
import type { SyncDoc } from "../resources/sync/doc.js";
/** The transaction origin of updates that came from the server. */
export declare const REMOTE_ORIGIN: unique symbol;
export interface BindYDocOptions {
    /** Snapshot after this many updates past the last snapshot. Default 100. */
    compactEvery?: number;
    /**
     * First content for a document whose log is empty (e.g. a body saved before
     * it was collaborative). Called on a scratch Y.Doc; the result is appended
     * with `expectSeq: 0`, so when two clients seed at once only one lands and the
     * other takes the winner's content — never both.
     */
    seed?: (scratch: Y.Doc) => void;
    /** Runs right before remote updates are applied (e.g. flush pending local edits into the Y.Doc). */
    beforeRemote?: () => void;
    /** An append failed for a reason other than the network (e.g. plan_required). */
    onError?: (err: unknown) => void;
}
export interface YDocBinding {
    /** Stop syncing. Does not close the SyncDoc. */
    unbind(): void;
    /** Resolves once every local update so far has been stored. */
    flush(): Promise<void>;
    /** Hold remote updates (e.g. during IME composition) until `resume()`. */
    pause(): void;
    resume(): void;
}
/**
 * Load the log into `ydoc`, then keep the two in step until `unbind()`.
 * Resolves after the initial state (or the seed) is applied.
 */
export declare function bindYDoc(doc: SyncDoc, ydoc: Y.Doc, opts?: BindYDocOptions): Promise<YDocBinding>;
//# sourceMappingURL=index.d.ts.map