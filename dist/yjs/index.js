// src/yjs/index.ts
import * as Y from "yjs";
var REMOTE_ORIGIN = Symbol("unifiedai.sync.remote");
var MAX_UPDATE_BYTES = 256 * 1024;
var RESYNC_MARKER = new Uint8Array([0, 0]);
var isMarker = (u) => u.length === 2 && u[0] === 0 && u[1] === 0;
var contentOf = ({ snapshot, updates }) => [
  ...snapshot ? [snapshot] : [],
  ...updates.filter((u) => !isMarker(u))
];
function applyMerged(ydoc, updates) {
  if (!updates.length)
    return;
  const update = updates.length === 1 ? updates[0] : Y.mergeUpdates(updates);
  Y.applyUpdate(ydoc, update, REMOTE_ORIGIN);
}
var RESYNC_TRIES = 8;
var RESYNC_WAIT_MS = 250;
async function bindYDoc(doc, ydoc, opts = {}) {
  const compactEvery = Math.max(1, opts.compactEvery ?? 100);
  let queue = [];
  let scheduled = false;
  let chain = Promise.resolve();
  let compacting = false;
  let bound = true;
  let paused = false;
  let held = [];
  const applyRemote = (updates) => {
    if (!bound || !updates.length)
      return;
    if (paused) {
      held.push(...updates);
      return;
    }
    opts.beforeRemote?.();
    applyMerged(ydoc, updates);
  };
  const resync = async (seq = 0) => {
    for (let i = 0;i < RESYNC_TRIES && bound; i++) {
      applyRemote(contentOf(await doc.readFrom(0)));
      if (doc.snapshotSeq >= seq)
        return;
      await new Promise((r) => setTimeout(r, RESYNC_WAIT_MS));
    }
  };
  const offUpdate = doc.onUpdate((data, info) => {
    if (isMarker(data))
      return void resync(info.seq).catch(() => {});
    applyRemote([data]);
  });
  const append = async (update, expectSeq, state) => {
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
  if (loaded.updates.some(isMarker))
    await resync(loaded.seq);
  if (opts.seed && loaded.seq === 0 && !loaded.snapshot && !doc.readOnly) {
    const scratch = new Y.Doc;
    opts.seed(scratch);
    const update = Y.encodeStateAsUpdate(scratch);
    try {
      await append(update, 0, update);
      Y.applyUpdate(ydoc, update, REMOTE_ORIGIN);
    } catch (err) {
      if (err.code !== "doc_seq_conflict")
        throw err;
      await resync();
    }
  }
  const maybeCompact = () => {
    if (compacting || doc.readOnly || doc.seq - doc.snapshotSeq < compactEvery)
      return;
    compacting = true;
    doc.snapshot(Y.encodeStateAsUpdate(ydoc), doc.seq).catch(() => {}).finally(() => {
      compacting = false;
    });
  };
  const send = async (update) => {
    try {
      await append(update);
      maybeCompact();
    } catch (err) {
      opts.onError?.(err);
    }
  };
  const onLocal = (update, origin) => {
    if (origin === REMOTE_ORIGIN || !bound)
      return;
    queue.push(update);
    if (scheduled)
      return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      const batch = queue.length === 1 ? queue[0] : Y.mergeUpdates(queue);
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
      await Promise.resolve();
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
    }
  };
}
export {
  REMOTE_ORIGIN,
  bindYDoc
};

//# debugId=C1775AD690D6ABD964756E2164756E21
//# sourceMappingURL=index.js.map
