import type { Core } from "../../core/core.js";
import type { BackendPage, BackendQuery, BackendRecord, BackendVersion, PutReq, StorageBackend, StorageCallOptions, StoredRef } from "./types.js";
export declare class CloudStorageBackend implements StorageBackend {
    private readonly client;
    readonly name = "cloud";
    private readonly lanes;
    private readonly held;
    constructor(client: Core);
    private lane;
    private drain;
    /** Run `send` after the record's writes called for so far, and before any later one. */
    private inTurn;
    /**
     * `read`: a pure read that only travels as a POST. It is safe to repeat, so a
     * 5xx (unified-api's 503 `query_timeout`) or a dropped connection gets one
     * more try instead of surfacing at once, as it does for a write.
     */
    private post;
    available(): boolean;
    ensureCollection(): Promise<void>;
    put(req: PutReq): Promise<StoredRef>;
    /** False once unified-api answered `/put-v2` with 404: it predates that route. */
    private putV2;
    private send;
    patch(ns: string, collection: string, id: string, fields: Record<string, unknown>): Promise<StoredRef | null>;
    get(ns: string, collection: string, id: string, opts?: StorageCallOptions & {
        withBlob?: boolean;
    }): Promise<BackendRecord | null>;
    query(ns: string, collection: string, query: BackendQuery, opts?: StorageCallOptions): Promise<BackendPage>;
    /**
     * `/count-v2` shares `/query-v2`'s exact where-compilation, so every
     * operator (including `match`) counts consistently with `query()` — in a
     * single request. It rejects `limit`/`after` (a page-scoped count would be
     * a wrong answer dressed as a right one), so those are stripped here even
     * though callers shouldn't be passing them for a count.
     */
    count(ns: string, collection: string, query: BackendQuery, opts?: StorageCallOptions): Promise<number>;
    delete(ns: string, collection: string, id: string): Promise<boolean>;
    readBlob(ns: string, collection: string, id: string, opts?: StorageCallOptions): Promise<Uint8Array | null>;
    listVersions(ns: string, collection: string, id: string): Promise<BackendVersion[]>;
    getVersion(ns: string, collection: string, id: string, version: number): Promise<BackendRecord | null>;
    readVersionBlob(ns: string, collection: string, id: string, version: number): Promise<Uint8Array | null>;
    revert(ns: string, collection: string, id: string, version: number): Promise<StoredRef>;
}
//# sourceMappingURL=cloud.d.ts.map