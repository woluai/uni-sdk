// In-memory StorageBackend. Used by tests and as an explicit opt-in backend
// when no server is available. Not persistent — everything is lost on reload.
//
// It is a CONFORMANCE TWIN of the cloud backend, not a convenience mock: the
// predicate semantics, the null-stripping write path, the id tiebreak, the page
// clamps, and the keyset cursor all mirror unified-api exactly (see
// predicate.ts). A JS-flavoured shortcut here would make every test that runs
// against it lie about production.
import { cpkOf, pkOf } from "../_kv/keys";
import { MemoryGrantStore } from "../_kv/sharing";
import { storageError, throwIfAborted } from "./errors";
import { clampPage, compareValues, cursorForRow, decodeCursor, matchesWhere } from "./predicate";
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

/**
 * Mirror of Postgres `jsonb_strip_nulls`, which the server's write RPC applies
 * to every metadata patch. Without it "stored null" and "absent key" would be
 * distinguishable here but not in the cloud, and `{ exists: false }` /
 * `where: { x: null }` would disagree between the two backends.
 * Like Postgres, it strips null OBJECT members and does not touch arrays.
 */
function stripNulls(value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (v === null || v === undefined) continue;
    out[k] =
      v && typeof v === "object" && !Array.isArray(v) && v.constructor === Object
        ? stripNulls(v as Record<string, unknown>)
        : v;
  }
  return out;
}

/** unified-api's cap on `select`. */
const MAX_SELECT = 32;

/** One kept state of a record: the live one, or a version snapshot. */
interface Stored {
  record: BackendRecord;
  bytes: Uint8Array | undefined;
}

export interface MemoryBackendOptions {
  /**
   * Share this grant table with `FakeSyncServer` / other SDK clients in the
   * same local host process. Omit to create a private table.
   */
  grants?: MemoryGrantStore;
}

export class MemoryBackend implements StorageBackend {
  readonly name = "memory";
  /** Local grant table shared with any SDK that injects this same backend. */
  readonly grants: MemoryGrantStore;

  private readonly objects = new Map<string, Stored & { cpk: string }>();
  /** Record key → version → snapshot. */
  private readonly versions = new Map<string, Map<number, Stored>>();

  constructor(opts: MemoryBackendOptions = {}) {
    this.grants = opts.grants ?? new MemoryGrantStore();
  }

  available(): boolean {
    return true;
  }

  ensureCollection(): Promise<void> {
    return Promise.resolve();
  }

  put(req: PutReq): Promise<StoredRef> {
    const now = Date.now();
    const metadata = stripNulls(req.metadata);
    const pk = pkOf(req.ns, req.collection, req.id);
    const head = this.objects.get(pk)?.record;
    const current = head?.version ?? 0;
    if (req.expectVersion !== undefined && current !== req.expectVersion) {
      return Promise.reject(
        storageError("conflict", `"${req.id}" is at version ${current}, not ${req.expectVersion}`),
      );
    }
    const record: BackendRecord = {
      id: req.id,
      metadata,
      version: current + 1,
      createdAt: head?.createdAt ?? now,
      updatedAt: now,
      hasBlob: req.blob !== undefined,
      ...(req.blobEncoding ? { blobEncoding: req.blobEncoding } : {}),
    };
    const bytes = req.blob?.slice();
    this.objects.set(pk, { cpk: cpkOf(req.ns, req.collection), record, bytes });
    if (req.versioned) {
      const history = this.versions.get(pk) ?? new Map<number, Stored>();
      history.set(record.version, { record: { ...record, createdAt: now }, bytes });
      this.versions.set(pk, history);
    }
    return Promise.resolve({ id: req.id, version: record.version, updatedAt: now });
  }

  patch(
    ns: string,
    collection: string,
    id: string,
    fields: Record<string, unknown>,
  ): Promise<StoredRef | null> {
    const pk = pkOf(ns, collection, id);
    const row = this.objects.get(pk);
    if (!row) return Promise.resolve(null);
    const set = Object.entries(fields).filter(([, v]) => v !== undefined);
    const metadata = stripNulls({ ...row.record.metadata, ...Object.fromEntries(set) });
    const version = row.record.version + 1;
    const record = { ...row.record, metadata, version, updatedAt: Date.now() };
    this.objects.set(pk, { ...row, record });
    return Promise.resolve({ id, version, updatedAt: record.updatedAt });
  }

  get(
    ns: string,
    collection: string,
    id: string,
    opts?: StorageCallOptions,
  ): Promise<BackendRecord | null> {
    throwIfAborted(opts?.signal, `get on "${collection}"`);
    const row = this.objects.get(pkOf(ns, collection, id));
    return Promise.resolve(row ? { ...row.record } : null);
  }

  private matching(ns: string, collection: string, q: BackendQuery): BackendRecord[] {
    const cpk = cpkOf(ns, collection);
    return [...this.objects.values()]
      .filter((row) => row.cpk === cpk && matchesWhere(row.record.metadata, q.where))
      .map((row) => row.record);
  }

  query(
    ns: string,
    collection: string,
    q: BackendQuery,
    opts?: StorageCallOptions,
  ): Promise<BackendPage> {
    throwIfAborted(opts?.signal, `query on "${collection}"`);
    const field = q.orderBy?.field;
    const type = q.orderBy?.type;
    const dir = q.orderBy?.dir === "desc" ? -1 : 1;
    const sortValue = (r: BackendRecord) => (field ? r.metadata[field] : undefined);
    const compare = (a: unknown, b: unknown) => compareValues(a, b, type) * dir;
    const rows = this.matching(ns, collection, q);

    // `id` ascending is ALWAYS the final tiebreak (and the sole key when there
    // is no orderBy) — same as the server, and what makes the keyset stable.
    rows.sort(
      (a, b) => compare(sortValue(a), sortValue(b)) || (a.id === b.id ? 0 : a.id < b.id ? -1 : 1),
    );

    let page = rows;
    if (q.after) {
      const cursor = decodeCursor(q.after);
      // `cursor.o` is absent when the row the previous page ended on had no
      // value for `field` — i.e. it was in the null block. `compareValues`
      // already ranks `undefined` the same way it ranks a stored null (the
      // largest value), so passing it straight through reproduces the
      // server's resume rule with no special case: ascending, the null
      // block is the tail, so only later null-block rows (by id) remain;
      // descending, the null block is the head, so every non-null row is
      // still ahead PLUS later null-block rows (by id).
      page = rows.filter((r) => {
        const c = field ? compare(r.metadata[field], cursor.o) : 0;
        return c > 0 || (c === 0 && r.id > cursor.i);
      });
    }

    const select = q.select;
    if (select && (select.length === 0 || select.length > MAX_SELECT)) {
      return Promise.reject(
        storageError("invalid_input", `select takes 1 to ${MAX_SELECT} fields`),
      );
    }
    const pick = (record: BackendRecord): BackendRecord => {
      if (!select) return { ...record };
      const metadata = Object.fromEntries(
        select.filter((f) => record.metadata[f] !== undefined).map((f) => [f, record.metadata[f]]),
      );
      return { ...record, metadata };
    };

    const limit = clampPage(q.limit);
    const slice = page.slice(0, limit);
    const last = slice.at(-1);
    return Promise.resolve({
      records: slice.map(pick),
      ...(page.length > limit && last
        ? { nextCursor: cursorForRow(sortValue(last), last.id) }
        : {}),
    });
  }

  count(
    ns: string,
    collection: string,
    q: BackendQuery,
    opts?: StorageCallOptions,
  ): Promise<number> {
    throwIfAborted(opts?.signal, `count on "${collection}"`);
    return Promise.resolve(this.matching(ns, collection, q).length);
  }

  delete(ns: string, collection: string, id: string): Promise<boolean> {
    const pk = pkOf(ns, collection, id);
    this.versions.delete(pk);
    return Promise.resolve(this.objects.delete(pk));
  }

  readBlob(
    ns: string,
    collection: string,
    id: string,
    opts?: StorageCallOptions,
  ): Promise<Uint8Array | null> {
    throwIfAborted(opts?.signal, `readBlob on "${collection}"`);
    const bytes = this.objects.get(pkOf(ns, collection, id))?.bytes;
    return Promise.resolve(bytes?.slice() ?? null);
  }

  listVersions(ns: string, collection: string, id: string): Promise<BackendVersion[]> {
    const history = this.versions.get(pkOf(ns, collection, id))?.values() ?? [];
    const out = Array.from(history, ({ record: { version, createdAt, hasBlob } }) => ({
      version,
      createdAt,
      hasBlob,
    }));
    return Promise.resolve(out.sort((a, b) => b.version - a.version));
  }

  getVersion(
    ns: string,
    collection: string,
    id: string,
    version: number,
  ): Promise<BackendRecord | null> {
    const v = this.versions.get(pkOf(ns, collection, id))?.get(version);
    return Promise.resolve(v ? { ...v.record } : null);
  }

  readVersionBlob(
    ns: string,
    collection: string,
    id: string,
    version: number,
  ): Promise<Uint8Array | null> {
    const v = this.versions.get(pkOf(ns, collection, id))?.get(version);
    return Promise.resolve(v?.bytes?.slice() ?? null);
  }

  async revert(ns: string, collection: string, id: string, version: number): Promise<StoredRef> {
    const v = this.versions.get(pkOf(ns, collection, id))?.get(version);
    if (!v) throw storageError("not_found", `version ${version} not found for "${id}"`);
    const { metadata, blobEncoding } = v.record;
    return this.put({
      ns,
      collection,
      id,
      metadata,
      versioned: true,
      ...(v.bytes !== undefined ? { blob: v.bytes.slice() } : {}),
      ...(blobEncoding ? { blobEncoding } : {}),
    });
  }
}
