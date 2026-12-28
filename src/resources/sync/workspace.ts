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
import { bytesToBase64 } from "../../core/_internal/base64";
import { Observable } from "../../core/_internal/observable";
import type { Core } from "../../core/core";
import { cpkOf, pkOf } from "../_kv/keys";
import type { SyncedRecordFields } from "../_kv/records";
import { SyncDoc } from "./doc";
import { emit } from "./emit";
import { isEpochMismatch, syncError } from "./errors";
import { LiveSocket } from "./live";
import { nextMetadata } from "./merge";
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

const pageHidden = (): boolean =>
  typeof document !== "undefined" && document.visibilityState === "hidden";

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

function cloneRecord(rec: SyncRecord): SyncRecord {
  return { ...rec, metadata: { ...rec.metadata } };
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
    bytes: bytes === undefined ? undefined : bytesToBase64(bytes),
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
  // pk("ns","collection","id") → highest syncId ever applied locally. Persists
  // across deletes so a delete-echo arriving later via delta is deduped.
  private readonly seenSyncId = new Map<string, number>();
  /** One per `apply()` still out: how each row it touched goes back if it fails. */
  private readonly undos = new Set<Map<string, () => void>>();
  // cpk → collection-change listeners.
  private readonly collectionListeners = new Map<string, Set<() => void>>();
  private readonly statusObs = new Observable<SyncStatus>({ state: "idle" });

  private cursor: string | null = null;
  private bootstrapped = false;
  private running = false;
  private failures = 0;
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
  private readonly live: boolean;
  private socketOpts: { wsBaseUrl?: string; webSocket?: typeof WebSocket };
  private liveSocket: LiveSocket | null = null;
  private releaseLive: (() => void) | null = null;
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
    this.live = opts.live === true;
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
    this.nap.abort();
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.onVisibility);
    }
    this.releaseLive?.();
    this.releaseLive = null;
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
   * documents"). Each call returns a new handle; handles on the same record
   * share the workspace socket and see each other's updates. Call `load()`
   * first and `close()` when done. Opening one opens the live socket.
   */
  doc(ref: DocRef): SyncDoc {
    const d: SyncDoc = new SyncDoc(this.client, this.workspaceId, { ...ref }, this.socket(), () =>
      this.docs.delete(d),
    );
    this.docs.add(d);
    return d;
  }

  /** The workspace's live socket, created on first use. */
  private socket(): LiveSocket {
    if (!this.liveSocket) {
      this.liveSocket = new LiveSocket(this.client, this.workspaceId, this.socketOpts);
      const syncIf = (changed: boolean) => {
        if (changed && this.running) void this.sync().catch(() => {});
      };
      // A poke means records changed somewhere; a (re)connect may have missed some.
      this.liveSocket.onFrame((f) => syncIf(f.type === "poke"));
      this.liveSocket.onConnection(syncIf);
    }
    return this.liveSocket;
  }

  /** A read handle to one `(ns, collection)` within the local view. */
  collection(ns: string, collection: string): SyncCollection {
    const cpk = cpkOf(ns, collection);
    return {
      get: (id: string): SyncRecord | null => {
        const rec = this.getRecord(ns, collection, id);
        return rec ? cloneRecord(rec) : null;
      },
      list: (filter?: SyncListFilter): SyncRecord[] => {
        const rows = this.listCollection(ns, collection).map(cloneRecord);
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
   * to `/apply`, then stamp the server `syncId`/`version`. On any failure —
   * including offline — every touched record is rolled back to its captured
   * pre-image and the typed error is rethrown (no retry queue). A batch the
   * server refused (4xx) also goes to `onRefused`.
   */
  async apply(ops: SyncOp[]): Promise<SyncApplyResult[]> {
    if (ops.length < 1 || ops.length > 200) {
      throw syncError("invalid_input", "apply() expects between 1 and 200 ops");
    }
    // One exact rollback per touched id, captured before its first op.
    const undo = new Map<string, () => void>();
    const touched = new Set<string>();
    for (const op of ops) {
      const { ns, collection, id } = op;
      const pk = pkOf(ns, collection, id);
      if (!undo.has(pk)) {
        const current = this.getRecord(ns, collection, id);
        const record = current && cloneRecord(current);
        const seen = this.seenSyncId.get(pk);
        undo.set(pk, () => {
          if (record) this.setRecord(record);
          else this.removeRecord(ns, collection, id);
          if (seen === undefined) this.seenSyncId.delete(pk);
          else this.seenSyncId.set(pk, seen);
        });
      }
      this.applyOpLocally(op);
      touched.add(cpkOf(ns, collection));
    }
    this.undos.add(undo);
    this.notifyCollections(touched);
    try {
      const res = await this.client.request<ApplyResponse>(this.path("/apply"), {
        method: "POST",
        body: { ops: ops.map(toWireOp) },
        retry: false,
      });
      for (const r of res.results) {
        const rec = this.getRecord(r.ns, r.collection, r.id);
        if (rec) {
          rec.syncId = r.syncId;
          rec.version = r.version;
        }
        // Dedupe the apply-echo that will arrive later via a delta poll.
        this.seenSyncId.set(pkOf(r.ns, r.collection, r.id), r.syncId);
      }
      this.scheduleSnapshotSave();
      this.stir();
      return res.results;
    } catch (err) {
      for (const restore of undo.values()) restore();
      this.notifyCollections(touched);
      const status = (err as { status?: number } | null)?.status ?? 0;
      if (status >= 400 && status < 500) emit(this.refusedListeners, { ops, error: err });
      throw err;
    } finally {
      this.undos.delete(undo);
    }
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
    if (this.live) this.releaseLive = this.socket().retain();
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
    if (pageHidden()) return;
    this.quietMs = this.pollIntervalMs;
    this.nap.abort();
  };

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
    const staleCandidates = new Set(
      this.allLiveRecords().map((r) => pkOf(r.ns, r.collection, r.id)),
    );
    const seenKeys = new Set<string>();
    let res: BootstrapResponse | undefined;
    do {
      res = await this.client.request<BootstrapResponse>(this.path("/bootstrap"), {
        method: "GET",
        query: { cursor: res?.cursor, limit: PAGE_LIMIT },
        retry: false,
      });
      // Track every key the snapshot lists, independent of dedupe (a hydrated
      // row re-listed at its known syncId is a no-op in ingest but must still
      // count as "seen" so reconcile does not drop it).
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
    for (const rec of this.allLiveRecords()) {
      const key = pkOf(rec.ns, rec.collection, rec.id);
      if (candidates.has(key) && !seen.has(key)) {
        if (this.removeRecord(rec.ns, rec.collection, rec.id))
          touched.add(cpkOf(rec.ns, rec.collection));
        this.seenSyncId.delete(key);
      }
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
      // Dedupe: anything we already applied at or beyond this syncId (an
      // apply-echo, or a re-sent row) is a no-op — no store change, no notify.
      if (seen !== undefined && seen >= rec.syncId) continue;
      this.seenSyncId.set(pk, rec.syncId);
      // Newer than what a failing `apply()` would go back to, and the feed won't send it again.
      for (const undo of this.undos) undo.delete(pk);
      const cpk = cpkOf(rec.ns, rec.collection);
      if (rec.deleted) {
        // A tombstone REMOVES the local record entirely. Only notify if it was
        // actually present (a delete of an unknown id is a silent no-op).
        if (this.removeRecord(rec.ns, rec.collection, rec.id)) touched.add(cpk);
      } else {
        this.setRecord(fromWire(rec));
        touched.add(cpk);
      }
      changed = true;
    }
    if (changed) this.stir();
  }

  // ─── Optimistic local mutation (mirrors the server merge in JS) ──────────────

  private applyOpLocally(op: SyncOp): void {
    if (op.delete) {
      this.removeRecord(op.ns, op.collection, op.id);
      return;
    }
    const existing = this.getRecord(op.ns, op.collection, op.id);
    const now = this.timing.now();
    const metadata = nextMetadata(existing?.metadata, op.replace, op.patch);
    const hasBlob =
      op.blobHash !== undefined || op.bytes !== undefined ? true : (existing?.hasBlob ?? false);
    const blobEncoding = op.blobEncoding ?? existing?.blobEncoding;
    const rec: SyncRecord = {
      ns: op.ns,
      collection: op.collection,
      id: op.id,
      metadata,
      version: existing?.version ?? 0,
      deleted: false,
      syncId: existing?.syncId ?? 0,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      hasBlob,
      ...(blobEncoding !== undefined ? { blobEncoding } : {}),
    };
    this.setRecord(rec);
  }

  // ─── Snapshot (debounced save; hydration) ────────────────────────────────────

  private applySnapshot(snap: SyncSnapshot): void {
    this.clearStore();
    for (const rec of snap.records) {
      // Snapshots only carry live records; normalize + seed the dedupe map.
      this.setRecord({ ...rec, deleted: false, metadata: { ...rec.metadata } });
      this.seenSyncId.set(pkOf(rec.ns, rec.collection, rec.id), rec.syncId);
    }
    this.cursor = snap.cursor ?? null;
    // With a saved cursor we resume via delta (skip bootstrap); without one we
    // still need a full bootstrap.
    this.bootstrapped = this.cursor !== null;
  }

  private scheduleSnapshotSave(): void {
    if (!this.backend) return;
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
    const bytes = encodeSnapshot(
      this.workspaceId,
      this.cursor,
      this.allLiveRecords(),
      this.timing.now(),
    );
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

  private getRecord(ns: string, collection: string, id: string): SyncRecord | undefined {
    return this.store.get(cpkOf(ns, collection))?.get(id);
  }

  private setRecord(rec: SyncRecord): void {
    const cpk = cpkOf(rec.ns, rec.collection);
    let m = this.store.get(cpk);
    if (!m) {
      m = new Map();
      this.store.set(cpk, m);
    }
    m.set(rec.id, rec);
  }

  private removeRecord(ns: string, collection: string, id: string): boolean {
    return this.store.get(cpkOf(ns, collection))?.delete(id) ?? false;
  }

  private listCollection(ns: string, collection: string): SyncRecord[] {
    return [...(this.store.get(cpkOf(ns, collection))?.values() ?? [])];
  }

  private allLiveRecords(): SyncRecord[] {
    return [...this.store.values()].flatMap((m) => [...m.values()]);
  }

  private clearStore(): void {
    this.store.clear();
    this.seenSyncId.clear();
    for (const undo of this.undos) undo.clear();
  }

  // ─── Subscriber notification ─────────────────────────────────────────────────

  private notifyCollections(touched: Set<string>): void {
    for (const cpk of touched) this.fireCollection(cpk);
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
