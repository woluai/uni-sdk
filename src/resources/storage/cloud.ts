// Server-backed StorageBackend — the cloud sibling of the in-memory backend
// (tests only). It implements the same contract by calling unified-api's generic
// app-object store (`/api/v1/storage/*`) through the SDK's own request transport,
// so a signed-in user's `sdk.storage` data is the SAME across devices and is
// reachable by any SDK consumer (first-party host or third-party OAuth app) —
// the SDK only ever talks to unified-api. It is the default backend whenever the
// client is server-capable (a token is configured) and no backend was injected.
//
// A text blob crosses the wire as text inside the JSON body, any other as base64,
// and a large body is gzipped. unified-api stores blobs content-addressed in private
// Storage; responses are object-enveloped so a raw blob string never breaks JSON parsing.
import { base64ToBytes, bytesToBase64 } from "../../core/_internal/base64";
import type { Core, RequestOptions } from "../../core/core";
import { UnifiedError } from "../../core/errors";
import { storageError, throwIfAborted } from "./errors";
import { type HeldPage, HeldPages, type QueryAnswer, accountOf } from "./held";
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

/** Below this, compressing a body saves less than it costs. */
const GZIP_MIN_CHARS = 8 * 1024;
/** unified-api unpacks at most 32 MB; a larger body goes out as it is. */
const GZIP_MAX_CHARS = 16 * 1024 * 1024;

/** A read is safe to repeat, so a 5xx (unified-api's 503 `query_timeout`) or a dropped
 * connection gets one more try instead of surfacing at once, as it does for a write. */
const READ = { idempotent: true, retry: { maxRetries: 1 } } satisfies RequestOptions;

const utf8Encoder = new TextEncoder();
// ignoreBOM: a string blob that starts with U+FEFF keeps it.
const utf8Decoder = new TextDecoder("utf-8", { ignoreBOM: true });

async function gzip(text: string): Promise<Uint8Array> {
  const packed = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(packed).arrayBuffer());
}

/** unified-api answered `status`: with this `code` in the body, or (none given) any. */
function answered(err: unknown, status: number, code?: string): err is UnifiedError {
  if (!(err instanceof UnifiedError) || err.status !== status) return false;
  return !code || (err as { body?: { code?: unknown } }).body?.code === code;
}

/** One record's writes, in the order they were called for. */
interface WriteLane {
  sentAt: number;
  busy: boolean;
  queue: Array<QueuedSave | (() => Promise<void>)>;
}

/** The `/put-v2` body of one save. Written out when `put` is called, so a caller
 * that goes on changing its object does not change a save still waiting. */
function serialisePut({ blob, blobEncoding, ...record }: PutReq): string {
  return JSON.stringify({
    ...record,
    ...(blob === undefined
      ? {}
      : blobEncoding === "utf8"
        ? { blobText: utf8Decoder.decode(blob), blobEncoding }
        : { blobB64: bytesToBase64(blob), blobEncoding }),
  });
}

interface QueuedSave {
  json: string;
  settle: Array<{ resolve: (ref: StoredRef) => void; reject: (err: unknown) => void }>;
}

export class CloudStorageBackend implements StorageBackend {
  readonly name = "cloud";

  // Writes to one record go out one at a time, in order. Saves are SAVE_GAP_MS
  // apart, and a save replaces one that is still last in the queue: a put replaces
  // the whole record, so only the newest value matters, and every caller it stood
  // in for gets the result of the save that was sent. Without this, a caller saving
  // on every change sent each one (a task board was saved 2,200 times in 26
  // minutes on 2026-12-02), and two saves in flight could land out of order.
  private readonly lanes = new Map<string, WriteLane>();

  constructor(private readonly client: Core) {}

  private lane(ns: string, collection: string, id: string): WriteLane {
    const key = `${ns}\u0000${collection}\u0000${id}`;
    let lane = this.lanes.get(key);
    if (!lane) {
      if (this.lanes.size >= 500) {
        for (const [k, l] of this.lanes) if (!l.busy) this.lanes.delete(k);
      }
      lane = { sentAt: 0, busy: false, queue: [] };
      this.lanes.set(key, lane);
    }
    return lane;
  }

  private async drain(lane: WriteLane): Promise<void> {
    if (lane.busy) return;
    lane.busy = true;
    for (let next = lane.queue[0]; next; next = lane.queue[0]) {
      if (typeof next === "function") {
        lane.queue.shift();
        await next();
        continue;
      }
      const wait = lane.sentAt + SAVE_GAP_MS - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      // Taken after the wait, so it is the newest value put by then.
      lane.queue.shift();
      const { json, settle } = next;
      lane.sentAt = Date.now();
      try {
        const ref = await this.send(json);
        for (const s of settle) s.resolve(ref);
      } catch (err) {
        for (const s of settle) s.reject(err);
      }
    }
    lane.busy = false;
  }

  /** Run `send` after the record's writes called for so far, and before any later one. */
  private inTurn<T>(
    ns: string,
    collection: string,
    id: string,
    send: () => Promise<T>,
  ): Promise<T> {
    const lane = this.lane(ns, collection, id);
    return new Promise<T>((resolve, reject) => {
      lane.queue.push(async () => {
        try {
          resolve(await send());
        } catch (err) {
          reject(err);
        }
      });
      void this.drain(lane);
    });
  }

  /** `read`: a pure read that only travels as a POST (see READ). */
  private post<T>(
    path: string,
    body: unknown,
    opts?: StorageCallOptions,
    read = false,
  ): Promise<T> {
    const req: RequestOptions = { method: "POST", body };
    if (read) Object.assign(req, READ);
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

  async put(req: PutReq): Promise<StoredRef> {
    // Before any await: this is the value as the caller has it now.
    const json = serialisePut(req);
    // Every save of a versioned record is a version someone may want back, and a
    // conditional save must reach the server as written, never stand in for another.
    if (req.versioned || req.expectVersion !== undefined) {
      return this.inTurn(req.ns, req.collection, req.id, () => this.send(json)).catch((err) => {
        if (answered(err, 409, "version_conflict")) throw storageError("conflict", err.message);
        throw err;
      });
    }
    const lane = this.lane(req.ns, req.collection, req.id);
    return new Promise<StoredRef>((resolve, reject) => {
      const last = lane.queue.at(-1);
      if (last && typeof last !== "function") {
        last.json = json;
        last.settle.push({ resolve, reject });
      } else {
        lane.queue.push({ json, settle: [{ resolve, reject }] });
      }
      void this.drain(lane);
    });
  }

  /** False once unified-api answered `/put-v2` with 404: it predates that route. */
  private putV2 = true;

  private async send(json: string): Promise<StoredRef> {
    if (this.putV2) {
      try {
        if (
          json.length < GZIP_MIN_CHARS ||
          json.length > GZIP_MAX_CHARS ||
          typeof CompressionStream !== "function"
        ) {
          return await this.post<StoredRef>("/put-v2", JSON.parse(json));
        }
        return await this.client.request<StoredRef>("/api/v1/storage/put-v2", {
          method: "POST",
          body: await gzip(json),
          contentType: "application/json",
          headers: { "content-encoding": "gzip" },
        });
      } catch (err) {
        if (!answered(err, 404)) throw err;
        this.putV2 = false;
      }
    }
    const { blobText, blobB64, blobEncoding, ...record } = JSON.parse(json);
    return this.post<StoredRef>("/put", {
      ...record,
      blobB64:
        blobText === undefined ? (blobB64 ?? null) : bytesToBase64(utf8Encoder.encode(blobText)),
      blobEncoding: blobEncoding ?? null,
    });
  }

  async patch(
    ns: string,
    collection: string,
    id: string,
    fields: Record<string, unknown>,
  ): Promise<StoredRef | null> {
    // A copy, for the same reason `put` writes its body out at once.
    const body = JSON.parse(JSON.stringify({ ns, collection, id, patch: fields }));
    return this.inTurn(ns, collection, id, () => this.post<StoredRef>("/patch", body)).catch(
      (err) => {
        if (answered(err, 404, "record_not_found")) return null;
        throw err;
      },
    );
  }

  async get(
    ns: string,
    collection: string,
    id: string,
    opts?: StorageCallOptions & { withBlob?: boolean },
  ): Promise<BackendRecord | null> {
    const { record, blobText, blobB64 } = await this.post<{
      record: BackendRecord | null;
      blobText?: string;
      blobB64?: string;
    }>(
      "/get",
      { ns, collection, id, ...(opts?.withBlob ? { includeBlob: true } : {}) },
      opts,
      true,
    );
    if (!record) return null;
    if (blobText !== undefined) return { ...record, blob: utf8Encoder.encode(blobText) };
    if (blobB64 !== undefined) return { ...record, blob: base64ToBytes(blobB64) };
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
    return this.queryHeld(JSON.stringify({ ns, collection, query }), opts, true);
  }

  private readonly pages = new HeldPages();

  /**
   * The query, naming the rows still held from its last answer, so that only what
   * changed is sent (PROTOCOL.md "Storage"). `name`: false asks for all of them.
   */
  private async queryHeld(
    key: string,
    opts: StorageCallOptions | undefined,
    name: boolean,
  ): Promise<BackendPage> {
    let account: string | null = null;
    let held: HeldPage | undefined;
    const req: RequestOptions = {
      method: "POST",
      // The rows held are those of the account the request goes out for, whichever
      // token a retry ends up with.
      bodyFor: (token) => {
        account = accountOf(token);
        const last = this.pages.get(account, key);
        held = name ? last : undefined;
        const body = JSON.parse(key);
        // Nobody to keep them for: the plain question.
        if (account === null) return body;
        return {
          ...body,
          held: held ? { epoch: held.epoch, syncIds: held.syncIds } : { syncIds: [] },
        };
      },
      ...READ,
      ...(opts?.signal ? { signal: opts.signal } : {}),
    };
    const answer = await this.client.request<QueryAnswer>("/api/v1/storage/query-v2", req);
    const page = this.pages.take(account, key, held, answer);
    if (page) return page;
    // The desktop's proxy puts its own rows into an answer that then no longer says
    // which rows it left out. Ask for all of them.
    if (name) return this.queryHeld(key, opts, false);
    throw new UnifiedError(
      "request_failed",
      `query on "${JSON.parse(key).collection}": rows missing`,
    );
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
    const { limit: _limit, after: _after, select: _select, ...rest } = query;
    const { count } = await this.post<{ count: number }>(
      "/count-v2",
      { ns, collection, query: rest },
      opts,
      true,
    );
    return count;
  }

  async delete(ns: string, collection: string, id: string): Promise<boolean> {
    // In turn: a save still waiting would bring the record back after the delete.
    const { deleted } = await this.inTurn(ns, collection, id, () =>
      this.post<{ deleted: boolean }>("/delete", { ns, collection, id }),
    );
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
    // In turn: a save still waiting would overwrite the restored version.
    return this.inTurn(ns, collection, id, () =>
      this.post<StoredRef>("/revert", { ns, collection, id, version }),
    );
  }
}
