// `@unifiedai/sdk/yjs` — bind a Y.Doc to a `SyncDoc` (sdk.sync document log).
// Kept out of the main entries so `yjs` (an optional peer dependency) never
// lands in the browser bundle of an app that doesn't use it.
//
//   const doc = sdk.sync.workspace(wsId).doc({ ns, collection, id });
//   const binding = await bindYDoc(doc, ydoc);
//   …
//   binding.unbind(); doc.close();
//
// An item (yours or shared with you) is opened with `sdk.sync.openItem(ref, type)`
// and bound the same way. For a viewer nothing is stored: make the editor
// read-only when `doc.readOnly`, and watch `doc.onAccess`.
//
// Local Y.Doc updates are batched per microtask, merged, and appended. Remote
// updates are applied with `REMOTE_ORIGIN`, so they are never sent back and a
// Y.UndoManager tracking local origins ignores them. Every `compactEvery`
// updates past the snapshot, the binding stores a new snapshot.
//
// An update over the server's 256 KiB cap (a pasted image, a first seed of a
// long document) can't go into the log. The binding then appends an empty
// marker update and stores the whole state as a snapshot; peers that see the
// marker re-read the log from the start.
import * as Y from "yjs";
import type { SyncDoc } from "../resources/sync/doc";
import type { SyncDocLoad } from "../resources/sync/types";

/** The transaction origin of updates that came from the server. */
export const REMOTE_ORIGIN: unique symbol = Symbol("unifiedai.sync.remote");

const MAX_UPDATE_BYTES = 256 * 1024;
/** An empty Yjs update. Yjs never emits it for a real change, so it is safe as a marker. */
const RESYNC_MARKER = new Uint8Array([0, 0]);

export interface BindYDocOptions {
  /** Snapshot after this many updates past the last snapshot. Default 100. */
  compactEvery?: number;
  /**
   * First content for a document whose log is empty (e.g. a body saved before
   * it was collaborative). Called on a scratch Y.Doc; the result is appended
   * with `expectSeq: 0`, so when two clients seed at once only one lands and the
   * other takes the winner's content — never both.
   */
  seed?: (scratch: Y.Doc) => void;
  /** Runs right before remote updates are applied (e.g. flush pending local edits into the Y.Doc). */
  beforeRemote?: () => void;
  /** An append failed for a reason other than the network (e.g. plan_required). */
  onError?: (err: unknown) => void;
}

export interface YDocBinding {
  /** Stop syncing. Does not close the SyncDoc. */
  unbind(): void;
  /** Resolves once every local update so far has been stored. */
  flush(): Promise<void>;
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

const RESYNC_TRIES = 8;
const RESYNC_WAIT_MS = 250;

/**
 * Load the log into `ydoc`, then keep the two in step until `unbind()`.
 * Resolves after the initial state (or the seed) is applied.
 */
export async function bindYDoc(
  doc: SyncDoc,
  ydoc: Y.Doc,
  opts: BindYDocOptions = {},
): Promise<YDocBinding> {
  const compactEvery = Math.max(1, opts.compactEvery ?? 100);
  let queue: Uint8Array[] = [];
  let scheduled = false;
  let chain: Promise<void> = Promise.resolve();
  let compacting = false;
  let bound = true;
  let paused = false;
  let held: Uint8Array[] = [];

  const applyRemote = (updates: Uint8Array[]) => {
    if (!bound || !updates.length) return;
    if (paused) {
      held.push(...updates);
      return;
    }
    opts.beforeRemote?.();
    applyMerged(ydoc, updates);
  };

  // Re-read everything. After a marker at `seq`, the writer stores its
  // snapshot a moment later, so wait (briefly) until the snapshot covers it.
  const resync = async (seq = 0) => {
    for (let i = 0; i < RESYNC_TRIES && bound; i++) {
      applyRemote(contentOf(await doc.readFrom(0)));
      if (doc.snapshotSeq >= seq) return;
      await new Promise((r) => setTimeout(r, RESYNC_WAIT_MS));
    }
  };

  const offUpdate = doc.onUpdate((data, info) => {
    if (isMarker(data)) return void resync(info.seq).catch(() => {});
    applyRemote([data]);
  });

  // `state` is the snapshot for an over-cap update; by default the Y.Doc as it is by then.
  const append = async (update: Uint8Array, expectSeq?: number, state?: Uint8Array) => {
    const o = expectSeq !== undefined ? { expectSeq } : {};
    if (update.length > MAX_UPDATE_BYTES) {
      const { seq } = await doc.append(RESYNC_MARKER, o);
      await doc.snapshot(state ?? Y.encodeStateAsUpdate(ydoc), seq);
    } else {
      await doc.append(update, o);
    }
  };

  const loaded = await doc.load();
  applyMerged(ydoc, contentOf(loaded));
  if (loaded.updates.some(isMarker)) await resync(loaded.seq);

  if (opts.seed && loaded.seq === 0 && !loaded.snapshot && !doc.readOnly) {
    const scratch = new Y.Doc();
    opts.seed(scratch);
    const update = Y.encodeStateAsUpdate(scratch);
    try {
      await append(update, 0, update);
      Y.applyUpdate(ydoc, update, REMOTE_ORIGIN);
    } catch (err) {
      if ((err as { code?: string }).code !== "doc_seq_conflict") throw err;
      await resync(); // someone else seeded first: take theirs
    }
  }

  const maybeCompact = () => {
    if (compacting || doc.readOnly || doc.seq - doc.snapshotSeq < compactEvery) return;
    compacting = true;
    doc
      .snapshot(Y.encodeStateAsUpdate(ydoc), doc.seq)
      .catch(() => {})
      .finally(() => {
        compacting = false;
      });
  };

  const send = async (update: Uint8Array) => {
    try {
      await append(update);
      maybeCompact();
    } catch (err) {
      opts.onError?.(err);
    }
  };

  const onLocal = (update: Uint8Array, origin: unknown) => {
    if (origin === REMOTE_ORIGIN || !bound) return;
    queue.push(update);
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      const batch = queue.length === 1 ? (queue[0] as Uint8Array) : Y.mergeUpdates(queue);
      queue = [];
      chain = chain.then(() => send(batch));
    });
  };
  ydoc.on("update", onLocal);
  maybeCompact();

  return {
    unbind() {
      bound = false;
      ydoc.off("update", onLocal);
      offUpdate();
    },
    async flush() {
      await Promise.resolve(); // let a scheduled batch enqueue
      await chain;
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
}
