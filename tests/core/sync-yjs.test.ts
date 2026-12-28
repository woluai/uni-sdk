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

  test("an update over 256 KiB goes in as a snapshot and peers re-read", async () => {
    const server = new FakeSyncServer();
    const [da, db] = [open(server), open(server)];
    const [ya, yb] = [new Y.Doc(), new Y.Doc()];
    const [ba, bb] = [await bindYDoc(da, ya), await bindYDoc(db, yb)];
    await until(() => da.live && db.live);
    const big = "x".repeat(300 * 1024);
    ya.getText("t").insert(0, big);
    await ba.flush();
    expect(server.docLog("ws", DOC.ns, DOC.collection, DOC.id)).toMatchObject({
      seq: 1,
      snapshotSeq: 1,
    });
    await until(() => yb.getText("t").length === big.length);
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

  test("a paste over 256 KiB is stored after its first full-state request fails", async () => {
    const server = new FakeSyncServer();
    let failures = 0;
    const da = open(server, async (input, init) => {
      if (storesState(input, init) && failures++ === 0) return new Response("{}", { status: 503 });
      return server.fetch(input, init);
    });
    const db = open(server);
    const [ya, yb] = [new Y.Doc(), new Y.Doc()];
    const [ba, bb] = [await bindYDoc(da, ya), await bindYDoc(db, yb)];
    await until(() => da.live && db.live);
    ya.getText("t").insert(0, BIG);
    await until(() => yb.getText("t").length > 0, 4000).catch(() => {});
    expect(failures).toBeGreaterThan(0);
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
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const da = open(server);
    const db = open(server, async (input, init) => {
      if (storesState(input, init) && !waiting) {
        waiting = true;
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
    await until(() => log()?.seq === 2, 5000);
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
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const da = open(server, async (input, init) => {
      const res = await server.fetch(input, init);
      if (hold && !holding && String(input).endsWith("?after=0")) {
        holding = true;
        await gate; // the writer has the log as it was before the peer's edit
      }
      return res;
    });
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
    const da = open(server);
    const db = open(server, async (input, init) => {
      if (String(input).endsWith("?after=0") && db.seq === 1 && failures++ === 0)
        return new Response("{}", { status: 503 });
      return server.fetch(input, init);
    });
    const [ya, yb] = [new Y.Doc(), new Y.Doc()];
    const ba = await bindYDoc(da, ya);
    const bb = await bindYDoc(db, yb, { compactEvery: 1 });
    await until(() => da.live && db.live);
    ya.getText("t").insert(0, BIG);
    await ba.flush();
    await until(() => failures === 1);
    yb.getText("t").insert(0, "peer"); // must not compact the paste away meanwhile
    await bb.flush();
    await until(() => yb.getText("t").length > 4, 5000);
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

  test("a paste waits for a server that is behind, and lands in no other log", async () => {
    const [server, empty] = [new FakeSyncServer(), new FakeSyncServer()];
    server.refuseSockets(true);
    let current = server;
    const da = open(server, (input, init) => current.fetch(input, init));
    const ya = new Y.Doc();
    const ba = await bindYDoc(da, ya);
    ya.getText("t").insert(0, "before ");
    await ba.flush();
    current = empty;
    ya.getText("t").insert(7, BIG);
    await expect(ba.flush(50)).rejects.toMatchObject({ code: "doc_behind" });
    expect(empty.docLog("ws", DOC.ns, DOC.collection, DOC.id)).toBeNull();
    current = server;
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

  test("a marker read answered by a server that is behind does not lose the paste", async () => {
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
    const db = open(server);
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
    const db = open(server); // its seed lands first, and A gets the marker over the socket
    const opened = bindYDoc(db, new Y.Doc(), { seed });
    await pass(8_000);
    const bb = await opened;
    expect(da.seq).toBe(1);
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

  /**
   * A has saved "12345", then a server answers whose log holds only the first `kept`
   * edits and what C ("a" or "b" and so on, one row each) wrote after them.
   */
  async function replaced(kept: number, cEdits: string[], compactEvery: number) {
    jest.useFakeTimers();
    const [server, other] = [new FakeSyncServer(), new FakeSyncServer()];
    server.refuseSockets(true);
    other.refuseSockets(true);
    let current = server;
    const da = open(server, (input, init) => current.fetch(input, init));
    const ya = new Y.Doc();
    const ba = await bindYDoc(da, ya, { compactEvery });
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
      type,
      swap: () => {
        current = other;
      },
      cTypes: async () => {
        for (const c of cEdits) await type(yc, c);
      },
      /** What someone opening the document on the new server reads. */
      stored: async () => {
        const doc = open(other);
        const y = new Y.Doc();
        const b = bindYDoc(doc, y);
        await pass(100);
        (await b).unbind();
        doc.close();
        return y.getText("t").toString();
      },
      end: () => {
        ba.unbind();
        bc.unbind();
        da.close();
        dc.close();
      },
    };
  }

  test("an edit held for a server that was behind is stored once", async () => {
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

  test("no compaction while the log is not the one we knew: a peer's edits stay", async () => {
    const t = await replaced(3, ["x", "y"], 3);
    t.swap();
    await pass(3_500); // A sees the lower head
    expect(t.ba.unsaved).toEqual({ count: 0, reason: "doc_behind" });
    await t.cTypes(); // the head is at A's seq again
    await t.type(t.ya, "6", 1_000);
    await pass(10_000);
    const text = await t.stored();
    expect([...text].sort().join("")).toBe("123456xy");
    expect(t.ya.getText("t").toString()).toBe(text);
    expect(t.yc.getText("t").toString()).toBe(text);
    t.end();
  });

  test("a log replaced unnoticed is found by its missing updates, before compacting", async () => {
    const t = await replaced(0, ["a", "b", "c", "d", "e", "f", "g"], 3);
    await t.cTypes();
    t.swap(); // already past A's seq at A's next read
    await pass(3_500);
    await t.type(t.ya, "6", 10_000);
    const text = await t.stored();
    expect([...text].sort().join("")).toBe("123456abcdefg");
    expect(t.ya.getText("t").toString()).toBe(text);
    expect(t.yc.getText("t").toString()).toBe(text);
    t.end();
  });

  test("saved edits a restored server lost are stored again once its log is ours to write", async () => {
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
});
