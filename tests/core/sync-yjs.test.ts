import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import * as Y from "yjs";
import { UnifiedAI } from "../../src/core/client";
import { FakeSyncServer } from "../../src/testing";
import { bindYDoc } from "../../src/yjs";

const DOC = { ns: "docs", collection: "documents", id: "d1" };

type Fetch = FakeSyncServer["fetch"];

function open(server: FakeSyncServer, fetchImpl: Fetch = server.fetch, id = DOC.id) {
  const sdk = new UnifiedAI({
    apiUrl: server.baseUrl,
    token: "t",
    fetch: fetchImpl as unknown as typeof fetch,
  });
  return sdk.sync.workspace("ws", { webSocket: server.WebSocket }).doc({ ...DOC, id });
}

async function until(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("until() timed out");
    await new Promise((r) => setTimeout(r, 2));
  }
}

/** A request that stores the whole document state, whichever route carries it. */
const storesState = (input: string | URL | Request, init?: RequestInit) =>
  init?.method === "POST" &&
  (String(input).endsWith("/snapshot") || String(init.body).includes('"snapshot":'));

/** What someone opening the document now reads from the server. */
async function reopen(server: FakeSyncServer): Promise<string> {
  const doc = open(server);
  const y = new Y.Doc();
  (await bindYDoc(doc, y)).unbind();
  doc.close();
  return y.getText("t").toString();
}

const BIG = "x".repeat(300 * 1024);

const isUpdate = (input: string | URL | Request, init?: RequestInit) =>
  init?.method === "POST" && String(input).endsWith("/updates");

/** A server whose log has no room for the parts of a paste, so that it must go in as a state. */
const noRoom =
  (fetch: Fetch): Fetch =>
  async (input, init) =>
    isUpdate(input, init) && !storesState(input, init) && String(init?.body).length > 10_000
      ? Response.json({ code: "doc_log_full" }, { status: 413 })
      : fetch(input, init);

/** An update by someone new that inserts `text`. */
function updateOf(text: string): Uint8Array {
  const y = new Y.Doc();
  y.getText("t").insert(0, text);
  return Y.encodeStateAsUpdate(y);
}

/** Shorten a pasted run so a failed comparison stays readable. */
const short = (text: string) => text.replaceAll(BIG, "[BIG]");

/** With fake timers: let `ms` pass, running what each step unblocks. */
async function pass(ms: number): Promise<void> {
  for (let t = 0; t < ms; t += 50) {
    jest.advanceTimersByTime(50);
    for (let i = 0; i < 50; i++) await Promise.resolve();
  }
}

/** A repeatable random number in [0, n). */
function dice(seed: number) {
  let a = seed;
  return (n: number) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

afterEach(() => {
  jest.useRealTimers();
});

describe("@unifiedai/sdk/yjs", () => {
  test("concurrent edits in two Y.Docs converge", async () => {
    const server = new FakeSyncServer();
    const [da, db] = [open(server), open(server)];
    const [ya, yb] = [new Y.Doc(), new Y.Doc()];
    const [ba, bb] = [await bindYDoc(da, ya), await bindYDoc(db, yb)];
    await until(() => da.live && db.live);
    ya.getText("t").insert(0, "hello ");
    yb.getText("t").insert(0, "world");
    await Promise.all([ba.flush(), bb.flush()]);
    await until(
      () =>
        ya.getText("t").toString() === yb.getText("t").toString() && ya.getText("t").length === 11,
    );
    ba.unbind();
    bb.unbind();
    da.close();
    db.close();
  });

  test("two seeds race: only one lands, nobody ends up with both", async () => {
    const server = new FakeSyncServer();
    const [da, db] = [open(server), open(server)];
    const [ya, yb] = [new Y.Doc(), new Y.Doc()];
    const seed = (text: string) => (scratch: Y.Doc) => scratch.getText("html").insert(0, text);
    const [ba, bb] = await Promise.all([
      bindYDoc(da, ya, { seed: seed("<p>A</p>") }),
      bindYDoc(db, yb, { seed: seed("<p>B</p>") }),
    ]);
    expect(server.docLog("ws", DOC.ns, DOC.collection, DOC.id)?.seq).toBe(1);
    await until(() => ya.getText("html").toString() === yb.getText("html").toString());
    expect(["<p>A</p>", "<p>B</p>"]).toContain(ya.getText("html").toString());
    ba.unbind();
    bb.unbind();
    da.close();
    db.close();
  });

  test("the one whose seed comes second opens without waiting for a retry", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    server.refuseSockets(true); // each connection would end the wait
    const docs = [open(server), open(server)];
    const seed = (y: Y.Doc) => y.getText("t").insert(0, "seed");
    let opened = 0;
    for (const d of docs) bindYDoc(d, new Y.Doc(), { seed }).then(() => opened++);
    await pass(500);
    expect(opened).toBe(2);
    for (const d of docs) d.close();
  });

  test("pause holds remote updates; beforeRemote runs first", async () => {
    const server = new FakeSyncServer();
    const [da, db] = [open(server), open(server)];
    const [ya, yb] = [new Y.Doc(), new Y.Doc()];
    const calls: string[] = [];
    const ba = await bindYDoc(da, ya);
    const bb = await bindYDoc(db, yb, {
      beforeRemote: () => calls.push(yb.getText("t").toString()),
    });
    await until(() => da.live && db.live);
    bb.pause();
    ya.getText("t").insert(0, "x");
    await ba.flush();
    await until(() => db.seq === 1);
    expect(yb.getText("t").toString()).toBe("");
    bb.resume();
    expect(yb.getText("t").toString()).toBe("x");
    expect(calls).toEqual([""]);
    ba.unbind();
    bb.unbind();
    da.close();
    db.close();
  });

  test("an update over 256 KiB goes in as parts, which a peer joins without a read", async () => {
    const server = new FakeSyncServer();
    let reads = 0;
    const da = open(server);
    const db = open(server, (input, init) => {
      if (init?.method !== "POST") reads++;
      return server.fetch(input, init);
    });
    const [ya, yb] = [new Y.Doc(), new Y.Doc()];
    const [ba, bb] = [await bindYDoc(da, ya), await bindYDoc(db, yb)];
    await until(() => da.live && db.live);
    ya.getText("t").insert(0, "first "); // so that B knows the log, which takes a read
    await until(() => yb.getText("t").length > 0);
    await new Promise((r) => setTimeout(r, 20));
    reads = 0;
    ya.getText("t").insert(0, BIG);
    await ba.flush();
    expect(server.docLog("ws", DOC.ns, DOC.collection, DOC.id)).toEqual({
      seq: 3,
      snapshotSeq: 0,
      updates: 3,
    });
    await until(() => yb.getText("t").length > 6);
    expect([short(yb.getText("t").toString()), reads]).toEqual(["[BIG]first ", 0]);
    expect(short(await reopen(server))).toBe("[BIG]first ");
    ba.unbind();
    bb.unbind();
    da.close();
    db.close();
  });

  test("compacts after compactEvery updates; a late joiner loads the same state", async () => {
    const server = new FakeSyncServer();
    const da = open(server);
    const ya = new Y.Doc();
    const ba = await bindYDoc(da, ya, { compactEvery: 5 });
    for (let i = 0; i < 12; i++) {
      ya.getText("t").insert(0, String(i % 10));
      await ba.flush();
    }
    await until(
      () => (server.docLog("ws", DOC.ns, DOC.collection, DOC.id)?.snapshotSeq ?? 0) >= 10,
    );
    const yl = new Y.Doc();
    const dl = open(server);
    const bl = await bindYDoc(dl, yl);
    expect(yl.getText("t").toString()).toBe(ya.getText("t").toString());
    ba.unbind();
    bl.unbind();
    da.close();
    dl.close();
  });

  // Edits must never be lost or shown as saved when they are not.

  test("a paste over 256 KiB does not delete a peer's edit the writer has not seen", async () => {
    const server = new FakeSyncServer();
    server.refuseSockets(true); // polling: A learns of B's edit only on its next read
    const [da, db] = [open(server), open(server)];
    const [ya, yb] = [new Y.Doc(), new Y.Doc()];
    const [ba, bb] = [await bindYDoc(da, ya), await bindYDoc(db, yb)];
    yb.getText("t").insert(0, "peer");
    await bb.flush();
    ya.getText("t").insert(0, BIG);
    await ba.flush();
    const text = short(await reopen(server));
    expect(text).toContain("[BIG]");
    expect(text).toContain("peer");
    ba.unbind();
    bb.unbind();
    da.close();
    db.close();
  });

  test("a paste over 256 KiB is stored after one of its requests fails", async () => {
    const server = new FakeSyncServer();
    let failures = 0;
    const da = open(server, async (input, init) => {
      if (isUpdate(input, init) && failures++ === 1) return new Response("{}", { status: 503 });
      return server.fetch(input, init);
    });
    const db = open(server);
    const [ya, yb] = [new Y.Doc(), new Y.Doc()];
    const [ba, bb] = [await bindYDoc(da, ya), await bindYDoc(db, yb)];
    await until(() => da.live && db.live);
    ya.getText("t").insert(0, BIG);
    await until(() => yb.getText("t").length > 0, 4000).catch(() => {});
    expect(failures).toBeGreaterThan(1);
    expect(short(yb.getText("t").toString())).toBe("[BIG]");
    expect(short(await reopen(server))).toBe("[BIG]");
    ba.unbind();
    bb.unbind();
    da.close();
    db.close();
  }, 15_000);

  test("compaction while paused keeps the held remote edit", async () => {
    const server = new FakeSyncServer();
    const [da, db] = [open(server), open(server)];
    const [ya, yb] = [new Y.Doc(), new Y.Doc()];
    const [ba, bb] = [await bindYDoc(da, ya, { compactEvery: 1 }), await bindYDoc(db, yb)];
    await until(() => da.live && db.live);
    ba.pause();
    yb.getText("t").insert(0, "peer");
    await bb.flush();
    await until(() => da.seq === 1);
    ya.getText("t").insert(0, "mine");
    await ba.flush();
    await new Promise((r) => setTimeout(r, 50)); // let a compaction finish
    const text = await reopen(server);
    expect(text).toContain("mine");
    expect(text).toContain("peer");
    ba.unbind();
    bb.unbind();
    da.close();
    db.close();
  });

  test("no compaction after unbind(): the Y.Doc no longer follows the log", async () => {
    const server = new FakeSyncServer();
    let release = () => {};
    let waiting = false;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const da = open(server, async (input, init) => {
      const res = await server.fetch(input, init);
      if (String(input).endsWith("/updates")) {
        waiting = true;
        await gate;
      }
      return res;
    });
    // No broadcast and a late answer, so the save ends after unbind().
    server.loseNextBroadcast();
    const db = open(server);
    const [ya, yb] = [new Y.Doc(), new Y.Doc()];
    const [ba, bb] = [await bindYDoc(da, ya, { compactEvery: 1 }), await bindYDoc(db, yb)];
    await until(() => da.live && db.live);
    ya.getText("t").insert(0, "mine");
    await until(() => waiting);
    ba.unbind();
    yb.getText("t").insert(0, "peer");
    await bb.flush();
    await new Promise((r) => setTimeout(r, 20)); // the peer's edit is broadcast to A
    release();
    await until(() => da.seq === 2);
    await new Promise((r) => setTimeout(r, 50)); // let a compaction finish
    const text = await reopen(server);
    expect(text).toContain("mine");
    expect(text).toContain("peer");
    bb.unbind();
    da.close();
    db.close();
  });

  test("compaction while a peer's paste is still being stored keeps the paste", async () => {
    const server = new FakeSyncServer();
    let release = () => {};
    let waiting = false;
    let sent = 0;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const da = open(server);
    const db = open(server, async (input, init) => {
      if (isUpdate(input, init) && sent++ === 1) {
        waiting = true; // with the first part
        await gate;
      }
      return server.fetch(input, init);
    });
    const [ya, yb] = [new Y.Doc(), new Y.Doc()];
    const [ba, bb] = [await bindYDoc(da, ya, { compactEvery: 1 }), await bindYDoc(db, yb)];
    await until(() => da.live && db.live);
    yb.getText("t").insert(0, BIG);
    await until(() => waiting);
    ya.getText("t").insert(0, "mine");
    await ba.flush();
    await new Promise((r) => setTimeout(r, 50)); // let a compaction finish
    release();
    await bb.flush();
    const text = short(await reopen(server));
    expect(text).toContain("mine");
    expect(text).toContain("[BIG]");
    ba.unbind();
    bb.unbind();
    da.close();
    db.close();
  });

  test("flush() rejects with the reason when the server refuses the edit", async () => {
    const server = new FakeSyncServer();
    server.refuseSockets(true);
    const da = open(server);
    const ya = new Y.Doc();
    const ba = await bindYDoc(da, ya);
    server.setCloudPlanId(0); // every request now gets 403 plan_required
    ya.getText("t").insert(0, "refused");
    const outcome = await ba.flush().then(
      () => "resolved",
      (e: { code?: string }) => e.code,
    );
    expect(server.docLog("ws", DOC.ns, DOC.collection, DOC.id)).toBeNull();
    expect(outcome).toBe("plan_required");
    ba.unbind();
    da.close();
  });

  test("a lost answer does not stall the saves after it", async () => {
    const server = new FakeSyncServer();
    const da = open(server);
    const ya = new Y.Doc();
    const ba = await bindYDoc(da, ya);
    await until(() => da.live);
    server.loseNextAnswer();
    ya.getText("t").insert(0, "one ");
    await until(() => server.docLog("ws", DOC.ns, DOC.collection, DOC.id)?.seq === 1);
    ya.getText("t").insert(4, "two");
    const seq = () => server.docLog("ws", DOC.ns, DOC.collection, DOC.id)?.seq;
    await until(() => seq() === 2, 4000).catch(() => {});
    expect(await reopen(server)).toBe("one two");
    ba.unbind();
    da.close();
  }, 10_000);

  test("an edit made just before unbind() and close() is saved", async () => {
    const server = new FakeSyncServer();
    const da = open(server);
    const ya = new Y.Doc();
    const ba = await bindYDoc(da, ya);
    await until(() => da.live);
    ya.getText("t").insert(0, "last words");
    ba.unbind();
    da.close();
    await until(() => server.docLog("ws", DOC.ns, DOC.collection, DOC.id)?.seq === 1, 1000).catch(
      () => {},
    );
    expect(await reopen(server)).toBe("last words");
  });

  test("a refused edit is kept and sent with the next one", async () => {
    const server = new FakeSyncServer();
    server.refuseSockets(true);
    const da = open(server);
    const ya = new Y.Doc();
    const errors: unknown[] = [];
    const ba = await bindYDoc(da, ya, { onError: (e) => errors.push(e) });
    server.setCloudPlanId(0);
    ya.getText("t").insert(0, "refused ");
    await ba.flush().catch(() => {});
    expect(errors).toHaveLength(1);
    expect(ba.unsaved).toEqual({ count: 1, reason: "plan_required" });
    server.setCloudPlanId(undefined);
    ya.getText("t").insert(8, "next");
    await ba.flush();
    expect(ba.unsaved).toEqual({ count: 0, reason: null });
    expect(await reopen(server)).toBe("refused next");
    ba.unbind();
    da.close();
  });

  test("flush() gives up with the reason during an outage; the edits are saved after it", async () => {
    const server = new FakeSyncServer();
    const da = open(server);
    const ya = new Y.Doc();
    const ba = await bindYDoc(da, ya);
    server.setOffline(true);
    ya.getText("t").insert(0, "one ");
    await expect(ba.flush(50)).rejects.toMatchObject({ code: "unavailable" });
    ya.getText("t").insert(4, "two");
    expect(ba.unsaved.count).toBe(2);
    server.setOffline(false);
    await ba.flush();
    expect(ba.unsaved).toEqual({ count: 0, reason: null });
    expect(await reopen(server)).toBe("one two");
    ba.unbind();
    da.close();
  }, 10_000);

  test("edits made during a save go into one next append", async () => {
    const server = new FakeSyncServer();
    let appends = 0;
    const da = open(server, async (input, init) => {
      if (String(input).endsWith("/updates") && appends++ === 0)
        await new Promise((r) => setTimeout(r, 20));
      return server.fetch(input, init);
    });
    const ya = new Y.Doc();
    const ba = await bindYDoc(da, ya);
    ya.getText("t").insert(0, "a");
    await until(() => appends === 1);
    for (const c of "bcd") {
      ya.getText("t").insert(0, c);
      await Promise.resolve();
    }
    await ba.flush();
    expect(appends).toBe(2);
    expect(await reopen(server)).toBe("dcba");
    ba.unbind();
    da.close();
  });

  test("a paste over 256 KiB made offline just before leaving is saved with a peer's edit", async () => {
    const server = new FakeSyncServer();
    const [da, db] = [open(server), open(server)];
    const [ya, yb] = [new Y.Doc(), new Y.Doc()];
    const [ba, bb] = [await bindYDoc(da, ya), await bindYDoc(db, yb)];
    server.setOffline(true);
    ya.getText("t").insert(0, BIG);
    ba.unbind();
    da.close();
    await new Promise((r) => setTimeout(r, 10)); // the first try fails
    server.setOffline(false);
    yb.getText("t").insert(0, "peer");
    await bb.flush();
    const log = () => server.docLog("ws", DOC.ns, DOC.collection, DOC.id);
    await until(() => log()?.seq === 3, 5000);
    const text = short(await reopen(server));
    expect(text).toContain("[BIG]");
    expect(text).toContain("peer");
    bb.unbind();
    db.close();
  }, 10_000);

  test("a peer's edit stored while a paste is being prepared is kept, and the paste is redone", async () => {
    const server = new FakeSyncServer();
    let release = () => {};
    let hold = false;
    let holding = false;
    let reads = 0;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const da = open(
      server,
      noRoom(async (input, init) => {
        const res = await server.fetch(input, init);
        if (hold && String(input).endsWith("?after=0") && ++reads === 2) {
          holding = true;
          await gate; // the writer has the log as it was before the peer's edit
        }
        return res;
      }),
    );
    const db = open(server);
    const [ya, yb] = [new Y.Doc(), new Y.Doc()];
    const [ba, bb] = [await bindYDoc(da, ya), await bindYDoc(db, yb)];
    await until(() => da.live && db.live);
    hold = true;
    ya.getText("t").insert(0, BIG);
    await until(() => holding);
    yb.getText("t").insert(0, "peer");
    await until(() => da.seq === 1);
    release();
    // No flush() here: the retry must not depend on anyone asking for it.
    await until(() => server.docLog("ws", DOC.ns, DOC.collection, DOC.id)?.seq === 2, 4000);
    const text = short(await reopen(server));
    expect(text).toContain("[BIG]");
    expect(text).toContain("peer");
    ba.unbind();
    bb.unbind();
    da.close();
    db.close();
  });

  test("a peer that can't read the state behind a marker tries again", async () => {
    const server = new FakeSyncServer();
    let failures = 0;
    const da = open(server, noRoom(server.fetch));
    const db = open(server, async (input, init) => {
      if (String(input).endsWith("?after=1") && db.seq === 2 && failures++ === 0)
        return new Response("{}", { status: 503 });
      return server.fetch(input, init);
    });
    const [ya, yb] = [new Y.Doc(), new Y.Doc()];
    const ba = await bindYDoc(da, ya);
    const bb = await bindYDoc(db, yb, { compactEvery: 1 });
    await until(() => da.live && db.live);
    ya.getText("t").insert(0, "first ");
    await until(() => db.seq === 1);
    ya.getText("t").insert(0, BIG);
    await ba.flush();
    await until(() => failures === 1);
    yb.getText("t").insert(0, "peer"); // must not compact the paste away meanwhile
    await bb.flush();
    await until(() => yb.getText("t").length > 10, 5000);
    expect(short(yb.getText("t").toString())).toContain("[BIG]");
    expect(short(await reopen(server))).toBe(short(yb.getText("t").toString()));
    ba.unbind();
    bb.unbind();
    da.close();
    db.close();
  }, 10_000);

  test("a full log is replaced by the whole state, and the edit is saved", async () => {
    const server = new FakeSyncServer();
    const other = new Y.Doc();
    const piece = "y".repeat(255 * 1024);
    let updates = 0;
    other.on("update", (u: Uint8Array) => {
      updates++;
      server.appendDoc("ws", DOC.ns, DOC.collection, DOC.id, u);
    });
    // 16 MiB of updates, but a small document: each piece is deleted again.
    while (updates < 2 * 64) {
      other.getText("t").insert(0, piece);
      other.getText("t").delete(0, piece.length);
    }
    const da = open(server);
    const ya = new Y.Doc();
    const ba = await bindYDoc(da, ya, { compactEvery: 1000 });
    ya.getText("t").insert(0, "z".repeat(200 * 1024));
    await ba.flush();
    const log = server.docLog("ws", DOC.ns, DOC.collection, DOC.id);
    expect(log).toEqual({ seq: updates + 1, snapshotSeq: updates + 1, updates: 0 });
    expect(await reopen(server)).toBe("z".repeat(200 * 1024));
    ba.unbind();
    da.close();
  }, 15_000);

  test("a paste waits while the server has another document, and does not land in it", async () => {
    const [server, other] = [new FakeSyncServer(), new FakeSyncServer()];
    server.refuseSockets(true);
    other.appendDoc("ws", DOC.ns, DOC.collection, DOC.id, updateOf("someone else's"));
    let current = server;
    const da = open(server, (input, init) => current.fetch(input, init));
    const ya = new Y.Doc();
    const ba = await bindYDoc(da, ya);
    ya.getText("t").insert(0, "before ");
    await ba.flush();
    current = other;
    ya.getText("t").insert(7, BIG);
    await expect(ba.flush(50)).rejects.toMatchObject({ code: "doc_log_replaced" });
    await until(() => da.unsaved.count === 0); // refused by the binding, not only by the server
    expect(await reopen(other)).toBe("someone else's");
    current = server;
    await until(() => ba.unsaved.reason === null, 5000);
    await ba.flush();
    expect(short(await reopen(server))).toBe("before [BIG]");
    ba.unbind();
    da.close();
  }, 10_000);

  test("closing while the first read is under way leaves the Y.Doc alone", async () => {
    const server = new FakeSyncServer();
    const first = open(server);
    const y = new Y.Doc();
    const b = await bindYDoc(first, y, { seed: (s) => s.getText("t").insert(0, "stored") });
    b.unbind();
    first.close();
    const [doc, late] = [open(server), new Y.Doc()];
    const bound = bindYDoc(doc, late);
    doc.close();
    await expect(bound).rejects.toThrow("closed");
    expect(late.getText("t").toString()).toBe("");
  });

  test("a refused paste over 256 KiB comes back like a small edit, and nothing keeps running", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    server.refuseSockets(true);
    let refuse = false;
    let requests = 0;
    const da = open(server, async (input, init) => {
      requests++;
      if (refuse) return Response.json({ code: "forbidden" }, { status: 403 });
      return server.fetch(input, init);
    });
    const ya = new Y.Doc();
    const errors: unknown[] = [];
    const ba = await bindYDoc(da, ya, {
      onError: (e) => errors.push((e as { code: string }).code),
    });
    refuse = true;
    ya.getText("t").insert(0, BIG);
    await pass(5_000);
    expect(errors).toEqual(["forbidden"]);
    expect(ba.unsaved).toEqual({ count: 1, reason: "forbidden" });
    ba.unbind();
    da.close();
    await pass(1_000);
    requests = 0;
    await pass(60_000);
    expect(requests).toBe(0);
    expect(da.unsaved.count).toBe(0);
  });

  test("a marker read answered by another server does not lose the paste", async () => {
    jest.useFakeTimers();
    const [server, empty] = [new FakeSyncServer(), new FakeSyncServer()];
    let wrong = 0;
    const da = open(server, (input, init) => {
      // Exactly one read, the one for the paste, reaches the empty server.
      if (wrong === 0 && String(input).endsWith("after=1")) {
        wrong++;
        return empty.fetch(input, init);
      }
      return server.fetch(input, init);
    });
    const db = open(server, noRoom(server.fetch));
    const [ya, yb] = [new Y.Doc(), new Y.Doc()];
    const ba = await bindYDoc(da, ya, { compactEvery: 3 });
    const bb = await bindYDoc(db, yb);
    await pass(500);
    yb.getText("t").insert(0, "one ");
    await pass(100);
    yb.getText("t").insert(4, BIG);
    await pass(500);
    expect(wrong).toBe(1);
    for (let i = 0; i < 6; i++) {
      ya.getText("t").insert(0, "a");
      await pass(300);
    }
    await pass(25_000);
    expect(short(ya.getText("t").toString())).toBe("aaaaaaone [BIG]");
    const reader = open(server);
    const y = new Y.Doc();
    const opened = bindYDoc(reader, y);
    await pass(100);
    (await opened).unbind();
    expect(short(y.getText("t").toString())).toBe("aaaaaaone [BIG]");
    ba.unbind();
    bb.unbind();
    for (const d of [da, db, reader]) d.close();
  });

  test("closing before bindYDoc is done ends its marker read, and leaves the Y.Doc alone", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    let down = false;
    let requests = 0;
    const da = open(server, async (input, init) => {
      requests++;
      return down ? new Response("{}", { status: 503 }) : server.fetch(input, init);
    });
    const seed = (y: Y.Doc) => y.getText("t").insert(0, "saved row");
    const ya = new Y.Doc();
    const bound = bindYDoc(da, ya, {
      seed: (scratch) => {
        seed(scratch);
        down = true;
      },
    });
    bound.catch(() => {});
    await pass(500);
    expect(da.live).toBe(true);
    const db = open(server); // its seed lands first, and A hears of it over the socket
    const opened = bindYDoc(db, new Y.Doc(), { seed });
    await pass(8_000);
    const bb = await opened;
    expect(da.unsaved.count).toBe(1); // A's seed; it can't read B's yet
    da.close(); // the app gives up and shows the saved row itself
    seed(ya);
    down = false;
    await pass(20_000);
    await expect(bound).rejects.toThrow();
    expect(ya.getText("t").toString()).toBe("saved row");
    requests = 0;
    await pass(60_000);
    expect(requests).toBe(0);
    bb.unbind();
    db.close();
  });

  test.each([
    ["the same document", "same", "theirs"],
    ["a different document", "different", "other"],
    ["nothing", "empty", "theirs"],
  ])("a log replaced by %s while the seed is unsent: opens, mixes nothing", async (_n, by, end) => {
    jest.useFakeTimers();
    const [server, next] = [new FakeSyncServer(), new FakeSyncServer()];
    for (const s of [server, next]) s.refuseSockets(true);
    let current = server;
    let block = true;
    const da = open(server, (input, init) =>
      block && String(input).endsWith("/updates")
        ? Promise.reject(new TypeError("no connection"))
        : current.fetch(input, init),
    );
    const put = (s: FakeSyncServer, u: Uint8Array) =>
      s.appendDoc("ws", DOC.ns, DOC.collection, DOC.id, u);
    const ya = new Y.Doc();
    const errors: string[] = [];
    let ba: Awaited<ReturnType<typeof bindYDoc>> | undefined;
    bindYDoc(da, ya, {
      seed: (s) => s.getText("t").insert(0, "seed"),
      onError: (e) => errors.push((e as { code: string }).code),
    }).then((b) => {
      ba = b;
    });
    await pass(100);
    const theirs = updateOf("theirs"); // someone else seeds first, and A hears of it
    put(server, theirs);
    await pass(4_000);
    if (by === "same") put(next, theirs);
    if (by === "different") put(next, updateOf("other"));
    current = next;
    await pass(4_000);
    block = false;
    await pass(30_000);
    expect(ba?.unsaved.reason).toBe(by === "different" ? "doc_log_replaced" : null);
    expect(errors).toEqual(by === "different" ? ["doc_log_replaced"] : []);
    expect(ya.getText("t").toString()).toBe("theirs");
    const y = new Y.Doc();
    const reader = open(next);
    const opened = bindYDoc(reader, y);
    await pass(100);
    (await opened).unbind();
    expect(y.getText("t").toString()).toBe(end);
    expect(next.docLog("ws", DOC.ns, DOC.collection, DOC.id)?.updates).toBe(1); // stored once
    ba?.unbind();
    for (const d of [da, reader]) d.close();
  });

  test("a seed stored by a wrong server is not mixed with the document read since", async () => {
    jest.useFakeTimers();
    const [server, other] = [new FakeSyncServer(), new FakeSyncServer()];
    for (const s of [server, other]) s.refuseSockets(true);
    let current = server;
    let lost = false;
    const da = open(server, async (input, init) => {
      if (!String(input).endsWith("/updates") || lost) return current.fetch(input, init);
      lost = true;
      await other.fetch(input, init); // stored there, and the answer is lost
      server.appendDoc("ws", DOC.ns, DOC.collection, DOC.id, updateOf("theirs"));
      throw new TypeError("lost");
    });
    const ya = new Y.Doc();
    let ba: Awaited<ReturnType<typeof bindYDoc>> | undefined;
    bindYDoc(da, ya, { seed: (s) => s.getText("t").insert(0, "seed") }).then((b) => {
      ba = b;
    });
    await pass(100);
    void da.catchUp(); // the right log, before the retry
    await pass(100);
    expect(ya.getText("t").toString()).toBe("theirs");
    current = other;
    await pass(20_000);
    expect(ya.getText("t").toString()).toBe("theirs");
    expect(ba?.unsaved.reason).toBe("doc_log_replaced");
    expect(other.docLog("ws", DOC.ns, DOC.collection, DOC.id)?.seq).toBe(1);
    ba?.unbind();
    da.close();
  });

  test("a seed given up by close() does not go into the log that comes next", async () => {
    jest.useFakeTimers();
    const [server, empty] = [new FakeSyncServer(), new FakeSyncServer()];
    server.refuseSockets(true);
    let current = server;
    const da = open(server, async (input, init) => {
      if (current === server && String(input).endsWith("/updates")) throw new TypeError("lost");
      return current.fetch(input, init);
    });
    const ya = new Y.Doc();
    const bound = bindYDoc(da, ya, { seed: (s) => s.getText("t").insert(0, "seed") });
    bound.catch(() => {});
    await pass(100);
    server.appendDoc("ws", DOC.ns, DOC.collection, DOC.id, updateOf("theirs"));
    await pass(4_000);
    da.close();
    current = empty;
    await pass(30_000);
    await expect(bound).rejects.toThrow();
    expect(empty.docLog("ws", DOC.ns, DOC.collection, DOC.id)).toBeNull();
    expect(ya.getText("t").toString()).toBe("theirs");
  });

  test("a peer's saved edit that only a paused editor still has is stored again", async () => {
    const t = await replaced(5, [], 1000);
    t.ba.pause();
    t.server.appendDoc("ws", DOC.ns, DOC.collection, DOC.id, updateOf("p"));
    await pass(4_000);
    t.swap();
    await pass(20_000);
    expect([...(await t.stored())].sort().join("")).toBe("12345p");
    expect(t.ba.unsaved).toEqual({ count: 0, reason: null });
    t.end();
  });

  test("a refusal is forgotten once a log has the edit", async () => {
    jest.useFakeTimers();
    const [server, other] = [new FakeSyncServer(), new FakeSyncServer()];
    server.refuseSockets(true);
    let current = server;
    const da = open(server, async (input, init) =>
      current === other && String(input).endsWith("/updates")
        ? Response.json({ code: "plan_required" }, { status: 403 })
        : current.fetch(input, init),
    );
    const ya = new Y.Doc();
    const ba = await bindYDoc(da, ya);
    ya.getText("t").insert(0, "one");
    await pass(100);
    current = other; // lacks it, and refuses it
    await pass(10_000);
    expect(ba.unsaved).toEqual({ count: 1, reason: "plan_required" });
    current = server;
    await pass(10_000);
    expect(ba.unsaved).toEqual({ count: 0, reason: null });
    await ba.flush();
    ba.unbind();
    da.close();
  });

  test("leaving while an empty new log refuses the document: the next save has all of it", async () => {
    jest.useFakeTimers();
    const [server, empty] = [new FakeSyncServer(), new FakeSyncServer()];
    server.refuseSockets(true);
    let refused = false;
    let current = server;
    const da = open(server, async (input, init) => {
      if (current === server || refused || !String(input).endsWith("/updates"))
        return current.fetch(input, init);
      refused = true;
      await new Promise((r) => setTimeout(r, 1_000));
      return Response.json({ code: "forbidden" }, { status: 403 });
    });
    const ya = new Y.Doc();
    const ba = await bindYDoc(da, ya);
    ya.getText("t").insert(0, "one ");
    await pass(100);
    current = empty;
    while (!refused) await pass(50);
    ya.getText("t").insert(4, "two");
    ba.unbind();
    da.close();
    await pass(20_000);
    const reader = open(empty);
    const y = new Y.Doc();
    const opened = bindYDoc(reader, y);
    await pass(100);
    (await opened).unbind();
    reader.close();
    expect(y.getText("t").toString()).toBe("one two");
    expect(ba.unsaved).toEqual({ count: 0, reason: null });
  });

  test("an edit refused while leaving keeps the server's reason", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    server.refuseSockets(true);
    const da = open(server, async (input, init) => {
      if (!String(input).endsWith("/updates")) return server.fetch(input, init);
      await new Promise((r) => setTimeout(r, 500));
      return Response.json({ code: "forbidden" }, { status: 403 });
    });
    const ya = new Y.Doc();
    const ba = await bindYDoc(da, ya);
    ya.getText("t").insert(0, "1");
    await pass(100);
    const flushed = ba.flush();
    flushed.catch(() => {});
    ba.unbind();
    da.close();
    await pass(5_000);
    await expect(flushed).rejects.toThrow();
    expect(ba.unsaved).toEqual({ count: 1, reason: "forbidden" });
  });

  test("flush() waits for a replaced log to be read, and for what it lacks", async () => {
    jest.useFakeTimers();
    const [server, empty] = [new FakeSyncServer(), new FakeSyncServer()];
    server.refuseSockets(true);
    let current = server;
    let reads = true;
    const da = open(server, async (input, init) => {
      const url = String(input);
      if (!reads && url.includes("after=")) return new Response("{}", { status: 503 });
      const res = await current.fetch(input, init);
      // The compaction after the third edit is the first to meet the new log.
      if (url.endsWith("/updates") && log(server) === 3) current = empty;
      return res;
    });
    const log = (s: FakeSyncServer) => s.docLog("ws", DOC.ns, DOC.collection, DOC.id)?.seq ?? 0;
    const ya = new Y.Doc();
    const ba = await bindYDoc(da, ya, { compactEvery: 3 });
    reads = false;
    for (const c of "123") {
      ya.getText("t").insert(0, c);
      await pass(1_000); // a row for each: the third is what compacts
    }
    expect(ba.unsaved).toEqual({ count: 0, reason: "doc_log_replaced" });
    let first = "";
    ba.flush().catch((e) => {
      first = e.code;
    });
    await pass(16_000);
    expect(first).toBe("doc_log_replaced");
    let second = false;
    ba.flush().then(() => {
      second = true;
    });
    await pass(1_000);
    expect(second).toBe(false);
    reads = true;
    await pass(5_000);
    expect(second).toBe(true);
    expect(log(empty)).toBe(1);
    ba.unbind();
    da.close();
  });

  /**
   * A has saved "12345", then a server answers whose log holds only the first `kept`
   * edits and what C ("a" or "b" and so on, one row each) wrote after them.
   */
  async function replaced(kept: number, cEdits: string[], compactEvery: number) {
    const errors: unknown[] = [];
    jest.useFakeTimers();
    const [server, other] = [new FakeSyncServer(), new FakeSyncServer()];
    server.refuseSockets(true);
    other.refuseSockets(true);
    let current = server;
    const da = open(server, (input, init) => current.fetch(input, init));
    const ya = new Y.Doc();
    const ba = await bindYDoc(da, ya, {
      compactEvery,
      onError: (e) => errors.push((e as { code: string }).code),
    });
    let n = 0;
    ya.on("update", (u: Uint8Array) => {
      if (n++ < kept) other.appendDoc("ws", DOC.ns, DOC.collection, DOC.id, u);
    });
    const type = async (y: Y.Doc, text: string, ms = 100) => {
      y.getText("t").insert(y.getText("t").length, text);
      await pass(ms);
    };
    for (const c of "12345") await type(ya, c);
    const dc = open(other);
    const yc = new Y.Doc();
    const opened = bindYDoc(dc, yc, { compactEvery: 1000 });
    await pass(100);
    const bc = await opened;
    return {
      ya,
      yc,
      ba,
      bc,
      errors,
      type,
      swap: () => {
        current = other;
      },
      swapBack: () => {
        current = server;
      },
      cTypes: async () => {
        for (const c of cEdits) await type(yc, c);
      },
      /** What someone opening the document on the new server reads. */
      stored: async (from = other) => {
        const doc = open(from);
        const y = new Y.Doc();
        const b = bindYDoc(doc, y);
        await pass(100);
        (await b).unbind();
        doc.close();
        return y.getText("t").toString();
      },
      server,
      other,
      leave: () => {
        ba.unbind();
        da.close();
      },
      end: () => {
        ba.unbind();
        bc.unbind();
        da.close();
        dc.close();
      },
    };
  }

  test("an edit made while an empty server answered is stored once in its own log", async () => {
    jest.useFakeTimers();
    const [server, empty] = [new FakeSyncServer(), new FakeSyncServer()];
    server.refuseSockets(true);
    let current = server;
    const da = open(server, (input, init) => current.fetch(input, init));
    const ya = new Y.Doc();
    const ba = await bindYDoc(da, ya);
    ya.getText("t").insert(0, "one ");
    await pass(100);
    current = empty;
    await pass(3_500);
    ya.getText("t").insert(4, "two ");
    await pass(1_000);
    current = server;
    await pass(20_000);
    expect(ba.unsaved).toEqual({ count: 0, reason: null });
    expect(server.docLog("ws", DOC.ns, DOC.collection, DOC.id)?.updates).toBe(2);
    ba.unbind();
    da.close();
  });

  test("compacting a restored log keeps a peer's edits", async () => {
    const t = await replaced(3, ["x", "y"], 3);
    t.swap();
    await pass(3_500);
    await t.cTypes();
    await t.type(t.ya, "6", 1_000);
    await pass(10_000);
    const text = await t.stored();
    expect([...text].sort().join("")).toBe("123456xy");
    expect(t.ya.getText("t").toString()).toBe(text);
    expect(t.yc.getText("t").toString()).toBe(text);
    t.end();
  });

  test("a restored log already past ours is merged, not taken for a continuation", async () => {
    const t = await replaced(3, ["a", "b", "c", "d", "e", "f", "g"], 3);
    await t.cTypes();
    t.swap(); // already past A's seq at A's next read
    await pass(3_500);
    await t.type(t.ya, "6", 10_000);
    const text = await t.stored();
    expect([...text].sort().join("")).toBe("123456abcdefg");
    expect(t.ya.getText("t").toString()).toBe(text);
    expect(t.yc.getText("t").toString()).toBe(text);
    expect(t.errors).toEqual([]);
    t.end();
  });

  test("a different document under the same id is neither merged nor written", async () => {
    const t = await replaced(0, ["a", "b", "c", "d", "e", "f", "g"], 3);
    await t.cTypes();
    t.swap();
    await pass(3_500);
    await t.type(t.ya, "6", 10_000);
    await t.type(t.yc, "h", 4_000);
    expect(await t.stored()).toBe("abcdefgh");
    expect(t.yc.getText("t").toString()).toBe("abcdefgh");
    expect(t.ya.getText("t").toString()).toBe("123456");
    expect(t.ba.unsaved).toEqual({ count: 1, reason: "doc_log_replaced" });
    expect(t.errors).toEqual(["doc_log_replaced"]);
    await expect(t.ba.flush()).rejects.toMatchObject({ code: "doc_log_replaced" });

    t.swapBack(); // it was only a wrong server
    await pass(4_000);
    expect(t.ba.unsaved).toEqual({ count: 0, reason: null });
    expect(await t.stored(t.server)).toBe("123456");
    t.swap();
    t.leave();
    await pass(20_000);
    expect(await t.stored()).toBe("abcdefgh");
    t.end();
  });

  test("a different document that turns out to share edits is merged after all", async () => {
    const t = await replaced(0, ["a", "b"], 1000);
    await t.cTypes();
    t.swap();
    await pass(3_500);
    expect(t.ba.unsaved.reason).toBe("doc_log_replaced");
    // Someone with A's document, who never knew the old log, stores it here; then C goes on.
    const put = (u: Uint8Array) => t.other.appendDoc("ws", DOC.ns, DOC.collection, DOC.id, u);
    put(Y.encodeStateAsUpdate(t.ya));
    await t.type(t.yc, "c", 10_000);
    await t.type(t.ya, "6", 4_000);
    const text = await t.stored();
    expect([...text].sort().join("")).toBe("123456abc");
    expect(t.ya.getText("t").toString()).toBe(text);
    expect(t.yc.getText("t").toString()).toBe(text);
    expect(t.ba.unsaved).toEqual({ count: 0, reason: null });
    t.end();
  });

  test("a new seed of the same document counts as a different one: the text is not doubled", async () => {
    const t = await replaced(0, [], 1000);
    t.other.appendDoc("ws", DOC.ns, DOC.collection, DOC.id, updateOf("12345"));
    t.swap();
    await pass(3_500);
    await t.type(t.ya, "6", 10_000);
    expect(t.ya.getText("t").toString()).toBe("123456");
    expect(await t.stored()).toBe("12345");
    expect(t.errors).toEqual(["doc_log_replaced"]);
    t.end();
  });

  test("an empty new log gets the whole document, once, whoever is first", async () => {
    jest.useFakeTimers();
    const [server, empty] = [new FakeSyncServer(), new FakeSyncServer()];
    for (const s of [server, empty]) s.refuseSockets(true);
    let current = server;
    const docs = [0, 1].map(() => open(server, (input, init) => current.fetch(input, init)));
    const ys = [new Y.Doc(), new Y.Doc()] as const;
    const opened = Promise.all(docs.map((d, i) => bindYDoc(d, ys[i] as Y.Doc)));
    await pass(100);
    const bindings = await opened;
    ys[0].getText("t").insert(0, "saved ");
    await pass(4_000);
    current = empty;
    ys[0].getText("t").insert(6, "A");
    ys[1].getText("t").insert(6, "B");
    await pass(30_000);
    const texts = ys.map((y) => y.getText("t").toString());
    expect([...(texts[0] as string)].sort().join("")).toBe([..."saved AB"].sort().join(""));
    expect(texts[1]).toBe(texts[0] as string);
    expect(bindings.map((b) => b.unsaved)).toEqual([
      { count: 0, reason: null },
      { count: 0, reason: null },
    ]);
    const reader = open(empty);
    const y = new Y.Doc();
    const b = bindYDoc(reader, y);
    await pass(100);
    (await b).unbind();
    expect(y.getText("t").toString()).toBe(texts[0] as string);
    for (const b of bindings) b.unbind();
    for (const d of [...docs, reader]) d.close();
  });

  test("an empty new log that someone else fills first is not written", async () => {
    jest.useFakeTimers();
    const [server, empty] = [new FakeSyncServer(), new FakeSyncServer()];
    server.refuseSockets(true);
    let current = server;
    const da = open(server, async (input, init) => {
      if (current === empty && String(input).endsWith("/updates") && count() === 0)
        empty.appendDoc("ws", DOC.ns, DOC.collection, DOC.id, updateOf("theirs"));
      return current.fetch(input, init);
    });
    const count = () => empty.docLog("ws", DOC.ns, DOC.collection, DOC.id)?.seq ?? 0;
    const ya = new Y.Doc();
    const ba = await bindYDoc(da, ya);
    ya.getText("t").insert(0, "mine");
    await pass(100);
    current = empty;
    await pass(20_000);
    expect(count()).toBe(1);
    expect(ya.getText("t").toString()).toBe("mine");
    expect(ba.unsaved).toEqual({ count: 1, reason: "doc_log_replaced" });
    ba.unbind();
    da.close();
  });

  test("a paste is not built on what another server answered in between", async () => {
    jest.useFakeTimers();
    const [server, other] = [new FakeSyncServer(), new FakeSyncServer()];
    server.refuseSockets(true);
    other.appendDoc("ws", DOC.ns, DOC.collection, DOC.id, updateOf("someone else's"));
    let wrong = 0;
    let pasted = false;
    const da = open(
      server,
      noRoom((input, init) => {
        // One read, the one the paste is built on, reaches the other server: also at seq 1.
        const at = pasted && String(input).endsWith("after=0") && wrong++ === 0 ? other : server;
        return at.fetch(input, init);
      }),
    );
    const ya = new Y.Doc();
    const ba = await bindYDoc(da, ya);
    ya.getText("t").insert(0, "before ");
    await pass(100);
    pasted = true;
    ya.getText("t").insert(7, BIG);
    await pass(20_000);
    expect(wrong).toBeGreaterThan(0);
    expect(ba.unsaved).toEqual({ count: 0, reason: null });
    const reader = open(server);
    const y = new Y.Doc();
    const opened = bindYDoc(reader, y);
    await pass(100);
    (await opened).unbind();
    expect(short(y.getText("t").toString())).toBe("before [BIG]");
    ba.unbind();
    for (const d of [da, reader]) d.close();
  });

  test("an edit left behind by unbind() and close() is merged into the restored log", async () => {
    const t = await replaced(3, ["x"], 1000);
    await t.cTypes();
    t.server.setOffline(true);
    await t.type(t.ya, "6", 1_000);
    t.leave();
    t.swap();
    await pass(30_000);
    expect([...(await t.stored())].sort().join("")).toBe("123456x");
    t.end();
  });

  test("an edit left behind is not written into a different document", async () => {
    const t = await replaced(0, ["x"], 1000);
    await t.cTypes();
    t.server.setOffline(true);
    await t.type(t.ya, "6", 1_000);
    t.leave();
    t.swap();
    await pass(30_000);
    expect(await t.stored()).toBe("x");
    expect(t.ba.unsaved).toEqual({ count: 1, reason: "doc_log_replaced" });
    expect(t.errors).toEqual(["doc_log_replaced"]);
    t.end();
  });

  test("saved edits a restored server lost are stored again", async () => {
    const t = await replaced(3, ["x", "y", "z"], 1000);
    t.swap();
    await pass(3_500);
    await t.cTypes();
    await t.type(t.ya, "6", 10_000);
    expect(t.ba.unsaved).toEqual({ count: 0, reason: null });
    const text = await t.stored();
    expect([...text].sort().join("")).toBe("123456xyz");
    expect(t.yc.getText("t").toString()).toBe(text);
    t.end();
  });

  for (const seed of [1, 2, 3])
    test(`two editors, 500 edits, pastes and a bad connection: nothing is missing (seed ${seed})`, async () => {
      jest.useFakeTimers();
      const roll = dice(seed);
      const server = new FakeSyncServer();
      let healthy = false;
      let failedStates = 0;
      const fetchImpl: Fetch = async (input, init) => {
        if (!healthy && storesState(input, init) && roll(2)) {
          failedStates++;
          return new Response("{}", { status: 503 });
        }
        return server.fetch(input, init);
      };
      const docs = [open(server, fetchImpl), open(server, fetchImpl)];
      const ys = [new Y.Doc(), new Y.Doc()];
      const bindings = await Promise.all(
        docs.map((d, i) => bindYDoc(d, ys[i] as Y.Doc, { compactEvery: 10 })),
      );
      let pastes = 0;
      for (let i = 0; i < 500; i++) {
        const who = roll(2);
        const text = (ys[who] as Y.Doc).getText("t");
        // One character per edit: nothing can split it, and each is used once.
        text.insert(roll(text.length + 1), String.fromCharCode(0x4e00 + i));
        if (i % 125 === 60) {
          text.insert(roll(text.length + 1), BIG);
          pastes++;
        }
        if (roll(10) === 0) server.loseNextAnswer();
        if (roll(10) === 0) server.loseNextBroadcast();
        if (roll(60) === 0) server.dropSockets();
        if (roll(20) === 0) bindings[who]?.pause();
        if (roll(10) === 0) for (const b of bindings) b.resume();
        if (roll(3) === 0) await pass(50 * (1 + roll(20)));
      }
      healthy = true;
      for (const b of bindings) b.resume();
      const flushed = Promise.all(bindings.map((b) => b.flush(120_000)));
      await pass(120_000);
      await flushed;
      await pass(25_000); // a renewal finds lost broadcasts
      expect(bindings.map((b) => b.unsaved.count)).toEqual([0, 0]);

      const reader = open(server);
      const y = new Y.Doc();
      const opened = bindYDoc(reader, y);
      await pass(100);
      (await opened).unbind();
      for (const d of [...docs, reader]) d.close();
      const text = y.getText("t").toString();
      expect(ys.map((d) => d.getText("t").toString() === text)).toEqual([true, true]);
      const letters = text.replaceAll("x", "");
      expect(letters.length).toBe(500);
      expect(new Set(letters).size).toBe(500);
      expect(text.length - letters.length).toBe(pastes * BIG.length);
      expect(failedStates).toBeGreaterThan(0);
    }, 60_000);

  test("of many editors only one stores each snapshot", async () => {
    const server = new FakeSyncServer();
    let snapshots = 0;
    const editors = await Promise.all(
      Array.from({ length: 6 }, async () => {
        const doc = open(server, (input, init) => {
          if (storesState(input, init)) snapshots++;
          return server.fetch(input, init);
        });
        const y = new Y.Doc();
        return { doc, y, b: await bindYDoc(doc, y, { compactEvery: 10 }) };
      }),
    );
    await until(() => editors.every((e) => e.doc.live));
    for (let i = 0; i < 20; i++) {
      for (const { y } of editors) y.getText("t").insert(0, "x");
      await Promise.all(editors.map((e) => e.b.flush()));
      await new Promise((r) => setTimeout(r, 5));
    }
    await new Promise((r) => setTimeout(r, 50));
    const { seq, snapshotSeq } = server.docLog("ws", DOC.ns, DOC.collection, DOC.id) ?? {
      seq: 0,
      snapshotSeq: 0,
    };
    expect(seq).toBe(120);
    expect(snapshotSeq).toBeGreaterThan(80);
    expect(snapshots).toBeLessThanOrEqual(12);
    expect(await reopen(server)).toBe("x".repeat(120));
    for (const { doc, b } of editors) {
      b.unbind();
      doc.close();
    }
  });

  test("a snapshot that nobody made is made by who finds it overdue", async () => {
    const server = new FakeSyncServer();
    // 12 edits by someone who left: the next number that 5 divides is not in sight.
    for (let i = 0; i < 12; i++)
      server.appendDoc("ws", DOC.ns, DOC.collection, DOC.id, updateOf(`${i} `));
    let snapshots = 0;
    const counted: Fetch = async (input, init) => {
      if (storesState(input, init)) snapshots++;
      await new Promise((r) => setTimeout(r, 20)); // so that all would do it at once
      return server.fetch(input, init);
    };
    const docs = [open(server, counted), open(server, counted), open(server, counted)];
    const bound = await Promise.all(docs.map((d) => bindYDoc(d, new Y.Doc(), { compactEvery: 5 })));
    await new Promise((r) => setTimeout(r, 2200));
    expect(server.docLog("ws", DOC.ns, DOC.collection, DOC.id)).toEqual({
      seq: 12,
      snapshotSeq: 12,
      updates: 0,
    });
    expect(snapshots).toBeLessThan(3);
    for (const b of bound) b.unbind();
    for (const d of docs) d.close();
  });

  test("an app that waits for each save still gets its snapshots", async () => {
    const server = new FakeSyncServer();
    const da = open(server);
    const ya = new Y.Doc();
    const ba = await bindYDoc(da, ya, { compactEvery: 5 });
    for (let i = 0; i < 12; i++) {
      ya.getText("t").insert(0, "x");
      await Promise.resolve();
      await Promise.resolve(); // the edit is on its way when flush() is called
      await ba.flush();
    }
    await until(
      () => (server.docLog("ws", DOC.ns, DOC.collection, DOC.id)?.snapshotSeq ?? 0) >= 10,
    );
    ba.unbind();
    da.close();
  });

  test("a paste over 256 KiB on a slow line is saved while someone else types without a pause", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    const da = open(server, async (input, init) => {
      await new Promise((r) => setTimeout(r, 300)); // up
      return server.fetch(input, init);
    });
    const db = open(server);
    const [ya, yb] = [new Y.Doc(), new Y.Doc()];
    const [opening, bb] = [bindYDoc(da, ya), await bindYDoc(db, yb)];
    await pass(1_000);
    const ba = await opening;
    let typed = 0;
    const typist = setInterval(() => {
      typed++;
      yb.getText("t").insert(0, "b");
    }, 100);
    await pass(1_000);
    ya.getText("t").insert(ya.getText("t").length, BIG);
    await pass(3_000);
    expect(ba.unsaved).toEqual({ count: 0, reason: null });
    clearInterval(typist);
    await pass(500);
    const text = yb.getText("t").toString();
    expect(text).toHaveLength(BIG.length + typed);
    expect(ya.getText("t").toString()).toBe(text);
    // A reader that knows nothing of parts takes them for empty updates.
    const raw = open(server);
    const loading = raw.load();
    await pass(100);
    const plain = new Y.Doc();
    for (const u of (await loading).updates) Y.applyUpdate(plain, u);
    expect(plain.getText("t").toString()).toBe("b".repeat(typed));
    ba.unbind();
    bb.unbind();
    for (const d of [da, db, raw]) d.close();
  });

  test("a snapshot stored between the parts of a paste does not lose it", async () => {
    const server = new FakeSyncServer();
    let sent = 0;
    const at = `${server.baseUrl}/api/v1/sync/ws/docs/${DOC.ns}/${DOC.collection}/${DOC.id}`;
    const da = open(server, async (input, init) => {
      const res = await server.fetch(input, init);
      if (isUpdate(input, init) && ++sent === 1) {
        // By someone who had only the first part, and did not look.
        const { logId, seq } = (await res.clone().json()) as { logId: string; seq: number };
        const data = btoa(String.fromCharCode(...updateOf("peer")));
        const body = JSON.stringify({ data, seq, logId });
        expect((await server.fetch(`${at}/snapshot`, { method: "POST", body })).status).toBe(200);
      }
      return res;
    });
    const ya = new Y.Doc();
    const ba = await bindYDoc(da, ya);
    ya.getText("t").insert(0, BIG);
    await ba.flush();
    const text = short(await reopen(server));
    expect(text).toContain("[BIG]");
    expect(text).toContain("peer");
    ba.unbind();
    da.close();
  });

  test("the parts of someone who left do not keep the log from being compacted, nor lose a paste", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    let sent = 0;
    let gone = false;
    const da = open(server, async (input, init) => {
      if (gone || (isUpdate(input, init) && sent++ === 1)) {
        gone = true;
        throw new TypeError("offline");
      }
      return server.fetch(input, init);
    });
    const db = open(server);
    const [ya, yb] = [new Y.Doc(), new Y.Doc()];
    const ba = await bindYDoc(da, ya);
    const bb = await bindYDoc(db, yb, { compactEvery: 2 });
    await pass(500);
    ya.getText("t").insert(0, BIG);
    await pass(500);
    const log = () => server.docLog("ws", DOC.ns, DOC.collection, DOC.id);
    expect([gone, log()?.seq]).toEqual([true, 1]);
    const type = async () => {
      yb.getText("t").insert(0, "b");
      await pass(3_000);
    };
    for (let i = 0; i < 6; i++) await type();
    expect(log()?.snapshotSeq).toBe(0); // its rest may still come
    await pass(60_000);
    for (let i = 0; i < 6; i++) await type();
    expect(log()?.snapshotSeq).toBeGreaterThan(7);
    // They were not gone for good. The first part is no longer in the log.
    gone = false;
    await pass(60_000);
    expect(ba.unsaved).toEqual({ count: 0, reason: null });
    const text = short(yb.getText("t").toString());
    expect(text.replaceAll("b", "")).toBe("[BIG]");
    expect(short(ya.getText("t").toString())).toBe(text);
    ba.unbind();
    bb.unbind();
    da.close();
    db.close();
  });

  test("a document deleted and made again gets the text without anyone typing", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    const record = { ns: DOC.ns, collection: DOC.collection, id: DOC.id };
    server.applyOps("ws", [{ ...record, patch: { title: "x" } }]);
    const da = open(server);
    const ya = new Y.Doc();
    const errors: unknown[] = [];
    const ba = await bindYDoc(da, ya, {
      onError: (e) => errors.push((e as { code: string }).code),
    });
    ya.getText("t").insert(0, "one ");
    await pass(500);
    server.applyOps("ws", [{ ...record, delete: true }]);
    ya.getText("t").insert(0, "two ");
    await pass(30_000);
    expect(ba.unsaved).toEqual({ count: 1, reason: "doc_deleted" });
    server.applyOps("ws", [{ ...record, patch: { title: "y" } }]);
    await pass(60_000);
    expect(ba.unsaved).toEqual({ count: 0, reason: null });
    const text = reopen(server);
    await pass(100);
    expect(await text).toBe("two one ");
    expect(errors).toEqual(["doc_deleted"]); // said once
    ba.unbind();
    da.close();
  });
});

describe("updates in parts, and snapshots", () => {
  const log = (server: FakeSyncServer) =>
    server.docLog("ws", DOC.ns, DOC.collection, DOC.id) ?? { seq: 0, snapshotSeq: 0, updates: 0 };
  const put = (server: FakeSyncServer, row: Uint8Array) =>
    server.appendDoc("ws", DOC.ns, DOC.collection, DOC.id, row);
  let ids = 0;
  /** `update` in `count` parts, as PROTOCOL.md has them. */
  function partsOf(update: Uint8Array, count: number): Uint8Array[] {
    const id = [9, 9, 9, 9, 9, 9, 9, ++ids];
    const size = Math.ceil(update.length / count);
    return Array.from({ length: count }, (_, i) =>
      Uint8Array.from([0, 0, ...id, i, count, ...update.slice(i * size, (i + 1) * size)]),
    );
  }
  const MARKER = new Uint8Array([0, 0]);
  const dataOf = (init?: RequestInit) => (JSON.parse(String(init?.body)) as { data: string }).data;
  /** Bound under fake timers. */
  async function bound(
    doc: ReturnType<typeof open>,
    opts: Parameters<typeof bindYDoc>[2] = {},
    y = new Y.Doc(),
  ) {
    const opening = bindYDoc(doc, y, opts);
    await pass(500);
    const b = await opening;
    const text = () => short(y.getText("t").toString());
    const type = (s: string) => y.getText("t").insert(0, s);
    const end = () => {
      b.unbind();
      doc.close();
    };
    return { doc, y, b, text, type, end };
  }
  const reopened = async (server: FakeSyncServer) => {
    const r = await bound(open(server));
    r.end();
    return r.text();
  };

  test("a paste that overtakes the marker which clears away what someone left is kept", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    const [left] = partsOf(updateOf("gone"), 2) as [Uint8Array];
    const c = await bound(open(server));
    let cleared = false;
    const b = await bound(
      open(server, async (input, init) => {
        if (cleared || !isUpdate(input, init) || dataOf(init) !== btoa("\0\0"))
          return server.fetch(input, init);
        cleared = true;
        // B hears of the marker by the answer alone, and before that all of C's paste.
        server.loseNextBroadcast();
        const res = await server.fetch(input, init);
        c.type(BIG);
        await new Promise((r) => setTimeout(r, 200));
        return res;
      }),
      { compactEvery: 2 },
    );
    put(server, left);
    await pass(61_000);
    for (let i = 0; i < 8; i++) {
      b.type("b");
      await pass(3_000);
    }
    expect(cleared).toBe(true);
    expect(log(server).snapshotSeq).toBeGreaterThan(5);
    expect(c.b.unsaved).toEqual({ count: 0, reason: null });
    expect(b.text().replaceAll("b", "")).toBe("[BIG]");
    expect(await reopened(server)).toBe(b.text());
    b.end();
    c.end();
  });

  test("a paste is sent once, however many snapshots others store meanwhile", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    let sent = 0;
    let slow = 0;
    const a = await bound(
      open(server, async (input, init) => {
        if (isUpdate(input, init) && String(init?.body).length > 10_000) sent++;
        if (slow) await new Promise((r) => setTimeout(r, slow));
        const res = await server.fetch(input, init);
        if (slow) await new Promise((r) => setTimeout(r, slow));
        return res;
      }),
    );
    const others = [
      await bound(open(server), { compactEvery: 5 }),
      await bound(open(server), { compactEvery: 5 }),
    ];
    slow = 600;
    const typing = setInterval(() => {
      for (const o of others) o.type("b");
    }, 100);
    await pass(1_000);
    a.type(BIG);
    await pass(500);
    const { snapshotSeq } = log(server);
    await pass(10_000);
    clearInterval(typing);
    await pass(3_000);
    expect(log(server).snapshotSeq).toBeGreaterThan(snapshotSeq + 50);
    expect([sent, a.b.unsaved]).toEqual([2, { count: 0, reason: null }]);
    expect((await reopened(server)).replaceAll("b", "")).toBe("[BIG]");
    for (const e of [a, ...others]) e.end();
  });

  test("parts that someone left hold up neither typing nor snapshots", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    const refused: number[] = [];
    const slowState: Fetch = async (input, init) => {
      if (storesState(input, init)) await new Promise((r) => setTimeout(r, 3_000));
      const res = await server.fetch(input, init);
      if (!res.ok) refused.push(res.status);
      return res;
    };
    const opts = { compactEvery: 5 };
    const [b, c] = [await bound(open(server, slowState), opts), await bound(open(server), opts)];
    await pass(100);
    for (let i = 0; i < 7; i++) {
      b.type("b");
      await pass(300);
    }
    put(server, partsOf(updateOf("gone"), 2)[0] as Uint8Array);
    let unsaved = 0;
    const typing = setInterval(() => {
      unsaved = Math.max(unsaved, b.b.unsaved.count);
      b.type("b");
      c.type("c");
    }, 500);
    await pass(30_000);
    expect(log(server).snapshotSeq).toBe(7); // up to them: the rest may still come
    await pass(60_000);
    clearInterval(typing);
    expect(log(server).snapshotSeq).toBeGreaterThan(200);
    expect([refused, unsaved]).toEqual([[], 0]);
    b.end();
    c.end();
  });

  test("a slow paste is not taken for one that was left", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    const b = await bound(open(server), { compactEvery: 2 });
    put(server, partsOf(updateOf("gone"), 2)[0] as Uint8Array); // nor cleared away with one
    for (const part of partsOf(updateOf("[paste]"), 3)) {
      put(server, part);
      for (let i = 0; i < 8; i++) {
        b.type("b");
        await pass(5_000);
      }
    }
    expect(b.text().replaceAll("b", "")).toBe("[paste]");
    b.end();
  });

  test("the last part of an update is not joined to one from before a marker, one's own included", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    let full = false;
    const b = await bound(
      open(server, async (input, init) =>
        full && isUpdate(input, init) && !storesState(input, init)
          ? Response.json({ code: "doc_log_full" }, { status: 413 })
          : server.fetch(input, init),
      ),
    );
    const c = await bound(open(server));
    const opened = [b, c];
    for (const marker of ["b's state", "plain"]) {
      const [first, last] = partsOf(updateOf("[lost]"), 2) as [Uint8Array, Uint8Array];
      put(server, first);
      await pass(100);
      full = marker !== "plain";
      if (full) b.type("b");
      else put(server, MARKER);
      await pass(1_000);
      full = false;
      put(server, last);
      await pass(1_000);
      expect([await reopened(server), ...opened.map((e) => e.text())]).toEqual(["b", "b", "b"]);
    }
    for (const e of opened) e.end();
  });

  test("a paste with a marker between its parts is sent again", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    let sent = 0;
    const a = await bound(
      open(server, async (input, init) => {
        const res = await server.fetch(input, init);
        if (isUpdate(input, init) && ++sent === 1) put(server, MARKER);
        return res;
      }),
    );
    const b = await bound(open(server));
    b.type("x"); // without which the paste can't be placed
    await pass(500);
    a.type(BIG);
    await pass(2_000);
    expect([sent, a.b.unsaved]).toEqual([4, { count: 0, reason: null }]);
    expect([await reopened(server), b.text()]).toEqual(["[BIG]x", "[BIG]x"]);
    a.end();
    b.end();
  });

  test("whoever opens the document between two parts gets the update with the last", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    const [first, last] = partsOf(updateOf("[paste]"), 2) as [Uint8Array, Uint8Array];
    put(server, first);
    const b = await bound(open(server), { compactEvery: 1 });
    b.type("b");
    await pass(1_000);
    expect([b.text(), log(server).snapshotSeq]).toEqual(["b", 0]);
    put(server, last);
    await pass(1_000);
    expect(b.text().replace("b", "")).toBe("[paste]");
    expect(await reopened(server)).toBe(b.text());
    b.end();
  });

  test("whoever opens it there knows how far a snapshot may go", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    const put3 = () => {
      for (let i = 0; i < 3; i++) put(server, updateOf("x"));
    };
    put3();
    const opts = { compactEvery: 1 };
    const b = await bound(open(server), opts);
    await pass(2_000);
    b.end();
    expect(log(server).snapshotSeq).toBe(3);
    put3();
    put(server, partsOf(updateOf("[paste]"), 2)[0] as Uint8Array);
    const c = await bound(open(server), opts);
    await pass(2_000);
    expect(log(server).snapshotSeq).toBe(6);
    c.end();
  });

  test("parts of a log that was replaced count for nothing in the next, those in it do", async () => {
    jest.useFakeTimers();
    const servers = [new FakeSyncServer(), new FakeSyncServer()] as const;
    let current: FakeSyncServer = servers[0];
    for (const s of servers) {
      s.refuseSockets(true);
      put(s, updateOf("")); // of no matter
    }
    const b = await bound(open(servers[0], (input, init) => current.fetch(input, init)));
    const shared = updateOf("shared ");
    const [old, next] = [partsOf(updateOf("[old]"), 2), partsOf(updateOf("[new]"), 2)];
    for (const s of servers) put(s, shared);
    put(servers[0], old[0] as Uint8Array);
    put(servers[1], next[0] as Uint8Array);
    await pass(4_000);
    current = servers[1];
    await pass(4_000);
    put(servers[1], old[1] as Uint8Array);
    put(servers[1], next[1] as Uint8Array);
    await pass(4_000);
    expect(b.text().replace("shared ", "")).toBe("[new]");
    expect(await reopened(servers[1])).toBe(b.text());
    b.end();
  });

  test("parts from before a snapshot that we fell behind count for nothing", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    server.refuseSockets(true);
    const b = await bound(open(server));
    const [first, last] = partsOf(updateOf("[lost]"), 2) as [Uint8Array, Uint8Array];
    put(server, first);
    await pass(4_000);
    const at = `${server.baseUrl}/api/v1/sync/ws/docs/${DOC.ns}/${DOC.collection}/${DOC.id}`;
    const { logId } = (await (await server.fetch(`${at}?after=1`)).json()) as { logId: string };
    const data = btoa(String.fromCharCode(...updateOf("state")));
    const body = {
      op: crypto.randomUUID(),
      data: btoa("\0\0"),
      snapshot: data,
      expectSeq: 1,
      logId,
    };
    await server.fetch(`${at}/updates`, { method: "POST", body: JSON.stringify(body) });
    put(server, last);
    await pass(4_000);
    expect([b.text(), await reopened(server)]).toEqual(["state", "state"]);
    b.end();
  });

  test("a snapshot that waits for the rest of a paste is made when that comes", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    const [first, last] = partsOf(updateOf("[paste]"), 2) as [Uint8Array, Uint8Array];
    const b = await bound(open(server), { compactEvery: 3 });
    put(server, first);
    for (const _ of "12") {
      b.type("b");
      await pass(1_000);
    }
    expect(log(server)).toMatchObject({ seq: 3, snapshotSeq: 0 });
    put(server, last);
    await pass(200);
    expect(log(server)).toMatchObject({ seq: 4, snapshotSeq: 4 });
    b.end();
  });

  test("rows that Yjs can't read, or that are no parts, don't keep anyone from opening it", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    put(server, updateOf("text"));
    const id = [1, 2, 3, 4, 5, 6, 7, 8];
    for (const row of [
      [7, 255, 255, 255],
      [0, 0, 1],
      [0, 0, ...id, 9, 2, 255, 255, 255],
      [0, 0, ...id, 0, 0, 255, 255, 255],
      [0, 0, ...id, 0, 1, 255, 255, 255],
    ])
      put(server, new Uint8Array(row));
    const b = await bound(open(server));
    expect(b.text()).toBe("text");
    b.type("more ");
    await pass(500);
    expect(await reopened(server)).toBe("more text");
    b.end();
  });

  test("of an update only the part that comes next counts", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    const [p0, p1, p2] = partsOf(updateOf("[paste]"), 3) as [Uint8Array, Uint8Array, Uint8Array];
    for (const part of [p0, p2, p1, p2]) put(server, part);
    expect(await reopened(server)).toBe("[paste]");
  });

  test("a snapshot is left to whose turn it is until twice as many updates are there", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    for (let i = 0; i < 9; i++) put(server, updateOf("x"));
    const b = await bound(open(server), { compactEvery: 5 });
    await pass(3_000);
    expect(log(server).snapshotSeq).toBe(0);
    b.type("b"); // the 10th
    await pass(3_000);
    expect(log(server).snapshotSeq).toBe(10);
    b.end();
  });

  test("a snapshot does not go ahead of an edit that is still on its way", async () => {
    jest.useFakeTimers();
    const random = spyOn(Math, "random").mockReturnValue(0.92);
    const server = new FakeSyncServer();
    for (let i = 0; i < 12; i++) put(server, updateOf("x"));
    let states = 0;
    const b = await bound(
      open(server, async (input, init) => {
        if (storesState(input, init)) states++;
        else if (isUpdate(input, init)) await new Promise((r) => setTimeout(r, 4_000));
        return server.fetch(input, init);
      }),
      { compactEvery: 5 },
    );
    b.type("b");
    await pass(3_000);
    expect(states).toBe(0);
    await pass(5_000);
    expect(states).toBe(1);
    random.mockRestore();
    b.end();
  });

  test("no snapshot is stored if the editor pauses while it waits its turn", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    for (let i = 0; i < 12; i++) put(server, updateOf("x"));
    const doc = open(server);
    const opening = bindYDoc(doc, new Y.Doc(), { compactEvery: 5 });
    await pass(0);
    const b = await opening;
    b.pause();
    put(server, updateOf("held"));
    await pass(3_000);
    expect(log(server).snapshotSeq).toBe(0);
    expect(await reopened(server)).toContain("held");
    b.unbind();
    doc.close();
  });

  test("typing while a snapshot is overdue or on its way causes no other, nor more reads", async () => {
    jest.useFakeTimers();
    const random = spyOn(Math, "random").mockReturnValue(0.92); // its turn comes between two letters
    const server = new FakeSyncServer();
    for (let i = 0; i < 12; i++) put(server, updateOf("x"));
    let [reads, states] = [0, 0];
    const b = await bound(
      open(server, async (input, init) => {
        if (init?.method !== "POST") reads++;
        if (!storesState(input, init)) return server.fetch(input, init);
        states++;
        await new Promise((r) => setTimeout(r, 5_000));
        return server.fetch(input, init);
      }),
      { compactEvery: 5 },
    );
    const other = open(server);
    await Promise.all([other.load(), pass(0)]);
    reads = 0;
    for (let i = 0; i < 15; i++) {
      b.type("b");
      await pass(300);
    }
    expect([reads, states]).toEqual([1, 1]);
    other.close();
    random.mockRestore();
    b.end();
  });

  test("a snapshot that fails is not tried again with every save", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    let failed = 0;
    const b = await bound(
      open(server, async (input, init) => {
        if (!storesState(input, init)) return server.fetch(input, init);
        failed++;
        return new Response("{}", { status: 503 });
      }),
      { compactEvery: 10 },
    );
    for (let i = 0; i < 40; i++) {
      b.type("b");
      await pass(1_000);
    }
    expect([failed, b.b.unsaved]).toEqual([4, { count: 0, reason: null }]);
    b.end();
  });

  test("a document over 8 MiB: nothing is uploaded in vain, and undoing the paste saves it", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    let large = 0;
    let reads = 0;
    const errors: unknown[] = [];
    const a = await bound(
      open(server, (input, init) => {
        if (String(init?.body).length > 1000) large++;
        if (init?.method !== "POST") reads++;
        return server.fetch(input, init);
      }),
      { compactEvery: 5, onError: (e) => errors.push((e as { code: string }).code) },
    );
    const undo = new Y.UndoManager(a.y.getText("t"), { captureTimeout: 0 });
    a.type("a");
    await pass(500);
    reads = 0;
    a.type("x".repeat(9 * 1024 * 1024));
    await pass(500);
    for (let i = 0; i < 10; i++) {
      a.type("b");
      await pass(100);
    }
    // Not merged with each letter: that takes long.
    expect(a.b.unsaved).toEqual({ count: 11, reason: "doc_snapshot_too_large" });
    await pass(20_000);
    expect([large, reads, log(server).seq, errors]).toEqual([0, 0, 1, ["doc_snapshot_too_large"]]);
    for (let i = 0; i < 11; i++) undo.undo();
    await pass(20_000);
    expect(a.b.unsaved).toEqual({ count: 0, reason: null });
    // The undo history still holds the paste. The snapshots leave it out.
    for (let i = 0; i < 6; i++) {
      a.type("c");
      await pass(500);
    }
    expect(large).toBe(0);
    expect(log(server).snapshotSeq).toBeGreaterThan(2);
    expect(await reopened(server)).toBe("cccccca");
    a.end();
  }, 30_000);

  test("a document that grew over 8 MiB is still saved; no snapshot of it is uploaded", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    for (let i = 0; i < 33; i++) put(server, updateOf("x".repeat(255 * 1024)));
    let large = 0;
    let full = false;
    const a = await bound(
      open(server, async (input, init) => {
        if (String(init?.body).length > 1000) large++;
        return full && isUpdate(input, init)
          ? Response.json({ code: "doc_log_full" }, { status: 413 })
          : server.fetch(input, init);
      }),
      { compactEvery: 5 },
    );
    for (let i = 0; i < 12; i++) {
      a.type("b");
      await pass(1_000);
    }
    expect([large, a.b.unsaved, log(server).seq]).toEqual([0, { count: 0, reason: null }, 45]);
    full = true;
    a.type("b");
    await pass(1_000);
    expect([large, a.b.unsaved.reason]).toEqual([0, "doc_snapshot_too_large"]);
    full = false;
    await pass(20_000);
    expect(a.b.unsaved).toEqual({ count: 0, reason: null });
    a.type(BIG);
    await pass(1_000);
    expect([large, a.b.unsaved.reason]).toEqual([0, "doc_snapshot_too_large"]);
    a.end();
  }, 30_000);

  test("a huge edit that leaves a small document goes in as its state", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    let large = 0;
    const a = await bound(
      open(server, (input, init) => {
        if (String(init?.body).length > 10_000) large++;
        return server.fetch(input, init);
      }),
    );
    server.setOffline(true);
    a.type("a");
    for (let i = 0; i < 2; i++) {
      a.type("x".repeat(5 * 1024 * 1024));
      a.y.getText("t").delete(0, 5 * 1024 * 1024);
    }
    await pass(500);
    server.setOffline(false);
    await pass(5_000);
    expect([large, a.b.unsaved]).toEqual([0, { count: 0, reason: null }]);
    expect(await reopened(server)).toBe("a");
    a.end();
  }, 30_000);

  test("a large document goes into an emptied log in one step, not in parts", async () => {
    jest.useFakeTimers();
    const [server, empty] = [new FakeSyncServer(), new FakeSyncServer()];
    server.refuseSockets(true);
    let current = server;
    const a = await bound(open(server, (input, init) => current.fetch(input, init)));
    a.type(BIG);
    await pass(1_000);
    current = empty;
    await pass(10_000);
    // Someone who came between two parts would find a log to fill with something else.
    expect(log(empty)).toEqual({ seq: 1, snapshotSeq: 1, updates: 0 });
    a.end();
  });

  test("a deleted document is tried now and then, not with each letter, and not after leaving", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    const record = { ns: DOC.ns, collection: DOC.collection, id: DOC.id };
    server.applyOps("ws", [{ ...record, patch: { title: "x" } }]);
    const tries = [0, 0, 0];
    let slow = 0;
    const editors = [];
    for (const i of [0, 1, 2]) {
      const e = await bound(
        open(server, async (input, init) => {
          if (slow) await new Promise((r) => setTimeout(r, slow));
          return server.fetch(input, init);
        }),
      );
      const { append } = e.doc;
      e.doc.append = ((...args: Parameters<typeof append>) => {
        tries[i] = (tries[i] ?? 0) + 1;
        return append.apply(e.doc, args);
      }) as typeof append;
      editors.push(e);
    }
    const [a, b, c] = editors as [(typeof editors)[0], (typeof editors)[0], (typeof editors)[0]];
    a.type("a");
    await pass(500);
    server.applyOps("ws", [{ ...record, delete: true }]);
    for (const e of editors) e.type("x");
    await pass(3_000); // the log is gone too, which is found first
    b.b.unbind();
    c.doc.close();
    await pass(1_000);
    for (let i = 0; i < 3; i++) await a.b.flush().catch(() => {}); // starts no tries of its own
    tries.fill(0);
    for (let i = 0; i < 60; i++) {
      a.type("b");
      await pass(1_000);
    }
    expect(tries).toEqual([3, 0, 1]); // C had one waiting
    server.applyOps("ws", [{ ...record, patch: { title: "y" } }]);
    slow = 200;
    const saved = a.b.flush(); // now, without waiting for the next try
    await pass(100);
    a.type("c");
    await pass(2_000);
    await saved;
    expect(a.b.unsaved).toEqual({ count: 0, reason: null });
    a.type("d"); // the next letter goes at once again
    await pass(500);
    expect(await reopened(server)).toBe(a.text());
    for (const e of editors) e.end();
  });
});

describe("the pace of saves", () => {
  const log = (server: FakeSyncServer) =>
    server.docLog("ws", DOC.ns, DOC.collection, DOC.id)?.seq ?? 0;
  const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const show = (state: "visible" | "hidden") => {
    page.visibilityState = state;
    page.dispatchEvent(new Event("visibilitychange"));
  };
  beforeEach(() => {
    jest.useFakeTimers();
    page.visibilityState = "visible";
    (globalThis as { document?: unknown }).document = page;
  });
  afterEach(() => {
    // biome-ignore lint/performance/noDelete: `typeof document` must be "undefined" again
    delete (globalThis as { document?: unknown }).document;
  });

  /** What runs before any timer: all that a page still does when it goes. */
  const tick = async () => {
    for (let i = 0; i < 50; i++) await Promise.resolve();
  };
  /**
   * Someone with the document open, in `tab`. `there` ms pass before a request is at the server,
   * `back` ms after.
   */
  async function editor(
    server: FakeSyncServer,
    { there = 20, back = 20, opts = {}, id = DOC.id, tab = { gone: false, outliving: 0 } } = {},
  ) {
    const e = { requests: [] as string[], tab };
    const fetch: Fetch = async (input, init) => {
      if (tab.gone) return new Promise(() => {});
      if (isUpdate(input, init)) e.requests.push(String(init?.body));
      // As browsers do it.
      const size = init?.keepalive ? String(init.body).length : 0;
      if (size && tab.outliving + size > 65_536) throw new TypeError("Failed to fetch");
      tab.outliving += size;
      await new Promise((r) => setTimeout(r, there));
      if (tab.gone && !init?.keepalive) return new Promise(() => {});
      const res = await server.fetch(input, init);
      await new Promise((r) => setTimeout(r, back));
      tab.outliving -= size;
      return res;
    };
    const doc = open(server, fetch, id);
    const y = new Y.Doc();
    const opening = bindYDoc(doc, y, opts);
    await pass(1_000);
    const b = await opening;
    const text = y.getText("t");
    const type = (s: string) => text.insert(text.length, s);
    const end = () => {
      b.unbind();
      doc.close();
    };
    return Object.assign(e, { doc, y, b, type, end, text: () => text.toString() });
  }
  const reopened = async (server: FakeSyncServer, id = DOC.id) => {
    const r = await editor(server, { id });
    r.end();
    return r.text();
  };

  test("30 s of typing: a save every 250 ms", async () => {
    const server = new FakeSyncServer();
    const a = await editor(server);
    const b = await editor(server);
    let typed = "";
    for (let i = 0; i < 200; i++) {
      const c = String.fromCharCode(97 + (i % 26));
      typed += c;
      a.type(c);
      await pass(150);
    }
    expect(a.requests.length).toBeGreaterThanOrEqual(90);
    expect(a.requests.length).toBeLessThanOrEqual(121);
    await pass(300);
    expect([a.b.unsaved, b.text()]).toEqual([{ count: 0, reason: null }, typed]);
    expect(await reopened(server)).toBe(typed);
    a.end();
    b.end();
  });

  test("the first letter after a pause goes at once; flush() and unbind() don't wait either", async () => {
    const server = new FakeSyncServer();
    const a = await editor(server);
    for (const round of [1, 2]) {
      a.type("1");
      await pass(100);
      expect(log(server)).toBe(3 * round - 2);
      a.type("2");
      await pass(100);
      expect([log(server), a.b.unsaved]).toEqual([3 * round - 2, { count: 1, reason: null }]);
      const saved = a.b.flush();
      await pass(150);
      await saved;
      expect(log(server)).toBe(3 * round - 1);
      a.type("3");
      await pass(50); // "2" would have been due by now, "3" is not
      expect(log(server)).toBe(3 * round - 1);
      if (round === 1) await pass(2_000);
    }
    a.end();
    await pass(200);
    expect([log(server), await reopened(server)]).toEqual([6, "123123"]);
  });

  test("whatever the moment at which the page is closed, all that was typed is stored", async () => {
    for (let seed = 1; seed <= 150; seed++) {
      const r = dice(seed);
      const server = new FakeSyncServer();
      let onScreen = ""; // as an editor that writes to the Y.Doc only now and then
      const flushDom = () => {
        const had = a.text().length;
        if (onScreen.length > had) a.type(onScreen.slice(had));
      };
      const times = { there: r(400), back: r(400) };
      const a = await editor(server, { ...times, opts: { beforeRemote: () => flushDom() } });
      const letters = 1 + r(20);
      for (let i = 0; i < letters; i++) {
        onScreen += String.fromCharCode(97 + r(26));
        if (r(3)) flushDom();
        await pass(r(5) ? r(6) * 50 : r(2_000));
      }
      const hiddenFirst = r(2);
      if (hiddenFirst) {
        show("hidden");
        await pass(r(300));
        onScreen += "z"; // something else goes on editing
        flushDom();
        await pass(r(300));
      }
      if (hiddenFirst) globalThis.dispatchEvent(new Event("pagehide"));
      else show("hidden");
      await tick();
      a.tab.gone = true;
      await pass(1_000);
      expect([seed, await reopened(server)]).toEqual([seed, onScreen]);
      a.end();
    }
  }, 30_000);

  test("more than outlives a page: it is not said to be saved, and stored if the page goes on", async () => {
    const paste = "x".repeat(100_000);
    for (const goes of [false, true]) {
      const server = new FakeSyncServer();
      const a = await editor(server, { there: 300 });
      a.type("a");
      await pass(50);
      a.type(paste);
      await pass(400);
      expect(a.requests).toHaveLength(2); // it doesn't wait for its turn
      a.type("b"); // builds on the paste, so without it "b" is of no use to anyone
      show("hidden");
      await tick();
      expect(a.requests).toHaveLength(2);
      a.tab.gone = goes;
      expect(a.b.unsaved.count).toBeGreaterThan(0);
      await pass(2_000);
      const all = `a${paste}b`;
      expect((await reopened(server)) === (goes ? "a" : all)).toBe(true);
      expect(a.b.unsaved.count > 0).toBe(goes);
      show("visible");
      a.end();
    }
  });

  test("the clock set back while someone types without a pause changes nothing", async () => {
    const server = new FakeSyncServer();
    const a = await editor(server);
    a.type("a");
    await pass(300);
    jest.setSystemTime(Date.now() - 60_000);
    const before = a.requests.length;
    for (let i = 1; i <= 100; i++) {
      a.type("x");
      await pass(100);
    }
    expect(a.requests.length - before).toBeGreaterThan(30);
    expect(a.requests.length - before).toBeLessThan(45);
    a.end();
  });

  test("what waits is saved before it is too much to outlive the page, over all documents", async () => {
    const KB = 1024;
    for (const waiting of [[[44, 5]], [[40], [40]], [[25], [25], [25]], Array(60).fill([1])]) {
      const server = new FakeSyncServer();
      const tab = { gone: false, outliving: 0 };
      const all = await Promise.all(
        waiting.map((_, i) => editor(server, { there: 150, back: 150, id: `d${i}`, tab })),
      );
      for (const a of all) a.type("a");
      await pass(400);
      const most = Math.max(...waiting.map((sizes) => sizes.length));
      for (let n = 0; n < most; n++) {
        for (const [i, a] of all.entries()) a.type("x".repeat((waiting[i]?.[n] ?? 0) * KB));
        await pass(100);
      }
      await pass(300);
      show("hidden");
      await tick();
      tab.gone = true;
      await pass(1_000);
      page.visibilityState = "visible";
      for (const [i, sizes] of waiting.entries()) {
        const length = 1 + sizes.reduce((n: number, kb: number) => n + kb * KB, 0);
        expect((await reopened(server, `d${i}`)).length).toBe(length);
      }
      for (const a of all) a.end();
    }
  });

  test("a large paste that was refused doesn't speed up the saves of another document", async () => {
    const server = new FakeSyncServer();
    const { fetch } = server;
    server.fetch = async (input, init) =>
      isUpdate(input, init) && String(init?.body).length > 50_000
        ? Response.json({ code: "plan_required" }, { status: 403 })
        : fetch(input, init);
    const a = await editor(server);
    const b = await editor(server, { id: "d2" });
    a.type("x".repeat(60_000));
    await pass(1_000);
    expect(a.b.unsaved).toEqual({ count: 1, reason: "plan_required" });
    for (let i = 0; i < 50; i++) {
      b.type("x");
      await pass(100);
    }
    expect(b.requests.length).toBeLessThan(25); // 50 without a pace
    a.end();
    b.end();
  });

  test("two documents of a hidden page: what doesn't fit beside the other goes as usual", async () => {
    const server = new FakeSyncServer();
    const tab = { gone: false, outliving: 0 };
    const both = [await editor(server, { tab }), await editor(server, { id: "d2", tab })];
    show("hidden");
    for (const e of both) e.type("x".repeat(40_000));
    await pass(300);
    for (const e of both) {
      expect([e.requests.length, e.b.unsaved]).toEqual([1, { count: 0, reason: null }]);
      e.end();
    }
  });

  test("a hidden page saves at once, whatever the size, and in requests that outlive it", async () => {
    const server = new FakeSyncServer();
    const a = await editor(server);
    show("hidden");
    const paste = "x".repeat(100_000);
    a.type(paste); // more than outlives a page
    await pass(1_000);
    expect(a.b.unsaved).toEqual({ count: 0, reason: null });
    let typed = "";
    for (let i = 0; i < 80; i++) {
      const more = String(i % 10).repeat(1_000);
      typed += more;
      a.type(more);
      await pass(200);
    }
    // The page ends without a word.
    a.type("1");
    await pass(150);
    a.type("2");
    await tick();
    a.tab.gone = true;
    await pass(500);
    page.visibilityState = "visible";
    expect((await reopened(server)) === `${paste}${typed}12`).toBe(true);
    a.end();
  });

  test("an edit refused before the page was hidden, and stored then: flush() says so", async () => {
    const server = new FakeSyncServer();
    let takes = false;
    const { fetch } = server;
    server.fetch = async (input, init) =>
      isUpdate(input, init) && !takes
        ? Response.json({ code: "plan_required" }, { status: 403 })
        : fetch(input, init);
    const a = await editor(server);
    a.type("1");
    await pass(200);
    expect(a.b.unsaved).toEqual({ count: 1, reason: "plan_required" });
    takes = true;
    show("hidden");
    await pass(200);
    expect(a.b.unsaved).toEqual({ count: 0, reason: null });
    await Promise.all([a.b.flush(), pass(200)]);
    a.end();
  });

  test("an app that fails to hand in its last edits doesn't keep the others from leaving", async () => {
    const server = new FakeSyncServer();
    let fails = false;
    const beforeRemote = () => {
      if (fails) throw new Error("no editor");
    };
    const heard = spyOn(page, "addEventListener");
    const a = await editor(server, { opts: { beforeRemote } });
    const listeners = heard.mock.calls.map(([, listener]) => listener as (e: Event) => void);
    heard.mockRestore();
    a.type("1");
    await pass(100);
    a.type("2");
    fails = true;
    page.visibilityState = "hidden";
    let thrown = 0;
    for (const listener of listeners) {
      try {
        listener(new Event("visibilitychange"));
      } catch {
        thrown++; // a browser reports it, and goes on
      }
    }
    expect(thrown).toBe(1);
    await tick();
    a.tab.gone = true;
    await pass(500);
    page.visibilityState = "visible";
    fails = false;
    expect(await reopened(server)).toBe("12");
    a.end();
  });

  test("after unbind() neither others nor a hidden page make it try again", async () => {
    const server = new FakeSyncServer();
    const { fetch } = server;
    server.fetch = async (input, init) =>
      isUpdate(input, init)
        ? Response.json({ code: "plan_required" }, { status: 403 })
        : fetch(input, init);
    const a = await editor(server);
    const b = await editor(server);
    a.type("1");
    await pass(200);
    a.b.unbind();
    await pass(200);
    const before = a.requests.length;
    b.doc.setPresence({ name: "B" });
    await pass(1_500);
    show("hidden");
    globalThis.dispatchEvent(new Event("pagehide"));
    await pass(500);
    expect([before, a.requests.length]).toEqual([2, 2]);
    a.doc.close();
    b.end();
  });

  test("flush() waits also for the save that was under way when the page was hidden", async () => {
    const server = new FakeSyncServer();
    const a = await editor(server);
    let slow = "";
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const { fetch } = server;
    server.fetch = async (input, init) => {
      if (slow && String(init?.body).includes(slow)) await gate;
      return fetch(input, init);
    };
    a.type("1");
    await tick();
    slow = (JSON.parse(a.requests[0] as string) as { op: string }).op;
    a.type("2");
    show("hidden");
    await pass(200);
    show("visible");
    expect(log(server)).toBe(1); // "2" didn't wait for "1"
    let flushed = false;
    const saved = a.b.flush().then(() => {
      flushed = true;
    });
    await pass(500);
    expect([flushed, a.b.unsaved.count]).toEqual([false, 1]);
    release();
    await pass(200);
    await saved;
    expect([a.b.unsaved, await reopened(server)]).toEqual([{ count: 0, reason: null }, "12"]);
    a.end();
  });
});
