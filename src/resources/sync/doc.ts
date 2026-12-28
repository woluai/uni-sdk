// `SyncDoc` — a document log for one record: a durable, gapless, ordered list
// of opaque updates plus an optional snapshot (PROTOCOL.md "Sync documents").
// The server never reads the bytes; the app picks its own merge (a CRDT such as
// Yjs via `@unifiedai/sdk/yjs`, or a strict op log with `expectSeq`).
//
// Incoming: remote updates reach `onUpdate` in seq order, exactly once per
// session (one exception under "A server that is behind"). They arrive over the
// document's live socket; what it missed is read over HTTP: on a gap, on each
// (re)connect, with the renewal every 20 s, and every 3 s while there is no socket.
//
// Outgoing: edits are saved over HTTP only, one at a time, in order. Each has an
// `op` id the server stores once, so a try whose answer was lost is repeated
// safely. An edit leaves the queue when the answer, a broadcast or a read shows
// its `op`, or when the server refuses it; an outage or a refused sign-in keeps it.
//
// A server that is behind: a head below a seq we have already seen (an empty or
// restored database, a wrong deployment) never clears the queue or moves `seq`
// back. Edits then go out only on condition that the log is at our seq, so they
// can't land in the wrong log. Once the head is back the whole log is delivered
// again (`replay`), in case it is not the one we knew. After any failed request
// or dropped socket the next edit waits for a read that works: only a read shows
// that the server is behind.
import { base64ToBytes, bytesToBase64 } from "../../core/_internal/base64";
import type { Core, RequestOptions } from "../../core/core";
import { emit } from "./emit";
import { syncError } from "./errors";
import { type LiveFrame, LiveSocket, type LiveSocketOptions, pageHidden, retryDelay } from "./live";
import type { DocRef, DocUpdateInfo, PresencePeer, SyncDocLoad } from "./types";

const POLL_MS = 3000;
/** The server lets a socket receive for 45 s after each renewal. */
const RENEW_MS = 20_000;
const GAP_WAIT_MS = 400;
const TIMEOUT_MS = 15_000;
/** For a read that can carry a snapshot: up to 8 MiB on a slow line. */
const LONG_READ_TIMEOUT_MS = 60_000;
const RETRY_MAX_MS = 15_000;
const MAX_PRESENCE_CHARS = 4096;
/** The server's cap on one update; a snapshot may be 8 MiB. */
const MAX_UPDATE_BYTES = 256 * 1024;

interface ReadResponse {
  seq: number;
  snapshotSeq?: number;
  snapshot?: string | null;
  /** `op` is null on rows older than op ids. */
  updates: { seq: number; op?: string | null; data: string }[];
  /** There is another page after the last update here. */
  more?: boolean;
  /** Renewal only: false when the live layer doesn't know our socket. */
  live?: boolean;
}

/** Every page of a read, joined. */
interface Read {
  seq: number;
  /** What `snapshot` covers; 0 without one. */
  snapshotSeq: number;
  snapshot: string | null;
  updates: ReadResponse["updates"];
}

/** How to store an update the log can't take: `append()`'s `orState`. */
export interface WholeState {
  /** Stored in the update's place; a peer that gets it reads the snapshot (`readFrom(seq - 1)`). */
  marker: Uint8Array;
  /** The state to store: everything in `log` plus the update. */
  state: (log: SyncDocLoad) => Uint8Array;
}

interface Pending {
  body: { op: string; data: string; expectSeq?: number; snapshot?: string };
  orState: WholeState | undefined;
  /** `SyncDoc.seen` when it was made: our log can only store it at a later seq. */
  after: number;
  /** Before the next try, replace `body` with one made by `orState`. */
  rebuild: boolean;
  resolve: (r: { seq: number }) => void;
  reject: (e: unknown) => void;
  /** Ends the try in flight. */
  abort: AbortController | null;
}

type HttpError = Error & { status?: number; code?: unknown; body?: { code?: unknown } };

/** The server's code (e.g. doc_seq_conflict) if it gave one, else the SDK's. */
function codeOf(e: HttpError): string {
  const code = typeof e.body?.code === "string" ? e.body.code : e.code;
  return typeof code === "string" ? code : "network_error";
}

/** Ends the request of an edit that something else showed stored: not a failure. */
const STORED = new Error("already stored");

const serverBehind = () =>
  Object.assign(new Error("the server is behind"), { code: "doc_seq_conflict" });

/** The server will never take this edit. Sign-in, rate limits, outages and lost requests pass. */
function isRefusal({ status }: HttpError): boolean {
  return status !== undefined && status >= 400 && status < 500 && ![401, 408, 429].includes(status);
}

function decodeRead(res: Read): SyncDocLoad {
  return {
    snapshot: res.snapshot ? base64ToBytes(res.snapshot) : null,
    updates: res.updates.map((u) => base64ToBytes(u.data)),
    seq: res.seq,
  };
}

export class SyncDoc {
  /** Highest seq delivered (or loaded) without a gap. Never goes down. */
  seq = 0;
  /** The server's snapshot covers every update through this seq, as far as we know. */
  snapshotSeq = 0;

  /** `close()` was called. */
  closed = false;
  private loaded = false;
  /** seq → bytes, or null for our own stored update (already applied locally). */
  private readonly ahead = new Map<number, Uint8Array | null>();
  private readonly pending: Pending[] = [];
  private reason: string | null = null;
  private pumping = false;
  /** Ends the wait between two tries. */
  private wake: (() => void) | null = null;
  /** The server's head was below `seen`, and the log has not been replayed since. */
  private behind = false;
  /** What last failed (a request, the socket), until a read that started later works. */
  private doubt: { error: unknown } | null = null;
  /** The last read of what's new timed out, so the next one gets longer. */
  private slow = false;
  private readonly updateListeners = new Set<(data: Uint8Array, info: DocUpdateInfo) => void>();
  private readonly presenceListeners = new Set<(peers: PresencePeer[]) => void>();
  private readonly peers = new Map<string, PresencePeer>();
  private myPresence: unknown = null;
  private gapTimer: ReturnType<typeof setTimeout> | null = null;
  private readTimer: ReturnType<typeof setInterval> | null = null;
  private catchingUp: Promise<void> | null = null;
  /** A read is wanted that starts after now. */
  private readWanted = false;
  /** Make the next read the socket's renewal too. */
  private renewWanted = false;
  private readonly socket: LiveSocket;
  private readonly route: string;
  private readonly onVisibility = () => {
    if (pageHidden()) return;
    this.socket.wake();
    this.refresh();
  };

  constructor(
    private readonly client: Core,
    workspaceId: string,
    readonly ref: DocRef,
    socketOpts: LiveSocketOptions,
    private readonly onClose: () => void,
  ) {
    const doc = [ref.ns, ref.collection, ref.id].map(encodeURIComponent).join("/");
    this.route = `/sync/${encodeURIComponent(workspaceId)}/docs/${doc}`;
    this.socket = new LiveSocket(
      client,
      `${this.route}/live`,
      socketOpts,
      (f) => this.onFrame(f),
      (c) => this.onConnection(c),
    );
  }

  /** First read: the snapshot (if any) and every update after it. Opens the live socket. */
  async load(): Promise<SyncDocLoad> {
    if (this.closed) throw new Error("SyncDoc is closed");
    if (typeof document !== "undefined")
      document.addEventListener("visibilitychange", this.onVisibility);
    this.socket.open();
    const res = await this.read(0);
    // Whoever closed it has moved on, and must not get the content late.
    if (this.closed) throw new Error("SyncDoc is closed");
    this.seq = Math.max(this.seq, res.seq);
    this.loaded = true;
    // Not now: the caller must have the content before the updates that follow it.
    setTimeout(() => this.arrived(), 0);
    this.scheduleReads();
    // The socket opened during the read: an update stored between the two is in neither.
    if (this.readWanted) void this.catchUp();
    return decodeRead(res);
  }

  /**
   * Read the log from `after` without moving this handle's position — e.g. to
   * get the snapshot stored with an update (`after` = its seq - 1) when a peer
   * signals a state change too large for one update.
   */
  async readFrom(after = 0): Promise<SyncDocLoad> {
    const res = await this.read(after);
    this.drain();
    return decodeRead(res);
  }

  /** Remote updates (and, after falling behind a compaction, a snapshot) in seq order. */
  onUpdate(listener: (data: Uint8Array, info: DocUpdateInfo) => void): () => void {
    this.updateListeners.add(listener);
    return () => this.updateListeners.delete(listener);
  }

  /**
   * Store one update. Resolves with its seq once the server has committed it;
   * until then it is retried, also after `close()`. Rejects only when the server
   * refuses it, with the server's `code`: the caller then has the bytes back.
   * `expectSeq` makes it conditional on the log still being at that seq
   * (0 = only into an empty log); a mismatch rejects with `doc_seq_conflict`.
   * `snapshot` (needs `expectSeq`) is the whole state including this update,
   * stored in the same step.
   * `orState` (not with those two) is for an update over 256 KiB, or a full log:
   * the log is read to its head and `state(log)` stored, on condition that nobody
   * wrote in between; else it is read and built again, as often as it takes.
   */
  append(
    data: Uint8Array,
    opts: { expectSeq?: number; snapshot?: Uint8Array; orState?: WholeState } = {},
  ): Promise<{ seq: number }> {
    if (this.closed) return Promise.reject(new Error("SyncDoc is closed"));
    return new Promise((resolve, reject) => {
      const { orState } = opts;
      const rebuild = !!orState && data.length > MAX_UPDATE_BYTES;
      const body = {
        op: crypto.randomUUID(),
        data: rebuild ? "" : bytesToBase64(data),
        ...(opts.expectSeq !== undefined ? { expectSeq: opts.expectSeq } : {}),
        ...(opts.snapshot ? { snapshot: bytesToBase64(opts.snapshot) } : {}),
      };
      const after = this.seen;
      this.pending.push({ body, orState, after, rebuild, resolve, reject, abort: null });
      void this.pump();
    });
  }

  /** The highest seq the server has shown us, delivered or not. */
  private get seen(): number {
    return Math.max(this.seq, ...this.ahead.keys());
  }

  /**
   * Edits not known to be stored yet, and why the last try failed (`null` while
   * none has): a server code, `sign_in_again`, `timeout`, `network_error`, or
   * `doc_behind` when the server's log is older than what we have seen. That one is
   * also given with `count` 0: edits it had stored may be gone. So everything is saved
   * only when `count` is 0 and `reason` null. A refused edit is not counted:
   * `append()` gave it back.
   */
  get unsaved(): { count: number; reason: string | null } {
    const reason = this.pending.length ? this.reason : null;
    return { count: this.pending.length, reason: reason ?? (this.behind ? "doc_behind" : null) };
  }

  /** Store a state covering every update through `seq`; the server drops those updates. */
  async snapshot(state: Uint8Array, seq: number): Promise<void> {
    const res = await this.post<{ snapshotSeq: number }>("/snapshot", {
      data: bytesToBase64(state),
      seq,
    });
    this.snapshotSeq = Math.max(this.snapshotSeq, res.snapshotSeq);
  }

  /**
   * Short-lived state for this document (e.g. `{ name, color }`), at most 4,096
   * characters as JSON; `null` clears it.
   */
  setPresence(state: unknown): void {
    // The server closes the socket on a larger one, and each reconnect would send it again.
    if (state && JSON.stringify(state).length > MAX_PRESENCE_CHARS)
      throw syncError("invalid_input", `presence is over ${MAX_PRESENCE_CHARS} characters`);
    this.myPresence = state ?? null;
    this.socket.send({ type: "presence", state: this.myPresence });
  }

  /** Everyone else here. Empty while the socket is down. */
  presence(): PresencePeer[] {
    return [...this.peers.values()];
  }

  onPresence(listener: (peers: PresencePeer[]) => void): () => void {
    this.presenceListeners.add(listener);
    return () => this.presenceListeners.delete(listener);
  }

  /** True while updates arrive over the socket (false = polling). */
  get live(): boolean {
    return this.socket.connected;
  }

  /** Leave the document at once. Edits still unsaved keep being sent in the background. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (typeof document !== "undefined")
      document.removeEventListener("visibilitychange", this.onVisibility);
    this.socket.close();
    if (this.gapTimer) clearTimeout(this.gapTimer);
    this.scheduleReads();
    this.updateListeners.clear();
    this.onClose();
  }

  // ─── Incoming ────────────────────────────────────────────────────────────────

  private onFrame(frame: LiveFrame): void {
    if (frame.type === "update") {
      const seq = Number(frame.seq);
      this.settle(frame.op, seq);
      if (seq > this.seq && !this.ahead.has(seq))
        this.ahead.set(seq, base64ToBytes(String(frame.data)));
      this.arrived();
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
      if (this.myPresence !== null) this.socket.send({ type: "presence", state: this.myPresence });
      void this.catchUp();
      this.wake?.();
    } else {
      this.doubt = { error: new Error("the live socket dropped") };
      if (this.peers.size) {
        this.peers.clear();
        this.emitPresence();
      }
    }
    this.scheduleReads();
  }

  /** Deliver the updates that are next in line. */
  private drain(): void {
    if (!this.loaded) return;
    for (const seq of this.ahead.keys()) if (seq <= this.seq) this.ahead.delete(seq);
    for (let next = this.seq + 1; this.ahead.has(next); next++) {
      const data = this.ahead.get(next);
      this.ahead.delete(next);
      this.seq = next;
      if (data) this.emitUpdate(data, { seq: next, snapshot: false, replay: false });
    }
  }

  /** `drain()`, then wait briefly on a gap (two broadcasts can cross) and read what is missing. */
  private arrived(): void {
    this.drain();
    if (!this.loaded || this.closed || !this.ahead.size || this.gapTimer) return;
    this.gapTimer = setTimeout(() => {
      this.gapTimer = null;
      if (this.ahead.size) void this.catchUp();
    }, GAP_WAIT_MS);
  }

  /**
   * Read everything after `seq` over HTTP. Resolves when a read that started
   * after this call has ended, whether or not it worked: the next one tries again.
   */
  catchUp(): Promise<void> {
    this.readWanted = true;
    if (!this.loaded) return Promise.resolve(); // load() looks at `readWanted`
    this.catchingUp ??= this.doCatchUp();
    return this.catchingUp;
  }

  private async doCatchUp(): Promise<void> {
    try {
      while (this.readWanted) {
        this.readWanted = false;
        const clientId = this.renewWanted ? this.socket.clientId : null;
        this.renewWanted = false;
        const from = this.seq;
        let known = this.seen;
        try {
          let res = await this.read(from, clientId);
          this.slow = false;
          const replay = this.behind;
          if (replay && res.seq >= known) {
            known = this.seen;
            res = await this.read(0);
          }
          if (res.seq < known) continue; // `read()` noted it
          this.behind = false;
          if (replay) for (const p of this.pending) p.after = 0; // this is our log from now on
          this.deliver(res, replay);
        } catch (err) {
          // The next poll, renewal or reconnect tries again.
          this.doubt = { error: err };
          this.slow = !this.slow && codeOf(err as HttpError) === "timeout";
        }
      }
    } finally {
      this.catchingUp = null;
    }
  }

  /** Hand on what a read returned past `seq`, or all of it (`replay`). */
  private deliver(res: Read, replay: boolean): void {
    const from = replay ? 0 : this.seq;
    if (res.snapshot && res.snapshotSeq > from) {
      // We fell behind a compaction: the snapshot replaces the pruned updates.
      this.seq = Math.max(this.seq, res.snapshotSeq);
      const info = { seq: res.snapshotSeq, snapshot: true, replay };
      this.emitUpdate(base64ToBytes(res.snapshot), info);
    }
    for (const u of res.updates) {
      if (u.seq <= from) continue;
      const own = !replay && this.ahead.get(u.seq) === null;
      this.seq = Math.max(this.seq, u.seq);
      if (!own) this.emitUpdate(base64ToBytes(u.data), { seq: u.seq, snapshot: false, replay });
    }
    this.drain();
  }

  /** Poll while there is no socket, renew while there is one; neither while the page is hidden. */
  private scheduleReads(): void {
    if (this.readTimer) clearInterval(this.readTimer);
    this.readTimer = null;
    if (!this.loaded || this.closed) return;
    this.readTimer = setInterval(
      () => {
        if (!pageHidden()) this.refresh();
      },
      this.live ? RENEW_MS : POLL_MS,
    );
  }

  private refresh(): void {
    this.renewWanted = true;
    void this.catchUp();
  }

  // ─── Outgoing ────────────────────────────────────────────────────────────────

  /** `op` is stored at `seq`: the answer, a broadcast or a read said so. */
  private settle(op: unknown, seq: number): void {
    const i = this.pending.findIndex((p) => p.body.op === op);
    if (i < 0) return;
    const p = this.pending[i] as Pending;
    if (seq <= p.after) {
      this.behind = true; // stored, but in another log than ours
      return;
    }
    this.pending.splice(i, 1);
    if (seq > this.seq) this.ahead.set(seq, null);
    if (p.body.snapshot) this.snapshotSeq = Math.max(this.snapshotSeq, seq);
    p.resolve({ seq });
    p.abort?.abort(STORED);
    this.wake?.();
  }

  /** Send the queue, one edit at a time, until it is empty. */
  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    let tries = 0;
    for (;;) {
      const p = this.pending[0];
      if (!p) break;
      try {
        await this.trySend(p, tries > 0);
        tries = 0;
      } catch (err) {
        const e = err as HttpError;
        const code = codeOf(e);
        const conflict = code === "doc_seq_conflict";
        // Without an `expectSeq` of its own, the condition was ours, for a server that was behind.
        const waits = conflict && (this.behind || p.body.expectSeq === undefined);
        // A state that no longer covers the log, or a log with no room for the update.
        const redo = p.orState && (code === "doc_log_full" || (conflict && p.body.snapshot));
        if (redo) p.rebuild = true;
        if (this.pending[0] !== p) {
          tries = 0; // a broadcast or a read showed it stored
        } else if (isRefusal(e) && !waits && !redo) {
          this.pending.shift();
          p.reject(Object.assign(new Error(e.message), { code, status: e.status, cause: err }));
          continue;
        } else {
          this.reason = waits ? "doc_behind" : e.status === 401 ? "sign_in_again" : code;
          await this.wait(retryDelay(++tries, RETRY_MAX_MS));
          continue;
        }
      }
      this.reason = null;
    }
    this.reason = null;
    this.pumping = false;
  }

  private async trySend(p: Pending, again: boolean): Promise<void> {
    if (again || this.doubt) {
      // Read first: a lost try may have been stored, and a server back from an
      // outage may be behind.
      await (this.loaded ? this.catchUp() : this.read(0));
      if (this.doubt) throw this.doubt.error;
      if (this.pending[0] !== p) return; // the read showed it stored
    }
    if (p.rebuild && p.orState) {
      const known = this.seen;
      const log = await this.readFrom(0);
      if (log.seq < known) throw serverBehind();
      p.body = {
        op: crypto.randomUUID(),
        data: bytesToBase64(p.orState.marker),
        expectSeq: log.seq,
        snapshot: bytesToBase64(p.orState.state(log)),
      };
      p.rebuild = false;
    }
    p.abort = new AbortController();
    let body = p.body;
    if (this.behind) {
      // Only into a log that is where we left it.
      const { seen } = this;
      if ((body.expectSeq ?? seen) !== seen) throw serverBehind();
      body = { ...body, expectSeq: seen };
    }
    const res = await this.post<{ seq: number }>("/updates", body, p.abort);
    if (typeof res?.seq !== "number") throw new Error("the server's answer has no seq");
    this.settle(p.body.op, res.seq);
    if (this.pending.includes(p)) throw serverBehind();
    this.arrived();
  }

  /** Wait `ms`, or until the socket or the browser is back online. */
  private wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        globalThis.removeEventListener?.("online", done);
        this.wake = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      globalThis.addEventListener?.("online", done);
      this.wake = done;
    });
  }

  // ─── Requests ────────────────────────────────────────────────────────────────

  /**
   * Read to the head, page by page, settling every edit of ours it shows, and
   * noting whether the server is behind.
   */
  private async read(after: number, clientId: string | null = null): Promise<Read> {
    const out: Read = { seq: 0, snapshotSeq: 0, snapshot: null, updates: [] };
    const { seen, doubt } = this;
    const long = this.slow || after === 0 || after < this.snapshotSeq;
    const ms = long ? LONG_READ_TIMEOUT_MS : TIMEOUT_MS;
    let compacted = 0;
    let from = after;
    for (let renew = clientId; ; renew = null) {
      const page: ReadResponse = renew
        ? await this.request(
            "/live",
            { method: "POST", body: { clientId: renew, after: from } },
            ms,
          )
        : await this.request("", { method: "GET", query: { after: from } }, ms);
      if (renew && page.live === false) this.socket.drop(renew);
      else if (renew) this.socket.lasted();
      for (const u of page.updates) if (u.op) this.settle(u.op, u.seq);
      compacted = page.snapshotSeq ?? compacted;
      if (page.snapshot) {
        // On a later page: someone compacted meanwhile, and it covers the pages before.
        out.snapshot = page.snapshot;
        out.snapshotSeq = compacted;
        out.updates = [];
      }
      out.updates = out.updates.concat(page.updates);
      out.seq = page.seq;
      if (!page.more) break;
      const last = page.updates.at(-1)?.seq ?? compacted;
      if (last <= from) throw new Error("the document read made no progress");
      from = last;
    }
    this.snapshotSeq = Math.max(this.snapshotSeq, compacted);
    if (out.seq < seen) this.behind = true;
    if (this.doubt === doubt) this.doubt = null;
    this.socket.allow();
    return out;
  }

  private post<T>(suffix: string, body: object, abort?: AbortController): Promise<T> {
    // A whole state can take longer than 15 s to upload: allow for 50 KB/s.
    const { snapshot, data } = body as { snapshot?: string; data: string };
    const ms = TIMEOUT_MS + Math.max(0, (snapshot ?? data).length - 400_000) / 50;
    return this.request<T>(suffix, { method: "POST", body }, ms, abort);
  }

  /** One request, given up after `ms` even if the transport ignores the signal. */
  private request<T>(
    suffix: string,
    options: RequestOptions,
    ms: number,
    abort = new AbortController(),
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const fail = (err: unknown) => {
        if (err !== STORED) this.doubt = { error: err };
        reject(err);
      };
      const timer = setTimeout(() => {
        abort.abort(Object.assign(new Error("the request timed out"), { code: "timeout" }));
      }, ms);
      abort.signal.addEventListener("abort", () => fail(abort.signal.reason), { once: true });
      this.client
        .request<T>(`/api/v1${this.route}${suffix}`, {
          ...options,
          retry: false,
          signal: abort.signal,
        })
        .then(resolve, (err) => {
          if (!abort.signal.aborted) fail(err);
        })
        .finally(() => clearTimeout(timer));
    });
  }

  private emitUpdate(data: Uint8Array, info: DocUpdateInfo): void {
    emit(this.updateListeners, data, info);
  }

  private emitPresence(): void {
    emit(this.presenceListeners, this.presence());
  }
}
