// In-memory implementation of unified-api's `/api/v1/sync/*` endpoints, wired in
// via the SDK's existing transport seam: it exposes a `fetch` implementation you
// pass as `new UnifiedAI({ fetch: server.fetch, token, apiUrl })`. No parallel
// HTTP-mocking mechanism — the same `fetch` option the rest of the test suite
// uses. Used by tests and for host-app local development.
//
// It faithfully models the server's counter semantics: a monotonic per-workspace
// `sync_id`, tombstones in the delta stream, epoch bumping (`bumpEpoch()` makes
// the next bootstrap/delta with an older cursor return 409), and the SAME
// merge/replace/null-strips-key logic as the real server (shared `nextMetadata`).
import { bytesToBase64 } from "../../core/_internal/base64";
import { stableStringify } from "../../core/_internal/cache";
import { pkOf } from "../_kv/keys";
import type { SyncedRecordFields } from "../_kv/records";
import {
  MemoryGrantStore,
  type NamespaceGrantee,
  type SharingCaller,
  namespaceAccess,
} from "../_kv/sharing";
import { PLAN_FREE_ID } from "../usage";
import { nextMetadata } from "./merge";
import type { SyncApplyResult } from "./types";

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
  /** New for every log: a record deleted and made again under its old id gets another one. */
  logId: string;
  seq: number;
  snapshot: string | null;
  snapshotSeq: number;
  /** Only after snapshotSeq. */
  updates: Map<number, { op: string; data: string }>;
  /** Every op ever stored, with what it carried: compaction drops only `updates`. */
  ops: Map<string, { seq: number; data: string; snapshot: string | undefined }>;
}

/** One live socket, on one document (`room` names it). */
interface FakePeer {
  sock: FakeSocketLike;
  clientId: string;
  room: string;
  presence: unknown;
}

interface FakeSocketLike {
  deliver(frame: unknown): void;
  drop(code: number): void;
}

const MAX_DOC_UPDATE_BYTES = 262_144;
const MAX_DOC_SNAPSHOT_BYTES = 8_388_608;
const MAX_DOC_LOG_BYTES = 16_777_216;
const DOC_PAGE_BYTES = 4_194_304;
const MAX_PRESENCE_CHARS = 4096;
/** ns, collection and id together. */
const MAX_DOC_NAME_BYTES = 1024;
const MAX_RENEWAL_BYTES = 4096;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const isSeq = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isBase64 = (v: unknown): v is string =>
  typeof v === "string" && /^[A-Za-z0-9+/]+={0,2}$/.test(v);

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

/** The request's JSON body, or the 400 to answer with when it does not parse. */
function readBody<T = Record<string, unknown>>(init: RequestInit | undefined): T | Response {
  try {
    return JSON.parse(String(init?.body ?? "{}")) as T;
  } catch {
    return errorResponse(400, "bad_request");
  }
}

/** The key of a document, and of the live sockets on it. */
function roomOf(workspaceId: string, ns: string, collection: string, id: string): string {
  return JSON.stringify([workspaceId, ns, collection, id]);
}

function encodeCursor(c: Cursor): string {
  return btoa(JSON.stringify(c));
}

/** Where the request's cursor resumes from, or the error for a bad or stale one. */
function resumeAfter(url: URL, epoch: number): number | Response {
  const raw = url.searchParams.get("cursor");
  if (raw === null) return 0;
  let c: Partial<Cursor>;
  try {
    c = JSON.parse(atob(raw)) as Partial<Cursor>;
    if (typeof c.e !== "number" || typeof c.a !== "number") throw new Error();
  } catch {
    return errorResponse(400, "invalid_cursor");
  }
  if (c.e !== epoch) return errorResponse(409, "cursor_epoch_mismatch");
  return c.a;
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
  private loseAnswer = false;
  private loseBroadcast = false;
  private stallAppend = false;
  /** Frames the fake socket received, for assertions. */
  readonly socketLog: Array<{ clientId: string; frame: Record<string, unknown> }> = [];
  /**
   * A WebSocket class bound to this server, for
   * `sdk.sync.workspace(id, { webSocket: server.WebSocket })`. Speaks the same
   * frames as the live hub, asynchronously (one macrotask per hop).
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

  /**
   * Close every open fake socket, by default as a deploy or network drop would.
   * Code 4403 is how the hub ends access.
   */
  dropSockets(code = 1006): void {
    for (const p of [...this.peers]) p.sock.drop(code);
  }

  /** While on, new fake sockets fail (with `dropSockets()`: the live layer is down). */
  refuseSockets(on: boolean): void {
    this.socketsRefused = on;
  }

  /** From now on nothing arrives on the sockets there are, and none closes: their network went without a word. */
  silenceSockets(): void {
    for (const p of this.peers) p.sock.deliver = () => {};
  }

  /** Store the next append, then fail its request instead of answering. */
  loseNextAnswer(): void {
    this.loseAnswer = true;
  }

  /** Store the next append without telling any socket. */
  loseNextBroadcast(): void {
    this.loseBroadcast = true;
  }

  /** Never answer the next append, and don't store it; only an abort ends the request. */
  stallNextAppend(): void {
    this.stallAppend = true;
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
    const parts = new URL(url).pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const [ws, docs, ns, collection, id, live] = parts.slice(parts.indexOf("sync") + 1);
    if (!ws || docs !== "docs" || !ns || !collection || !id || live !== "live") return null;
    const room = roomOf(ws, ns, collection, id);
    const peer: FakePeer = { sock, clientId: `fake-${++this.peerCounter}`, room, presence: null };
    sock.deliver({ type: "hello", clientId: peer.clientId });
    for (const other of this.peers)
      if (other.room === room && other.presence !== null) sock.deliver(this.presenceFrame(other));
    this.peers.add(peer);
    return peer;
  }

  /** @internal */
  _socketClose(peer: FakePeer): void {
    if (this.peers.delete(peer) && peer.presence !== null) this.setPresence(peer, null);
  }

  /** @internal */
  _socketMessage(peer: FakePeer, text: string) {
    let frame: Record<string, unknown> | null = null;
    try {
      frame = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // refused below
    }
    // The socket only receives: the sole frame it takes is our presence.
    if (frame?.type !== "presence") return peer.sock.drop(1008);
    this.socketLog.push({ clientId: peer.clientId, frame });
    if (JSON.stringify(frame.state ?? null).length > MAX_PRESENCE_CHARS)
      return peer.sock.drop(1009);
    this.setPresence(peer, frame.state ?? null);
  }

  private presenceFrame(peer: FakePeer) {
    return {
      type: "presence",
      clientId: peer.clientId,
      userId: "fake-user",
      state: peer.presence,
    };
  }

  private setPresence(peer: FakePeer, state: unknown): void {
    peer.presence = state;
    for (const other of this.peers)
      if (other !== peer && other.room === peer.room) other.sock.deliver(this.presenceFrame(peer));
  }

  /** To every socket on the document, the author's included. */
  private publishDoc(
    room: string,
    update: { logId: string; seq: number; op: string; data: string },
  ): void {
    if (this.loseBroadcast) {
      this.loseBroadcast = false;
      return;
    }
    for (const p of this.peers) if (p.room === room) p.sock.deliver({ type: "update", ...update });
  }

  // ─── Document log (mirrors app_doc_append / read / snapshot) ─────────────────

  private docAppend(
    workspaceId: string,
    ref: { ns: string; collection: string; id: string },
    body: Record<string, unknown>,
  ):
    | { logId: string; seq: number }
    | { status: number; code: string; current?: { logId: string | null; seq: number } } {
    const { data, snapshot, logId } = body;
    const op = String(body.op).toLowerCase();
    const expectSeq = body.expectSeq === undefined ? undefined : Number(body.expectSeq);
    if (
      !UUID.test(op) ||
      !isBase64(data) ||
      (snapshot !== undefined && !isBase64(snapshot)) ||
      (expectSeq !== undefined && !isSeq(expectSeq)) ||
      (logId !== undefined && !UUID.test(String(logId)))
    )
      return { status: 422, code: "invalid_request" };
    // Half a group, or a snapshot, which replaces history, without saying whose (an empty log has none).
    if (data.length % 4 || (snapshot !== undefined && !(expectSeq === 0 || (expectSeq && logId))))
      return { status: 400, code: "bad_ops" };
    if (b64Bytes(data) > MAX_DOC_UPDATE_BYTES) return { status: 413, code: "doc_update_too_large" };
    if (snapshot !== undefined && b64Bytes(snapshot) > MAX_DOC_SNAPSHOT_BYTES)
      return { status: 413, code: "doc_snapshot_too_large" };
    const ws = this.ws(workspaceId);
    const key = pkOf(ref.ns, ref.collection, ref.id);
    if (ws.records.get(key)?.deleted) return { status: 409, code: "doc_deleted" };
    const current = this.otherLog(ws.docs.get(key), body.logId);
    if (current) return { status: 409, code: "doc_log_replaced", current };
    const log: DocLog = ws.docs.get(key) ?? {
      logId: crypto.randomUUID(),
      seq: 0,
      snapshot: null,
      snapshotSeq: 0,
      updates: new Map(),
      ops: new Map(),
    };
    // Before `expectSeq`: a repeat gets its first answer, not a conflict.
    const stored = log.ops.get(op);
    if (stored) {
      return stored.data === data && stored.snapshot === snapshot
        ? { logId: log.logId, seq: stored.seq }
        : { status: 409, code: "doc_op_reused" };
    }
    if (expectSeq !== undefined && expectSeq !== log.seq)
      return { status: 409, code: "doc_seq_conflict" };
    if (snapshot === undefined) {
      let bytes = b64Bytes(data);
      for (const u of log.updates.values()) bytes += b64Bytes(u.data);
      if (bytes > MAX_DOC_LOG_BYTES) return { status: 413, code: "doc_log_full" };
    }
    ws.docs.set(key, log);
    log.seq += 1;
    log.updates.set(log.seq, { op, data });
    log.ops.set(op, { seq: log.seq, data, snapshot });
    if (snapshot !== undefined) this.docCompact(log, snapshot, log.seq);
    return { logId: log.logId, seq: log.seq };
  }

  /** Where the log is, when it is not the one the client names. Never written: no log, id null. */
  private otherLog(
    log: DocLog | undefined,
    logId: unknown,
  ): { logId: string | null; seq: number } | undefined {
    const current = { logId: log?.logId ?? null, seq: log?.seq ?? 0 };
    return logId == null || logId === current.logId ? undefined : current;
  }

  private docCompact(log: DocLog, snapshot: string, seq: number): void {
    log.snapshot = snapshot;
    log.snapshotSeq = seq;
    for (const s of [...log.updates.keys()]) if (s <= seq) log.updates.delete(s);
  }

  /** One page of the log after `after`; `more` when it stops before the head. */
  private docRead(log: DocLog | undefined, after: number) {
    if (!log) return { logId: null, seq: 0, updates: [], more: false };
    const snapshot = after < log.snapshotSeq ? log.snapshot : null;
    let bytes = 0; // the snapshot comes on top
    const updates: { seq: number; op: string; data: string }[] = [];
    let seq = Math.max(after, log.snapshotSeq);
    for (; seq < log.seq; seq++) {
      const u = log.updates.get(seq + 1) as { op: string; data: string };
      bytes += b64Bytes(u.data);
      if (bytes > DOC_PAGE_BYTES && updates.length) break;
      updates.push({ seq: seq + 1, ...u });
    }
    return {
      logId: log.logId,
      seq: log.seq, // the head, on every page
      ...(log.snapshotSeq ? { snapshotSeq: log.snapshotSeq } : {}),
      ...(snapshot ? { snapshot } : {}),
      updates,
      more: seq < log.seq,
    };
  }

  /** Server-side append (bypassing HTTP), broadcast to the document's sockets like a real write. */
  appendDoc(
    workspaceId: string,
    ns: string,
    collection: string,
    id: string,
    data: Uint8Array,
  ): number {
    const update = { op: crypto.randomUUID(), data: bytesToBase64(data) };
    const out = this.docAppend(workspaceId, { ns, collection, id }, update);
    if ("code" in out) throw new Error(out.code);
    this.publishDoc(roomOf(workspaceId, ns, collection, id), { ...out, ...update });
    return out.seq;
  }

  private docRoute(
    workspaceId: string,
    rest: string[],
    method: string,
    url: URL,
    init: RequestInit | undefined,
  ): Response | Promise<Response> {
    if (rest.length < 3) return errorResponse(404, "route_not_found");
    const [ns, collection, id] = rest.slice(0, 3).map((p) => decodeURIComponent(p)) as [
      string,
      string,
      string,
    ];
    const tail = rest[3];
    const ref = { ns, collection, id };
    const room = roomOf(workspaceId, ns, collection, id);
    const ws = this.ws(workspaceId);
    const key = pkOf(ns, collection, id);
    if (this.offline) return errorResponse(503, "unavailable");
    if (new TextEncoder().encode(ns + collection + id).length > MAX_DOC_NAME_BYTES)
      return errorResponse(400, "bad_ops");
    if (tail === undefined && method === "GET") {
      const after = Number(url.searchParams.get("after") ?? 0);
      if (!isSeq(after)) return errorResponse(422, "invalid_request");
      return jsonResponse(200, this.docRead(ws.docs.get(key), after));
    }
    if (tail === "live" && method === "GET")
      return new Response("expected a websocket", { status: 426 });
    if (tail === "live" && String(init?.body).length > MAX_RENEWAL_BYTES)
      return errorResponse(413, "body_too_large");
    const body = readBody(init);
    if (tail === "live" && method === "POST") {
      if (body instanceof Response || !body.clientId || !isSeq(body.after))
        return errorResponse(400, "invalid_request");
      const peer = [...this.peers].find((p) => p.room === room && p.clientId === body.clientId);
      peer?.sock.deliver({ type: "live" });
      return jsonResponse(200, { live: !!peer, ...this.docRead(ws.docs.get(key), body.after) });
    }
    if (body instanceof Response) return errorResponse(400, "invalid_request");
    if (tail === "updates" && method === "POST") {
      if (this.stallAppend) {
        this.stallAppend = false;
        return new Promise((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        });
      }
      const out = this.docAppend(workspaceId, ref, body);
      if ("code" in out)
        return jsonResponse(out.status, { code: out.code, message: out.code, ...out.current });
      this.publishDoc(room, { ...out, op: String(body.op).toLowerCase(), data: String(body.data) });
      if (this.loseAnswer) {
        this.loseAnswer = false;
        throw new TypeError("connection lost before the answer");
      }
      return jsonResponse(200, out);
    }
    if (tail === "snapshot" && method === "POST") {
      const data = String(body.data ?? "");
      const { seq } = body;
      if (!isSeq(seq) || !seq) return errorResponse(422, "invalid_request");
      if (b64Bytes(data) > MAX_DOC_SNAPSHOT_BYTES)
        return errorResponse(413, "doc_snapshot_too_large");
      if (!body.logId || !data) return errorResponse(400, "bad_ops");
      const log = ws.docs.get(key);
      const current = this.otherLog(log, body.logId);
      if (current)
        return jsonResponse(409, {
          code: "doc_log_replaced",
          message: "doc_log_replaced",
          ...current,
        });
      if (!log || seq > log.seq) return errorResponse(400, "doc_seq_ahead");
      const stored = seq > log.snapshotSeq;
      if (stored) this.docCompact(log, data, seq);
      return jsonResponse(200, { logId: log.logId, snapshotSeq: log.snapshotSeq, stored });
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

  /** When on, `/bootstrap`, `/delta` and every document route return 503 (simulating an outage). */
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
    const caller = callerOf(input, init);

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
    const after = resumeAfter(url, ws.epoch);
    if (after instanceof Response) return after;
    const live = [...ws.records.values()]
      .filter((r) => !r.deleted && r.syncId > after && this.nsVisible(caller, r.ns, "read"))
      .sort((a, b) => a.syncId - b.syncId);
    const page = live.slice(0, limit);
    const complete = live.length <= limit;
    const newAfter = complete ? this.maxSyncId(ws) : (page[page.length - 1]?.syncId ?? after);
    return jsonResponse(200, {
      records: page,
      cursor: encodeCursor({ e: ws.epoch, a: newAfter }),
      complete,
    });
  }

  private delta(workspaceId: string, url: URL, caller: SharingCaller): Response {
    if (this.offline) return errorResponse(503, "unavailable");
    const ws = this.ws(workspaceId);
    const limit = this.limit(url);
    const after = resumeAfter(url, ws.epoch);
    if (after instanceof Response) return after;
    const ns = url.searchParams.get("ns");
    const thin = url.searchParams.get("thin") === "1";
    const changed = [...ws.records.values()]
      .filter(
        (r) => r.syncId > after && (!ns || r.ns === ns) && this.nsVisible(caller, r.ns, "read"),
      )
      .sort((a, b) => a.syncId - b.syncId);
    const page = changed.slice(0, limit);
    return jsonResponse(200, {
      // A tombstone is already stored with empty metadata, so it goes out as is.
      records: page.map((r) => {
        if (r.deleted || !thin) return r;
        const { conversationId } = r.metadata;
        return {
          ...r,
          metadata: typeof conversationId === "string" ? { conversationId } : {},
          hasBlob: false,
        };
      }),
      cursor: encodeCursor({ e: ws.epoch, a: page[page.length - 1]?.syncId ?? after }),
      hasMore: changed.length > limit,
    });
  }

  private apply(
    workspaceId: string,
    init: RequestInit | undefined,
    caller: SharingCaller,
  ): Response {
    if (this.failApply) return errorResponse(500, "internal");
    const ws = this.ws(workspaceId);
    const body = readBody<{ ops?: unknown }>(init);
    if (body instanceof Response) return body;
    const ops = body.ops;
    if (!Array.isArray(ops) || ops.length < 1 || ops.length > 200) {
      return errorResponse(400, "bad_request");
    }
    const isShared = this.shared.has(workspaceId);
    const results: SyncApplyResult[] = [];
    // As the real server: an op that changes nothing writes nothing, unless a row has two in the batch.
    const maySkip = new Set(ops.map((o) => pkOf(o.ns, o.collection, o.id))).size === ops.length;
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
      if (op.bytes !== undefined && !Number.isSafeInteger(op.bytes)) {
        return errorResponse(422, "invalid_request");
      }
      const normalized =
        typeof op.replace === "boolean"
          ? op.replace
            ? { ...op, replace: (op.patch ?? {}) as Record<string, unknown>, patch: undefined }
            : { ...op, replace: undefined }
          : op;
      results.push(this.applyOne(ws, normalized, maySkip));
    }
    return jsonResponse(200, { results });
  }

  // ─── Mutation ────────────────────────────────────────────────────────────────

  private applyOne(
    ws: WorkspaceState,
    op: Record<string, unknown>,
    maySkip = false,
  ): SyncApplyResult {
    const ns = String(op.ns);
    const collection = String(op.collection);
    const id = String(op.id);
    const key = pkOf(ns, collection, id);
    const existing = ws.records.get(key);
    const now = Date.now();
    const syncId = ws.seq + 1;
    const version = (existing?.version ?? 0) + 1;

    // Starts as the tombstone; a live write fills it in.
    const rec: ServerRecord = {
      ns,
      collection,
      id,
      metadata: {},
      version,
      deleted: op.delete === true,
      syncId,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      hasBlob: false,
    };
    if (!rec.deleted) {
      rec.metadata = nextMetadata(
        existing?.metadata,
        op.replace as Record<string, unknown> | undefined,
        op.patch as Record<string, unknown> | undefined,
      );
      const blob = op.replace ? undefined : existing;
      rec.hasBlob = op.blob_hash !== undefined || (blob?.hasBlob ?? false);
      const blobEncoding = (op.blob_encoding as string | undefined) ?? blob?.blobEncoding;
      if (blobEncoding !== undefined) rec.blobEncoding = blobEncoding;
    }
    if (maySkip && existing) {
      const { syncId, version, updatedAt } = existing;
      if (stableStringify(existing) === stableStringify({ ...rec, syncId, version, updatedAt }))
        return { ns, collection, id, syncId, version };
    }
    ws.seq = syncId;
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
      const body = readBody<{ ns?: unknown; grantee?: NamespaceGrantee; mode?: unknown }>(init);
      if (body instanceof Response) return body;
      const ns = typeof body.ns === "string" && body.ns.trim() ? body.ns.trim() : own;
      if (ns !== own || !body.grantee) return errorResponse(400, "invalid_input");
      const mode = body.mode === "readwrite" ? "readwrite" : "read";
      try {
        return jsonResponse(200, this.grants.upsert(ns, body.grantee, mode));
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

function callerOf(input: string | URL | Request, init?: RequestInit): SharingCaller {
  const headers =
    typeof input !== "string" && !(input instanceof URL)
      ? input.headers
      : new Headers(init?.headers);
  const appId = headers.get("x-unified-app") ?? "";
  return { appId, kind: headers.get("x-unified-caller") === "agent" ? "agent" : "app" };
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
          drop: (code) => this.finish(code, "dropped"),
        };
        this.readyState = 1;
        this.peer = server._socketOpen(url, sock);
        if (!this.peer) return this.finish(1006, "refused"); // a browser hides why an upgrade failed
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
