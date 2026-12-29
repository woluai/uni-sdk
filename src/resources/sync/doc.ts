// `SyncDoc` — a document log for one record: a durable, gapless, ordered list
// of opaque updates plus an optional snapshot (PROTOCOL.md "Sync documents").
// The server never reads the bytes; the app picks its own merge (a CRDT such as
// Yjs via `@unifiedai/sdk/yjs`, or a strict op log with `expectSeq`).
//
// Incoming: remote updates reach `onUpdate` in seq order, exactly once per
// session (until the log is replaced, see below). They arrive over the
// document's live socket; what it missed is read over HTTP: on a gap, on each
// (re)connect, with the renewal every 16 to 20 s, and about every 3 s while there is no socket.
//
// Outgoing: edits are saved over HTTP only, one at a time, in order. Each has an
// `op` id the server stores once, so a try whose answer was lost is repeated
// safely. An edit leaves the queue when the answer, a broadcast or a read shows
// its `op`, or when the server refuses it; an outage or a refused sign-in keeps it.
// When the page is hidden it may never run again, so what is unsaved then goes at once, in
// requests that the browser finishes without the page.
//
// A replaced log: every log has a random `logId`, and another one means another log
// (a restored database, a record deleted and made again, a wrong server). Every
// write names the log we read, so the server refuses it in any other. The new log
// is then read and delivered from its start (`replay`). An edit made for the old one
// is stored as a whole state if it has an `orState` that can merge it. Without one
// only the app can tell what it is worth in the new log: it is held until its own log
// is back or `close()` hands it back. Edits made after the replay go into the new log.
import { base64ToBytes, bytesToBase64 } from "../../core/_internal/base64";
import type { Core, RequestOptions } from "../../core/core";
import { emit } from "./emit";
import { syncError } from "./errors";
import { type LiveFrame, LiveSocket, type LiveSocketOptions, pageHidden, retryDelay } from "./live";
import {
  type DocRef,
  type DocUpdateInfo,
  MAX_UPDATE_BYTES,
  type PresencePeer,
  type SyncDocLoad,
} from "./types";

/**
 * Between two reads: while there is no socket, and with one, which receives for 45 s after each.
 * Spread, as a restart of the live layer drops the sockets of all clients at the same moment.
 */
const [POLL_MIN_MS, POLL_MAX_MS] = [2250, 3750];
const [RENEW_MIN_MS, RENEW_MAX_MS] = [16_000, 20_000];
/** Once the server refused it: access may be given back, and a page that is shown again asks at once. */
const [REFUSED_MIN_MS, REFUSED_MAX_MS] = [4 * 60_000, 6 * 60_000];
const GAP_WAIT_MS = 400;
const TIMEOUT_MS = 15_000;
/** For a read that can carry a snapshot: up to 8 MiB on a slow line. */
const LONG_READ_TIMEOUT_MS = 60_000;
const RETRY_MAX_MS = 15_000;
const MAX_PRESENCE_CHARS = 4096;
/** Browsers let the bodies of all requests that outlive a page have 64 KiB together, and fail one that is over. */
const MAX_OUTLIVING_CHARS = 64 * 1024;
/** How much is in such requests now, of all documents: the limit is for the page. */
let outlivingChars = 0;

interface ReadResponse {
  /** null for a document never written: it has no log yet. */
  logId: string | null;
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

/** Every page of a read, joined. All of one log. */
interface Read {
  logId: string | null;
  seq: number;
  /** What `snapshot` covers; 0 without one. */
  snapshotSeq: number;
  snapshot: string | null;
  updates: ReadResponse["updates"];
}

/** How to store an update the log can't take: `append()`'s `orState`. */
export interface WholeState {
  /**
   * Stored in the update's place; a peer that gets it reads the snapshot (`readFrom(seq - 1)`).
   * Our own `onUpdate` gets zero bytes for it, in its place among the updates of others; or the
   * snapshot, if a read shows it first.
   */
  marker: Uint8Array;
  /**
   * The state to store: everything in `log` plus the update. `replaced`: `log` is not
   * the one the update was made for. Throw to have `append()` reject with that error.
   */
  state: (log: SyncDocLoad, replaced: boolean) => Uint8Array;
  /**
   * For an edit in several updates. `log` is what the log has now, from just before the first of
   * them or from a snapshot on. null if the edit is in it, else the updates to send instead.
   */
  again?: (log: SyncDocLoad) => Uint8Array[] | null;
}

/** An edit that is stored as several updates, one after the other. */
interface Parts {
  data: string[];
  /** The one that `body` carries; past the last, all are stored. */
  at: number;
  /** Where the first and the last are in the log. */
  first: number;
  last: number;
}

interface Pending {
  body: { op: string; data: string; expectSeq?: number; snapshot?: string };
  parts: Parts | null;
  orState: WholeState | undefined;
  /** The log it was made for, if that was replaced since. null: the one we have now. */
  madeFor: string | null;
  /** The log was replaced since it was made. */
  replaced: boolean;
  /** Before the next try, replace `body` with one made by `orState`. */
  rebuild: boolean;
  /** It is one: `onUpdate` is told where it went in. */
  marker: boolean;
  resolve: (r: { seq: number }) => void;
  reject: (e: unknown) => void;
  /** Ends the try in flight. */
  abort: AbortController | null;
  /** It is in a request that outlives the page. */
  outlives: boolean;
}

/** What it takes in a request, about: base64 and a few names. */
const sizeOf = ({ body }: Pending) => body.data.length + (body.snapshot?.length ?? 0) + 300;

/**
 * `client`, but the browser finishes its requests also when the page is gone.
 * ponytail: `RequestOptions` has no `keepalive`; once it does, that takes the place of this.
 */
function outliving(client: Core): Core {
  const { options } = client as unknown as { options: { fetch: typeof fetch } };
  const send = (url: string | URL | Request, init?: RequestInit) =>
    options.fetch(url, { ...init, keepalive: true });
  const own = { ...options, fetch: send };
  // Not a copy: a new sign-in token that one of them asks for is for both.
  return new Proxy(client, { get: (c, key) => (key === "options" ? own : Reflect.get(c, key)) });
}

type HttpError = Error & { status?: number; code?: unknown; body?: { code?: unknown } };

/** The server's code (e.g. doc_seq_conflict) if it gave one, else the SDK's. */
function codeOf(e: HttpError): string {
  const code = typeof e.body?.code === "string" ? e.body.code : e.code;
  return typeof code === "string" ? code : "network_error";
}

/** Ends the request of an edit that something else showed stored: not a failure. */
const STORED = new Error("already stored");

const LOG_REPLACED = "doc_log_replaced";
const logReplaced = () =>
  Object.assign(new Error("the document's log was replaced"), { code: LOG_REPLACED });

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
  /** Highest seq delivered (or loaded) without a gap. Goes down only when the log is replaced. */
  seq = 0;
  /** The server's snapshot covers every update through this seq, as far as we know. */
  snapshotSeq = 0;

  /** `close()` was called. */
  closed = false;
  private loaded = false;
  /** The log everything here is about. null until there is one: then `seq` is 0. */
  private logId: string | null = null;
  /** Something showed that the server has another log, and it is not read yet. */
  private stale = false;
  /** seq → bytes: none for our own marker, null for our own stored update (already applied locally). */
  private readonly ahead = new Map<number, Uint8Array | null>();
  private readonly pending: Pending[] = [];
  private reason: string | null = null;
  /** Why the server refused our last read, e.g. `not_a_member`. */
  private noAccess: string | null = null;
  private pumping = false;
  /** Ends the wait between two tries. */
  private wake: (() => void) | null = null;
  /** The last read of what's new timed out, so the next one gets longer. */
  private slow = false;
  /** Allowed for the upload of each character, on top of 15 s. Grows when that was too little. */
  private msPerChar = 1 / 50;
  private readonly updateListeners = new Set<(data: Uint8Array, info: DocUpdateInfo) => void>();
  private readonly presenceListeners = new Set<(peers: PresencePeer[]) => void>();
  private readonly peers = new Map<string, PresencePeer>();
  private myPresence: unknown = null;
  private gapTimer: ReturnType<typeof setTimeout> | null = null;
  private readTimer: ReturnType<typeof setTimeout> | undefined;
  private catchingUp: Promise<void> | null = null;
  /** A read is wanted that starts after now. */
  private readWanted = false;
  /** Make the next read the socket's renewal too. */
  private renewWanted = false;
  private readonly socket: LiveSocket;
  private readonly route: string;
  private readonly onVisibility = (e: Event) => {
    if (pageHidden()) return this.sendAll();
    if (e.type === "pagehide") return; // some browsers say it before the page is hidden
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
    // A page that was hidden already says only this when it goes.
    globalThis.addEventListener?.("pagehide", this.onVisibility);
    this.socket.open();
    const res = await this.read(0);
    // Whoever closed it has moved on, and must not get the content late.
    if (this.closed) throw new Error("SyncDoc is closed");
    this.seq = Math.max(this.seq, res.seq);
    if (res.logId && res.logId !== this.logId) this.ahead.clear();
    // null: the read was before our first edit was stored, or the next one shows otherwise.
    this.logId = res.logId ?? this.logId;
    this.loaded = true;
    // Not now: the caller must have the content before the updates that follow it.
    setTimeout(() => this.arrived(), 0);
    this.scheduleReads();
    // The socket opened, or an update arrived, during the read: it may not have it.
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
    if (!this.isOurs(res.logId)) {
      void this.catchUp();
      throw logReplaced();
    }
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
   * stored in the same step; past an empty log only after `load()`. Like `snapshot()`,
   * build it and pass it in one step.
   * `orState` is for an update over 256 KiB, a full or replaced log, or an `expectSeq`
   * that didn't match: the log is read to its head and `state(log)` stored, on condition
   * that nobody wrote in between; else it is read and built again, as often as it takes.
   * Without it, an edit made for a log that was
   * replaced is held while `onUpdate` gives the new content (`replay`). It is sent if
   * its own log comes back, and rejects with `doc_log_replaced` on `close()`. An edit
   * made after the replay is for the new log, and is sent there.
   * `marker`: `data` is a marker by itself, so our own `onUpdate` is told of it as well.
   * An array is one edit in several updates, for one over 256 KiB. Each goes in like any
   * other, with whatever others store in between, so it needs no quiet moment. A reader puts
   * them together; a `snapshot()` must not cover one before the last is there. In case one did,
   * `orState.again` is asked at the end. Resolves with the seq of the last.
   */
  append(
    data: Uint8Array,
    opts?: { expectSeq?: number; snapshot?: Uint8Array; orState?: WholeState; marker?: boolean },
  ): Promise<{ seq: number }>;
  append(data: Uint8Array[], opts: { orState: Required<WholeState> }): Promise<{ seq: number }>;
  append(
    data: Uint8Array | Uint8Array[],
    opts: {
      expectSeq?: number;
      snapshot?: Uint8Array;
      orState?: WholeState;
      marker?: boolean;
    } = {},
  ): Promise<{ seq: number }> {
    if (this.closed) return Promise.reject(new Error("SyncDoc is closed"));
    return new Promise((resolve, reject) => {
      const { orState, marker = false } = opts;
      const several = Array.isArray(data);
      const rebuild = !!orState && !several && data.length > MAX_UPDATE_BYTES;
      const body = {
        op: crypto.randomUUID(),
        data: rebuild || several ? "" : bytesToBase64(data),
        ...(opts.expectSeq !== undefined ? { expectSeq: opts.expectSeq } : {}),
        ...(opts.snapshot ? { snapshot: bytesToBase64(opts.snapshot) } : {}),
      };
      const how = { parts: null, orState, marker, madeFor: null, replaced: false, rebuild };
      const p: Pending = { body, ...how, resolve, reject, abort: null, outlives: false };
      if (several) this.startParts(p, data);
      this.pending.push(p);
      void this.pump();
      if (pageHidden()) this.sendAll();
    });
  }

  /**
   * Edits not known to be stored yet, and why the last try failed (`null` while
   * none has): a server code, `sign_in_again`, `timeout`, `network_error`, or
   * `doc_log_replaced`: they are held (see `append()`), or the new log is not read
   * yet, which is also said with `count` 0. So is the code with which the server refuses to
   * let us read the document (e.g. `not_a_member`), until it does again: nothing arrives any
   * more. So everything is saved only when `count` is 0 and `reason` null. A refused edit is
   * not counted: `append()` gave it back.
   */
  get unsaved(): { count: number; reason: string | null } {
    const count = this.pending.length;
    if (this.stale || this.held) return { count, reason: LOG_REPLACED };
    // After close() only the edits matter.
    return { count, reason: (count ? this.reason : null) ?? (this.closed ? null : this.noAccess) };
  }

  private get held(): boolean {
    return this.pending.some((p) => this.isHeld(p));
  }

  /** It can't be sent: it was made for another log, and has no `orState` to merge it. */
  private isHeld({ orState, madeFor }: Pending): boolean {
    return !orState && madeFor !== null && madeFor !== this.logId;
  }

  /**
   * Store a state covering every update through `seq`; the server drops those updates.
   * Build `state` and call this in one step, with nothing awaited in between: after a
   * replay (`onUpdate`) a state of the old log would replace the new log's updates.
   */
  async snapshot(state: Uint8Array, seq: number): Promise<void> {
    const { logId } = this;
    const res = await this.post<{ snapshotSeq: number }>("/snapshot", {
      data: bytesToBase64(state),
      seq,
    });
    // Not if the log was replaced meanwhile: this says nothing about the new one.
    if (logId === this.logId) this.snapshotSeq = Math.max(this.snapshotSeq, res.snapshotSeq);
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

  /**
   * Leave the document at once. Edits still unsaved keep being sent in the background;
   * those held for a replaced log reject with `doc_log_replaced`.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (!this.pumping) this.leavePage();
    this.socket.close();
    if (this.gapTimer) clearTimeout(this.gapTimer);
    this.scheduleReads();
    this.updateListeners.clear();
    this.handBack();
    this.onClose();
  }

  private leavePage(): void {
    if (typeof document !== "undefined")
      document.removeEventListener("visibilitychange", this.onVisibility);
    globalThis.removeEventListener?.("pagehide", this.onVisibility);
  }

  // ─── Incoming ────────────────────────────────────────────────────────────────

  private onFrame(frame: LiveFrame): void {
    if (frame.type === "update") {
      // Of another log, or the first of ours. Only a read tells which one the server has now.
      if (frame.logId !== this.logId) return void this.catchUp();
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
    } else if (this.peers.size) {
      this.peers.clear();
      this.emitPresence();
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
        const { logId } = this;
        try {
          const res = await this.read(this.seq, clientId);
          this.slow = false;
          const replay = res.logId !== this.logId;
          if (replay && this.logId !== logId) {
            // An append had us learn our log meanwhile, and this read may be from before it.
            this.readWanted = true;
            continue;
          }
          if (replay) this.adopt(res);
          this.stale = false;
          this.deliver(res, replay);
          void this.pump(); // edits held until now may be for this log
        } catch (err) {
          // The next poll, renewal or reconnect tries again.
          const e = err as HttpError;
          this.slow = !this.slow && codeOf(e) === "timeout";
          if (e.status === 401) this.noAccess = "sign_in_again";
          else if (isRefusal(e)) this.noAccess = codeOf(e);
        }
      }
    } finally {
      this.catchingUp = null;
    }
  }

  /** Whether `logId` is the log we know. The first one there is becomes it. */
  private isOurs(logId: string | null): boolean {
    if (!this.loaded) return true;
    this.logId ??= logId;
    return logId === this.logId;
  }

  /** The server has another log than ours, and `res` is all of it: that one is ours from now on. */
  private adopt(res: Read): void {
    for (const p of this.pending) p.madeFor ??= this.logId;
    this.logId = res.logId;
    this.seq = 0;
    this.snapshotSeq = 0;
    this.ahead.clear();
    for (const u of res.updates) if (u.op) this.settle(u.op, u.seq, true);
    for (const p of this.pending) {
      p.rebuild = p.replaced = !!p.orState;
      p.abort?.abort(logReplaced());
    }
    this.handBack();
    this.wake?.();
    this.emitUpdate(new Uint8Array(), { seq: 0, snapshot: true, replay: true });
  }

  /** Once closed, nobody waits for the old log to come back. */
  private handBack(): void {
    if (!this.closed || !this.held) return;
    for (const p of this.pending.splice(0)) {
      if (this.isHeld(p)) p.reject(logReplaced());
      else this.pending.push(p);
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

  /**
   * Poll while there is no socket, renew while there is one. Neither while the page is
   * hidden, unless edits are held: only a read shows that their log is back. Seldom once refused.
   */
  private scheduleReads(): void {
    clearTimeout(this.readTimer);
    if (!this.loaded || this.closed) return;
    const refused = this.noAccess && this.noAccess !== "sign_in_again";
    const [min, max] = refused
      ? [REFUSED_MIN_MS, REFUSED_MAX_MS]
      : this.live
        ? [RENEW_MIN_MS, RENEW_MAX_MS]
        : [POLL_MIN_MS, POLL_MAX_MS];
    this.readTimer = setTimeout(
      () => {
        this.scheduleReads();
        if (!pageHidden() || this.held) this.refresh();
      },
      min + Math.random() * (max - min),
    );
  }

  private refresh(): void {
    this.renewWanted = true;
    void this.catchUp();
  }

  // ─── Outgoing ────────────────────────────────────────────────────────────────

  /** `op` is stored at `seq`: the answer, a broadcast or a read said so. */
  private settle(op: unknown, seq: number, byRead = false): void {
    const p = this.pending.find((p) => p.body.op === op);
    if (!p) return;
    const { body, parts } = p;
    // The server may have died between storing it and telling the others, who would then
    // get it with their next renewal. A repeat has it tell them.
    if (byRead) this.post("/updates", body).catch(() => {});
    if (seq > this.seq) this.ahead.set(seq, p.marker ? new Uint8Array() : null);
    if (body.snapshot) this.snapshotSeq = Math.max(this.snapshotSeq, seq);
    if (parts) {
      if (!parts.at) parts.first = seq;
      parts.last = seq;
      p.body = { op: crypto.randomUUID(), data: parts.data[++parts.at] ?? "" };
    } else {
      this.drop(p);
      p.resolve({ seq });
    }
    p.abort?.abort(STORED);
    this.wake?.();
  }

  /** Send `p` as these updates, from the first. */
  private startParts(p: Pending, updates: Uint8Array[]): void {
    const data = updates.map(bytesToBase64);
    p.parts = { data, at: 0, first: 0, last: 0 };
    p.body = { op: crypto.randomUUID(), data: data[0] as string };
  }

  /**
   * All parts are in the log. If something else is between them, or a snapshot has taken the
   * place of the first, readers may not have joined them: then the log itself is looked at.
   */
  private async finish(p: Pending, parts: Parts): Promise<void> {
    const start = parts.first - 1;
    const inRow = parts.last - start === parts.data.length;
    let log = await this.read(inRow ? parts.last : start);
    const isCovered = this.snapshotSeq > start;
    if (inRow && isCovered) log = await this.read(start);
    if (p.rebuild || !this.isOurs(log.logId)) throw logReplaced();
    const again = !inRow || isCovered ? p.orState?.again?.(decodeRead(log)) : null;
    if (again) return this.startParts(p, again);
    this.drop(p);
    p.resolve({ seq: parts.last });
  }

  /** Send the queue, one edit at a time, until nothing is left but held edits. */
  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    let tries = 0;
    /** The last edit that was sent back to be built again. */
    let redone: Pending | null = null;
    for (;;) {
      const p = this.pending.find((p) => !this.isHeld(p));
      if (!p) break;
      try {
        await this.trySend(p, tries > 0);
        tries = 0;
      } catch (err) {
        const e = err as HttpError;
        const code = codeOf(e);
        // The log has no room for the update, or is not at the seq it was made for.
        const redo = p.orState && (code === "doc_log_full" || code === "doc_seq_conflict");
        if (redo) p.rebuild = true;
        if (err === STORED || !this.pending.includes(p) || this.isHeld(p)) {
          // A broadcast or a read showed it stored, the caller has it back, or it must wait.
          tries = 0;
        } else if (redo && redone !== p) {
          redone = p;
          tries = 1; // the server is there again: no need to wait
          continue;
        } else if (isRefusal(e) && !redo && code !== LOG_REPLACED) {
          this.drop(p);
          p.reject(Object.assign(new Error(e.message), { code, status: e.status, cause: err }));
          continue;
        } else {
          this.reason = e.status === 401 ? "sign_in_again" : code;
          // Someone else wrote first, again: the server is there, so the wait need not grow.
          tries = redo ? 1 : tries + 1;
          await this.wait(retryDelay(tries, RETRY_MAX_MS));
          continue;
        }
      }
      this.reason = null;
      // We may write again, so probably read too. Only a read can tell.
      if (this.noAccess) this.refresh();
    }
    this.reason = null;
    this.pumping = false;
    if (this.closed) this.leavePage();
  }

  private fits(p: Pending): boolean {
    return outlivingChars + sizeOf(p) <= MAX_OUTLIVING_CHARS;
  }

  /**
   * The page may never run again: what waits for the edit before it goes now, and what is under
   * way goes once more, in requests that outlive the page. The queue goes on as well; `op` keeps
   * an edit from being stored twice. One that is too large for that has only the queue, and those
   * after it wait for it: they may build on it.
   */
  private sendAll(): void {
    for (const p of this.pending) {
      if (this.isHeld(p) || p.rebuild) return; // its bytes are for another log
      // No data: all its parts are stored.
      if (!p.outlives && p.body.data) {
        if (!this.fits(p)) return;
        this.store(p).catch(() => {}); // the queue tries again
      }
      if (!p.orState && !p.marker) return; // the app may count on the order
    }
  }

  /** One request for `p`, and what its answer means. While the page is hidden it outlives it, if there is room. */
  private async store(p: Pending, abort?: AbortController): Promise<void> {
    const { body } = p;
    const size = pageHidden() && this.fits(p) ? sizeOf(p) : 0;
    outlivingChars += size;
    if (size) p.outlives = true;
    let res: { logId: string; seq: number };
    try {
      res = await this.post("/updates", body, abort, size > 0);
    } finally {
      outlivingChars -= size;
      if (size) p.outlives = false;
    }
    if (typeof res?.seq !== "number") throw new Error("the server's answer has no seq");
    if (!this.loaded && res.logId !== this.logId) {
      // Where our edits are, for load(): it may meet another log, with other rows there.
      this.ahead.clear();
      this.logId = res.logId;
    }
    // Sent before we knew of any log, and stored in one that has been replaced since.
    if (!this.isOurs(res.logId)) throw logReplaced();
    this.settle(body.op, res.seq);
    this.arrived();
  }

  private drop(p: Pending): void {
    this.pending.splice(this.pending.indexOf(p), 1);
  }

  private async trySend(p: Pending, again: boolean): Promise<void> {
    if (again) {
      // The try before may have been stored, or the log replaced.
      await this.catchUp();
      if (!this.pending.includes(p)) return;
    }
    if (this.stale || this.isHeld(p)) throw logReplaced();
    if (p.rebuild && p.orState) {
      const log = await this.read(0);
      if (!this.pending.includes(p)) return;
      if (!this.isOurs(log.logId)) throw logReplaced();
      let state: Uint8Array;
      try {
        state = p.orState.state(decodeRead(log), p.replaced);
      } catch (err) {
        this.drop(p);
        return p.reject(err);
      }
      p.body = {
        op: crypto.randomUUID(),
        data: bytesToBase64(p.orState.marker),
        expectSeq: log.seq,
        snapshot: bytesToBase64(state),
      };
      p.parts = null; // the state has them
      p.marker = true;
      p.rebuild = false;
    }
    if (p.parts && p.parts.at === p.parts.data.length) return this.finish(p, p.parts);
    p.abort = new AbortController();
    await this.store(p, p.abort);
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
   * Read to the head, page by page, settling every edit of ours it shows. When the
   * server has another log than the one we know, that one is read, from its start.
   */
  private async read(after: number, clientId: string | null = null): Promise<Read> {
    const out: Read = { logId: this.logId, seq: 0, snapshotSeq: 0, snapshot: null, updates: [] };
    // From the start, or back over what we had: all that may be a lot.
    const long = this.slow || after === 0 || after < Math.max(this.seq, this.snapshotSeq);
    let ms = long ? LONG_READ_TIMEOUT_MS : TIMEOUT_MS;
    let compacted = 0;
    let from = after;
    const { heard } = this.socket;
    for (let renew = clientId; ; renew = null) {
      const page: ReadResponse = renew
        ? await this.request(
            "/live",
            { method: "POST", body: { clientId: renew, after: from } },
            ms,
          )
        : await this.request("", { method: "GET", query: { after: from } }, ms);
      if (renew && page.live === false) this.socket.drop(renew);
      else if (renew) this.socket.renewed(renew, heard);
      if (page.logId !== out.logId) {
        const restart = out.logId !== null && from > 0;
        Object.assign(out, { logId: page.logId, snapshotSeq: 0, snapshot: null, updates: [] });
        if (restart) {
          from = compacted = 0;
          ms = LONG_READ_TIMEOUT_MS;
          continue;
        }
      }
      const ours = this.isOurs(page.logId);
      if (!ours) this.stale = true;
      else for (const u of page.updates) if (u.op) this.settle(u.op, u.seq, true);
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
    if (this.isOurs(out.logId)) this.snapshotSeq = Math.max(this.snapshotSeq, compacted);
    if (this.noAccess) {
      this.noAccess = null;
      this.scheduleReads(); // the next one was a long way off
    }
    this.socket.allow();
    return out;
  }

  /** Store something in the log we know, and in no other. */
  private async post<T>(
    suffix: string,
    body: object,
    abort?: AbortController,
    outlives = false,
  ): Promise<T> {
    // A part or a whole state can take longer than 15 s to upload.
    const { snapshot, data } = body as { snapshot?: string; data: string };
    const ms = TIMEOUT_MS + (snapshot ?? data).length * this.msPerChar;
    const log = this.loaded && this.logId ? { logId: this.logId } : {};
    try {
      return await this.request<T>(
        suffix,
        { method: "POST", body: { ...body, ...log } },
        ms,
        abort,
        outlives ? outliving(this.client) : this.client,
      );
    } catch (err) {
      if (codeOf(err as HttpError) === "timeout")
        this.msPerChar = Math.min(this.msPerChar * 2, 0.1);
      if ((err as HttpError).status === 409 && codeOf(err as HttpError) === LOG_REPLACED) {
        this.stale = true;
        void this.catchUp();
      }
      throw err;
    }
  }

  /** One request, given up after `ms` even if the transport ignores the signal. */
  private request<T>(
    suffix: string,
    options: RequestOptions,
    ms: number,
    abort = new AbortController(),
    client = this.client,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        abort.abort(Object.assign(new Error("the request timed out"), { code: "timeout" }));
      }, ms);
      abort.signal.addEventListener("abort", () => reject(abort.signal.reason), { once: true });
      client
        .request<T>(`/api/v1${this.route}${suffix}`, {
          ...options,
          retry: false,
          signal: abort.signal,
        })
        .then(resolve, reject)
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
