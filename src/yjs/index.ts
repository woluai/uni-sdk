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
// typed meanwhile goes into the next one. An edit the server refuses stays here
// and is sent again with the next edit, `flush()` or `unbind()`. Remote updates
// are applied with `REMOTE_ORIGIN`, so they are never sent back and a
// Y.UndoManager tracking local origins ignores them. Every `compactEvery`
// updates past the snapshot, the binding stores a new snapshot.
//
// An update over the server's 256 KiB cap (a pasted image) can't go into the log.
// An empty marker takes its place, stored in one step with the whole state
// (`orState` in doc.ts); peers that see the marker read that state.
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
import type { SyncDocLoad } from "../resources/sync/types";

/** The transaction origin of updates that came from the server. */
export const REMOTE_ORIGIN: unique symbol = Symbol("unifiedai.sync.remote");

/** Pace of the binding's own reads while the server can't be reached. */
const READ_RETRY_MS = 3000;
const FLUSH_TIMEOUT_MS = 15_000;
/** An empty Yjs update. Yjs never emits it for a real change, so it is safe as a marker. */
const RESYNC_MARKER = new Uint8Array([0, 0]);

export interface BindYDocOptions {
  /** Snapshot after this many updates past the last snapshot. Default 100. */
  compactEvery?: number;
  /**
   * First content for a document whose log is empty (e.g. a body saved before
   * it was collaborative). Called on a scratch Y.Doc; the result is stored
   * with `expectSeq: 0`, so when two clients seed at once only one lands and the
   * other takes the winner's content — never both. The same if the log is replaced
   * before the seed is stored.
   */
  seed?: (scratch: Y.Doc) => void;
  /** Runs right before remote updates are applied (e.g. flush pending local edits into the Y.Doc). */
  beforeRemote?: () => void;
  /**
   * The server refused an edit (e.g. plan_required). It is kept; see `unsaved`. With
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

const isMarker = (u: Uint8Array) => u.length === 2 && u[0] === 0 && u[1] === 0;

/** A read as Yjs updates: the snapshot, then what follows it, without resync markers. */
const contentOf = ({ snapshot, updates }: SyncDocLoad) => [
  ...(snapshot ? [snapshot] : []),
  ...updates.filter((u) => !isMarker(u)),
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
  let refused: string | null = null;
  let compacting = false;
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
        if (foreign || vacant) takeLog(contentOf(log));
        else applyRemote(contentOf(log));
        return;
      }
      await new Promise((r) => setTimeout(r, READ_RETRY_MS));
      if (era !== started || !bound || doc.closed) return;
    }
  };

  // Only when `ydoc` holds exactly the log through `doc.seq`: the server drops
  // every update the snapshot is said to cover.
  const maybeCompact = () => {
    if (compacting || !bound || paused || missing || foreign) return;
    if (waiting || queue.length || doc.unsaved.count || doc.unsaved.reason) return;
    if (doc.seq - doc.snapshotSeq < compactEvery) return;
    compacting = true;
    doc
      .snapshot(Y.encodeStateAsUpdate(ydoc), doc.seq)
      .catch(() => {})
      .finally(() => {
        compacting = false;
      });
  };

  const sendQueue = (): Promise<void> => {
    waiting = false;
    if (foreign) return Promise.reject(logReplaced());
    if (!queue.length) return flight;
    // Into an empty log goes all we have: the send before, which had it, may be refused.
    const batch = vacant
      ? everything()
      : queue.length === 1
        ? (queue[0] as Uint8Array)
        : Y.mergeUpdates(queue);
    queue = [];
    const wasVacant = vacant;
    const last = vacant && !bound; // nothing is typed any more, so `batch` stays all we have
    let covered: Uint8Array[] = [];
    const state = (log: SyncDocLoad, replaced: boolean) => {
      const content = contentOf(log);
      const mine = everything();
      if ((replaced || wasVacant) && unrelated(content, mine)) throw logReplaced();
      covered = [...queue];
      return stateOf([...content, mine]);
    };
    const orState = { marker: RESYNC_MARKER, state };
    // Into a log that came empty only while it is: whoever writes first decides what it is.
    const only = vacant ? { expectSeq: 0 } : {};
    flight = doc.append(batch, { ...only, orState }).then(
      () => {
        vacant = false;
        queue = last ? [] : queue.filter((u) => !covered.includes(u));
        refused = null;
        maybeCompact();
      },
      (err) => {
        queue.unshift(batch);
        // After close() `doc` takes nothing, but what the server said before is still why.
        const code = (err as { code?: string }).code ?? refused ?? "closed";
        if (code === "doc_log_replaced") setForeign(err);
        else {
          refused = code;
          opts.onError?.(err);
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

  const onLocal = (update: Uint8Array, origin: unknown) => {
    if (origin === REMOTE_ORIGIN) return;
    queue.push(update);
    void send();
  };
  const offUpdate = doc.onUpdate((data, info) => {
    if (info.replay) {
      if (info.seq === 0) {
        const log: Uint8Array[] = [];
        replayed = log;
        era++;
        missing = 1; // no compaction before it is taken
        // The rest of the replay comes in this same step.
        queueMicrotask(() => {
          missing = 0;
          if (bound) takeLog(log);
        });
      } else if (!isMarker(data)) replayed.push(data);
    } else if (foreign && !missing && unrelated([data], everything())) {
      // not ours to show
    } else if (foreign || vacant)
      void readFrom(1); // judge the whole log again
    else if (isMarker(data)) void readFrom(info.seq);
    else applyRemote([data]);
  });

  const loaded = await doc.load();
  applyMerged(ydoc, contentOf(loaded));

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

  ydoc.on("update", onLocal);
  maybeCompact();

  const binding: YDocBinding = {
    unbind() {
      if (!bound) return;
      bound = false;
      ydoc.off("update", onLocal);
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
