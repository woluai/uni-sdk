// src/core/_internal/base64.ts
function nodeBuffer() {
  return globalThis.Buffer;
}
function bytesToBase64(bytes) {
  const B = nodeBuffer();
  if (B !== undefined)
    return B.from(bytes).toString("base64");
  if (typeof btoa === "function") {
    let bin = "";
    const CHUNK = 4096;
    for (let i = 0;i < bytes.length; i += CHUNK) {
      const slice = bytes.subarray(i, i + CHUNK);
      bin += String.fromCharCode(...slice);
    }
    return btoa(bin);
  }
  throw new Error("no base64 encoder available (neither Buffer nor btoa)");
}

// src/resources/_kv/keys.ts
function pkOf(ns, collection, id) {
  return JSON.stringify([ns, collection, id]);
}

// src/core/_internal/retry.ts
var DEFAULT_RETRY = Object.freeze({
  maxRetries: 3,
  maxElapsedMs: 60000,
  initialDelayMs: 500,
  maxDelayMs: 1e4
});
var IDEMPOTENT_METHODS = new Set(["GET", "HEAD", "PUT", "DELETE", "OPTIONS"]);

// src/core/errors.ts
class UnifiedError extends Error {
  isUnifiedSdkError = true;
  code;
  status;
  constructor(code, message, status, cause) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "UnifiedError";
    this.code = code;
    this.status = status;
  }
}
function subsystemError(code, message) {
  return new UnifiedError(code, message);
}
var NOT_GRANTED_CODES = new Set(["storage_not_granted", "sync_not_granted", "fs_not_granted"]);

// src/resources/_kv/sharing.ts
var grantSeq = 0;
function nextGrantId() {
  grantSeq += 1;
  return `ngr_${grantSeq.toString(36)}`;
}
function granteeKey(g) {
  return g.type === "agent" ? "agent" : `app:${g.appId}`;
}
function validateGrantee(g) {
  if (g.type === "agent")
    return { type: "agent" };
  if (g.type === "app") {
    const appId = g.appId.trim();
    if (!appId) {
      throw subsystemError("invalid_input", "grantee.appId must be a non-empty string");
    }
    return { type: "app", appId };
  }
  throw subsystemError("invalid_input", 'grantee.type must be "app" or "agent"');
}
function copyOf(g) {
  return { ...g, grantee: { ...g.grantee } };
}

class MemoryGrantStore {
  byId = new Map;
  byNsGrantee = new Map;
  list(ns) {
    const out = [];
    for (const g of this.byId.values()) {
      if (g.ns === ns)
        out.push(copyOf(g));
    }
    out.sort((a, b) => a.createdAt - b.createdAt);
    return out;
  }
  get(id) {
    const g = this.byId.get(id);
    return g && copyOf(g);
  }
  upsert(ns, grantee, mode) {
    const g = validateGrantee(grantee);
    const key = `${ns}\x00${granteeKey(g)}`;
    const now = Date.now();
    const existingId = this.byNsGrantee.get(key);
    const prev = existingId ? this.byId.get(existingId) : undefined;
    const grant = prev ? { ...prev, mode, updatedAt: now, grantee: g } : { id: nextGrantId(), ns, grantee: g, mode, createdAt: now, updatedAt: now };
    this.byId.set(grant.id, grant);
    this.byNsGrantee.set(key, grant.id);
    return copyOf(grant);
  }
  delete(id) {
    const g = this.byId.get(id);
    if (!g)
      return false;
    this.byId.delete(id);
    this.byNsGrantee.delete(`${g.ns}\x00${granteeKey(g.grantee)}`);
    return true;
  }
  allows(caller, ns, mode) {
    return namespaceAccess(this, caller, ns, mode);
  }
}
function namespaceAccess(store, caller, ns, mode) {
  const own = (caller.appId || "").trim();
  if (own && ns === own)
    return true;
  return store.list(ns).some((g) => granteeMatches(g.grantee, caller) && (mode === "read" || g.mode === "readwrite"));
}
function granteeMatches(grantee, caller) {
  if (grantee.type === "agent")
    return caller.kind === "agent";
  return caller.kind === "app" && grantee.appId === caller.appId;
}

// src/resources/usage.ts
var PLAN_FREE_ID = 0;

// src/resources/sync/merge.ts
function nextMetadata(current, replace, patch) {
  if (replace !== undefined)
    return { ...replace };
  const out = { ...current };
  if (patch !== undefined) {
    for (const key of Object.keys(patch)) {
      const value = patch[key];
      if (value === null)
        delete out[key];
      else
        out[key] = value;
    }
  }
  return out;
}

// src/resources/sync/fake-server.ts
var MAX_DOC_UPDATE_BYTES = 262144;
var MAX_DOC_SNAPSHOT_BYTES = 8388608;
function b64Bytes(b64) {
  const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.floor(b64.length * 3 / 4) - pad;
}
function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}
function errorResponse(status, code) {
  return jsonResponse(status, { code, message: code });
}
function readBody(init) {
  try {
    return JSON.parse(String(init?.body ?? "{}"));
  } catch {
    return errorResponse(400, "bad_request");
  }
}
function presenceFrame(doc, clientId, state) {
  return { type: "presence", doc, clientId, userId: "fake-user", state };
}
function peersIn(peers, workspaceId, key) {
  return [...peers].filter((p) => p.workspaceId === workspaceId && p.rooms.has(key));
}
function encodeCursor(c) {
  return btoa(JSON.stringify(c));
}
function resumeAfter(url, epoch) {
  const raw = url.searchParams.get("cursor");
  if (raw === null)
    return 0;
  let c;
  try {
    c = JSON.parse(atob(raw));
    if (typeof c.e !== "number" || typeof c.a !== "number")
      throw new Error;
  } catch {
    return errorResponse(400, "invalid_cursor");
  }
  if (c.e !== epoch)
    return errorResponse(409, "cursor_epoch_mismatch");
  return c.a;
}

class FakeSyncServer {
  baseUrl;
  grants;
  shared;
  workspaces = new Map;
  meta = new Map;
  failApply = false;
  offline = false;
  cloudPlanId;
  requestCount = 0;
  peers = new Set;
  peerCounter = 0;
  socketsRefused = false;
  dropNextAck = false;
  socketLog = [];
  WebSocket;
  constructor(opts = {}) {
    this.baseUrl = opts.baseUrl ?? "https://fake-sync.test";
    this.shared = new Set(opts.sharedWorkspaces ?? []);
    this.cloudPlanId = opts.cloudPlanId;
    this.grants = opts.grants ?? new MemoryGrantStore;
    this.WebSocket = makeFakeWebSocket(this);
  }
  dropSockets() {
    for (const p of [...this.peers])
      p.sock.drop();
  }
  refuseSockets(on) {
    this.socketsRefused = on;
  }
  dropAfterNextStore() {
    this.dropNextAck = true;
  }
  get socketCount() {
    return this.peers.size;
  }
  docLog(workspaceId, ns, collection, id) {
    const log = this.ws(workspaceId).docs.get(pkOf(ns, collection, id));
    return log ? { seq: log.seq, snapshotSeq: log.snapshotSeq, updates: log.updates.size } : null;
  }
  _socketOpen(url, sock) {
    if (this.socketsRefused)
      return null;
    const parts = new URL(url).pathname.split("/").filter(Boolean);
    const si = parts.indexOf("sync");
    if (si < 0 || parts[si + 2] !== "live")
      return null;
    const peer = {
      sock,
      clientId: `fake-${++this.peerCounter}`,
      workspaceId: decodeURIComponent(parts[si + 1] ?? ""),
      rooms: new Set,
      presence: new Map
    };
    this.peers.add(peer);
    sock.deliver({ type: "hello", clientId: peer.clientId });
    return peer;
  }
  _socketClose(peer) {
    if (!this.peers.delete(peer))
      return;
    for (const key of [...peer.rooms])
      this.leaveRoom(peer, key);
  }
  _socketMessage(peer, text) {
    let frame;
    try {
      frame = JSON.parse(text);
    } catch {
      return peer.sock.deliver({ type: "error", message: "invalid frame" });
    }
    this.socketLog.push({ clientId: peer.clientId, frame });
    const doc = frame.doc;
    if (!doc?.ns || !doc.collection || !doc.id)
      return peer.sock.deliver({ type: "error", message: "doc required" });
    const ref = { ns: doc.ns, collection: doc.collection, id: doc.id };
    const key = pkOf(ref.ns, ref.collection, ref.id);
    switch (frame.type) {
      case "join": {
        if (peer.rooms.has(key))
          return;
        peer.rooms.add(key);
        for (const other of peersIn(this.peers, peer.workspaceId, key)) {
          if (other !== peer && other.presence.has(key)) {
            peer.sock.deliver(presenceFrame(ref, other.clientId, other.presence.get(key)));
          }
        }
        return;
      }
      case "leave":
        return this.leaveRoom(peer, key);
      case "presence": {
        if (!peer.rooms.has(key))
          return;
        const state = frame.state ?? null;
        if (state === null)
          peer.presence.delete(key);
        else
          peer.presence.set(key, state);
        for (const other of peersIn(this.peers, peer.workspaceId, key)) {
          if (other !== peer)
            other.sock.deliver(presenceFrame(ref, peer.clientId, state));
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
            message: out.code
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
  leaveRoom(peer, key) {
    if (!peer.rooms.delete(key))
      return;
    if (!peer.presence.delete(key))
      return;
    const [ns, collection, id] = JSON.parse(key);
    for (const other of peersIn(this.peers, peer.workspaceId, key)) {
      other.sock.deliver(presenceFrame({ ns, collection, id }, peer.clientId, null));
    }
  }
  publishDoc(workspaceId, ref, seq, data, origin) {
    for (const p of peersIn(this.peers, workspaceId, pkOf(ref.ns, ref.collection, ref.id))) {
      if (p.clientId !== origin) {
        p.sock.deliver({ type: "update", doc: ref, seq, data, origin: origin ?? null });
      }
    }
  }
  poke(workspaceId, syncId, ns) {
    for (const p of this.peers)
      if (p.workspaceId === workspaceId)
        p.sock.deliver({ type: "poke", syncId, ns });
  }
  docAppend(workspaceId, ref, data, expectSeq) {
    if (typeof data !== "string" || !data)
      return { status: 400, code: "doc_update_empty" };
    if (b64Bytes(data) > MAX_DOC_UPDATE_BYTES)
      return { status: 413, code: "doc_update_too_large" };
    const ws = this.ws(workspaceId);
    const key = pkOf(ref.ns, ref.collection, ref.id);
    if (ws.records.get(key)?.deleted)
      return { status: 410, code: "doc_deleted" };
    let log = ws.docs.get(key);
    if (!log)
      ws.docs.set(key, log = { seq: 0, snapshot: null, snapshotSeq: 0, updates: new Map });
    if (typeof expectSeq === "number" && expectSeq !== log.seq)
      return { status: 409, code: "doc_seq_conflict" };
    log.seq += 1;
    log.updates.set(log.seq, data);
    return { seq: log.seq };
  }
  appendDoc(workspaceId, ns, collection, id, data) {
    const b64 = bytesToBase64(data);
    const out = this.docAppend(workspaceId, { ns, collection, id }, b64, undefined);
    if ("code" in out)
      throw new Error(out.code);
    this.publishDoc(workspaceId, { ns, collection, id }, out.seq, b64);
    return out.seq;
  }
  docRoute(workspaceId, rest, method, url, init) {
    if (rest.length < 3)
      return errorResponse(404, "route_not_found");
    const [ns, collection, id] = rest.slice(0, 3).map((p) => decodeURIComponent(p));
    const tail = rest[3];
    const ref = { ns, collection, id };
    const ws = this.ws(workspaceId);
    const key = pkOf(ns, collection, id);
    if (tail === undefined && method === "GET") {
      if (this.offline)
        return errorResponse(503, "unavailable");
      const after = Math.max(0, Number(url.searchParams.get("after") ?? 0) || 0);
      const log = ws.docs.get(key);
      if (!log)
        return jsonResponse(200, { seq: 0, snapshotSeq: 0, snapshot: null, updates: [] });
      const from = Math.max(after, log.snapshotSeq);
      return jsonResponse(200, {
        seq: log.seq,
        snapshotSeq: log.snapshotSeq,
        snapshot: after < log.snapshotSeq ? log.snapshot : null,
        updates: [...log.updates.entries()].filter(([seq]) => seq > from).sort((a, b) => a[0] - b[0]).map(([seq, data]) => ({ seq, data }))
      });
    }
    const body = readBody(init);
    if (body instanceof Response)
      return body;
    if (tail === "updates" && method === "POST") {
      if (this.offline)
        return errorResponse(503, "unavailable");
      const out = this.docAppend(workspaceId, ref, body.data, body.expectSeq);
      if ("code" in out)
        return errorResponse(out.status, out.code);
      this.publishDoc(workspaceId, ref, out.seq, String(body.data), typeof body.origin === "string" ? body.origin : undefined);
      return jsonResponse(200, out);
    }
    if (tail === "snapshot" && method === "POST") {
      const data = String(body.data ?? "");
      const seq = Number(body.seq);
      if (b64Bytes(data) > MAX_DOC_SNAPSHOT_BYTES)
        return errorResponse(413, "doc_snapshot_too_large");
      const log = ws.docs.get(key);
      if (!log || !(seq >= 1) || seq > log.seq)
        return errorResponse(400, "doc_seq_ahead");
      if (seq > log.snapshotSeq) {
        log.snapshot = data;
        log.snapshotSeq = seq;
        for (const s of [...log.updates.keys()])
          if (s <= seq)
            log.updates.delete(s);
      }
      return jsonResponse(200, { snapshotSeq: log.snapshotSeq });
    }
    return errorResponse(404, "route_not_found");
  }
  setCloudPlanId(id) {
    this.cloudPlanId = id;
  }
  bumpEpoch(workspaceId) {
    this.ws(workspaceId).epoch += 1;
  }
  registerWorkspace(workspaceId, meta = {}) {
    this.ws(workspaceId);
    this.meta.set(workspaceId, {
      name: meta.name ?? workspaceId,
      kind: meta.kind ?? "team",
      role: meta.role ?? "owner"
    });
  }
  seed(workspaceId, records) {
    this.applyOps(workspaceId, records.map((r) => ({ ns: r.ns, collection: r.collection, id: r.id, replace: r.metadata })));
  }
  applyOps(workspaceId, ops) {
    const ws = this.ws(workspaceId);
    for (const op of ops)
      this.applyOne(ws, op);
  }
  remove(workspaceId, ns, collection, id) {
    this.applyOne(this.ws(workspaceId), { ns, collection, id, delete: true });
  }
  setApplyFailing(on) {
    this.failApply = on;
  }
  setOffline(on) {
    this.offline = on;
  }
  fetch = async (input, init) => {
    this.requestCount += 1;
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(rawUrl, this.baseUrl);
    const parts = url.pathname.split("/").filter(Boolean);
    const si = parts.indexOf("sync");
    if (si < 0)
      return errorResponse(404, "route_not_found");
    const method = (init?.method ?? "GET").toUpperCase();
    const caller = callerOf(input, init);
    if (parts.length === si + 2 && parts[si + 1] === "workspaces" && method === "GET") {
      return this.listWorkspaces();
    }
    if (parts.length < si + 3)
      return errorResponse(404, "route_not_found");
    const workspaceId = decodeURIComponent(parts[si + 1] ?? "");
    const action = parts[si + 2];
    const gated = this.planGate();
    if (gated)
      return gated;
    if (action === "bootstrap" && method === "GET") {
      return this.bootstrap(workspaceId, url, caller);
    }
    if (action === "head" && method === "GET") {
      if (this.offline)
        return errorResponse(503, "unavailable");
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
  listWorkspaces() {
    const ids = new Set([...this.meta.keys(), ...this.workspaces.keys()]);
    const workspaces = [...ids].map((id) => {
      const m = this.meta.get(id);
      return { id, name: m?.name ?? id, kind: m?.kind ?? "personal", role: m?.role ?? "owner" };
    });
    return jsonResponse(200, { workspaces });
  }
  bootstrap(workspaceId, url, caller) {
    if (this.offline)
      return errorResponse(503, "unavailable");
    const ws = this.ws(workspaceId);
    const limit = this.limit(url);
    const after = resumeAfter(url, ws.epoch);
    if (after instanceof Response)
      return after;
    const live = [...ws.records.values()].filter((r) => !r.deleted && r.syncId > after && this.nsVisible(caller, r.ns, "read")).sort((a, b) => a.syncId - b.syncId);
    const page = live.slice(0, limit);
    const complete = live.length <= limit;
    const newAfter = complete ? this.maxSyncId(ws) : page[page.length - 1]?.syncId ?? after;
    return jsonResponse(200, {
      records: page,
      cursor: encodeCursor({ e: ws.epoch, a: newAfter }),
      complete
    });
  }
  delta(workspaceId, url, caller) {
    if (this.offline)
      return errorResponse(503, "unavailable");
    const ws = this.ws(workspaceId);
    const limit = this.limit(url);
    const after = resumeAfter(url, ws.epoch);
    if (after instanceof Response)
      return after;
    const ns = url.searchParams.get("ns");
    const thin = url.searchParams.get("thin") === "1";
    const changed = [...ws.records.values()].filter((r) => r.syncId > after && (!ns || r.ns === ns) && this.nsVisible(caller, r.ns, "read")).sort((a, b) => a.syncId - b.syncId);
    const page = changed.slice(0, limit);
    return jsonResponse(200, {
      records: page.map((r) => {
        if (r.deleted || !thin)
          return r;
        const { conversationId } = r.metadata;
        return {
          ...r,
          metadata: typeof conversationId === "string" ? { conversationId } : {},
          hasBlob: false
        };
      }),
      cursor: encodeCursor({ e: ws.epoch, a: page[page.length - 1]?.syncId ?? after }),
      hasMore: changed.length > limit
    });
  }
  apply(workspaceId, init, caller) {
    if (this.failApply)
      return errorResponse(500, "internal");
    const ws = this.ws(workspaceId);
    const body = readBody(init);
    if (body instanceof Response)
      return body;
    const ops = body.ops;
    if (!Array.isArray(ops) || ops.length < 1 || ops.length > 200) {
      return errorResponse(400, "bad_request");
    }
    const isShared = this.shared.has(workspaceId);
    const results = [];
    for (const op of ops) {
      const ns = String(op.ns ?? "");
      if (!this.nsVisible(caller, ns, "readwrite")) {
        return jsonResponse(403, {
          code: "sync_not_granted",
          message: `no grant to access namespace "${ns}"`
        });
      }
      if (isShared && (op.blob_hash !== undefined || op.bytes !== undefined)) {
        return errorResponse(400, "blobs_not_supported_in_shared_workspaces");
      }
      if (op.replace !== undefined && typeof op.replace !== "boolean") {
        return errorResponse(400, "invalid_op_replace_must_be_boolean");
      }
      const normalized = typeof op.replace === "boolean" ? op.replace ? { ...op, replace: op.patch ?? {}, patch: undefined } : { ...op, replace: undefined } : op;
      results.push(this.applyOne(ws, normalized));
    }
    if (results.length) {
      this.poke(workspaceId, Math.max(...results.map((r) => r.syncId)), [
        ...new Set(results.map((r) => r.ns))
      ]);
    }
    return jsonResponse(200, { results });
  }
  applyOne(ws, op) {
    const ns = String(op.ns);
    const collection = String(op.collection);
    const id = String(op.id);
    const key = pkOf(ns, collection, id);
    const existing = ws.records.get(key);
    const now = Date.now();
    ws.seq += 1;
    const syncId = ws.seq;
    const version = (existing?.version ?? 0) + 1;
    const rec = {
      ns,
      collection,
      id,
      metadata: {},
      version,
      deleted: op.delete === true,
      syncId,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      hasBlob: false
    };
    if (!rec.deleted) {
      rec.metadata = nextMetadata(existing?.metadata, op.replace, op.patch);
      rec.hasBlob = op.blob_hash !== undefined || op.bytes !== undefined ? true : existing?.hasBlob ?? false;
      const blobEncoding = op.blob_encoding ?? existing?.blobEncoding;
      if (blobEncoding !== undefined)
        rec.blobEncoding = blobEncoding;
    }
    ws.records.set(key, rec);
    if (rec.deleted)
      ws.docs.delete(key);
    return { ns, collection, id, syncId, version };
  }
  ws(workspaceId) {
    let s = this.workspaces.get(workspaceId);
    if (!s) {
      s = { epoch: 1, seq: 0, records: new Map, docs: new Map };
      this.workspaces.set(workspaceId, s);
    }
    return s;
  }
  limit(url) {
    const raw = Number(url.searchParams.get("limit"));
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 500;
  }
  maxSyncId(ws) {
    let max = 0;
    for (const r of ws.records.values())
      if (r.syncId > max)
        max = r.syncId;
    return max;
  }
  planGate() {
    if (this.cloudPlanId === undefined)
      return null;
    if (this.cloudPlanId > PLAN_FREE_ID)
      return null;
    return jsonResponse(403, {
      code: "plan_required",
      required_plan: "Pro",
      current_plan_id: this.cloudPlanId,
      message: "Cloud sync and persistence require a Pro plan."
    });
  }
  nsVisible(caller, ns, mode) {
    if (!caller.appId.trim())
      return true;
    return namespaceAccess(this.grants, caller, ns, mode);
  }
}
function callerOf(input, init) {
  const headers = typeof input !== "string" && !(input instanceof URL) ? input.headers : new Headers(init?.headers);
  const appId = headers.get("x-unified-app") ?? "";
  return { appId, kind: headers.get("x-unified-caller") === "agent" ? "agent" : "app" };
}
function makeFakeWebSocket(server) {

  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    readyState = 0;
    protocol = "";
    onopen = null;
    onmessage = null;
    onclose = null;
    onerror = null;
    peer = null;
    constructor(url, protocols) {
      const list = typeof protocols === "string" ? [protocols] : protocols ?? [];
      this.protocol = list.find((p) => p.startsWith("unified-bearer.")) ?? "";
      setTimeout(() => {
        if (this.readyState !== 0)
          return;
        const sock = {
          deliver: (frame) => setTimeout(() => {
            if (this.readyState === 1)
              this.onmessage?.({ data: JSON.stringify(frame) });
          }, 0),
          drop: () => this.finish(1006, "dropped")
        };
        this.readyState = 1;
        this.peer = server._socketOpen(url, sock);
        if (!this.peer)
          return this.finish(4403, "refused");
        this.onopen?.({});
      }, 0);
    }
    send(text) {
      if (this.readyState !== 1 || !this.peer)
        throw new Error("socket not open");
      const peer = this.peer;
      setTimeout(() => {
        if (this.readyState === 1)
          server._socketMessage(peer, text);
      }, 0);
    }
    close(code = 1000, reason = "") {
      this.finish(code, reason);
    }
    finish(code, reason) {
      if (this.readyState === 3)
        return;
      this.readyState = 3;
      if (this.peer)
        server._socketClose(this.peer);
      this.peer = null;
      setTimeout(() => this.onclose?.({ code, reason }), 0);
    }
  }
  return FakeWebSocket;
}
export {
  FakeSyncServer
};

//# debugId=670D630CA0EA968364756E2164756E21
//# sourceMappingURL=index.js.map
