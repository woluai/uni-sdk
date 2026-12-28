// `@unifiedai/sdk/yjs` — bind a Y.Doc to a `SyncDoc` (sdk.sync document log).
// Kept out of the main entries so `yjs` (an optional peer dependency) never
// lands in the browser bundle of an app that doesn't use it.
//
//   const doc = sdk.sync.workspace(wsId).doc({ ns, collection, id });
//   const binding = await bindYDoc(doc, ydoc);
//   …
//   binding.unbind(); doc.close();
//
// Local Y.Doc updates are merged and appended, one append at a time; what is
// typed meanwhile goes into the next one. A save starts at most every 250 ms.
// After a pause, on `flush()` and `unbind()`, and while the page is hidden, it
// starts at once. An edit the server refuses stays here
// and is sent again with the next edit, `flush()` or `unbind()`. Remote updates
// are applied with `REMOTE_ORIGIN`, so they are never sent back and a
// Y.UndoManager tracking local origins ignores them. The editor whose save gets a
// number that `compactEvery` divides stores a new snapshot, so that not everyone does.
//
// An update over the server's 256 KiB cap (a pasted image) goes into the log in parts,
// which every reader joins again. A snapshot covers the log only up to the first update that
// still lacks a part: the server drops what it covers. If the log has no room for the parts,
// or is another one by then, an empty marker takes their place, stored in one step with the
// whole state (`orState` in doc.ts); peers that see the marker read that state.
//
// A marker also ends every update before it that lacks a part: what still comes of those
// counts for nothing, for every reader alike. So one marker clears away what someone left
// behind who is gone; an author who is not gone finds out at the end, and sends it again.
//
// When the server has another log than before (a restored database, a record deleted
// and made again), what it holds decides. It shares edits with this Y.Doc: the same
// document at another point, so the two are merged, and what the log lacks is stored,
// also edits the old log had acknowledged. It is empty: there is nothing to mix, and
// this may be the only copy, so all of it is stored, if the log is still empty then. It
// has content and shares nothing: another document, or a new seed of this one, which
// merged would double the text. So nothing is applied or sent; the edits stay here,
// with `doc_log_replaced`, until the server's log does share something.
import * as Y from "yjs";
import type { SyncDoc } from "../resources/sync/doc";
import { MAX_UPDATE_BYTES, type SyncDocLoad } from "../resources/sync/types";

/** The transaction origin of updates that came from the server. */
export const REMOTE_ORIGIN: unique symbol = Symbol("unifiedai.sync.remote");

/**
 * From the start of one save to the next: what a crash can lose, and how long others wait.
 * ponytail: also with nobody else here; slower then, if the number of saves ever matters.
 */
const PAUSE_MS = 250;
/** More than this can't all outlive the page (see `sendAll` in doc.ts), so it doesn't wait. */
const MAX_WAITING_BYTES = 45 * 1024;
/** What waits in each binding: the limit is for the page. */
const waitingSizes = new Set<() => number>();
/** Pace of the binding's own reads while the server can't be reached. */
const READ_RETRY_MS = 3000;
const FLUSH_TIMEOUT_MS = 15_000;
/** An empty Yjs update. Yjs never emits it for a real change, so it is safe as a marker (see above). */
const RESYNC_MARKER = new Uint8Array([0, 0]);
/** The server's cap on a state. A document over it is refused whole, so it must not go into the log in parts. */
const MAX_STATE_BYTES = 8 * 1024 * 1024;
/**
 * What a part begins with: the marker, so that Yjs by itself takes it for an empty update,
 * 8 random bytes that all parts of one update have, its place, and how many there are.
 */
const PART_HEAD = 12;
/** Whoever sent parts and then none for this long has probably left. */
const PARTS_WAIT_MS = 60_000;
/** Editors who find a snapshot overdue look at different moments within this. */
const OVERDUE_SPREAD_MS = 2000;
/** Pace of trying again when the document is deleted or too large. */
const HOPELESS_RETRY_MS = 20_000;

export interface BindYDocOptions {
  /** A snapshot about every so many updates. Default 100. */
  compactEvery?: number;
  /**
   * First content for a document whose log is empty (e.g. a body saved before
   * it was collaborative). Called on a scratch Y.Doc; the result is stored
   * with `expectSeq: 0`, so when two clients seed at once only one lands and the
   * other takes the winner's content — never both. The same if the log is replaced
   * before the seed is stored.
   */
  seed?: (scratch: Y.Doc) => void;
  /**
   * Put what the Y.Doc lacks of the user's edits into it. Runs right before remote updates are
   * applied, and when the page is hidden, before what is unsaved is sent.
   */
  beforeRemote?: () => void;
  /**
   * The server refused an edit (e.g. plan_required). It is kept; see `unsaved`. Said once,
   * however often it is tried, until the edit is stored or refused for another reason. With
   * `doc_log_replaced` the server now has a different document under this id: nothing
   * is sent or received any more. To go on, copy what you need, and open the document
   * again with a new Y.Doc.
   */
  onError?: (err: unknown) => void;
}

export interface YDocBinding {
  /**
   * Stop syncing. Edits still unsent are handed to the SyncDoc, which keeps
   * sending them, also after its `close()`; so unbind first, then close.
   */
  unbind(): void;
  /**
   * Resolves once every local update so far has been stored. Rejects with the
   * server's `code` when it refuses one, and after `timeoutMs` (default 15 s)
   * with the reason the save is stuck, or `timeout`. The edits are kept either way.
   */
  flush(timeoutMs?: number): Promise<void>;
  /**
   * Like `SyncDoc.unsaved`, counting also what waits in the binding (typed during
   * a save, or refused). Everything is stored only when `count` is 0 and `reason` null.
   */
  readonly unsaved: { count: number; reason: string | null };
  /** Hold remote updates (e.g. during IME composition) until `resume()`. */
  pause(): void;
  resume(): void;
}

const pageIsHidden = () => globalThis.document?.visibilityState === "hidden";

const isMarker = (u: Uint8Array) => u.length === 2 && u[0] === 0 && u[1] === 0;

/** Updates that still lack a part, by their 8 bytes: `first` is where they begin, `at` when the last part came. */
type Parts = Map<string, { have: Uint8Array[]; first: number; at: number }>;

/** Whether Yjs can read it. One that it can't must not keep the others from being read. */
function isReadable(update: Uint8Array): boolean {
  try {
    Y.decodeUpdate(update);
    return true;
  } catch {
    return false;
  }
}

function split(update: Uint8Array): Uint8Array[] {
  const size = MAX_UPDATE_BYTES - PART_HEAD;
  const count = Math.ceil(update.length / size);
  const id = crypto.getRandomValues(new Uint8Array(8));
  return Array.from({ length: count }, (_, i) => {
    const bytes = update.subarray(i * size, (i + 1) * size);
    const part = new Uint8Array(PART_HEAD + bytes.length);
    part.set([...RESYNC_MARKER, ...id, i, count]);
    part.set(bytes, PART_HEAD);
    return part;
  });
}

/**
 * The Yjs updates in these rows of a log, the first of them at `first`: without markers, and one
 * that came in parts where its last part is. `parts` has those that lack some, from call to call.
 */
function join(rows: Uint8Array[], parts: Parts, first: number): Uint8Array[] {
  return rows
    .flatMap((row, i) => {
      if (isMarker(row)) parts.clear();
      if (row[0] || row[1]) return [row];
      const id = row.subarray(2, 10).join();
      const [index, count] = [row[10] as number, row[11] as number];
      if (index === 0) parts.set(id, { have: [], first: first + i, at: 0 });
      const update = parts.get(id);
      // They are stored in order. So the ones before it are gone, or it is no part.
      if (!update || update.have.length !== index) return [];
      update.have.push(row.subarray(PART_HEAD));
      update.at = Date.now();
      if (update.have.length < count) return [];
      parts.delete(id);
      const joined = new Uint8Array(update.have.reduce((n, p) => n + p.length, 0));
      let at = 0;
      for (const p of update.have) {
        joined.set(p, at);
        at += p.length;
      }
      return [joined];
    })
    .filter(isReadable);
}

/** A read as Yjs updates: the snapshot, then what follows it. */
const contentOf = ({ snapshot, updates, seq }: SyncDocLoad, parts: Parts = new Map()) => [
  ...(snapshot ? [snapshot] : []),
  ...join(updates, parts, seq - updates.length + 1),
];

function applyMerged(ydoc: Y.Doc, updates: Uint8Array[]): void {
  if (!updates.length) return;
  const update = updates.length === 1 ? (updates[0] as Uint8Array) : Y.mergeUpdates(updates);
  Y.applyUpdate(ydoc, update, REMOTE_ORIGIN);
}

/** The whole state these updates add up to, without content deleted along the way. */
function stateOf(updates: Uint8Array[]): Uint8Array {
  const y = new Y.Doc();
  applyMerged(y, updates);
  return Y.encodeStateAsUpdate(y);
}

/** What `mine` has and `log` doesn't, if anything. */
function lackingIn(log: Uint8Array[], mine: Uint8Array): Uint8Array | null {
  const y = new Y.Doc();
  applyMerged(y, log);
  const rest = Y.diffUpdate(mine, Y.encodeStateVector(y)); // always lists every deletion
  let changed = false;
  y.on("update", () => {
    changed = true;
  });
  Y.applyUpdate(y, rest);
  return changed ? rest : null;
}

/** Everyone whose edits are in these updates (a Y.Doc draws a random id for each editor). */
const authors = (updates: Uint8Array[]) =>
  new Set(updates.flatMap((u) => Y.decodeUpdate(u).structs.map((s) => s.id.client)));

/** Both have content and no edit in common: not two states of one document. */
function unrelated(log: Uint8Array[], mine: Uint8Array): boolean {
  const [theirs, ours] = [authors(log), authors([mine])];
  return theirs.size > 0 && ours.size > 0 && ![...ours].some((c) => theirs.has(c));
}

const isSame = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

const DELETED = "doc_deleted";
const TOO_LARGE = "doc_snapshot_too_large";
/** What the server would say to a state over its cap, without the upload. */
const tooLarge = () => Object.assign(new Error("the document is too large"), { code: TOO_LARGE });
const logReplaced = () =>
  Object.assign(new Error("the server has a different document under this id"), {
    code: "doc_log_replaced",
  });

/**
 * Load the log into `ydoc`, then keep the two in step until `unbind()`.
 * Resolves after the initial state (or the seed) is applied; edits made to
 * `ydoc` before that are not sent.
 */
export async function bindYDoc(
  doc: SyncDoc,
  ydoc: Y.Doc,
  opts: BindYDocOptions = {},
): Promise<YDocBinding> {
  const compactEvery = Math.max(1, opts.compactEvery ?? 100);
  /** Local updates not handed to `doc`, or handed back by it. */
  let queue: Uint8Array[] = [];
  /** The last append. */
  let flight: Promise<void> = Promise.resolve();
  /** The last send, or the one waiting for it. */
  let tail = flight;
  let waiting = false;
  /** When the last save started, and the timer of the next. */
  let savedAt = 0;
  let next: ReturnType<typeof setTimeout> | undefined;
  let refused: string | null = null;
  /** Typing causes no try then, only `retry` does, and `flush()`. */
  const isHopeless = () => refused === DELETED || refused === TOO_LARGE;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let compacting = false;
  /** Finding out whether a snapshot is overdue. */
  let looking = false;
  /** The number of our own save that makes the next snapshot ours to store. */
  let due = 0;
  /** After a snapshot that failed: no other before the log is here. */
  let notBefore = 0;
  /** As of the last update delivered. */
  const parts: Parts = new Map();
  let bound = true;
  let paused = false;
  let held: Uint8Array[] = [];
  /** What the present log held when it took the place of the one before. */
  let replayed: Uint8Array[] = [];
  /** Reads under way for content `ydoc` lacks. */
  let missing = 0;
  /** Counts the logs we have had: a read for one says nothing about the next. */
  let era = 0;
  /** The present log was empty when it came, and what `ydoc` has is not in it yet. */
  let vacant = false;
  /** The present log is of a different document. */
  let foreign = false;

  /** Everything we have, as one update. */
  let everything = () => Y.mergeUpdates([Y.encodeStateAsUpdate(ydoc), ...held]);

  const applyRemote = (updates: Uint8Array[]) => {
    if (!bound || !updates.length) return;
    if (paused) {
      held.push(...updates);
      return;
    }
    try {
      opts.beforeRemote?.();
    } finally {
      applyMerged(ydoc, updates);
    }
  };

  const setForeign = (err: unknown) => {
    if (!foreign) opts.onError?.(err);
    foreign = true;
  };

  /** Another log took the place of ours, and `log` is all it holds. */
  const takeLog = (log: Uint8Array[]) => {
    const mine = everything();
    if (unrelated(log, mine)) return setForeign(logReplaced());
    foreign = false;
    const rest = lackingIn(log, mine);
    vacant = !!rest && !authors(log).size;
    queue = rest ? [rest] : []; // with all that was in it
    if (!rest) {
      // It has all we have, also what was refused before.
      refused = null;
      flight = flight.catch(() => {});
    }
    applyRemote(log);
    if (rest) void send();
  };

  /** Read what the log has from `seq` on, until it works or the log is replaced. */
  const readFrom = async (seq: number) => {
    const started = era;
    missing++;
    for (;;) {
      const log = await doc.readFrom(seq - 1).catch(() => null);
      if (era !== started || !bound || doc.closed) return;
      if (log) {
        missing--;
        const content = contentOf(log);
        if (foreign || vacant) takeLog(content);
        else applyRemote(content);
        return;
      }
      await new Promise((r) => setTimeout(r, READ_RETRY_MS));
      if (era !== started || !bound || doc.closed) return;
    }
  };

  // Only when `ydoc` holds all of the log through `doc.seq`: the server drops
  // every update the snapshot is said to cover.
  const canCompact = () => {
    if (!bound || paused || missing || foreign || doc.seq < notBefore) return false;
    return !waiting && !queue.length && !doc.unsaved.count;
  };

  /** A snapshot may cover the log up to here: then comes an update that lacks a part. */
  const whole = () => Math.min(doc.seq, ...[...parts.values()].map((p) => p.first - 1));

  /** So long that whoever was to make the snapshot must have left. Not while one would change nothing. */
  const isOverdue = () => {
    if (doc.seq - doc.snapshotSeq < 2 * compactEvery) return false;
    return whole() > doc.snapshotSeq || [...parts.values()].every(isLeft);
  };
  /** Its author has probably left. */
  const isLeft = ({ at }: { at: number }) => Date.now() - at > PARTS_WAIT_MS;

  /** The next snapshot is ours, and we have all that came before that save. */
  const isDue = () => due > doc.snapshotSeq && whole() >= due;

  const maybeCompact = async () => {
    if (!canCompact()) return;
    if (isDue()) return compact();
    if (looking || !isOverdue()) return;
    looking = true;
    // Everyone finds it overdue at once, and we hear of another's snapshot only by reading.
    await new Promise((r) => setTimeout(r, Math.random() * OVERDUE_SPREAD_MS));
    if (canCompact()) await doc.readFrom(doc.seq).catch(() => {});
    looking = false;
    if (canCompact() && isOverdue()) await compact();
  };

  const compact = async () => {
    if (compacting) return;
    compacting = true;
    try {
      const upTo = whole();
      if (upTo > doc.snapshotSeq) {
        let state = Y.encodeStateAsUpdate(ydoc);
        // The undo history keeps deleted text in the Y.Doc.
        if (state.length > MAX_STATE_BYTES) state = stateOf([state]);
        if (state.length > MAX_STATE_BYTES) throw tooLarge();
        await doc.snapshot(state, upTo);
      } else await doc.append(RESYNC_MARKER, { marker: true }); // the next one can go past it
    } catch {
      notBefore = doc.seq + compactEvery;
    } finally {
      compacting = false;
    }
  };

  const sendQueue = (): Promise<void> => {
    waiting = false;
    if (foreign) return Promise.reject(logReplaced());
    if (!queue.length) {
      void maybeCompact(); // someone waiting for this save kept the one before from doing it
      return flight;
    }
    // Into an empty log goes all we have: the send before, which had it, may be refused.
    const batch = vacant
      ? everything()
      : queue.length === 1
        ? (queue[0] as Uint8Array)
        : Y.mergeUpdates(queue);
    queue = [];
    savedAt = Date.now();
    const wasVacant = vacant;
    const last = vacant && !bound; // nothing is typed any more, so `batch` stays all we have
    let covered: Uint8Array[] = [];
    const state = (log: SyncDocLoad, replaced: boolean) => {
      const content = contentOf(log);
      const mine = everything();
      if ((replaced || wasVacant) && unrelated(content, mine)) throw logReplaced();
      covered = [...queue];
      const all = stateOf([...content, mine]);
      if (all.length > MAX_STATE_BYTES) throw tooLarge();
      return all;
    };
    const again = (log: SyncDocLoad) => {
      const content = contentOf(log);
      // Without a snapshot `log` is only its end: the update is in there, or it isn't.
      const has = log.snapshot ? !lackingIn(content, batch) : content.some((u) => isSame(u, batch));
      return has ? null : split(batch);
    };
    const orState = { marker: RESYNC_MARKER, state, again };
    // Into a log that came empty only while it is: whoever writes first decides what it is.
    const only = vacant ? { expectSeq: 0 } : {};
    const isBig = batch.length > MAX_UPDATE_BYTES && !vacant;
    const inParts = isBig && Math.max(batch.length, everything().length) <= MAX_STATE_BYTES;
    // Look here before the whole log is read for a state that can't be stored.
    const isTooLarge = isBig && !inParts && stateOf([everything()]).length > MAX_STATE_BYTES;
    const stored = isTooLarge
      ? Promise.reject(tooLarge())
      : inParts
        ? doc.append(split(batch), { orState })
        : doc.append(batch, { ...only, orState });
    flight = stored.then(
      ({ seq }) => {
        if (seq % compactEvery === 0) due = seq;
        vacant = false;
        queue = last ? [] : queue.filter((u) => !covered.includes(u));
        refused = null;
        if (queue.length) pace(); // typed while no try was due
        void maybeCompact();
      },
      (err) => {
        queue.unshift(batch);
        // After close() `doc` takes nothing, but what the server said before is still why.
        const code = (err as { code?: string }).code ?? refused ?? "closed";
        if (code === "doc_log_replaced") setForeign(err);
        else {
          if (code !== refused) opts.onError?.(err);
          refused = code;
          clearTimeout(retry);
          // It may be made again, or become smaller, and this may be the only copy of its text.
          if (isHopeless() && bound && !doc.closed) retry = setTimeout(send, HOPELESS_RETRY_MS);
        }
        throw err;
      },
    );
    return flight;
  };

  /** Send the queue once the append in flight has ended, as it is by then. */
  const send = (): Promise<void> => {
    if (!waiting) {
      waiting = true;
      tail = tail.catch(() => {}).then(sendQueue);
      tail.catch(() => {}); // reported by onError and flush()
    }
    return tail;
  };

  /** In a request it has a few names around it. What was refused is not waiting for its turn. */
  const waitingSize = () =>
    refused || !queue.length ? 0 : queue.reduce((n, u) => n + u.length, 225);

  /** Send the queue when the next save is due: at once while hidden, as a hidden page may end without a word. */
  const pace = () => {
    clearTimeout(next);
    if (isHopeless()) return;
    const isMuch = [...waitingSizes].reduce((n, size) => n + size(), 0) > MAX_WAITING_BYTES;
    const since = Date.now() - savedAt; // below 0: the clock was set back
    if (isMuch || pageIsHidden() || since < 0 || since >= PAUSE_MS) void send();
    else next = setTimeout(send, PAUSE_MS - since);
  };

  const onLocal = (update: Uint8Array, origin: unknown) => {
    if (origin === REMOTE_ORIGIN) return;
    queue.push(update);
    pace();
  };
  /** The page may never run again: hand over all there is, also while a save is under way. */
  const onHide = () => {
    if (!pageIsHidden()) return;
    try {
      opts.beforeRemote?.();
    } finally {
      if (queue.length) handOver();
    }
  };
  const handOver = () => {
    const before = flight.catch(() => {}); // what it can't store comes back into the queue
    const now = sendQueue();
    flight = tail = Promise.all([before, now]).then(() => {});
    tail.catch(() => {}); // reported by onError and flush()
  };
  const offUpdate = doc.onUpdate((data, info) => {
    if (info.replay) {
      if (info.seq === 0) {
        const log: Uint8Array[] = [];
        replayed = log;
        parts.clear();
        notBefore = 0;
        era++;
        missing = 1; // no compaction before it is taken
        // The rest of the replay comes in this same step.
        queueMicrotask(() => {
          missing = 0;
          if (bound) takeLog(join(log, parts, doc.seq - log.length + 1));
        });
      } else replayed.push(data);
      return;
    }
    // Our own marker, or a snapshot of more than we had: as if we had opened the document there.
    if (!data.length || info.snapshot) parts.clear();
    const [update] = join([data], parts, info.seq);
    if (isMarker(data)) return void readFrom(foreign || vacant ? 1 : info.seq);
    if (!update) return; // its last part is not here yet
    if (foreign && !missing && unrelated([update], everything())) return; // not ours to show
    if (foreign || vacant)
      void readFrom(1); // judge the whole log again
    else applyRemote([update]);
    if (due > doc.snapshotSeq) queueMicrotask(() => void maybeCompact()); // when `doc.seq` has moved on
  });

  const loaded = await doc.load();
  applyMerged(ydoc, contentOf(loaded, parts));

  if (opts.seed && loaded.seq === 0 && !loaded.snapshot) {
    const scratch = new Y.Doc();
    opts.seed(scratch);
    const snapshot = Y.encodeStateAsUpdate(scratch);
    // Asked when the log was replaced or has content: is it still for the seed to fill?
    // Not if `ydoc` took content from the last one (`vacant`), or if nobody waits any more.
    const state = (log: SyncDocLoad) => {
      if (log.seq || vacant || doc.closed)
        throw Object.assign(new Error("no longer empty"), { code: "doc_seq_conflict" });
      return snapshot;
    };
    const orState = { marker: RESYNC_MARKER, state };
    try {
      await doc.append(RESYNC_MARKER, { expectSeq: 0, snapshot, orState });
      if (!doc.closed) applyMerged(ydoc, [snapshot]);
    } catch (err) {
      if ((err as { code?: string }).code !== "doc_seq_conflict") throw err;
      if (!vacant) await readFrom(1); // someone else's content is there first: take it
    }
    if (doc.closed) throw new Error("SyncDoc is closed");
  }

  waitingSizes.add(waitingSize);
  ydoc.on("update", onLocal);
  globalThis.document?.addEventListener("visibilitychange", onHide);
  globalThis.addEventListener?.("pagehide", onHide); // all that a hidden page says when it goes
  void maybeCompact();

  const binding: YDocBinding = {
    unbind() {
      if (!bound) return;
      bound = false;
      waitingSizes.delete(waitingSize);
      ydoc.off("update", onLocal);
      globalThis.document?.removeEventListener("visibilitychange", onHide);
      globalThis.removeEventListener?.("pagehide", onHide);
      offUpdate();
      const last = everything();
      everything = () => last;
      sendQueue().catch(() => {});
    },
    async flush(timeoutMs = FLUSH_TIMEOUT_MS) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let late = false;
      const limit = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          late = true;
          const code = binding.unsaved.reason ?? "timeout";
          reject(Object.assign(new Error(`not saved yet: ${code}`), { code }));
        }, timeoutMs);
      });
      const stored = async () => {
        await send();
        while (doc.unsaved.reason === "doc_log_replaced" && !late) {
          // The new log is not read yet, and may lack edits that the old one had stored.
          await doc.catchUp();
          if (doc.unsaved.reason) await new Promise((r) => setTimeout(r, READ_RETRY_MS));
          await send();
        }
      };
      try {
        await Promise.race([stored(), limit]);
      } finally {
        clearTimeout(timer);
      }
    },
    get unsaved() {
      const { count, reason } = doc.unsaved;
      return {
        count: count + queue.length,
        reason: foreign ? "doc_log_replaced" : (reason ?? refused),
      };
    },
    pause() {
      paused = true;
    },
    resume() {
      paused = false;
      const updates = held;
      held = [];
      applyRemote(updates);
    },
  };
  return binding;
}
