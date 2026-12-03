// Server-backed StorageBackend — the cloud sibling of the in-memory backend
// (tests only). It implements the same contract by calling unified-api's generic
// app-object store (`/api/v1/storage/*`) through the SDK's own request transport,
// so a signed-in user's `sdk.storage` data is the SAME across devices and is
// reachable by any SDK consumer (first-party host or third-party OAuth app) —
// the SDK only ever talks to unified-api. It is the default backend whenever the
// client is server-capable (a token is configured) and no backend was injected.
//
// Blobs cross the wire base64-encoded inside the JSON body. unified-api stores
// them content-addressed in private Storage and returns them base64 too;
// responses are object-enveloped so a raw blob string never breaks JSON parsing.
import { base64ToBytes, bytesToBase64 } from "../../core/_internal/base64";
import type { Core, RequestOptions } from "../../core/core";
import { throwIfAborted } from "./errors";
import type {
  BackendPage,
  BackendQuery,
  BackendRecord,
  BackendVersion,
  PutReq,
  StorageBackend,
  StorageCallOptions,
  StoredRef,
} from "./types";

/** The least time between two saves of one record. */
const SAVE_GAP_MS = 1000;

/** One record's saves: at most one on the wire, at most one waiting. */
interface SaveLane {
  sentAt: number;
  busy: boolean;
  waiting?:
    | {
        req: PutReq;
        settle: Array<{ resolve: (ref: StoredRef) => void; reject: (err: unknown) => void }>;
      }
    | undefined;
  idle?: Promise<void>;
}

export class CloudStorageBackend implements StorageBackend {
  readonly name = "cloud";

  // Saves of one record go out one at a time, SAVE_GAP_MS apart, and a save
  // that arrives while another is waiting replaces it. A put replaces the whole
  // record, so only the newest value matters: every caller it stood in for
  // gets the result of the save that was sent. Without this, a caller saving
  // on every change sent each one (a task board was saved 2,200 times in 26
  // minutes on 2026-12-02), and two saves in flight could land out of order.
  private readonly lanes = new Map<string, SaveLane>();

  constructor(private readonly client: Core) {}

  private lane(ns: string, collection: string, id: string): SaveLane {
    const key = `${ns}\u0000${collection}\u0000${id}`;
    let lane = this.lanes.get(key);
    if (!lane) {
      if (this.lanes.size >= 500) {
        for (const [k, l] of this.lanes) if (!l.busy && !l.waiting) this.lanes.delete(k);
      }
      lane = { sentAt: 0, busy: false };
      this.lanes.set(key, lane);
    }
    return lane;
  }

  private async drain(lane: SaveLane): Promise<void> {
    lane.busy = true;
    try {
      while (lane.waiting) {
        const wait = lane.sentAt + SAVE_GAP_MS - Date.now();
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        // Taken after the wait, so it is the newest value put by then.
        const { req, settle } = lane.waiting;
        lane.waiting = undefined;
        lane.sentAt = Date.now();
        try {
          const ref = await this.send(req);
          for (const s of settle) s.resolve(ref);
        } catch (err) {
          for (const s of settle) s.reject(err);
        }
      }
    } finally {
      lane.busy = false;
    }
  }

  /**
   * `read`: a pure read that only travels as a POST. It is safe to repeat, so a
   * 5xx (unified-api's 503 `query_timeout`) or a dropped connection gets one
   * more try instead of surfacing at once, as it does for a write.
   */
  private post<T>(
    path: string,
    body: unknown,
    opts?: StorageCallOptions,
    read = false,
  ): Promise<T> {
    const req: RequestOptions = { method: "POST", body };
    if (read) {
      req.idempotent = true;
      req.retry = { maxRetries: 1 };
    }
    // `exactOptionalPropertyTypes` rejects assigning a possibly-`undefined`
    // value to an optional property, hence the conditional form rather than
    // `req.signal = opts?.signal`.
    if (opts?.signal) req.signal = opts.signal;
    return this.client.request<T>(`/api/v1/storage${path}`, req);
  }

  available(): boolean {
    return true;
  }

  // The server store is schemaless (rows keyed by ns/collection/id), so there is
  // nothing to provision — skip the round-trip.
  ensureCollection(): Promise<void> {
    return Promise.resolve();
  }

  put(req: PutReq): Promise<StoredRef> {
    // Every save of a versioned record is a version someone may want back.
    if (req.versioned) return this.send(req);
    const lane = this.lane(req.ns, req.collection, req.id);
    return new Promise<StoredRef>((resolve, reject) => {
      const settle = lane.waiting?.settle ?? [];
      settle.push({ resolve, reject });
      lane.waiting = { req, settle };
      if (!lane.busy) lane.idle = this.drain(lane);
    });
  }

  private send(req: PutReq): Promise<StoredRef> {
    return this.post<StoredRef>("/put", {
      ns: req.ns,
      collection: req.collection,
      id: req.id,
      metadata: req.metadata,
      versioned: req.versioned,
      blobB64: req.blob ? bytesToBase64(req.blob) : null,
      blobEncoding: req.blobEncoding ?? null,
    });
  }

  async get(
    ns: string,
    collection: string,
    id: string,
    opts?: StorageCallOptions,
  ): Promise<BackendRecord | null> {
    const { record } = await this.post<{ record: BackendRecord | null }>(
      "/get",
      { ns, collection, id },
      opts,
      true,
    );
    return record;
  }

  // `/query-v2` is the SQL-pushed-down path: `where` becomes PostgREST filters
  // and paging is a keyset cursor. The legacy `/query` selected the whole
  // (user, ns, collection) slice and filtered it in JS — it is deliberately no
  // longer called from anywhere in this SDK.
  query(
    ns: string,
    collection: string,
    query: BackendQuery,
    opts?: StorageCallOptions,
  ): Promise<BackendPage> {
    return this.post<BackendPage>("/query-v2", { ns, collection, query }, opts, true);
  }

  /**
   * `/count-v2` shares `/query-v2`'s exact where-compilation, so every
   * operator (including `match`) counts consistently with `query()` — in a
   * single request. It rejects `limit`/`after` (a page-scoped count would be
   * a wrong answer dressed as a right one), so those are stripped here even
   * though callers shouldn't be passing them for a count.
   */
  async count(
    ns: string,
    collection: string,
    query: BackendQuery,
    opts?: StorageCallOptions,
  ): Promise<number> {
    throwIfAborted(opts?.signal, `count on "${collection}"`);
    const { limit: _limit, after: _after, ...rest } = query;
    const { count } = await this.post<{ count: number }>(
      "/count-v2",
      { ns, collection, query: rest },
      opts,
      true,
    );
    return count;
  }

  async delete(ns: string, collection: string, id: string): Promise<boolean> {
    // A save still waiting would bring the record back after the delete.
    await this.lanes.get(`${ns}\u0000${collection}\u0000${id}`)?.idle;
    const { deleted } = await this.post<{ deleted: boolean }>("/delete", { ns, collection, id });
    return deleted;
  }

  async readBlob(
    ns: string,
    collection: string,
    id: string,
    opts?: StorageCallOptions,
  ): Promise<Uint8Array | null> {
    const { blobB64 } = await this.post<{ blobB64: string | null }>(
      "/read-blob",
      { ns, collection, id },
      opts,
      true,
    );
    return blobB64 ? base64ToBytes(blobB64) : null;
  }

  async listVersions(ns: string, collection: string, id: string): Promise<BackendVersion[]> {
    const { versions } = await this.post<{ versions: BackendVersion[] }>("/list-versions", {
      ns,
      collection,
      id,
    });
    return versions;
  }

  async getVersion(
    ns: string,
    collection: string,
    id: string,
    version: number,
  ): Promise<BackendRecord | null> {
    const { record } = await this.post<{ record: BackendRecord | null }>("/get-version", {
      ns,
      collection,
      id,
      version,
    });
    return record;
  }

  async readVersionBlob(
    ns: string,
    collection: string,
    id: string,
    version: number,
  ): Promise<Uint8Array | null> {
    const { blobB64 } = await this.post<{ blobB64: string | null }>("/read-version-blob", {
      ns,
      collection,
      id,
      version,
    });
    return blobB64 ? base64ToBytes(blobB64) : null;
  }

  revert(ns: string, collection: string, id: string, version: number): Promise<StoredRef> {
    return this.post<StoredRef>("/revert", { ns, collection, id, version });
  }
}
