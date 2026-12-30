import { describe, expect, test } from "bun:test";
import { UnifiedAI } from "../../src/core/client";
import type { SyncDoc } from "../../src/resources/sync";
import { FakeSyncServer } from "../../src/testing";

const DOC = { ns: "docs", collection: "documents", id: "d1" };
const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

function client(server: FakeSyncServer, opts: { live?: boolean; pollIntervalMs?: number } = {}) {
  const sdk = new UnifiedAI({
    apiUrl: server.baseUrl,
    token: "t",
    fetch: server.fetch as unknown as typeof fetch,
  });
  return sdk.sync.workspace("ws", { webSocket: server.WebSocket, ...opts });
}

/** A replica of an append-only op log: what load() returned plus every remote update. */
async function replica(doc: SyncDoc) {
  const items: string[] = [];
  doc.onUpdate((data) => items.push(dec(data)));
  const loaded = await doc.load();
  if (loaded.snapshot) items.push(...(JSON.parse(dec(loaded.snapshot)) as string[]));
  items.push(...loaded.updates.map(dec));
  return items;
}

async function until(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("until() timed out");
    await new Promise((r) => setTimeout(r, 2));
  }
}

describe("sdk.sync doc", () => {
  test("two clients end up with the same log, in seq order", async () => {
    const server = new FakeSyncServer();
    const a = client(server).doc(DOC);
    const b = client(server).doc(DOC);
    const aItems = await replica(a);
    const bItems = await replica(b);
    await until(() => a.live && b.live);

    const mine: string[] = [];
    await Promise.all([
      a.append(enc("a1")).then(() => mine.push("a1")),
      b.append(enc("b1")),
      a.append(enc("a2")),
      b.append(enc("b2")),
    ]);
    aItems.push("a1", "a2"); // own updates are applied locally, not echoed
    bItems.push("b1", "b2");
    await until(() => a.seq === 4 && b.seq === 4);
    expect(server.docLog("ws", DOC.ns, DOC.collection, DOC.id)?.seq).toBe(4);
    expect([...aItems].sort()).toEqual(["a1", "a2", "b1", "b2"]);
    expect([...bItems].sort()).toEqual(["a1", "a2", "b1", "b2"]);
    a.close();
    b.close();
  });

  test("an update stored but never acked is resent once after the socket drops", async () => {
    const server = new FakeSyncServer();
    const a = client(server).doc(DOC);
    await a.load();
    await until(() => a.live);
    server.dropAfterNextStore();
    const res = await a.append(enc("x"));
    // Sent once on the socket, then once more (over HTTP while reconnecting).
    expect(server.socketLog.filter((e) => e.frame.type === "update")).toHaveLength(1);
    expect(res.seq).toBe(2); // at-least-once: the log holds both copies
    expect(server.docLog("ws", DOC.ns, DOC.collection, DOC.id)?.seq).toBe(2);
    a.close();
  });

  test("a client joining after compaction loads the snapshot plus what follows", async () => {
    const server = new FakeSyncServer();
    const a = client(server).doc(DOC);
    await a.load();
    for (const s of ["1", "2", "3"]) await a.append(enc(s));
    await a.snapshot(enc(JSON.stringify(["1", "2", "3"])), 3);
    await a.append(enc("4"));
    expect(server.docLog("ws", DOC.ns, DOC.collection, DOC.id)).toEqual({
      seq: 4,
      snapshotSeq: 3,
      updates: 1,
    });

    const late = client(server).doc(DOC);
    const items = await replica(late);
    expect(items).toEqual(["1", "2", "3", "4"]);
    expect(late.seq).toBe(4);
    a.close();
    late.close();
  });

  test("a client behind a compaction gets the snapshot on catch-up", async () => {
    const server = new FakeSyncServer();
    server.refuseSockets(true);
    const b = client(server).doc(DOC);
    const got: Array<[string, boolean]> = [];
    b.onUpdate((data, info) => got.push([dec(data), info.snapshot]));
    await b.load();
    server.appendDoc("ws", DOC.ns, DOC.collection, DOC.id, enc("1"));
    server.appendDoc("ws", DOC.ns, DOC.collection, DOC.id, enc("2"));
    const writer = client(server).doc(DOC);
    await writer.load();
    await writer.snapshot(enc("S12"), 2);
    await b.catchUp();
    expect(got).toEqual([["S12", true]]);
    expect(b.seq).toBe(2);
    b.close();
    writer.close();
  });

  test("expectSeq 0 seeds only an empty log", async () => {
    const server = new FakeSyncServer();
    const a = client(server).doc(DOC);
    const b = client(server).doc(DOC);
    await a.load();
    await b.load();
    await until(() => a.live && b.live);
    const results = await Promise.allSettled([
      a.append(enc("seed"), { expectSeq: 0 }),
      b.append(enc("seed"), { expectSeq: 0 }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect((rejected.reason as { code: string }).code).toBe("doc_seq_conflict");
    a.close();
    b.close();
  });

  test("without a socket, appends go over HTTP", async () => {
    const server = new FakeSyncServer();
    server.refuseSockets(true);
    const a = client(server).doc(DOC);
    await a.load();
    expect(a.live).toBe(false);
    expect(await a.append(enc("h"))).toEqual({ seq: 1 });
    a.close();
  });

  test("a socket back while an append is on its way over HTTP loses nothing", async () => {
    for (const status of [200, 409]) {
      const server = new FakeSyncServer();
      server.refuseSockets(true);
      let answer = () => {};
      const held = new Promise<void>((r) => (answer = r));
      let posts = 0;
      const sdk = new UnifiedAI({
        apiUrl: server.baseUrl,
        token: "t",
        fetch: (async (url: string, init?: RequestInit) => {
          if (init?.method !== "POST" || !String(url).endsWith("/updates"))
            return server.fetch(url, init);
          posts++;
          const res = await server.fetch(url, init);
          await held; // stored, but the answer is slow
          return status === 200
            ? res
            : Response.json({ code: "conflict", message: "no" }, { status });
        }) as unknown as typeof fetch,
      });
      const a = sdk.sync.workspace("ws", { webSocket: server.WebSocket }).doc(DOC);
      await a.load();
      const settled: string[] = [];
      const note = (name: string) => () => void settled.push(name);
      a.append(enc("1")).then(note("1"), note("1"));
      await until(() => posts === 1);
      server.refuseSockets(false);
      await until(() => a.live, 10_000); // sends "1" again
      await until(() => settled.length === 1); // the socket confirms it first
      // The socket takes these but its answer is still to come when the HTTP one lands.
      a.append(enc("2")).then(note("2"), note("2"));
      a.append(enc("3")).then(note("3"), note("3"));
      answer();
      await until(() => settled.length === 3);
      expect(settled).toEqual(["1", "2", "3"]);
      a.close();
    }
  }, 30_000);

  test("a server that answers again ends a long wait for the socket", async () => {
    const server = new FakeSyncServer();
    const answer = server.fetch;
    const doc = client(
      Object.assign(server, {
        fetch: (...a: Parameters<typeof answer>) =>
          down ? Promise.reject(new TypeError("offline")) : answer(...a),
      }),
    ).doc(DOC);
    let down = false;
    await doc.load();
    await until(() => doc.live);
    // As after half a minute of failed tries.
    (doc as unknown as { socket: { backoff: number } }).socket.backoff = 30_000;
    down = true;
    server.dropSockets();
    await until(() => !doc.live);
    await doc.catchUp();
    down = false;
    await doc.catchUp(); // the next poll
    await until(() => doc.live);
    doc.close();
  });

  test("presence carries the server-stamped user and clears on close", async () => {
    const server = new FakeSyncServer();
    const a = client(server).doc(DOC);
    const b = client(server).doc(DOC);
    await a.load();
    await until(() => a.live);
    a.setPresence({ name: "Alice" });
    await b.load();
    await until(() => b.presence().length === 1);
    expect(b.presence()[0]).toMatchObject({ userId: "fake-user", state: { name: "Alice" } });
    a.close();
    await until(() => b.presence().length === 0);
    b.close();
  });

  test("a poke makes a live workspace fetch at once", async () => {
    const server = new FakeSyncServer();
    const reader = client(server, { live: true, pollIntervalMs: 60_000 });
    const writer = client(server, { pollIntervalMs: 60_000 });
    await reader.start();
    await writer.start();
    await until(() => server.socketCount === 1);
    await writer.apply([{ ns: "planner", collection: "tasks", id: "t1", patch: { title: "hi" } }]);
    await until(() => reader.collection("planner", "tasks").get("t1") !== null);
    await reader.stop();
    await writer.stop();
    expect(server.socketCount).toBe(0);
  });

  test("two handles on one socket see each other's updates", async () => {
    const server = new FakeSyncServer();
    const ws = client(server);
    const a = ws.doc(DOC);
    const b = ws.doc(DOC);
    const bItems = await replica(b);
    await a.load();
    await until(() => a.live && b.live);
    await a.append(enc("from-a"));
    await until(() => bItems.includes("from-a"));
    b.close();
    // a still holds the room after b leaves
    const other = client(server).doc(DOC);
    await other.load();
    await until(() => other.live);
    await other.append(enc("from-other"));
    await until(() => a.seq === 2);
    a.close();
    other.close();
  });
});
