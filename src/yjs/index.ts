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
// When the log turns out not to be the one this Y.Doc was built on (a restored or
// replaced database: a replay, or updates that build on ones we never got), the
// binding reads all of it, and stores what only the Y.Doc has.
import * as Y from "yjs";
import type { SyncDoc } from "../resources/sync/doc";
import type { SyncDocLoad } from "../resources/sync/types";

/** The transaction origin of updates that came from the server. */
export const REMOTE_ORIGIN: unique symbol = Symbol("unifiedai.sync.remote");

/** Pace of the binding's own reads while the server can't be reached or is behind. */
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
   * other takes the winner's content — never both.
   */
  seed?: (scratch: Y.Doc) => void;
  /** Runs right before remote updates are applied (e.g. flush pending local edits into the Y.Doc). */
  beforeRemote?: () => void;
  /** The server refused an edit (e.g. plan_required). It is kept; see `unsaved`. */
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

/** What `ydoc` has and these updates don't, if anything. */
function lackingIn(updates: Uint8Array[], ydoc: Y.Doc): Uint8Array | null {
  const y = new Y.Doc();
  applyMerged(y, updates);
  const rest = Y.encodeStateAsUpdate(ydoc, Y.encodeStateVector(y)); // always lists every deletion
  let changed = false;
  y.on("update", () => {
    changed = true;
  });
  Y.applyUpdate(y, rest);
  return changed ? rest : null;
}

/** It got updates that build on ones it never got. */
const hasGaps = ({ store }: Y.Doc) => !!(store.pendingStructs || store.pendingDs);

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
  /** The one `doc` is saving. */
  let sending: Uint8Array[] = [];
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
  /** Reads under way for content `ydoc` lacks. */
  let missing = 0;
  let resyncing = false;
  /** The whole log was read for the present gaps: if they are still there, it lacks those updates too. */
  let gapsRead = false;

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
    if (!hasGaps(ydoc)) gapsRead = false;
    else if (!missing && !gapsRead) {
      gapsRead = true;
      void resync().catch(() => {});
    }
  };

  /** Read the log after `after` and apply it, as soon as an answer is `ok`. Null when closed first. */
  const fetchRemote = async (after: number, ok: (log: SyncDocLoad) => boolean) => {
    missing++;
    while (bound && !doc.closed) {
      const log = await doc.readFrom(after).catch(() => null);
      if (!bound || doc.closed) break;
      if (log && ok(log)) {
        missing--;
        applyRemote(contentOf(log));
        return log;
      }
      await new Promise((r) => setTimeout(r, READ_RETRY_MS));
    }
    return null;
  };

  /** Get the state stored with the marker at `seq`. A log without it is not the marker's. */
  const readState = (seq: number) => fetchRemote(seq - 1, (log) => !!log.snapshot);

  /** The log may not be the one `ydoc` was built on: take all of it, and store what it lacks. */
  const resync = async () => {
    if (resyncing) return;
    resyncing = true;
    try {
      const seq = doc.seq;
      // Saved while we read, or later: not lacking.
      const unsent = [...sending, ...queue];
      const log = await fetchRemote(0, (l) => l.seq >= seq);
      const rest = log && lackingIn([...contentOf(log), ...unsent, ...sending, ...queue], ydoc);
      if (rest) onLocal(rest, null);
    } finally {
      resyncing = false;
    }
  };

  // Only when `ydoc` holds exactly the log through `doc.seq`: the server drops
  // every update the snapshot is said to cover.
  const maybeCompact = () => {
    if (compacting || !bound || paused || missing || hasGaps(ydoc)) return;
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
    if (!queue.length) return flight;
    const batch = queue.length === 1 ? (queue[0] as Uint8Array) : Y.mergeUpdates(queue);
    queue = [];
    sending = [batch];
    const state = (log: SyncDocLoad) => stateOf([...contentOf(log), batch]);
    flight = doc.append(batch, { orState: { marker: RESYNC_MARKER, state } }).then(
      () => {
        sending = [];
        refused = null;
        maybeCompact();
      },
      (err) => {
        sending = [];
        queue.unshift(batch);
        refused = (err as { code?: string }).code ?? "closed";
        opts.onError?.(err);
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
    if (info.replay) void resync().catch(() => {});
    if (!isMarker(data)) applyRemote([data]);
    else if (!info.replay) void readState(info.seq).catch(() => {});
  });

  const loaded = await doc.load();
  applyMerged(ydoc, contentOf(loaded));

  if (opts.seed && loaded.seq === 0 && !loaded.snapshot) {
    const scratch = new Y.Doc();
    opts.seed(scratch);
    let content = [Y.encodeStateAsUpdate(scratch)];
    try {
      await doc.append(RESYNC_MARKER, { expectSeq: 0, snapshot: content[0] as Uint8Array });
    } catch (err) {
      if ((err as { code?: string }).code !== "doc_seq_conflict") throw err;
      content = contentOf(await doc.readFrom(0)); // someone else seeded first: take theirs
    }
    if (doc.closed) throw new Error("SyncDoc is closed");
    applyMerged(ydoc, content);
  }

  ydoc.on("update", onLocal);
  maybeCompact();

  const binding: YDocBinding = {
    unbind() {
      if (!bound) return;
      bound = false;
      ydoc.off("update", onLocal);
      offUpdate();
      sendQueue().catch(() => {});
    },
    async flush(timeoutMs = FLUSH_TIMEOUT_MS) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const limit = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const code = binding.unsaved.reason ?? "timeout";
          reject(Object.assign(new Error(`not saved yet: ${code}`), { code }));
        }, timeoutMs);
      });
      try {
        await Promise.race([send(), limit]);
      } finally {
        clearTimeout(timer);
      }
    },
    get unsaved() {
      const { count, reason } = doc.unsaved;
      return {
        count: count + queue.length,
        reason: reason ?? refused ?? (resyncing ? "doc_behind" : null),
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
