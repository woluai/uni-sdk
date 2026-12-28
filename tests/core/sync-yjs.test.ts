import { afterEach, describe, expect, jest, test } from "bun:test";
import * as Y from "yjs";
import { UnifiedAI } from "../../src/core/client";
import { FakeSyncServer } from "../../src/testing";
import { bindYDoc } from "../../src/yjs";

const DOC = { ns: "docs", collection: "documents", id: "d1" };

type Fetch = FakeSyncServer["fetch"];

function open(server: FakeSyncServer, fetchImpl: Fetch = server.fetch) {
  const sdk = new UnifiedAI({
    apiUrl: server.baseUrl,
    token: "t",
    fetch: fetchImpl as unknown as typeof fetch,
  });
  return sdk.sync.workspace("ws", { webSocket: server.WebSocket }).doc(DOC);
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
    await pass(3_500);
    expect(refused).toBe(true);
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
      await pass(100);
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
    const counted: Fetch = (input, init) => {
      if (storesState(input, init)) snapshots++;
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
