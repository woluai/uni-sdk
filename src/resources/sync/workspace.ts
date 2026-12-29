// `WorkspaceSync` — the per-workspace sync engine. It keeps an in-memory
// materialized view (nested `ns → collection → id` maps) fresh against
// unified-api's `/api/v1/sync/*`: hydrate from a local snapshot (if a backend is
// injected) → catch up (bootstrap or delta) → poll deltas. Writes are
// OPTIMISTIC (applied locally, then POSTed, rolled back on failure). Offline is
// read-only by platform decision — a failed apply is never queued for retry; one
// the server refused is handed back to the app (`onRefused`).
//
// Every request goes through the client's own dispatcher (`client.request`), so
// auth headers, the typed error hierarchy, and the 401→refresh retry come for
// free — the engine never re-implements transport. Transport-level retry is
// disabled per request (`retry: false`) because the engine owns its own poll
// backoff.
import { stableStringify } from "../../core/_internal/cache";
import { Observable } from "../../core/_internal/observable";
import type { Core } from "../../core/core";
import { cpkOf, pkOf, refOf } from "../_kv/keys";
import type { SyncedRecordFields } from "../_kv/records";
import { SyncDoc } from "./doc";
import { emit } from "./emit";
import { isEpochMismatch, syncError } from "./errors";
import { type LiveSocketOptions, pageHidden } from "./live";
import { nextMetadata, stripNulls } from "./merge";
import { type SyncSnapshot, decodeSnapshot, encodeSnapshot } from "./snapshot";
import type {
  DocRef,
  SnapshotBackend,
  SyncApplyResult,
  SyncCollection,
  SyncListFilter,
  SyncOp,
  SyncRecord,
  SyncState,
  SyncStatus,
  SyncStatusObservable,
  WorkspaceSyncOptions,
} from "./types";

// ─── Tuning ────────────────────────────────────────────────────────────────
const PAGE_LIMIT = 500;
const SNAPSHOT_DEBOUNCE_MS = 2000;
const BACKOFF_CAP_MS = 60_000;
const DEFAULT_POLL_MS = 5000;
const MIN_POLL_MS = 1000;
const OFFLINE_AFTER_FAILURES = 2;

// ─── Injectable timing (real timers by default; tests pass a capturing one) ──
export interface SyncTiming {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export const defaultTiming: SyncTiming = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise<void>((resolve) => {
      if (signal?.aborted) return resolve();
      const t = setTimeout(resolve, ms);
      signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(t);
          resolve();
        },
        { once: true },
      );
    }),
};

// ─── Wire shapes (internal) ──────────────────────────────────────────────────
// A record as `/bootstrap` and `/delta` return it — the shared sync record
// field set, verbatim.
type WireRecord = SyncedRecordFields;
interface BootstrapResponse {
  records: WireRecord[];
  cursor: string;
  complete: boolean;
}
interface DeltaResponse {
  records: WireRecord[];
  cursor: string;
  hasMore: boolean;
}
interface ApplyResponse {
  results: SyncApplyResult[];
}

function fromWire(rec: WireRecord): SyncRecord {
  return {
    ns: rec.ns,
    collection: rec.collection,
    id: rec.id,
    metadata: { ...(rec.metadata ?? {}) },
    version: rec.version,
    deleted: false,
    syncId: rec.syncId,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
    hasBlob: rec.hasBlob,
    ...(rec.blobEncoding !== undefined ? { blobEncoding: rec.blobEncoding } : {}),
  };
}

/** One op of an `apply()`, until the server's row has it or it failed. */
interface Edit {
  op: SyncOp;
  at: number;
  /** The `syncId` of the answer. */
  syncId?: number;
  /** Its answer can't be placed against the row here, which was loaded anew since it was sent. */
  stale?: boolean;
}

/** A row with edits the server has not answered, the first of them first. */
interface EditedRow {
  /** The row without them. */
  stored: SyncRecord | undefined;
  edits: Edit[];
}

/** `rec` as `edit` leaves it (mirrors the server merge in JS). */
function withEdit(rec: SyncRecord | undefined, { op, at }: Edit): SyncRecord | undefined {
  if (op.delete) return undefined;
  // `replace` leaves nothing of the row, its blob included.
  const blob = op.replace ? undefined : rec;
  const blobEncoding = op.blobEncoding ?? blob?.blobEncoding;
  return {
    ns: op.ns,
    collection: op.collection,
    id: op.id,
    metadata: nextMetadata(rec?.metadata, op.replace, op.patch),
    version: rec?.version ?? 0,
    deleted: false,
    syncId: rec?.syncId ?? 0,
    createdAt: rec?.createdAt ?? at,
    updatedAt: at,
    hasBlob: op.blobHash !== undefined || (blob?.hasBlob ?? false),
    ...(blobEncoding !== undefined ? { blobEncoding } : {}),
  };
}

function sameRow(a: SyncRecord | undefined, b: SyncRecord | undefined): boolean {
  const [x, y] = [a, b].map(
    (r) => r && stableStringify([r.version, r.hasBlob, r.blobEncoding ?? null, r.metadata]),
  );
  return x === y;
}

/** The bucket of the row `pk`. */
function collectionOf(pk: string): string {
  const [ns, collection] = refOf(pk);
  return cpkOf(ns, collection);
}

function cloneRecord(rec: SyncRecord): SyncRecord {
  return { ...rec, metadata: stripNulls(rec.metadata) }; // it has none: this is the copy
}

function toWireOp(op: SyncOp): Record<string, unknown> {
  const { ns, collection, id, replace, bytes } = op;
  // Spread order is the body's key order; `JSON.stringify` drops the undefined ones.
  return {
    ns,
    collection,
    id,
    ...(op.patch !== undefined ? { patch: op.patch } : {}),
    // The server wire models `replace` as a BOOLEAN flag with the replacement
    // metadata riding in `patch` (app_objects_apply casts `op->>'replace'` to
    // boolean and, when true, sets metadata = strip(patch)). The SDK's ergonomic
    // `SyncOp.replace` is the object itself, so translate here — emitting the
    // object verbatim makes the RPC throw `invalid input syntax for type boolean`.
    ...(replace !== undefined ? { replace: true, patch: replace } : {}),
    delete: op.delete,
    blob_hash: op.blobHash,
    blob_encoding: op.blobEncoding,
    bytes,
  };
}

/**
 * A live-first sync engine for one workspace. Obtain via
 * `sdk.sync.workspace(workspaceId, opts)` (which caches one instance per id).
 */
export class WorkspaceSync {
  /** Observable engine status. Mirrors the `session`-style get/subscribe shape. */
  readonly status: SyncStatusObservable;

  private readonly pollIntervalMs: number;
  // Local materialized view: cpk("ns","collection") → id → record. Only LIVE
  // records are stored (a tombstone removes the entry).
  private readonly store = new Map<string, Map<string, SyncRecord>>();
  // pk("ns","collection","id") → the syncId up to which the feed has nothing new for
  // this row. Kept across deletes.
  private readonly seenSyncId = new Map<string, number>();
  /** pk → the rows with an edit out. The view has them with their edits. */
  private readonly edited = new Map<string, EditedRow>();
  /**
   * Rows that are the last one the feed sent plus our own accepted edits. Another
   * device's change may be in between, and the feed sends a row only once, at its
   * newest syncId, so the one it sends next is always taken.
   */
  private readonly guessed = new Set<string>();
  // cpk → collection-change listeners.
  private readonly collectionListeners = new Map<string, Set<() => void>>();
  private readonly statusObs = new Observable<SyncStatus>({ state: "idle" });

  private cursor: string | null = null;
  private bootstrapped = false;
  private running = false;
  private failures = 0;
  private stopped = false;
  private startPromise: Promise<void> | null = null;
  private syncInflight: Promise<void> | null = null;
  private loopPromise: Promise<void> | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  /** Ends the poll loop's current wait. */
  private nap = new AbortController();
  /** The next wait after a poll: doubles while polls bring nothing. */
  private quietMs: number;
  /** Something changed during the wait, so it is a short one after all. */
  private stirred = false;
  private readonly refusedListeners = new Set<
    (refused: { ops: SyncOp[]; error: unknown }) => void
  >();
  private readonly socketOpts: LiveSocketOptions;
  private readonly docs = new Set<SyncDoc>();

  constructor(
    private readonly client: Core,
    private readonly workspaceId: string,
    private readonly backend: SnapshotBackend | null = null,
    opts: WorkspaceSyncOptions = {},
    private readonly timing: SyncTiming = defaultTiming,
  ) {
    this.pollIntervalMs = Math.max(MIN_POLL_MS, opts.pollIntervalMs ?? DEFAULT_POLL_MS);
    this.quietMs = this.pollIntervalMs;
    this.socketOpts = {
      ...(opts.wsBaseUrl !== undefined ? { wsBaseUrl: opts.wsBaseUrl } : {}),
      ...(opts.webSocket !== undefined ? { webSocket: opts.webSocket } : {}),
    };
    this.status = this.statusObs;
  }

  // ─── Public API ────────────────────────────────────────────────────────────

  /**
   * Start the engine. Resolves once local hydration (from a snapshot, if a
   * backend is present) has been applied and rows are synchronously readable via
   * `collection().list()/get()`. Catch-up (delta or bootstrap) and polling
   * continue in the BACKGROUND after this resolves ("hydrate-then-delta").
   */
  start(): Promise<void> {
    this.startPromise ??= this.doStart();
    return this.startPromise;
  }

  /**
   * Stop polling and (if a backend is present) flush a final snapshot
   * synchronously. Safe to call more than once.
   */
  async stop(): Promise<void> {
    this.running = false;
    this.stopped = true;
    this.nap.abort();
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.onVisibility);
    }
    for (const d of [...this.docs]) d.close();
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this.backend) {
      try {
        await this.flushSnapshot();
      } catch {
        // A final-save failure must not throw out of stop().
      }
    }
  }

  /**
   * Force a catch-up now (bootstrap if not yet done, then drain deltas to head).
   * Single-flighted with the background poller. Throws the SDK's typed error on
   * failure (an epoch mismatch is handled internally: state is discarded and a
   * re-bootstrap runs).
   */
  sync(): Promise<void> {
    this.syncInflight ??= this.runCatchUp().finally(() => {
      this.syncInflight = null;
    });
    return this.syncInflight;
  }

  /**
   * A handle on the document log for one record (PROTOCOL.md "Sync
   * documents"). Each call returns a new handle with its own live socket. Call
   * `load()` first and `close()` when done.
   */
  doc(ref: DocRef): SyncDoc {
    const d: SyncDoc = new SyncDoc(this.client, this.workspaceId, { ...ref }, this.socketOpts, () =>
      this.docs.delete(d),
    );
    this.docs.add(d);
    return d;
  }

  /** A read handle to one `(ns, collection)` within the local view. */
  collection(ns: string, collection: string): SyncCollection {
    const cpk = cpkOf(ns, collection);
    return {
      get: (id: string): SyncRecord | null => {
        const rec = this.store.get(cpk)?.get(id);
        return rec ? cloneRecord(rec) : null;
      },
      list: (filter?: SyncListFilter): SyncRecord[] => {
        const rows = [...(this.store.get(cpk)?.values() ?? [])].map(cloneRecord);
        const where = filter?.where;
        // A purely local read model with a much smaller filter contract than
        // `sdk.storage`'s predicates (compiled to SQL), so plain JS strict
        // equality on purpose rather than mirroring Postgres semantics.
        return where
          ? rows.filter((r) => Object.keys(where).every((k) => r.metadata[k] === where[k]))
          : rows;
      },
      subscribe: (listener: () => void): (() => void) => {
        const set = this.collectionListeners.get(cpk) ?? new Set();
        this.collectionListeners.set(cpk, set);
        set.add(listener);
        return () => {
          set.delete(listener);
        };
      },
    };
  }

  /**
   * Optimistically apply a batch of 1..200 ops: mirror the expected result into
   * the local view (and notify subscribers) BEFORE the network round-trip, POST
   * to `/apply`. On any failure — including offline — the batch is taken off the
   * local view again, which leaves the server's newest rows and the other edits
   * still out, and the typed error is rethrown (no retry queue). A batch the
   * server refused (4xx) also goes to `onRefused`.
   */
  async apply(ops: SyncOp[]): Promise<SyncApplyResult[]> {
    if (ops.length < 1 || ops.length > 200) {
      throw syncError("invalid_input", "apply() expects between 1 and 200 ops");
    }
    // As the server gets them, and the caller may go on changing what it passed.
    const sent = JSON.parse(JSON.stringify(ops)) as SyncOp[];
    const at = this.timing.now();
    const mine = new Map<Edit, string>();
    for (const op of sent) {
      const pk = pkOf(op.ns, op.collection, op.id);
      const current = this.getRecord(pk);
      const row = this.edited.get(pk) ?? { stored: current, edits: [] };
      const edit: Edit = { op, at };
      row.edits.push(edit);
      this.edited.set(pk, row);
      this.setRecord(pk, withEdit(current, edit));
      mine.set(edit, pk);
    }
    const pks = new Set(mine.values());
    this.notifyRows(pks);
    try {
      const res = await this.client.request<ApplyResponse>(this.path("/apply"), {
        method: "POST",
        body: { ops: sent.map(toWireOp) },
        retry: false,
      });
      const { results } = res;
      for (const [i, edit] of [...mine.keys()].entries()) {
        edit.syncId = results[i]?.syncId ?? 0;
        // One result per op, in order: with any other number there is no telling whose they are.
        if (results.length !== sent.length) edit.stale = true;
      }
      this.notifyRows([...pks].filter((pk) => this.settle(pk)));
      this.scheduleSnapshotSave();
      if ([...mine.keys()].some((edit) => edit.stale)) this.pollNow();
      else this.stir();
      return results;
    } catch (err) {
      for (const pk of pks) {
        const row = this.edited.get(pk);
        if (row) row.edits = row.edits.filter((edit) => !mine.has(edit));
        this.settle(pk);
      }
      this.notifyRows(pks);
      const status = (err as { status?: number } | null)?.status ?? 0;
      if (status >= 400 && status < 500) emit(this.refusedListeners, { ops, error: err });
      // It may be stored all the same: the next poll says.
      else this.stir();
      throw err;
    }
  }

  /**
   * Some edit of this row was answered or failed: put the accepted ones into the
   * stored row, up to the first still out, and show the result. True when one was
   * left out, so that the view may have changed.
   */
  private settle(pk: string): boolean {
    const row = this.edited.get(pk);
    if (!row) return false;
    let leftOut = false;
    for (let edit = row.edits[0]; edit?.syncId !== undefined; edit = row.edits[0]) {
      row.edits.shift();
      const seen = this.seenSyncId.get(pk) ?? -1;
      // It changed nothing: the server answers with the row's own syncId, and its version stays.
      if (row.stored?.syncId === edit.syncId) continue;
      // The feed's row has it already, and maybe what came after.
      if (edit.stale || (seen >= edit.syncId && !this.guessed.has(pk))) {
        leftOut = true;
        continue;
      }
      const next = withEdit(row.stored, edit);
      row.stored = next && { ...next, version: next.version + 1, syncId: edit.syncId };
      this.guessed.add(pk);
      this.seenSyncId.set(pk, Math.max(seen, edit.syncId - 1));
    }
    this.setStored(pk, row.stored);
    if (!row.edits.length) this.edited.delete(pk);
    return leftOut;
  }

  /** The server's row is now `stored`; edits still out stay on top of it. */
  private setStored(pk: string, stored: SyncRecord | undefined): void {
    const row = this.edited.get(pk);
    if (row) row.stored = stored;
    this.setRecord(pk, row ? row.edits.reduce(withEdit, stored) : stored);
  }

  /**
   * Told of every `apply()` batch the server refused (4xx), with its ops and the
   * error: the local view no longer has them, so whoever listens is the one to
   * keep, show or resend the edit. `apply()` rejects as well. Returns an
   * unsubscribe function.
   */
  onRefused(listener: (refused: { ops: SyncOp[]; error: unknown }) => void): () => void {
    this.refusedListeners.add(listener);
    return () => {
      this.refusedListeners.delete(listener);
    };
  }

  // ─── Startup + polling ───────────────────────────────────────────────────────

  private async doStart(): Promise<void> {
    this.running = true;
    if (this.backend) {
      this.setStatus({ state: "hydrating" });
      try {
        const bytes = await this.backend.load(this.workspaceId);
        if (bytes) {
          const snap = decodeSnapshot(bytes, this.workspaceId);
          if (snap) this.applySnapshot(snap);
        }
      } catch {
        // A corrupt/failed snapshot load is treated as "no snapshot" — never
        // throw out of start() over local persistence.
      }
    }
    // Stopped while the snapshot loaded.
    if (!this.running) return;
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.onVisibility);
    }
    // Hydration is done and rows are synchronously readable. Kick off the
    // background catch-up + poll loop WITHOUT awaiting it.
    this.loopPromise = this.pollLoop();
  }

  /**
   * Poll, wait, repeat. The wait after a poll starts at `pollIntervalMs` and
   * doubles to 60 s while nothing changes; a change or a local write starts it
   * over, counted from that poll: writes in a row bring the next poll nearer, and
   * never put it off. No polls while the page is hidden, and one as soon as it is
   * shown.
   */
  private async pollLoop(): Promise<void> {
    let backoff = this.pollIntervalMs;
    while (this.running) {
      // Capture BEFORE the sync: a successful catch-up runs bootstrap(), which
      // moves the state to `bootstrapping`, so reading the state afterwards
      // would miss that we were recovering from `offline`.
      const wasOffline = this.statusObs.get().state === "offline";
      let ok = false;
      try {
        await this.sync();
        ok = true;
      } catch (err) {
        this.recordFailure(err);
      }
      if (!this.running) break;
      if (ok) {
        this.failures = 0;
        this.setStatus({ state: "live", lastSyncAt: this.timing.now() });
        backoff = this.pollIntervalMs;
        // On recovery, poll again immediately instead of waiting out the interval.
        await this.rest(wasOffline ? 0 : this.nextQuiet());
      } else {
        const delay = backoff;
        backoff = this.doubled(backoff);
        await this.rest(delay);
      }
    }
  }

  private doubled(ms: number): number {
    return Math.min(ms * 2, Math.max(BACKOFF_CAP_MS, this.pollIntervalMs));
  }

  private nextQuiet(): number {
    const ms = this.quietMs;
    this.quietMs = this.doubled(ms);
    return ms;
  }

  /** Wait `ms`, then for as long as the page is hidden. */
  private async rest(ms: number): Promise<void> {
    const from = this.timing.now();
    let wait = ms;
    this.stirred = false;
    do {
      if (this.stirred) wait = Math.min(wait, this.nextQuiet());
      this.stirred = false;
      const { signal } = (this.nap = new AbortController());
      if (pageHidden()) {
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
      } else {
        // What is left of it. Never more than all of it, should the clock have been set back.
        const left = from + wait - this.timing.now();
        await this.timing.sleep(Math.min(wait, Math.max(0, left)), signal);
      }
    } while (this.running && (this.stirred || pageHidden()));
  }

  /** Something changed, here or on the server: more may follow, so polls come at the base interval again. */
  private stir(): void {
    this.quietMs = this.pollIntervalMs;
    this.stirred = true;
    this.nap.abort();
  }

  private readonly onVisibility = (): void => {
    if (!pageHidden()) this.pollNow();
  };

  private pollNow(): void {
    this.quietMs = this.pollIntervalMs;
    this.nap.abort();
  }

  private recordFailure(err: unknown): void {
    this.failures += 1;
    if (this.failures >= OFFLINE_AFTER_FAILURES) {
      this.setStatus({ state: "offline", error: err });
    }
  }

  // ─── Catch-up (bootstrap / delta / epoch reset) ──────────────────────────────

  private async runCatchUp(): Promise<void> {
    const touched = new Set<string>();
    try {
      if (!this.bootstrapped) await this.bootstrap(touched);
      await this.deltaDrain(touched);
    } catch (err) {
      if (!isEpochMismatch(err)) throw err;
      // Epoch reset: discard ALL local state, wipe the snapshot, re-bootstrap,
      // and notify every active subscriber once the fresh state is in.
      this.clearStore();
      if (this.backend) {
        try {
          await this.backend.clear(this.workspaceId);
        } catch {
          // Best-effort clear — an unremovable snapshot is superseded by the
          // save that follows the re-bootstrap.
        }
      }
      this.cursor = null;
      this.bootstrapped = false;
      const reset = new Set<string>();
      await this.bootstrap(reset);
      await this.deltaDrain(reset);
      this.notifyAllSubscribers();
      this.scheduleSnapshotSave();
      return;
    }
    this.notifyCollections(touched);
    this.scheduleSnapshotSave();
  }

  private async bootstrap(touched: Set<string>): Promise<void> {
    this.setStatus({ state: "bootstrapping" });
    // Reconcile-on-complete: rows already present locally when a FULL bootstrap
    // begins (hydrated from a snapshot that had no resumable delta cursor) are
    // "stale candidates". Bootstrap returns only LIVE rows and never tombstones,
    // so any pre-existing row the complete snapshot never re-lists was deleted
    // server-side while we were away — drop it once the whole snapshot is seen.
    // Rows created locally DURING the bootstrap (e.g. an optimistic apply, whose
    // syncId is above the snapshot ceiling) are NOT candidates and are kept.
    const staleCandidates = new Set([...this.viewKeys(), ...this.edited.keys()]);
    // Whatever a full read lists is taken. It has no epoch to go by, and syncIds from before
    // a restored database say nothing about the ones it has now.
    this.seenSyncId.clear();
    for (const pk of staleCandidates) this.guessed.add(pk);
    const seenKeys = new Set<string>();
    let res: BootstrapResponse | undefined;
    do {
      res = await this.client.request<BootstrapResponse>(this.path("/bootstrap"), {
        method: "GET",
        query: { cursor: res?.cursor, limit: PAGE_LIMIT },
        retry: false,
      });
      // Every key the snapshot lists, so that reconcile does not drop it.
      for (const rec of res.records) seenKeys.add(pkOf(rec.ns, rec.collection, rec.id));
      this.ingest(res.records, touched);
    } while (!res.complete);
    // On completion the cursor becomes the delta cursor.
    this.cursor = res.cursor;
    this.bootstrapped = true;
    this.reconcileStale(staleCandidates, seenKeys, touched);
  }

  /**
   * Drop pre-existing local rows a completed full bootstrap did not re-list —
   * they were deleted server-side during an offline window (bootstrap carries no
   * tombstone to signal it). Touched collections are recorded for notification.
   */
  private reconcileStale(candidates: Set<string>, seen: Set<string>, touched: Set<string>): void {
    for (const pk of candidates) {
      if (seen.has(pk)) continue;
      const row = this.edited.get(pk);
      // Stored before the rows were read, and gone since, or stored after: the delta then has it.
      for (const edit of row?.edits ?? []) edit.stale = true;
      if (row || this.getRecord(pk)) touched.add(collectionOf(pk));
      this.setStored(pk, undefined);
      this.seenSyncId.delete(pk);
      this.guessed.delete(pk);
    }
  }

  private async deltaDrain(touched: Set<string>): Promise<void> {
    let res: DeltaResponse;
    do {
      res = await this.client.request<DeltaResponse>(this.path("/delta"), {
        method: "GET",
        query: { cursor: this.cursor ?? undefined, limit: PAGE_LIMIT },
        retry: false,
      });
      this.ingest(res.records, touched);
      this.cursor = res.cursor;
    } while (res.hasMore);
  }

  // ─── Ingest + dedupe ─────────────────────────────────────────────────────────

  private ingest(records: WireRecord[], touched: Set<string>): void {
    let changed = false;
    for (const rec of records) {
      const pk = pkOf(rec.ns, rec.collection, rec.id);
      const seen = this.seenSyncId.get(pk);
      // Dedupe: anything we already applied at or beyond this syncId (a re-sent
      // row) is a no-op — no store change, no notify.
      if (seen !== undefined && seen >= rec.syncId) continue;
      this.seenSyncId.set(pk, rec.syncId);
      const stored = rec.deleted ? undefined : fromWire(rec);
      const had = this.getRecord(pk);
      const row = this.edited.get(pk);
      // Our own edits come back as we have them: not news either.
      const echo = this.guessed.delete(pk) && sameRow(row ? row.stored : had, stored);
      this.setStored(pk, stored);
      if (echo) continue;
      // A tombstone REMOVES the local record entirely. Only notify if it was
      // actually present (a delete of an unknown id is a silent no-op).
      if (stored || had) touched.add(collectionOf(pk));
      changed = true;
    }
    if (changed) this.stir();
  }

  // ─── Snapshot (debounced save; hydration) ────────────────────────────────────

  private applySnapshot(snap: SyncSnapshot): void {
    this.clearStore();
    for (const rec of snap.records) {
      // Snapshots only carry live records; normalize + seed the dedupe map.
      const pk = pkOf(rec.ns, rec.collection, rec.id);
      this.setStored(pk, { ...rec, deleted: false, metadata: { ...rec.metadata } });
      this.seenSyncId.set(pk, rec.syncId);
    }
    this.cursor = snap.cursor ?? null;
    // With a saved cursor we resume via delta (skip bootstrap); without one we
    // still need a full bootstrap.
    this.bootstrapped = this.cursor !== null;
  }

  private scheduleSnapshotSave(): void {
    // An answer that arrives after stop() must not bring back what the app has cleared since.
    if (!this.backend || this.stopped) return;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      void this.flushSnapshot();
    }, SNAPSHOT_DEBOUNCE_MS);
  }

  private async flushSnapshot(): Promise<void> {
    if (!this.backend) return;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    // Without the edits still out: the server may refuse them, and no delta would say so.
    const records = [...new Set([...this.viewKeys(), ...this.edited.keys()])].flatMap((pk) => {
      const row = this.edited.get(pk);
      const rec = row ? row.stored : this.getRecord(pk);
      return rec ? [{ ...rec, syncId: this.seenSyncId.get(pk) ?? rec.syncId }] : [];
    });
    const bytes = encodeSnapshot(this.workspaceId, this.cursor, records, this.timing.now());
    await this.backend.save(this.workspaceId, bytes);
  }

  // ─── Status ──────────────────────────────────────────────────────────────────

  private setStatus(next: { state: SyncState; lastSyncAt?: number; error?: unknown }): void {
    const cur = this.statusObs.get();
    const lastSyncAt = next.lastSyncAt ?? cur.lastSyncAt;
    const status: SyncStatus = {
      state: next.state,
      ...(lastSyncAt !== undefined ? { lastSyncAt } : {}),
      // Never carried over from `cur`, so it clears on the next state.
      ...(next.error !== undefined ? { error: next.error } : {}),
    };
    this.statusObs.set(status);
  }

  // ─── In-memory store helpers ────────────────────────────────────────────────

  private getRecord(pk: string): SyncRecord | undefined {
    return this.store.get(collectionOf(pk))?.get(refOf(pk)[2]);
  }

  private setRecord(pk: string, rec: SyncRecord | undefined): void {
    const cpk = collectionOf(pk);
    const id = refOf(pk)[2];
    const rows = this.store.get(cpk) ?? new Map<string, SyncRecord>();
    this.store.set(cpk, rows);
    if (rec) rows.set(id, rec);
    else rows.delete(id);
  }

  private viewKeys(): string[] {
    return [...this.store.values()].flatMap((rows) =>
      [...rows.values()].map((r) => pkOf(r.ns, r.collection, r.id)),
    );
  }

  private clearStore(): void {
    this.store.clear();
    this.seenSyncId.clear();
    this.guessed.clear();
    for (const row of this.edited.values()) {
      row.stored = undefined;
      for (const edit of row.edits) edit.stale = true;
    }
  }

  // ─── Subscriber notification ─────────────────────────────────────────────────

  private notifyCollections(touched: Set<string>): void {
    for (const cpk of touched) this.fireCollection(cpk);
  }

  private notifyRows(pks: Iterable<string>): void {
    this.notifyCollections(new Set([...pks].map(collectionOf)));
  }

  private notifyAllSubscribers(): void {
    for (const cpk of this.collectionListeners.keys()) this.fireCollection(cpk);
  }

  private fireCollection(cpk: string): void {
    emit(this.collectionListeners.get(cpk) ?? []);
  }

  private path(suffix: string): string {
    return `/api/v1/sync/${encodeURIComponent(this.workspaceId)}${suffix}`;
  }
}
