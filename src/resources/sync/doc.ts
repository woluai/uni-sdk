// `SyncDoc` — a document log for one record: a durable, gapless, ordered list
// of opaque updates plus an optional snapshot (PROTOCOL.md "Sync documents").
// The server never reads the bytes; the app picks its own merge (a CRDT such as
// Yjs via `@unifiedai/sdk/yjs`, or a strict op log with `expectSeq`).
//
// Delivery: remote updates reach `onUpdate` in seq order, exactly once per
// session. Live updates arrive over the workspace socket; gaps (two senders
// whose broadcasts crossed, a dropped socket) are filled from HTTP. With no
// socket, the doc polls HTTP.
//
// Appends are at-least-once: an update the server stored but never confirmed
// (the socket dropped between commit and ack) is sent again on reconnect.
// That is harmless for a CRDT; a strict log should pass `expectSeq`.
import { base64ToBytes, bytesToBase64 } from "../../core/_internal/base64";
import type { Core } from "../../core/core";
import type { Listener, LiveFrame, LiveSocket } from "./live";
import type { DocRef, DocUpdateInfo, PresencePeer, SyncDocLoad } from "./types";

const POLL_MS = 3000;
const GAP_WAIT_MS = 400;

interface ReadResponse {
  seq: number;
  snapshotSeq: number;
  snapshot: string | null;
  updates: { seq: number; data: string }[];
}

interface Pending {
  ref: string;
  data: string;
  expectSeq?: number;
  resolve: (r: { seq: number }) => void;
  reject: (e: unknown) => void;
  /** Already handed to the socket on the current connection. */
  sent: boolean;
}

let refCounter = 0;

export class SyncDoc {
  /** Highest seq delivered (or loaded) without a gap. */
  seq = 0;
  /** The server's snapshot covers every update through this seq (as of the last read). */
  snapshotSeq = 0;

  private loaded = false;
  private closed = false;
  /** seq → bytes, or null for our own acked update (already applied locally). */
  private readonly ahead = new Map<number, Uint8Array | null>();
  private readonly pending: Pending[] = [];
  private readonly updateListeners = new Set<(data: Uint8Array, info: DocUpdateInfo) => void>();
  private readonly presenceListeners = new Set<(peers: PresencePeer[]) => void>();
  private readonly peers = new Map<string, PresencePeer>();
  private myPresence: unknown = null;
  private gapTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private catchingUp: Promise<void> | null = null;
  private readonly unsubs: (() => void)[] = [];
  private release: (() => void) | null = null;
  private joined = false;
  private readonly key: string;
  private readonly frameListener: Listener = (f) => this.onFrame(f);

  constructor(
    private readonly client: Core,
    private readonly workspaceId: string,
    readonly ref: DocRef,
    private readonly socket: LiveSocket,
    private readonly onClose: () => void,
  ) {
    this.key = JSON.stringify([ref.ns, ref.collection, ref.id]);
  }

  /**
   * First read: the snapshot (if any) and every update after it. Joins the
   * live room BEFORE reading so nothing between the read and the join is lost.
   */
  async load(): Promise<SyncDocLoad> {
    if (this.closed) throw new Error("SyncDoc is closed");
    this.unsubs.push(this.socket.onFrame(this.frameListener));
    this.unsubs.push(this.socket.onConnection((c) => this.onConnection(c)));
    this.release = this.socket.retain();
    this.socket.join(this.key, this.ref);
    this.joined = true;
    const res = await this.read(0);
    this.seq = res.seq;
    this.snapshotSeq = res.snapshotSeq;
    this.loaded = true;
    this.dropAhead();
    this.drain();
    this.syncPolling();
    return {
      snapshot: res.snapshot ? base64ToBytes(res.snapshot) : null,
      updates: res.updates.map((u) => base64ToBytes(u.data)),
      seq: res.seq,
    };
  }

  /**
   * Read the log from `after` without moving this handle's position — e.g. to
   * re-read everything (`after = 0`) when a peer signals a state change too
   * large for one update.
   */
  async readFrom(after = 0): Promise<SyncDocLoad> {
    const res = await this.read(after);
    this.snapshotSeq = Math.max(this.snapshotSeq, res.snapshotSeq);
    return {
      snapshot: res.snapshot ? base64ToBytes(res.snapshot) : null,
      updates: res.updates.map((u) => base64ToBytes(u.data)),
      seq: res.seq,
    };
  }

  /** Remote updates (and, after falling behind a compaction, a snapshot) in seq order. */
  onUpdate(listener: (data: Uint8Array, info: DocUpdateInfo) => void): () => void {
    this.updateListeners.add(listener);
    return () => this.updateListeners.delete(listener);
  }

  /**
   * Store one update. Resolves with its seq once the server has committed it.
   * `expectSeq` makes it conditional on the log still being at that seq
   * (0 = only into an empty log); a mismatch rejects with `doc_seq_conflict`.
   */
  append(data: Uint8Array, opts: { expectSeq?: number } = {}): Promise<{ seq: number }> {
    if (this.closed) return Promise.reject(new Error("SyncDoc is closed"));
    return new Promise((resolve, reject) => {
      const p: Pending = {
        ref: `r${++refCounter}`,
        data: bytesToBase64(data),
        resolve,
        reject,
        sent: false,
        ...(opts.expectSeq !== undefined ? { expectSeq: opts.expectSeq } : {}),
      };
      this.pending.push(p);
      this.flushPending();
    });
  }

  /** Store a state covering every update through `seq`; the server drops those updates. */
  async snapshot(state: Uint8Array, seq: number): Promise<void> {
    const res = await this.client.request<{ snapshotSeq: number }>(this.path("/snapshot"), {
      method: "POST",
      body: { data: bytesToBase64(state), seq },
      retry: false,
    });
    this.snapshotSeq = Math.max(this.snapshotSeq, res.snapshotSeq);
  }

  /** Short-lived state for this document (e.g. `{ name, color }`); `null` clears it. */
  setPresence(state: unknown): void {
    this.myPresence = state ?? null;
    this.socket.send({ type: "presence", doc: this.ref, state: this.myPresence });
  }

  /** Everyone else here. Empty while the socket is down. */
  presence(): PresencePeer[] {
    return [...this.peers.values()];
  }

  onPresence(listener: (peers: PresencePeer[]) => void): () => void {
    this.presenceListeners.add(listener);
    return () => this.presenceListeners.delete(listener);
  }

  /** True while updates are flowing over the socket (false = polling). */
  get live(): boolean {
    return this.socket.connected;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.joined) this.socket.leave(this.key);
    for (const u of this.unsubs.splice(0)) u();
    if (this.gapTimer) clearTimeout(this.gapTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.release?.();
    for (const p of this.pending.splice(0)) p.reject(new Error("SyncDoc closed"));
    this.onClose();
  }

  // ─── Incoming ────────────────────────────────────────────────────────────────

  private sameDoc(doc: unknown): boolean {
    const d = doc as DocRef | undefined;
    return (
      !!d && d.ns === this.ref.ns && d.collection === this.ref.collection && d.id === this.ref.id
    );
  }

  private onFrame(frame: LiveFrame): void {
    if (!this.sameDoc(frame.doc)) return;
    if (frame.type === "update") {
      const seq = Number(frame.seq);
      if (seq > this.seq && !this.ahead.has(seq))
        this.ahead.set(seq, base64ToBytes(String(frame.data)));
      this.drain();
    } else if (frame.type === "ack" || frame.type === "nack") {
      const i = this.pending.findIndex((p) => p.ref === frame.ref);
      if (i < 0) return;
      const p = this.pending.splice(i, 1)[0] as Pending;
      if (frame.type === "ack") this.ownSeq(p, Number(frame.seq));
      else
        p.reject(
          Object.assign(new Error(String(frame.message ?? frame.code)), { code: frame.code }),
        );
    } else if (frame.type === "presence") {
      const clientId = String(frame.clientId);
      if (frame.state === null || frame.state === undefined) this.peers.delete(clientId);
      else this.peers.set(clientId, { clientId, userId: String(frame.userId), state: frame.state });
      this.emitPresence();
    }
  }

  private onConnection(connected: boolean): void {
    if (this.closed) return;
    if (connected) {
      if (this.myPresence !== null)
        this.socket.send({ type: "presence", doc: this.ref, state: this.myPresence });
      for (const p of this.pending) p.sent = false;
      this.flushPending();
      if (this.loaded) void this.catchUp();
    } else {
      if (this.peers.size) {
        this.peers.clear();
        this.emitPresence();
      }
      // Unconfirmed socket appends go again over HTTP.
      if (this.pending.length) this.flushPending();
    }
    this.syncPolling();
  }

  private ownSeq(p: Pending, seq: number): void {
    if (seq > this.seq) this.ahead.set(seq, null);
    this.socket.echo(
      { type: "update", doc: this.ref, seq, data: p.data, origin: "local" },
      this.frameListener,
    );
    p.resolve({ seq });
    this.drain();
  }

  /** Deliver contiguous updates; wait briefly on a gap, then fill it from HTTP. */
  private drain(): void {
    if (!this.loaded) return;
    for (;;) {
      const next = this.seq + 1;
      if (!this.ahead.has(next)) break;
      const data = this.ahead.get(next);
      this.ahead.delete(next);
      this.seq = next;
      if (data) this.emitUpdate(data, { seq: next, snapshot: false });
    }
    if (this.ahead.size && !this.gapTimer) {
      this.gapTimer = setTimeout(() => {
        this.gapTimer = null;
        if (this.ahead.size) void this.catchUp();
      }, GAP_WAIT_MS);
    }
  }

  private dropAhead(): void {
    for (const seq of this.ahead.keys()) if (seq <= this.seq) this.ahead.delete(seq);
  }

  /** Read everything after `seq` over HTTP. Single-flighted. */
  catchUp(): Promise<void> {
    if (!this.catchingUp) {
      this.catchingUp = this.doCatchUp().finally(() => {
        this.catchingUp = null;
      });
    }
    return this.catchingUp;
  }

  private async doCatchUp(): Promise<void> {
    if (this.closed || !this.loaded) return;
    let res: ReadResponse;
    try {
      res = await this.read(this.seq);
    } catch {
      return; // next poll / reconnect tries again
    }
    if (this.closed) return;
    if (res.snapshot) {
      // We fell behind a compaction: the snapshot replaces the pruned updates.
      this.seq = res.snapshotSeq;
      this.emitUpdate(base64ToBytes(res.snapshot), { seq: res.snapshotSeq, snapshot: true });
    }
    this.snapshotSeq = res.snapshotSeq;
    for (const u of res.updates) {
      if (u.seq <= this.seq) continue;
      if (!this.ahead.has(u.seq)) this.ahead.set(u.seq, base64ToBytes(u.data));
    }
    this.drain();
    this.dropAhead();
  }

  // ─── Outgoing ────────────────────────────────────────────────────────────────

  private flushPending(): void {
    if (this.socket.connected) {
      for (const p of this.pending) {
        if (p.sent) continue;
        const frame: LiveFrame = { type: "update", doc: this.ref, ref: p.ref, data: p.data };
        if (p.expectSeq !== undefined) frame.expectSeq = p.expectSeq;
        p.sent = this.socket.send(frame);
      }
      return;
    }
    // No socket: append over HTTP, in order.
    void this.flushHttp();
  }

  private httpFlushing = false;

  private async flushHttp(): Promise<void> {
    if (this.httpFlushing) return;
    this.httpFlushing = true;
    try {
      while (!this.socket.connected && this.pending.length && !this.closed) {
        const p = this.pending[0] as Pending;
        p.sent = true;
        try {
          const res = await this.client.request<{ seq: number }>(this.path("/updates"), {
            method: "POST",
            body: {
              data: p.data,
              ...(p.expectSeq !== undefined ? { expectSeq: p.expectSeq } : {}),
              ...(this.socket.clientId ? { origin: this.socket.clientId } : {}),
            },
            retry: false,
          });
          this.pending.shift();
          this.ownSeq(p, res.seq);
        } catch (err) {
          const status = (err as { status?: number }).status;
          if (status !== undefined && status < 500 && status !== 429) {
            this.pending.shift();
            // Same shape as a socket nack: `code` is the server's code (e.g. doc_seq_conflict).
            const body = (err as { body?: { code?: unknown } }).body;
            p.reject(
              Object.assign(new Error((err as Error).message), {
                code: typeof body?.code === "string" ? body.code : (err as { code?: unknown }).code,
                status,
                cause: err,
              }),
            );
            continue;
          }
          p.sent = false;
          break; // transient: the next poll tick retries
        }
      }
    } finally {
      this.httpFlushing = false;
    }
  }

  private syncPolling(): void {
    const want = this.loaded && !this.closed && !this.socket.connected;
    if (want && !this.pollTimer) {
      this.pollTimer = setInterval(() => {
        if (this.pending.length) void this.flushHttp();
        void this.catchUp();
      }, POLL_MS);
    } else if (!want && this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────────

  private read(after: number): Promise<ReadResponse> {
    return this.client.request<ReadResponse>(this.path(""), {
      method: "GET",
      query: { after },
      retry: false,
    });
  }

  private path(suffix: string): string {
    const r = this.ref;
    return `/api/v1/sync/${encodeURIComponent(this.workspaceId)}/docs/${encodeURIComponent(r.ns)}/${encodeURIComponent(r.collection)}/${encodeURIComponent(r.id)}${suffix}`;
  }

  private emitUpdate(data: Uint8Array, info: DocUpdateInfo): void {
    for (const l of this.updateListeners) {
      try {
        l(data, info);
      } catch {
        // isolated
      }
    }
  }

  private emitPresence(): void {
    const peers = this.presence();
    for (const l of this.presenceListeners) {
      try {
        l(peers);
      } catch {
        // isolated
      }
    }
  }
}
