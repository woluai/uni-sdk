// src/yjs/index.ts
import * as Y from "yjs";

// src/resources/sync/types.ts
var MAX_UPDATE_BYTES = 256 * 1024;

// src/yjs/index.ts
var REMOTE_ORIGIN = Symbol("unifiedai.sync.remote");
var PAUSE_MS = 250;
var MAX_WAITING_BYTES = 45 * 1024;
var waitingSizes = new Set;
var READ_RETRY_MS = 3000;
var FLUSH_TIMEOUT_MS = 15000;
var RESYNC_MARKER = new Uint8Array([0, 0]);
var MAX_STATE_BYTES = 8 * 1024 * 1024;
var PART_HEAD = 12;
var PARTS_WAIT_MS = 60000;
var OVERDUE_SPREAD_MS = 2000;
var HOPELESS_RETRY_MS = 20000;
var pageIsHidden = () => globalThis.document?.visibilityState === "hidden";
var isMarker = (u) => u.length === 2 && u[0] === 0 && u[1] === 0;
function isReadable(update) {
  try {
    Y.decodeUpdate(update);
    return true;
  } catch {
    return false;
  }
}
function split(update) {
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
function join(rows, parts, first) {
  return rows.flatMap((row, i) => {
    if (isMarker(row))
      parts.clear();
    if (row[0] || row[1])
      return [row];
    const id = row.subarray(2, 10).join();
    const [index, count] = [row[10], row[11]];
    if (index === 0)
      parts.set(id, { have: [], first: first + i, at: 0 });
    const update = parts.get(id);
    if (!update || update.have.length !== index)
      return [];
    update.have.push(row.subarray(PART_HEAD));
    update.at = Date.now();
    if (update.have.length < count)
      return [];
    parts.delete(id);
    const joined = new Uint8Array(update.have.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of update.have) {
      joined.set(p, at);
      at += p.length;
    }
    return [joined];
  }).filter(isReadable);
}
var contentOf = ({ snapshot, updates, seq }, parts = new Map) => [
  ...snapshot ? [snapshot] : [],
  ...join(updates, parts, seq - updates.length + 1)
];
function applyMerged(ydoc, updates) {
  if (!updates.length)
    return;
  const update = updates.length === 1 ? updates[0] : Y.mergeUpdates(updates);
  Y.applyUpdate(ydoc, update, REMOTE_ORIGIN);
}
function stateOf(updates) {
  const y = new Y.Doc;
  applyMerged(y, updates);
  return Y.encodeStateAsUpdate(y);
}
function lackingIn(log, mine) {
  const y = new Y.Doc;
  applyMerged(y, log);
  const rest = Y.diffUpdate(mine, Y.encodeStateVector(y));
  let changed = false;
  y.on("update", () => {
    changed = true;
  });
  Y.applyUpdate(y, rest);
  return changed ? rest : null;
}
var authors = (updates) => new Set(updates.flatMap((u) => Y.decodeUpdate(u).structs.map((s) => s.id.client)));
function unrelated(log, mine) {
  const [theirs, ours] = [authors(log), authors([mine])];
  return theirs.size > 0 && ours.size > 0 && ![...ours].some((c) => theirs.has(c));
}
var isSame = (a, b) => a.length === b.length && a.every((byte, i) => byte === b[i]);
var DELETED = "doc_deleted";
var TOO_LARGE = "doc_snapshot_too_large";
var tooLarge = () => Object.assign(new Error("the document is too large"), { code: TOO_LARGE });
var logReplaced = () => Object.assign(new Error("the server has a different document under this id"), {
  code: "doc_log_replaced"
});
async function bindYDoc(doc, ydoc, opts = {}) {
  const compactEvery = Math.max(1, opts.compactEvery ?? 100);
  let queue = [];
  let flight = Promise.resolve();
  let tail = flight;
  let waiting = false;
  let savedAt = 0;
  let next;
  let refused = null;
  const isHopeless = () => refused === DELETED || refused === TOO_LARGE;
  let retry;
  let compacting = false;
  let looking = false;
  let due = 0;
  let notBefore = 0;
  const parts = new Map;
  let bound = true;
  let paused = false;
  let held = [];
  let replayed = [];
  let missing = 0;
  let era = 0;
  let vacant = false;
  let foreign = false;
  let everything = () => Y.mergeUpdates([Y.encodeStateAsUpdate(ydoc), ...held]);
  const applyRemote = (updates) => {
    if (!bound || !updates.length)
      return;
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
  const setForeign = (err) => {
    if (!foreign)
      opts.onError?.(err);
    foreign = true;
  };
  const takeLog = (log) => {
    const mine = everything();
    if (unrelated(log, mine))
      return setForeign(logReplaced());
    foreign = false;
    const rest = lackingIn(log, mine);
    vacant = !!rest && !authors(log).size;
    queue = rest ? [rest] : [];
    if (!rest) {
      refused = null;
      flight = flight.catch(() => {});
    }
    applyRemote(log);
    if (rest)
      send();
  };
  const readFrom = async (seq) => {
    const started = era;
    missing++;
    for (;; ) {
      const log = await doc.readFrom(seq - 1).catch(() => null);
      if (era !== started || !bound || doc.closed)
        return;
      if (log) {
        missing--;
        const content = contentOf(log);
        if (foreign || vacant)
          takeLog(content);
        else
          applyRemote(content);
        return;
      }
      await new Promise((r) => setTimeout(r, READ_RETRY_MS));
      if (era !== started || !bound || doc.closed)
        return;
    }
  };
  const canCompact = () => {
    if (!bound || paused || missing || foreign || doc.seq < notBefore)
      return false;
    return !waiting && !queue.length && !doc.unsaved.count;
  };
  const whole = () => Math.min(doc.seq, ...[...parts.values()].map((p) => p.first - 1));
  const isOverdue = () => {
    if (doc.seq - doc.snapshotSeq < 2 * compactEvery)
      return false;
    return whole() > doc.snapshotSeq || [...parts.values()].every(isLeft);
  };
  const isLeft = ({ at }) => Date.now() - at > PARTS_WAIT_MS;
  const isDue = () => due > doc.snapshotSeq && whole() >= due;
  const maybeCompact = async () => {
    if (!canCompact())
      return;
    if (isDue())
      return compact();
    if (looking || !isOverdue())
      return;
    looking = true;
    await new Promise((r) => setTimeout(r, Math.random() * OVERDUE_SPREAD_MS));
    if (canCompact())
      await doc.readFrom(doc.seq).catch(() => {});
    looking = false;
    if (canCompact() && isOverdue())
      await compact();
  };
  const compact = async () => {
    if (compacting)
      return;
    compacting = true;
    try {
      const upTo = whole();
      if (upTo > doc.snapshotSeq) {
        let state = Y.encodeStateAsUpdate(ydoc);
        if (state.length > MAX_STATE_BYTES)
          state = stateOf([state]);
        if (state.length > MAX_STATE_BYTES)
          throw tooLarge();
        await doc.snapshot(state, upTo);
      } else
        await doc.append(RESYNC_MARKER, { marker: true });
    } catch {
      notBefore = doc.seq + compactEvery;
    } finally {
      compacting = false;
    }
  };
  const sendQueue = () => {
    waiting = false;
    if (foreign)
      return Promise.reject(logReplaced());
    if (!queue.length) {
      maybeCompact();
      return flight;
    }
    const batch = vacant ? everything() : queue.length === 1 ? queue[0] : Y.mergeUpdates(queue);
    queue = [];
    savedAt = Date.now();
    const wasVacant = vacant;
    const last = vacant && !bound;
    let covered = [];
    const state = (log, replaced) => {
      const content = contentOf(log);
      const mine = everything();
      if ((replaced || wasVacant) && unrelated(content, mine))
        throw logReplaced();
      covered = [...queue];
      const all = stateOf([...content, mine]);
      if (all.length > MAX_STATE_BYTES)
        throw tooLarge();
      return all;
    };
    const again = (log) => {
      const content = contentOf(log);
      const has = log.snapshot ? !lackingIn(content, batch) : content.some((u) => isSame(u, batch));
      return has ? null : split(batch);
    };
    const orState = { marker: RESYNC_MARKER, state, again };
    const only = vacant ? { expectSeq: 0 } : {};
    const isBig = batch.length > MAX_UPDATE_BYTES && !vacant;
    const inParts = isBig && Math.max(batch.length, everything().length) <= MAX_STATE_BYTES;
    const isTooLarge = isBig && !inParts && stateOf([everything()]).length > MAX_STATE_BYTES;
    const stored = isTooLarge ? Promise.reject(tooLarge()) : inParts ? doc.append(split(batch), { orState }) : doc.append(batch, { ...only, orState });
    flight = stored.then(({ seq }) => {
      if (seq % compactEvery === 0)
        due = seq;
      vacant = false;
      queue = last ? [] : queue.filter((u) => !covered.includes(u));
      refused = null;
      if (queue.length)
        pace();
      maybeCompact();
    }, (err) => {
      queue.unshift(batch);
      const code = err.code ?? refused ?? "closed";
      if (code === "doc_log_replaced")
        setForeign(err);
      else {
        if (code !== refused)
          opts.onError?.(err);
        refused = code;
        clearTimeout(retry);
        if (isHopeless() && bound && !doc.closed)
          retry = setTimeout(send, HOPELESS_RETRY_MS);
      }
      throw err;
    });
    return flight;
  };
  const send = () => {
    if (!waiting) {
      waiting = true;
      tail = tail.catch(() => {}).then(sendQueue);
      tail.catch(() => {});
    }
    return tail;
  };
  const waitingSize = () => refused || !queue.length ? 0 : queue.reduce((n, u) => n + u.length, 225);
  const pace = () => {
    clearTimeout(next);
    if (isHopeless())
      return;
    const isMuch = [...waitingSizes].reduce((n, size) => n + size(), 0) > MAX_WAITING_BYTES;
    const since = Date.now() - savedAt;
    if (isMuch || pageIsHidden() || since < 0 || since >= PAUSE_MS)
      send();
    else
      next = setTimeout(send, PAUSE_MS - since);
  };
  const onLocal = (update, origin) => {
    if (origin === REMOTE_ORIGIN)
      return;
    queue.push(update);
    pace();
  };
  const onHide = () => {
    if (!pageIsHidden())
      return;
    try {
      opts.beforeRemote?.();
    } finally {
      if (queue.length)
        handOver();
    }
  };
  const handOver = () => {
    const before = flight.catch(() => {});
    const now = sendQueue();
    flight = tail = Promise.all([before, now]).then(() => {});
    tail.catch(() => {});
  };
  const offUpdate = doc.onUpdate((data, info) => {
    if (info.replay) {
      if (info.seq === 0) {
        const log = [];
        replayed = log;
        parts.clear();
        notBefore = 0;
        era++;
        missing = 1;
        queueMicrotask(() => {
          missing = 0;
          if (bound)
            takeLog(join(log, parts, doc.seq - log.length + 1));
        });
      } else
        replayed.push(data);
      return;
    }
    if (!data.length || info.snapshot)
      parts.clear();
    const [update] = join([data], parts, info.seq);
    if (isMarker(data))
      return void readFrom(foreign || vacant ? 1 : info.seq);
    if (!update)
      return;
    if (foreign && !missing && unrelated([update], everything()))
      return;
    if (foreign || vacant)
      readFrom(1);
    else
      applyRemote([update]);
    if (due > doc.snapshotSeq)
      queueMicrotask(() => void maybeCompact());
  });
  const loaded = await doc.load();
  applyMerged(ydoc, contentOf(loaded, parts));
  if (opts.seed && loaded.seq === 0 && !loaded.snapshot) {
    const scratch = new Y.Doc;
    opts.seed(scratch);
    const snapshot = Y.encodeStateAsUpdate(scratch);
    const state = (log) => {
      if (log.seq || vacant || doc.closed)
        throw Object.assign(new Error("no longer empty"), { code: "doc_seq_conflict" });
      return snapshot;
    };
    const orState = { marker: RESYNC_MARKER, state };
    try {
      await doc.append(RESYNC_MARKER, { expectSeq: 0, snapshot, orState });
      if (!doc.closed)
        applyMerged(ydoc, [snapshot]);
    } catch (err) {
      if (err.code !== "doc_seq_conflict")
        throw err;
      if (!vacant)
        await readFrom(1);
    }
    if (doc.closed)
      throw new Error("SyncDoc is closed");
  }
  waitingSizes.add(waitingSize);
  ydoc.on("update", onLocal);
  globalThis.document?.addEventListener("visibilitychange", onHide);
  globalThis.addEventListener?.("pagehide", onHide);
  maybeCompact();
  const binding = {
    unbind() {
      if (!bound)
        return;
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
      let timer;
      let late = false;
      const limit = new Promise((_, reject) => {
        timer = setTimeout(() => {
          late = true;
          const code = binding.unsaved.reason ?? "timeout";
          reject(Object.assign(new Error(`not saved yet: ${code}`), { code }));
        }, timeoutMs);
      });
      const stored = async () => {
        await send();
        while (doc.unsaved.reason === "doc_log_replaced" && !late) {
          await doc.catchUp();
          if (doc.unsaved.reason)
            await new Promise((r) => setTimeout(r, READ_RETRY_MS));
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
        reason: foreign ? "doc_log_replaced" : reason ?? refused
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
    }
  };
  return binding;
}
export {
  REMOTE_ORIGIN,
  bindYDoc
};

//# debugId=FE1E022841FB7CCD64756E2164756E21
//# sourceMappingURL=index.js.map
