// In-memory implementation of unified-api's `/api/v1/sync/*` endpoints, wired in
// via the SDK's existing transport seam: it exposes a `fetch` implementation you
// pass as `new UnifiedAI({ fetch: server.fetch, token, apiUrl })`. No parallel
// HTTP-mocking mechanism — the same `fetch` option the rest of the test suite
// uses. Used by tests and for host-app local development.
//
// It faithfully models the server's counter semantics: a monotonic per-workspace
// `sync_id`, tombstones in the delta stream, epoch bumping (`bumpEpoch()` makes
// the next bootstrap/delta with an older cursor return 409), and the SAME
// merge/replace/null-strips-key logic as the real server (shared `mergePatch`).
import { bytesToBase64 } from "../../core/_internal/base64";
import { pkOf } from "../_kv/keys";
import type { SyncedRecordFields } from "../_kv/records";
import {
  MemoryGrantStore,
  type NamespaceGrantee,
  type SharingCaller,
  namespaceAccess,
} from "../_kv/sharing";
import { PLAN_FREE_ID } from "../usage";
import { mergePatch } from "./merge";

// A record as the fake server stores it — the shared sync record field set,
// verbatim (tombstones stay in the map with `deleted: true`).
type ServerRecord = SyncedRecordFields;

interface WorkspaceState {
  epoch: number;
  seq: number;
  records: Map<string, ServerRecord>;
  /** Document logs by pk(ns, collection, id) — same rules as app_doc_* RPCs. */
  docs: Map<string, DocLog>;
}

interface DocLog {
  seq: number;
  snapshot: string | null;
  snapshotSeq: number;
  /** seq → base64 bytes, only after snapshotSeq. */
  updates: Map<number, string>;
}

interface FakePeer {
  sock: FakeSocketLike;
  clientId: string;
  workspaceId: string;
  rooms: Set<string>;
  presence: Map<string, unknown>;
}

interface FakeSocketLike {
  deliver(frame: unknown): void;
  drop(): void;
}

const MAX_DOC_UPDATE_BYTES = 262_144;
const MAX_DOC_SNAPSHOT_BYTES = 8_388_608;

function b64Bytes(b64: string): number {
  const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - pad;
}

interface Cursor {
  e: number;
  a: number;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function errorResponse(status: number, code: string): Response {
  return jsonResponse(status, { code, message: code });
}

function encodeCursor(c: Cursor): string {
  return btoa(JSON.stringify(c));
}

function decodeCursor(raw: string): Cursor | null {
  try {
    const c = JSON.parse(atob(raw)) as Partial<Cursor>;
    if (typeof c.e !== "number" || typeof c.a !== "number") return null;
    return { e: c.e, a: c.a };
  } catch {
    return null;
  }
}

export interface FakeSyncServerOptions {
  /** Workspace ids that reject blob ops with 400 `blobs_not_supported_in_shared_workspaces`. */
  sharedWorkspaces?: string[];
  /** Base url the SDK is pointed at (cosmetic; routing is by path). */
  baseUrl?: string;
  /**
   * Caller's `plans.id`. `PLAN_FREE_ID` (0) makes bootstrap/delta/apply
   * return 403 `plan_required`. Omit (default) to leave the caller entitled
   * — existing tests keep working. Local UnifiedApp sets this from the
   * desktop session; it does not call production billing.
   */
  cloudPlanId?: number;
  /**
   * Share this grant table with `MemoryBackend` / `UnifiedAI({ grantStore })`
   * in the same local host process. Omit to create a private table.
   */
  grants?: MemoryGrantStore;
}

/** An in-memory `/api/v1/sync/*` server exposed as a `fetch` implementation. */
export class FakeSyncServer {
  readonly baseUrl: string;
  /** Inspectable grant table (same contract as MemoryBackend.grants). */
  readonly grants: MemoryGrantStore;
  private readonly shared: Set<string>;
  private readonly workspaces = new Map<string, WorkspaceState>();
  // Membership metadata for GET /sync/workspaces (id → {name, kind, role}).
  private readonly meta = new Map<
    string,
    { name: string; kind: "personal" | "team"; role: "owner" | "member" }
  >();
  private failApply = false;
  private offline = false;
  private cloudPlanId: number | undefined;
  /** Number of requests served — for asserting no redundant round-trips. */
  requestCount = 0;
  private readonly peers = new Set<FakePeer>();
  private peerCounter = 0;
  private socketsRefused = false;
  private dropNextAck = false;
  /** Frames the fake socket received, for assertions. */
  readonly socketLog: Array<{ clientId: string; frame: Record<string, unknown> }> = [];
  /**
   * A WebSocket class bound to this server, for
   * `sdk.sync.workspace(id, { webSocket: server.WebSocket })`. Speaks the same
   * frames as unified-api's live hub, asynchronously (one macrotask per hop).
   */
  readonly WebSocket: typeof WebSocket;

  constructor(opts: FakeSyncServerOptions = {}) {
    this.baseUrl = opts.baseUrl ?? "https://fake-sync.test";
    this.shared = new Set(opts.sharedWorkspaces ?? []);
    this.cloudPlanId = opts.cloudPlanId;
    this.grants = opts.grants ?? new MemoryGrantStore();
    this.WebSocket = makeFakeWebSocket(this);
  }

  // ─── Live socket test controls ───────────────────────────────────────────────

  /** Close every open fake socket (as a deploy or network drop would). */
  dropSockets(): void {
    for (const p of [...this.peers]) p.sock.drop();
  }

  /** While on, new fake sockets close immediately (clients fall back to HTTP). */
  refuseSockets(on: boolean): void {
    this.socketsRefused = on;
  }

  /** Store the next socket update, then drop the socket before acking it. */
  dropAfterNextStore(): void {
    this.dropNextAck = true;
  }

  /** Number of open fake sockets. */
  get socketCount(): number {
    return this.peers.size;
  }

  /** A document log's raw state, for assertions. */
  docLog(
    workspaceId: string,
    ns: string,
    collection: string,
    id: string,
  ): {
    seq: number;
    snapshotSeq: number;
    updates: number;
  } | null {
    const log = this.ws(workspaceId).docs.get(pkOf(ns, collection, id));
    return log ? { seq: log.seq, snapshotSeq: log.snapshotSeq, updates: log.updates.size } : null;
  }

  /** @internal — the fake socket's server half. */
  _socketOpen(url: string, sock: FakeSocketLike): FakePeer | null {
    if (this.socketsRefused) return null;
    const parts = new URL(url).pathname.split("/").filter(Boolean);
    const si = parts.indexOf("sync");
    if (si < 0 || parts[si + 2] !== "live") return null;
    const peer: FakePeer = {
      sock,
      clientId: `fake-${++this.peerCounter}`,
      workspaceId: decodeURIComponent(parts[si + 1] ?? ""),
      rooms: new Set(),
      presence: new Map(),
    };
    this.peers.add(peer);
    sock.deliver({ type: "hello", clientId: peer.clientId });
    return peer;
  }

  /** @internal */
  _socketClose(peer: FakePeer): void {
    if (!this.peers.delete(peer)) return;
    for (const key of [...peer.rooms]) this.leaveRoom(peer, key);
  }

  /** @internal */
  _socketMessage(peer: FakePeer, text: string) {
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return peer.sock.deliver({ type: "error", message: "invalid frame" });
    }
    this.socketLog.push({ clientId: peer.clientId, frame });
    const doc = frame.doc as { ns?: string; collection?: string; id?: string } | undefined;
    if (!doc?.ns || !doc.collection || !doc.id)
      return peer.sock.deliver({ type: "error", message: "doc required" });
    const ref = { ns: doc.ns, collection: doc.collection, id: doc.id };
    const key = pkOf(ref.ns, ref.collection, ref.id);
    const room = () =>
      [...this.peers].filter((p) => p.workspaceId === peer.workspaceId && p.rooms.has(key));
    switch (frame.type) {
      case "join": {
        if (peer.rooms.has(key)) return;
        peer.rooms.add(key);
        for (const other of room()) {
          if (other !== peer && other.presence.has(key)) {
            peer.sock.deliver({
              type: "presence",
              doc: ref,
              clientId: other.clientId,
              userId: "fake-user",
              state: other.presence.get(key),
            });
          }
        }
        return;
      }
      case "leave":
        return this.leaveRoom(peer, key);
      case "presence": {
        if (!peer.rooms.has(key)) return;
        const state = frame.state ?? null;
        if (state === null) peer.presence.delete(key);
        else peer.presence.set(key, state);
        for (const other of room()) {
          if (other !== peer)
            other.sock.deliver({
              type: "presence",
              doc: ref,
              clientId: peer.clientId,
              userId: "fake-user",
              state,
            });
        }
        return;
      }
      case "update": {
        const out = this.docAppend(peer.workspaceId, ref, frame.data, frame.expectSeq);
        if ("code" in out) {
          return peer.sock.deliver({
            type: "nack",
            doc: ref,
            ref: frame.ref,
            code: out.code,
            message: out.code,
          });
        }
        this.publishDoc(peer.workspaceId, ref, out.seq, String(frame.data), peer.clientId);
        if (this.dropNextAck) {
          this.dropNextAck = false;
          return peer.sock.drop();
        }
        return peer.sock.deliver({ type: "ack", doc: ref, ref: frame.ref, seq: out.seq });
      }
      default:
        return peer.sock.deliver({ type: "error", message: "unsupported frame" });
    }
  }

  private leaveRoom(peer: FakePeer, key: string): void {
    if (!peer.rooms.delete(key)) return;
    if (!peer.presence.delete(key)) return;
    const [ns, collection, id] = splitPk(key);
    for (const other of this.peers) {
      if (other.workspaceId === peer.workspaceId && other.rooms.has(key)) {
        other.sock.deliver({
          type: "presence",
          doc: { ns, collection, id },
          clientId: peer.clientId,
          userId: "fake-user",
          state: null,
        });
      }
    }
  }

  private publishDoc(
    workspaceId: string,
    ref: { ns: string; collection: string; id: string },
    seq: number,
    data: string,
    origin?: string,
  ): void {
    const key = pkOf(ref.ns, ref.collection, ref.id);
    for (const p of this.peers) {
      if (p.workspaceId === workspaceId && p.rooms.has(key) && p.clientId !== origin) {
        p.sock.deliver({ type: "update", doc: ref, seq, data, origin: origin ?? null });
      }
    }
  }

  private poke(workspaceId: string, syncId: number, ns: string[]): void {
    for (const p of this.peers)
      if (p.workspaceId === workspaceId) p.sock.deliver({ type: "poke", syncId, ns });
  }

  // ─── Document log (mirrors app_doc_append / read / snapshot) ─────────────────

  private docAppend(
    workspaceId: string,
    ref: { ns: string; collection: string; id: string },
    data: unknown,
    expectSeq: unknown,
  ): { seq: number } | { status: number; code: string } {
    if (typeof data !== "string" || !data) return { status: 400, code: "doc_update_empty" };
    if (b64Bytes(data) > MAX_DOC_UPDATE_BYTES) return { status: 413, code: "doc_update_too_large" };
    const ws = this.ws(workspaceId);
    const key = pkOf(ref.ns, ref.collection, ref.id);
    if (ws.records.get(key)?.deleted) return { status: 410, code: "doc_deleted" };
    let log = ws.docs.get(key);
    if (!log)
      ws.docs.set(key, (log = { seq: 0, snapshot: null, snapshotSeq: 0, updates: new Map() }));
    if (typeof expectSeq === "number" && expectSeq !== log.seq)
      return { status: 409, code: "doc_seq_conflict" };
    log.seq += 1;
    log.updates.set(log.seq, data);
    return { seq: log.seq };
  }

  /** Server-side append (bypassing HTTP), broadcast to live rooms like a real write. */
  appendDoc(
    workspaceId: string,
    ns: string,
    collection: string,
    id: string,
    data: Uint8Array,
  ): number {
    const b64 = bytesToBase64(data);
    const out = this.docAppend(workspaceId, { ns, collection, id }, b64, undefined);
    if ("code" in out) throw new Error(out.code);
    this.publishDoc(workspaceId, { ns, collection, id }, out.seq, b64);
    return out.seq;
  }

  private docRoute(
    workspaceId: string,
    rest: string[],
    method: string,
    url: URL,
    init: RequestInit | undefined,
  ): Response {
    if (rest.length < 3) return errorResponse(404, "route_not_found");
    const [ns, collection, id] = rest.slice(0, 3).map((p) => decodeURIComponent(p)) as [
      string,
      string,
      string,
    ];
    const tail = rest[3];
    const ref = { ns, collection, id };
    const ws = this.ws(workspaceId);
    const key = pkOf(ns, collection, id);
    if (tail === undefined && method === "GET") {
      if (this.offline) return errorResponse(503, "unavailable");
      const after = Math.max(0, Number(url.searchParams.get("after") ?? 0) || 0);
      const log = ws.docs.get(key);
      if (!log) return jsonResponse(200, { seq: 0, snapshotSeq: 0, snapshot: null, updates: [] });
      const from = Math.max(after, log.snapshotSeq);
      return jsonResponse(200, {
        seq: log.seq,
        snapshotSeq: log.snapshotSeq,
        snapshot: after < log.snapshotSeq ? log.snapshot : null,
        updates: [...log.updates.entries()]
          .filter(([seq]) => seq > from)
          .sort((a, b) => a[0] - b[0])
          .map(([seq, data]) => ({ seq, data })),
      });
    }
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    } catch {
      return errorResponse(400, "bad_request");
    }
    if (tail === "updates" && method === "POST") {
      if (this.offline) return errorResponse(503, "unavailable");
      const out = this.docAppend(workspaceId, ref, body.data, body.expectSeq);
      if ("code" in out) return errorResponse(out.status, out.code);
      this.publishDoc(
        workspaceId,
        ref,
        out.seq,
        String(body.data),
        typeof body.origin === "string" ? body.origin : undefined,
      );
      return jsonResponse(200, out);
    }
    if (tail === "snapshot" && method === "POST") {
      const data = String(body.data ?? "");
      const seq = Number(body.seq);
      if (b64Bytes(data) > MAX_DOC_SNAPSHOT_BYTES)
        return errorResponse(413, "doc_snapshot_too_large");
      const log = ws.docs.get(key);
      if (!log || !(seq >= 1) || seq > log.seq) return errorResponse(400, "doc_seq_ahead");
      if (seq > log.snapshotSeq) {
        log.snapshot = data;
        log.snapshotSeq = seq;
        for (const s of [...log.updates.keys()]) if (s <= seq) log.updates.delete(s);
      }
      return jsonResponse(200, { snapshotSeq: log.snapshotSeq });
    }
    return errorResponse(404, "route_not_found");
  }

  /** Override the caller's plan for the Pro gate (`0` = Free). */
  setCloudPlanId(id: number | undefined): void {
    this.cloudPlanId = id;
  }

  /** Bump the epoch so the next bootstrap/delta with an older cursor → 409. */
  bumpEpoch(workspaceId: string): void {
    this.ws(workspaceId).epoch += 1;
  }

  /**
   * Register a workspace's membership metadata so it surfaces from
   * `GET /sync/workspaces`. Also materializes the workspace state (so its
   * bootstrap/delta endpoints answer even before any write).
   */
  registerWorkspace(
    workspaceId: string,
    meta: { name?: string; kind?: "personal" | "team"; role?: "owner" | "member" } = {},
  ): void {
    this.ws(workspaceId);
    this.meta.set(workspaceId, {
      name: meta.name ?? workspaceId,
      kind: meta.kind ?? "team",
      role: meta.role ?? "owner",
    });
  }

  /** Directly seed records (bypassing HTTP) for test setup. Advances `sync_id`. */
  seed(
    workspaceId: string,
    records: Array<{
      ns: string;
      collection: string;
      id: string;
      metadata: Record<string, unknown>;
    }>,
  ): void {
    this.applyOps(
      workspaceId,
      records.map((r) => ({ ns: r.ns, collection: r.collection, id: r.id, replace: r.metadata })),
    );
  }

  /** Apply arbitrary wire-shaped ops server-side (bypassing HTTP), advancing `sync_id`. */
  applyOps(workspaceId: string, ops: Array<Record<string, unknown>>): void {
    const ws = this.ws(workspaceId);
    for (const op of ops) this.applyOne(ws, op);
  }

  /** Server-side delete (tombstone) of a record. */
  remove(workspaceId: string, ns: string, collection: string, id: string): void {
    this.applyOne(this.ws(workspaceId), { ns, collection, id, delete: true });
  }

  /** When on, `/apply` returns 500. */
  setApplyFailing(on: boolean): void {
    this.failApply = on;
  }

  /** When on, `/bootstrap` and `/delta` return 503 (simulating a network outage). */
  setOffline(on: boolean): void {
    this.offline = on;
  }

  /** The `fetch` implementation to pass as `new UnifiedAI({ fetch: server.fetch })`. */
  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    this.requestCount += 1;
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(rawUrl, this.baseUrl);
    const parts = url.pathname.split("/").filter(Boolean);
    const si = parts.indexOf("sync");
    if (si < 0) return errorResponse(404, "route_not_found");
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = headerMap(input, init);
    const caller = callerFromHeaders(headers);

    // Discovery: GET /sync/workspaces (no :workspaceId). Checked before the
    // per-workspace routes so the static path wins, matching the real server.
    if (parts.length === si + 2 && parts[si + 1] === "workspaces" && method === "GET") {
      return this.listWorkspaces();
    }

    // Namespace grants (also static — not scoped to a workspace id).
    if (parts.length >= si + 2 && parts[si + 1] === "grants") {
      return this.handleGrants(method, parts.slice(si + 2), init, caller, url);
    }

    if (parts.length < si + 3) return errorResponse(404, "route_not_found");
    const workspaceId = decodeURIComponent(parts[si + 1] ?? "");
    const action = parts[si + 2];

    const gated = this.planGate();
    if (gated) return gated;

    if (action === "bootstrap" && method === "GET") {
      return this.bootstrap(workspaceId, url, caller);
    }
    if (action === "head" && method === "GET") {
      if (this.offline) return errorResponse(503, "unavailable");
      const ws = this.ws(workspaceId);
      return jsonResponse(200, { cursor: encodeCursor({ e: ws.epoch, a: this.maxSyncId(ws) }) });
    }
    if (action === "delta" && method === "GET") {
      return this.delta(workspaceId, url, caller);
    }
    if (action === "apply" && method === "POST") {
      return this.apply(workspaceId, init, caller);
    }
    if (action === "docs") {
      return this.docRoute(workspaceId, parts.slice(si + 3), method, url, init);
    }
    return errorResponse(404, "route_not_found");
  };

  // ─── Routes ──────────────────────────────────────────────────────────────────

  private listWorkspaces(): Response {
    // Every workspace known to the fake (explicitly registered, or materialized
    // via seed/applyOps) surfaces; registered metadata wins, else sane defaults.
    const ids = new Set<string>([...this.meta.keys(), ...this.workspaces.keys()]);
    const workspaces = [...ids].map((id) => {
      const m = this.meta.get(id);
      return { id, name: m?.name ?? id, kind: m?.kind ?? "personal", role: m?.role ?? "owner" };
    });
    return jsonResponse(200, { workspaces });
  }

  private bootstrap(workspaceId: string, url: URL, caller: SharingCaller): Response {
    if (this.offline) return errorResponse(503, "unavailable");
    const ws = this.ws(workspaceId);
    const limit = this.limit(url);
    const cursorRaw = url.searchParams.get("cursor");
    let after = 0;
    if (cursorRaw !== null) {
      const c = decodeCursor(cursorRaw);
      if (!c) return errorResponse(400, "invalid_cursor");
      if (c.e !== ws.epoch) return errorResponse(409, "cursor_epoch_mismatch");
      after = c.a;
    }
    const live = [...ws.records.values()]
      .filter((r) => !r.deleted && r.syncId > after && this.nsVisible(caller, r.ns, "read"))
      .sort((a, b) => a.syncId - b.syncId);
    const page = live.slice(0, limit);
    const complete = live.length <= limit;
    const lastInPage = page[page.length - 1];
    const newAfter = complete ? this.maxSyncId(ws) : (lastInPage?.syncId ?? after);
    return jsonResponse(200, {
      records: page.map(toWire),
      cursor: encodeCursor({ e: ws.epoch, a: newAfter }),
      complete,
    });
  }

  private delta(workspaceId: string, url: URL, caller: SharingCaller): Response {
    if (this.offline) return errorResponse(503, "unavailable");
    const ws = this.ws(workspaceId);
    const limit = this.limit(url);
    const cursorRaw = url.searchParams.get("cursor");
    let after = 0;
    if (cursorRaw !== null) {
      const c = decodeCursor(cursorRaw);
      if (!c) return errorResponse(400, "invalid_cursor");
      if (c.e !== ws.epoch) return errorResponse(409, "cursor_epoch_mismatch");
      after = c.a;
    }
    const ns = url.searchParams.get("ns");
    const thin = url.searchParams.get("thin") === "1";
    const changed = [...ws.records.values()]
      .filter(
        (r) => r.syncId > after && (!ns || r.ns === ns) && this.nsVisible(caller, r.ns, "read"),
      )
      .sort((a, b) => a.syncId - b.syncId);
    const page = changed.slice(0, limit);
    const hasMore = changed.length > limit;
    const lastInPage = page[page.length - 1];
    const newAfter = lastInPage?.syncId ?? after;
    return jsonResponse(200, {
      records: page.map((r) => {
        if (r.deleted) return toTombstone(r);
        const wire = toWire(r);
        if (!thin) return wire;
        const conversationId = (r.metadata as Record<string, unknown>).conversationId;
        return {
          ...wire,
          metadata: typeof conversationId === "string" ? { conversationId } : {},
          hasBlob: false,
        };
      }),
      cursor: encodeCursor({ e: ws.epoch, a: newAfter }),
      hasMore,
    });
  }

  private apply(
    workspaceId: string,
    init: RequestInit | undefined,
    caller: SharingCaller,
  ): Response {
    if (this.failApply) return errorResponse(500, "internal");
    const ws = this.ws(workspaceId);
    let body: { ops?: unknown };
    try {
      body = JSON.parse(String(init?.body ?? "{}")) as { ops?: unknown };
    } catch {
      return errorResponse(400, "bad_request");
    }
    const ops = body.ops;
    if (!Array.isArray(ops) || ops.length < 1 || ops.length > 200) {
      return errorResponse(400, "bad_request");
    }
    const isShared = this.shared.has(workspaceId);
    const results: Array<{
      ns: string;
      collection: string;
      id: string;
      syncId: number;
      version: number;
    }> = [];
    for (const op of ops as Array<Record<string, unknown>>) {
      const ns = String(op.ns ?? "");
      if (!this.nsVisible(caller, ns, "readwrite")) {
        return jsonResponse(403, {
          code: "sync_not_granted",
          message: `no grant to access namespace "${ns}"`,
        });
      }
      if (isShared && (op.blob_hash !== undefined || op.bytes !== undefined)) {
        return errorResponse(400, "blobs_not_supported_in_shared_workspaces");
      }
      // Model the REAL wire faithfully: `replace` is a BOOLEAN flag and the
      // replacement metadata rides in `patch` (app_objects_apply casts
      // `op->>'replace'` to boolean). A non-boolean `replace` is what the real
      // server rejects — mirror that so a client that mis-serializes it (sending
      // the object) is caught here instead of silently "working".
      if (op.replace !== undefined && typeof op.replace !== "boolean") {
        return errorResponse(400, "invalid_op_replace_must_be_boolean");
      }
      const normalized =
        typeof op.replace === "boolean"
          ? op.replace
            ? { ...op, replace: (op.patch ?? {}) as Record<string, unknown>, patch: undefined }
            : { ...op, replace: undefined }
          : op;
      results.push(this.applyOne(ws, normalized));
    }
    if (results.length) {
      this.poke(workspaceId, Math.max(...results.map((r) => r.syncId)), [
        ...new Set(results.map((r) => r.ns)),
      ]);
    }
    return jsonResponse(200, { results });
  }

  // ─── Mutation ────────────────────────────────────────────────────────────────

  private applyOne(
    ws: WorkspaceState,
    op: Record<string, unknown>,
  ): { ns: string; collection: string; id: string; syncId: number; version: number } {
    const ns = String(op.ns);
    const collection = String(op.collection);
    const id = String(op.id);
    const key = pkOf(ns, collection, id);
    const existing = ws.records.get(key);
    const now = Date.now();
    ws.seq += 1;
    const syncId = ws.seq;
    const version = (existing?.version ?? 0) + 1;

    let rec: ServerRecord;
    if (op.delete === true) {
      rec = {
        ns,
        collection,
        id,
        metadata: {},
        version,
        deleted: true,
        syncId,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        hasBlob: false,
      };
    } else {
      let metadata: Record<string, unknown>;
      if (op.replace !== undefined) metadata = { ...(op.replace as Record<string, unknown>) };
      else if (op.patch !== undefined)
        metadata = mergePatch(existing?.metadata ?? {}, op.patch as Record<string, unknown>);
      else metadata = existing ? { ...existing.metadata } : {};
      const hasBlob =
        op.blob_hash !== undefined || op.bytes !== undefined ? true : (existing?.hasBlob ?? false);
      const blobEncoding = (op.blob_encoding as string | undefined) ?? existing?.blobEncoding;
      rec = {
        ns,
        collection,
        id,
        metadata,
        version,
        deleted: false,
        syncId,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        hasBlob,
        ...(blobEncoding !== undefined ? { blobEncoding } : {}),
      };
    }
    ws.records.set(key, rec);
    // Tombstoning the record drops its document log (app_doc_drop_on_tombstone).
    if (rec.deleted) ws.docs.delete(key);
    return { ns, collection, id, syncId, version };
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────────

  private ws(workspaceId: string): WorkspaceState {
    let s = this.workspaces.get(workspaceId);
    if (!s) {
      s = { epoch: 1, seq: 0, records: new Map(), docs: new Map() };
      this.workspaces.set(workspaceId, s);
    }
    return s;
  }

  private limit(url: URL): number {
    const raw = Number(url.searchParams.get("limit"));
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 500;
  }

  private maxSyncId(ws: WorkspaceState): number {
    let max = 0;
    for (const r of ws.records.values()) if (r.syncId > max) max = r.syncId;
    return max;
  }

  private planGate(): Response | null {
    if (this.cloudPlanId === undefined) return null;
    if (this.cloudPlanId > PLAN_FREE_ID) return null;
    return jsonResponse(403, {
      code: "plan_required",
      required_plan: "Pro",
      current_plan_id: this.cloudPlanId,
      message: "Cloud sync and persistence require a Pro plan.",
    });
  }

  /**
   * Unscoped callers (no `x-unified-app`) are treated as first-party and see
   * every namespace — matching existing tests and the desktop host. A stamped
   * app identity is grant-filtered.
   */
  private nsVisible(caller: SharingCaller, ns: string, mode: "read" | "readwrite"): boolean {
    if (!caller.appId.trim()) return true;
    return namespaceAccess(this.grants, caller, ns, mode);
  }

  private handleGrants(
    method: string,
    rest: string[],
    init: RequestInit | undefined,
    caller: SharingCaller,
    url: URL,
  ): Response {
    const own = caller.appId.trim();
    if (!own) return errorResponse(400, "invalid_input");
    if (rest.length === 0 && method === "GET") {
      const ns = (url.searchParams.get("ns") ?? "").trim() || own;
      if (ns !== own) return errorResponse(400, "invalid_input");
      return jsonResponse(200, { grants: this.grants.list(ns) });
    }
    if (rest.length === 0 && method === "POST") {
      let body: { ns?: unknown; grantee?: NamespaceGrantee; mode?: unknown };
      try {
        body = JSON.parse(String(init?.body ?? "{}")) as {
          ns?: unknown;
          grantee?: NamespaceGrantee;
          mode?: unknown;
        };
      } catch {
        return errorResponse(400, "bad_request");
      }
      const ns = typeof body.ns === "string" && body.ns.trim() ? body.ns.trim() : own;
      if (ns !== own) return errorResponse(400, "invalid_input");
      if (!body.grantee) return errorResponse(400, "invalid_input");
      const mode = body.mode === "readwrite" ? "readwrite" : "read";
      try {
        const grant = this.grants.upsert(ns, body.grantee, mode);
        return jsonResponse(200, grant);
      } catch {
        return errorResponse(400, "invalid_input");
      }
    }
    if (rest.length === 1 && method === "DELETE") {
      const id = decodeURIComponent(rest[0] ?? "");
      const g = this.grants.get(id);
      if (g && g.ns !== own) return errorResponse(403, "forbidden");
      return jsonResponse(200, { revoked: this.grants.delete(id) });
    }
    return errorResponse(404, "route_not_found");
  }
}

function toWire(r: ServerRecord): Record<string, unknown> {
  return {
    ns: r.ns,
    collection: r.collection,
    id: r.id,
    metadata: r.metadata,
    version: r.version,
    deleted: r.deleted,
    syncId: r.syncId,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    hasBlob: r.hasBlob,
    ...(r.blobEncoding !== undefined ? { blobEncoding: r.blobEncoding } : {}),
  };
}

function toTombstone(r: ServerRecord): Record<string, unknown> {
  return { ...toWire(r), deleted: true, metadata: {} };
}

function headerMap(input: string | URL | Request, init?: RequestInit): Headers {
  if (typeof input !== "string" && !(input instanceof URL)) return input.headers;
  return new Headers(init?.headers);
}

function callerFromHeaders(headers: Headers): SharingCaller {
  const appId = headers.get("x-unified-app") ?? "";
  const kind = headers.get("x-unified-caller") === "agent" ? "agent" : "app";
  return { appId, kind };
}

function splitPk(key: string): [string, string, string] {
  return JSON.parse(key) as [string, string, string];
}

/** A WebSocket-shaped class whose far end is `server` (one macrotask per hop). */
function makeFakeWebSocket(server: FakeSyncServer): typeof WebSocket {
  class FakeWebSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    readyState = 0;
    protocol = "";
    onopen: ((e: unknown) => void) | null = null;
    onmessage: ((e: { data: string }) => void) | null = null;
    onclose: ((e: { code: number; reason: string }) => void) | null = null;
    onerror: ((e: unknown) => void) | null = null;
    private peer: FakePeer | null = null;

    constructor(url: string, protocols?: string | string[]) {
      const list = typeof protocols === "string" ? [protocols] : (protocols ?? []);
      this.protocol = list.find((p) => p.startsWith("unified-bearer.")) ?? "";
      setTimeout(() => {
        if (this.readyState !== 0) return;
        const sock: FakeSocketLike = {
          deliver: (frame) =>
            setTimeout(() => {
              if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify(frame) });
            }, 0),
          drop: () => this.finish(1006, "dropped"),
        };
        this.readyState = 1;
        this.peer = server._socketOpen(url, sock);
        if (!this.peer) return this.finish(4403, "refused");
        this.onopen?.({});
      }, 0);
    }

    send(text: string): void {
      if (this.readyState !== 1 || !this.peer) throw new Error("socket not open");
      const peer = this.peer;
      setTimeout(() => {
        if (this.readyState === 1) server._socketMessage(peer, text);
      }, 0);
    }

    close(code = 1000, reason = ""): void {
      this.finish(code, reason);
    }

    private finish(code: number, reason: string): void {
      if (this.readyState === 3) return;
      this.readyState = 3;
      if (this.peer) server._socketClose(this.peer);
      this.peer = null;
      setTimeout(() => this.onclose?.({ code, reason }), 0);
    }
  }
  return FakeWebSocket as unknown as typeof WebSocket;
}
