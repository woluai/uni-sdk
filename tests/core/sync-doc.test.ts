import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import { UnifiedAI } from "../../src/core/client";
import type { SyncDoc, SyncDocLoad } from "../../src/resources/sync";
import { FakeSyncServer } from "../../src/testing";

const DOC = { ns: "docs", collection: "documents", id: "d1" };
const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

type Fetch = FakeSyncServer["fetch"];

function client(
  server: FakeSyncServer,
  { fetch: fetchImpl = server.fetch, webSocket = server.WebSocket } = {} as {
    fetch?: Fetch;
    webSocket?: typeof WebSocket;
  },
) {
  const sdk = new UnifiedAI({
    apiUrl: server.baseUrl,
    token: "t",
    fetch: fetchImpl as unknown as typeof fetch,
  });
  return sdk.sync.workspace("ws", { webSocket });
}

const log = (server: FakeSyncServer) => server.docLog("ws", DOC.ns, DOC.collection, DOC.id);
const peerEdit = (server: FakeSyncServer, text: string) =>
  server.appendDoc("ws", DOC.ns, DOC.collection, DOC.id, enc(text));
const logIdOf = async (server: FakeSyncServer) => {
  const url = `${server.baseUrl}/api/v1/sync/ws/docs/${DOC.ns}/${DOC.collection}/${DOC.id}?after=0`;
  return ((await (await server.fetch(url)).json()) as { logId: string | null }).logId;
};
const isAppend = (input: string | URL | Request) => String(input).endsWith("/updates");
const opOf = (init?: RequestInit) => (JSON.parse(String(init?.body)) as { op: string }).op;

/** With fake timers: let `ms` pass, running what each step unblocks. */
async function pass(ms: number): Promise<void> {
  for (let t = 0; t < ms; t += 50) {
    jest.advanceTimersByTime(50);
    for (let i = 0; i < 50; i++) await Promise.resolve();
  }
}

/** A socket the test plays the server of. */
class HandSocket {
  static last: HandSocket;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  constructor(readonly url: string) {
    HandSocket.last = this;
  }
  send(): void {}
  close(): void {}
  deliver(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

afterEach(() => {
  jest.useRealTimers();
});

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

  test("an edit still unsent at close() is saved once the connection returns", async () => {
    const server = new FakeSyncServer();
    server.refuseSockets(true);
    const a = client(server).doc(DOC);
    await a.load();
    server.setOffline(true);
    const before = server.requestCount;
    const saved = a.append(enc("x"));
    await until(() => server.requestCount > before); // the first try got a 503
    await new Promise((r) => setTimeout(r, 10));
    a.close();
    server.setOffline(false);
    await expect(saved).resolves.toEqual({ seq: 1 });
    expect(server.docLog("ws", DOC.ns, DOC.collection, DOC.id)?.updates).toBe(1);
  }, 10_000);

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

  test("two handles on one document see each other's updates", async () => {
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
    // a keeps its own socket after b leaves
    const other = client(server).doc(DOC);
    await other.load();
    await until(() => other.live);
    await other.append(enc("from-other"));
    await until(() => a.seq === 2);
    a.close();
    other.close();
  });

  test("the socket only ever carries presence, one socket per open document", async () => {
    const server = new FakeSyncServer();
    const ws = client(server);
    const a = ws.doc(DOC);
    const other = ws.doc({ ...DOC, id: "d/2" });
    await a.load();
    await other.load();
    await until(() => a.live && other.live);
    expect(server.socketCount).toBe(2);
    a.setPresence({ name: "Alice" });
    await a.append(enc("x"));
    await until(() => server.socketLog.length > 0);
    expect(server.socketLog.map((e) => e.frame.type)).toEqual(["presence"]);
    expect(other.presence()).toEqual([]);
    expect(() => a.setPresence("x".repeat(5000))).toThrow("4096");
    await ws.stop();
    expect(server.socketCount).toBe(0);
  });
});

describe("sdk.sync doc: saving", () => {
  test("a lost answer gives one row", async () => {
    const server = new FakeSyncServer();
    server.refuseSockets(true);
    let sent = 0;
    const a = client(server, {
      fetch: (input, init) => {
        if (isAppend(input)) sent += 1;
        return server.fetch(input, init);
      },
    }).doc(DOC);
    await a.load();
    server.loseNextAnswer();
    expect(await a.append(enc("x"))).toEqual({ seq: 1 });
    expect(await a.append(enc("y"))).toEqual({ seq: 2 });
    expect(log(server)?.updates).toBe(2);
    // The read before the retry found the first one. It is sent once more all the same: the
    // server may have died before it told the others.
    expect(sent).toBe(3);
    a.close();
  });

  test("an edit stored by a server that died before telling anyone reaches the others at once", async () => {
    const server = new FakeSyncServer();
    const [a, b] = [client(server).doc(DOC), client(server).doc(DOC)];
    await a.load();
    const got = await replica(b);
    await until(() => a.live && b.live);
    await a.append(enc("1"));
    await until(() => got.length === 1);
    server.loseNextBroadcast();
    server.loseNextAnswer();
    await a.append(enc("2"));
    await until(() => got.length === 2, 1000); // not with the next renewal, up to 20 s later
    expect([got, log(server)?.updates]).toEqual([["1", "2"], 2]);
    a.close();
    b.close();
  });

  test("being refused the document is said, also with nothing to save, until it is read again", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    let answer: Response | null = null;
    let asked = 0;
    const a = client(server, {
      fetch: async (input, init) => {
        asked++;
        return answer?.clone() ?? server.fetch(input, init);
      },
    }).doc(DOC);
    await a.load();
    await pass(200);
    expect(a.unsaved).toEqual({ count: 0, reason: null });
    for (const [res, reason] of [
      [Response.json({}, { status: 401 }), "sign_in_again"],
      [Response.json({ code: "not_a_member" }, { status: 403 }), "not_a_member"],
      [null, null],
      [Response.json({}, { status: 503 }), null], // passes by itself
    ] as const) {
      const was = a.unsaved.reason;
      answer = res;
      // Refused, it is asked for seldom: 6 minutes at most.
      await pass(was === "not_a_member" ? 361_000 : 65_000);
      expect(a.unsaved).toEqual({ count: 0, reason });
    }
    answer = Response.json({ code: "not_a_member" }, { status: 403 });
    await pass(65_000);
    asked = 0;
    await pass(600_000);
    expect(asked).toBeLessThan(6);
    answer = null;
    await pass(361_000);
    asked = 0;
    await pass(60_000);
    expect(asked).toBeGreaterThan(2); // as before again
    answer = Response.json({ code: "not_a_member" }, { status: 403 });
    await pass(65_000);
    a.close();
    expect(a.unsaved).toEqual({ count: 0, reason: null }); // there is nothing left to say it for
  });

  test("the fake server refuses and answers what the real one does", async () => {
    const server = new FakeSyncServer();
    const ask = async (path: string, body?: unknown, id = "d1") => {
      const url = `${server.baseUrl}/api/v1/sync/ws/docs/docs/documents/${id}${path}`;
      const res = await server.fetch(
        url,
        body ? { method: "POST", body: JSON.stringify(body) } : {},
      );
      const json = res.status === 426 ? {} : ((await res.json()) as Record<string, unknown>);
      return { status: res.status, ...json };
    };
    const op = "abcdefab-0000-4000-8000-000000000001";
    const { logId } = (await ask("/updates", { op, data: "AAAA" })) as { logId?: string };
    expect(await ask("/updates", { op: op.toUpperCase(), data: "AAAA" })).toMatchObject({ seq: 1 });
    expect(await ask("?after=0")).not.toHaveProperty("snapshotSeq"); // there is no snapshot
    const invalid = { status: 422, code: "invalid_request" };
    for (const wrong of [
      { data: "*" },
      { data: "" },
      { op: "x" },
      { expectSeq: -1 },
      { logId: null },
    ])
      expect(await ask("/updates", { op, data: "AAAA", ...wrong })).toMatchObject(invalid);
    expect(await ask("?after=-1")).toMatchObject(invalid);
    expect(await ask("/live")).toMatchObject({ status: 426 });
    expect(await ask("/live", { clientId: "c" })).toMatchObject({ code: "invalid_request" });
    const long = { clientId: "c".repeat(5000), after: 0 };
    expect(await ask("/live", long)).toMatchObject({ status: 413, code: "body_too_large" });
    for (const path of ["", "/live"])
      expect(await ask(path, path && { clientId: "c", after: 0 }, "é".repeat(600))).toMatchObject({
        status: 400,
        code: "bad_ops",
      });
    expect(await ask("/snapshot", { data: "BBBB", seq: 1 })).toMatchObject({ code: "bad_ops" });
    const stored = { status: 200, logId, snapshotSeq: 1, stored: true };
    expect(await ask("/snapshot", { data: "BBBB", seq: 1, logId })).toEqual(stored);
    server.applyOps("ws", [{ ...DOC, delete: true }]);
    const gone = await ask("/updates", { op: crypto.randomUUID(), data: "AAAA" });
    expect(gone).toMatchObject({ status: 409, code: "doc_deleted" });
  });

  test("the server stores an op once, and refuses it with other bytes", async () => {
    const server = new FakeSyncServer();
    const post = async (body: object): Promise<Record<string, unknown>> => {
      const res = await server.fetch(
        `${server.baseUrl}/api/v1/sync/ws/docs/docs/documents/d1/updates`,
        {
          method: "POST",
          body: JSON.stringify(body),
        },
      );
      return { status: res.status, ...((await res.json()) as object) };
    };
    const op = crypto.randomUUID();
    const first = { op, data: btoa("a"), expectSeq: 0 };
    const { logId, ...stored } = await post(first);
    expect(stored).toEqual({ status: 200, seq: 1 });
    expect(logId).toBe(await logIdOf(server));
    expect(await post(first)).toEqual({ status: 200, logId, seq: 1 }); // before `expectSeq` is looked at
    expect(await post({ op, data: btoa("b") })).toMatchObject({ code: "doc_op_reused" });
    expect(await post({ data: btoa("b") })).toMatchObject({ status: 422 });
    const next = { op: crypto.randomUUID(), data: btoa("b"), snapshot: btoa("ab") };
    expect(await post(next)).toMatchObject({ status: 400 }); // a snapshot needs `expectSeq`
    expect(await post({ ...next, expectSeq: 0 })).toMatchObject({ code: "doc_seq_conflict" });
    expect(log(server)).toEqual({ seq: 1, snapshotSeq: 0, updates: 1 });
    expect(await post({ ...next, expectSeq: 1 })).toMatchObject({ status: 400 }); // nor whose
    expect(await post({ ...next, expectSeq: 1, logId })).toEqual({ status: 200, logId, seq: 2 });
    expect(log(server)).toEqual({ seq: 2, snapshotSeq: 2, updates: 0 });
    expect(await post(first)).toEqual({ status: 200, logId, seq: 1 }); // also after compaction
  });

  test("the server stores nothing for a log it no longer has", async () => {
    const server = new FakeSyncServer();
    const post = async (what: string, body: object): Promise<Record<string, unknown>> => {
      const res = await server.fetch(
        `${server.baseUrl}/api/v1/sync/ws/docs/docs/documents/d1/${what}`,
        { method: "POST", body: JSON.stringify(body) },
      );
      return { status: res.status, ...((await res.json()) as Record<string, unknown>) };
    };
    const edit = (extra: object) => ({ op: crypto.randomUUID(), data: btoa("a"), ...extra });
    const old = crypto.randomUUID();
    const replaced = { status: 409, code: "doc_log_replaced" };
    // Never written: there is no log to name.
    expect(await logIdOf(server)).toBeNull();
    expect(await post("updates", edit({ logId: old }))).toMatchObject({
      ...replaced,
      logId: null,
      seq: 0,
    });
    expect(log(server)).toBeNull();

    peerEdit(server, "1");
    peerEdit(server, "2");
    const logId = await logIdOf(server);
    const first = edit({ logId });
    expect(await post("updates", first)).toEqual({ status: 200, logId, seq: 3 });
    // Before the op is looked up, and before `expectSeq`; the id is no part of the op.
    const current = { ...replaced, logId, seq: 3 };
    expect(await post("updates", { ...first, logId: old })).toMatchObject(current);
    expect(await post("updates", edit({ logId: old, expectSeq: 0 }))).toMatchObject(current);
    expect(await post("updates", { ...first, logId: undefined })).toMatchObject({ seq: 3 });
    expect(await post("snapshot", { data: btoa("s"), seq: 1, logId: old })).toMatchObject(current);
    expect(await post("snapshot", { data: btoa("s"), seq: 1 })).toMatchObject({ status: 400 });
    expect(log(server)).toEqual({ seq: 3, snapshotSeq: 0, updates: 3 });

    // After "deleted"; made again, the document has a new log.
    server.seed("ws", [{ ...DOC, metadata: {} }]);
    server.remove("ws", DOC.ns, DOC.collection, DOC.id);
    expect(await post("updates", edit({ logId: old }))).toMatchObject({ code: "doc_deleted" });
    server.seed("ws", [{ ...DOC, metadata: {} }]);
    peerEdit(server, "new");
    expect(await logIdOf(server)).not.toBe(logId);
  });

  test("an answer that never comes does not hold up the next edit", async () => {
    const server = new FakeSyncServer();
    let hang = true;
    const a = client(server, {
      fetch: async (input, init) => {
        const res = await server.fetch(input, init);
        if (!isAppend(input) || !hang) return res;
        hang = false;
        return new Promise(() => {});
      },
    }).doc(DOC);
    await a.load();
    await until(() => a.live);
    // The broadcast shows the first one stored.
    const both = Promise.all([a.append(enc("1")), a.append(enc("2"))]);
    await until(() => log(server)?.seq === 2, 500);
    expect(await both).toEqual([{ seq: 1 }, { seq: 2 }]);
    a.close();
  });

  test("a stalled request is aborted at 15 s and retried with the same op", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    server.refuseSockets(true);
    const sent: { op: string; signal: AbortSignal | null | undefined }[] = [];
    const a = client(server, {
      fetch: (input, init) => {
        if (isAppend(input)) sent.push({ op: opOf(init), signal: init?.signal });
        return server.fetch(input, init);
      },
    }).doc(DOC);
    await a.load();
    server.stallNextAppend();
    const saved = a.append(enc("x"));
    await pass(14_900);
    expect(sent[0]?.signal?.aborted).toBe(false);
    expect(a.unsaved).toEqual({ count: 1, reason: null });
    await pass(200);
    expect(sent[0]?.signal?.aborted).toBe(true);
    expect(a.unsaved).toEqual({ count: 1, reason: "timeout" });
    await pass(2_500);
    expect(await saved).toEqual({ seq: 1 });
    expect(sent.map((s) => s.op)).toEqual([sent[0]?.op as string, sent[0]?.op as string]);
    expect(a.unsaved).toEqual({ count: 0, reason: null });
    a.close();
  });

  test.each([
    [401, "sign_in_again"],
    [408, "request_failed"],
    [429, "rate_limited"],
    [503, "server_error"],
  ])("a %d keeps the edit and sends it once afterwards", async (status, reason) => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    let failing = false;
    const a = client(server, {
      fetch: async (input, init) =>
        failing ? new Response("{}", { status }) : server.fetch(input, init),
    }).doc(DOC);
    const items = await replica(a);
    await pass(50);
    failing = true;
    const saved = Promise.all([a.append(enc("x")), a.append(enc("y"))]);
    await pass(60_000);
    expect(a.unsaved).toEqual({ count: 2, reason });
    expect(log(server)).toBeNull();
    failing = false;
    await pass(16_000);
    expect(await saved).toEqual([{ seq: 1 }, { seq: 2 }]);
    expect(log(server)?.updates).toBe(2);
    expect(items).toEqual([]); // our own edits never come back as remote ones
    a.close();
  });

  test("a refused edit rejects with the server's reason, and the next one is sent", async () => {
    const server = new FakeSyncServer();
    const a = client(server).doc(DOC);
    await a.load();
    server.setCloudPlanId(0);
    await expect(a.append(enc("x"))).rejects.toMatchObject({ code: "plan_required", status: 403 });
    expect(a.unsaved).toEqual({ count: 0, reason: null });
    server.setCloudPlanId(undefined);
    expect(await a.append(enc("y"))).toEqual({ seq: 1 });
    a.close();
  });

  test("the browser's online event retries at once", async () => {
    const server = new FakeSyncServer();
    server.refuseSockets(true);
    const a = client(server).doc(DOC);
    await a.load();
    server.setOffline(true);
    const saved = a.append(enc("x"));
    await until(() => a.unsaved.reason !== null);
    server.setOffline(false);
    dispatchEvent(new Event("online"));
    const late = new Promise((r) => setTimeout(r, 500, "late")); // the backoff is at least 1 s
    expect(await Promise.race([saved, late])).toEqual({ seq: 1 });
    a.close();
  });
});

describe("sdk.sync doc: receiving", () => {
  test("an edit committed between the first read and hello arrives", async () => {
    const server = new FakeSyncServer();
    const a = client(server).doc(DOC);
    const items = await replica(a);
    expect(a.live).toBe(false);
    peerEdit(server, "between");
    await until(() => items.length > 0, 1000); // before the first poll at 3 s
    expect(items).toEqual(["between"]);
    a.close();
  });

  test("an edit committed after the first read, whose broadcast is lost, arrives if hello came during it", async () => {
    const server = new FakeSyncServer();
    let first = true;
    const a = client(server, {
      fetch: async (input, init) => {
        const res = await server.fetch(input, init);
        if (first) {
          first = false;
          await until(() => a.live);
          server.loseNextBroadcast();
          peerEdit(server, "during");
        }
        return res;
      },
    }).doc(DOC);
    const items = await replica(a);
    await until(() => items.length > 0, 1000);
    expect(items).toEqual(["during"]);
    a.close();
  });

  test("a lost broadcast arrives by renewal", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    const a = client(server).doc(DOC);
    const items = await replica(a);
    await pass(500);
    expect(a.live).toBe(true);
    server.loseNextBroadcast();
    peerEdit(server, "quiet");
    await pass(15_000);
    expect(items).toEqual([]);
    await pass(5_000);
    expect(items).toEqual(["quiet"]);
    expect(a.live).toBe(true);
    a.close();
  });

  test("a renewal for a connection the live layer lost opens a new one", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    let known = true;
    let opened = 0;
    class Counted extends server.WebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        opened += 1;
      }
    }
    const a = client(server, {
      webSocket: Counted,
      fetch: async (input, init) => {
        const res = await server.fetch(input, init);
        if (known || !String(input).endsWith("/live")) return res;
        known = true;
        return Response.json({ ...((await res.json()) as object), live: false });
      },
    }).doc(DOC);
    await a.load();
    await pass(500);
    known = false;
    await pass(20_000);
    expect(known).toBe(true);
    await pass(6_500);
    expect(opened).toBe(2);
    expect(a.live).toBe(true);
    expect(server.socketCount).toBe(1);
    a.close();
  });

  test("frames out of order apply in order; old ones are dropped; a gap is read", async () => {
    const server = new FakeSyncServer();
    peerEdit(server, "1");
    const logId = await logIdOf(server);
    let reads = 0;
    const a = client(server, {
      webSocket: HandSocket as unknown as typeof WebSocket,
      fetch: (input, init) => {
        reads += 1;
        return server.fetch(input, init);
      },
    }).doc(DOC);
    const items = await replica(a);
    const sock = HandSocket.last;
    expect(new URL(sock.url).pathname).toBe("/api/v1/sync/ws/docs/docs/documents/d1/live");
    sock.deliver({ type: "hello", clientId: "c1" });
    await until(() => reads === 2);
    await new Promise((r) => setTimeout(r, 5));
    const update = (seq: number, text: string) =>
      sock.deliver({ type: "update", logId, seq, op: crypto.randomUUID(), data: btoa(text) });
    for (const s of ["2", "3", "4", "5", "6"]) peerEdit(server, s);
    update(4, "4");
    update(3, "3");
    expect(items).toEqual(["1"]);
    update(2, "2");
    update(3, "3");
    expect(items).toEqual(["1", "2", "3", "4"]);
    expect(reads).toBe(2);
    update(6, "6"); // 5 never comes
    await until(() => items.length === 6);
    expect(items).toEqual(["1", "2", "3", "4", "5", "6"]);
    expect(reads).toBe(3);
    a.close();
  });

  test("a log longer than one page is read completely and once", async () => {
    const server = new FakeSyncServer();
    const body = "x".repeat(250_000);
    for (let i = 0; i < 40; i++) peerEdit(server, `${i}:${body}`);
    let reads = 0;
    const a = client(server, {
      fetch: (input, init) => {
        reads += 1;
        return server.fetch(input, init);
      },
    }).doc(DOC);
    const items = await replica(a);
    expect(reads).toBe(3);
    expect(items.map((s) => Number(s.split(":")[0]))).toEqual([...Array(40).keys()]);
    expect(a.seq).toBe(40);
    a.close();
  });

  test("a snapshot keeps its own seq when someone compacts between two pages", async () => {
    const server = new FakeSyncServer();
    server.refuseSockets(true);
    let ready = false;
    const row = (seq: number) => ({ seq, op: null, data: btoa(String(seq)) });
    const a = client(server, {
      fetch: async (input, init) => {
        if (!ready) return server.fetch(input, init);
        return Response.json(
          String(input).endsWith("after=0")
            ? {
                logId: "L",
                seq: 6,
                snapshotSeq: 2,
                snapshot: btoa("S2"),
                updates: [3, 4, 5, 6].map(row),
                more: true,
              }
            : { logId: "L", seq: 7, snapshotSeq: 5, updates: [row(7)], more: false },
        );
      },
    }).doc(DOC);
    await a.load();
    ready = true;
    const got: [number, string][] = [];
    a.onUpdate((data, info) => got.push([info.seq, dec(data)]));
    await a.catchUp();
    expect(got).toEqual([
      [2, "S2"],
      ...[3, 4, 5, 6, 7].map((n): [number, string] => [n, String(n)]),
    ]);
    expect(a.snapshotSeq).toBe(5);
    a.close();
  });

  test("an update that arrives during load() reaches a listener added right after it", async () => {
    const server = new FakeSyncServer();
    let first = true;
    const a = client(server, {
      fetch: async (input, init) => {
        const res = await server.fetch(input, init);
        if (first) {
          first = false;
          await until(() => a.live);
          peerEdit(server, "during");
          await new Promise((r) => setTimeout(r, 20)); // its broadcast overtakes this answer
        }
        return res;
      },
    }).doc(DOC);
    expect((await a.load()).seq).toBe(0);
    const got: string[] = [];
    a.onUpdate((data) => got.push(dec(data)));
    await until(() => got.length > 0, 1000);
    expect(got).toEqual(["during"]);
    a.close();
  });

  test("renewals come at a random point between 16 and 20 s", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    const at: number[] = [];
    const a = client(server, {
      fetch: (input, init) => {
        if (String(input).endsWith("/live")) at.push(Date.now());
        return server.fetch(input, init);
      },
    }).doc(DOC);
    await a.load();
    await pass(400_000);
    const waits = at.slice(1).map((t, i) => t - (at[i] as number));
    expect(Math.min(...waits)).toBeGreaterThanOrEqual(15_950); // steps of 50 ms
    expect(Math.max(...waits)).toBeLessThanOrEqual(20_050);
    expect(new Set(waits).size).toBeGreaterThan(5);
    expect(a.live).toBe(true);
    a.close();
  });

  test("while the live layer is down, clients don't all read at the same moment", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    const all = Array.from({ length: 40 }, () => client(server).doc(DOC));
    for (const a of all) await a.load();
    await pass(500);
    server.refuseSockets(true);
    server.dropSockets();
    const at: number[] = [];
    let reads = server.requestCount;
    for (let t = 50; t <= 4_000; t += 50) {
      await pass(50);
      for (; reads < server.requestCount; reads++) at.push(t);
    }
    expect(Math.min(...at)).toBeGreaterThanOrEqual(2_250);
    expect(Math.max(...at.slice(0, 40))).toBeLessThanOrEqual(3_800);
    const most = Math.max(...at.map((t) => at.filter((u) => u === t).length));
    expect(most).toBeLessThan(10);
    for (const a of all) a.close();
  });

  test("a socket on which nothing comes after a renewal is replaced, a working one is not", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    let opened = 0;
    class Counted extends server.WebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        opened += 1;
      }
    }
    const a = client(server, { webSocket: Counted }).doc(DOC);
    const items = await replica(a);
    await pass(100_000);
    expect([opened, a.live]).toEqual([1, true]);
    server.silenceSockets();
    await pass(37_000); // a renewal, 10 s for the sign, and 6 s for the next connection
    expect([opened, a.live]).toEqual([2, true]);
    peerEdit(server, "heard");
    await pass(100);
    expect(items).toEqual(["heard"]);
    a.close();
  });

  test("reconnects after 3 s, growing to 20 s, and not all at the same moment", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    const at: number[] = [];
    class Timed extends server.WebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        at.push(Date.now());
      }
    }
    const waits = async (random: number) => {
      const spy = spyOn(Math, "random").mockReturnValue(random);
      at.length = 0;
      server.refuseSockets(true);
      const a = client(server, { webSocket: Timed }).doc(DOC);
      await a.load();
      await pass(90_000);
      a.close();
      spy.mockRestore();
      return at.slice(1, 5).map((t, i) => Math.round((t - (at[i] as number)) / 500) / 2);
    };
    expect(await waits(0)).toEqual([3, 3, 3, 3]);
    expect(await waits(1)).toEqual([6, 12, 20, 20]);
    // It starts over once a renewal has worked.
    const spy = spyOn(Math, "random").mockReturnValue(1);
    const a = client(server, { webSocket: Timed }).doc(DOC);
    await a.load();
    await pass(30_000);
    server.refuseSockets(false);
    await pass(60_000);
    expect(a.live).toBe(true);
    server.dropSockets();
    await pass(6_100);
    expect(a.live).toBe(true);
    a.close();
    spy.mockRestore();
  });

  test("a renewal that hangs does not hold up the next one", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    let hang = false;
    const a = client(server, {
      fetch: (input, init) => {
        if (!hang || !String(input).endsWith("/live")) return server.fetch(input, init);
        hang = false;
        return new Promise(() => {});
      },
    }).doc(DOC);
    await a.load();
    await pass(500);
    await a.append(enc("1"));
    const got: string[] = [];
    a.onUpdate((data) => got.push(dec(data)));
    hang = true;
    await pass(20_000);
    expect(hang).toBe(false);
    server.loseNextBroadcast();
    peerEdit(server, "quiet");
    await pass(20_000);
    expect(got).toEqual(["quiet"]);
    a.close();
  });

  test("a page that takes longer than 15 s still arrives", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    server.refuseSockets(true);
    let slow = false;
    const a = client(server, {
      fetch: async (input, init) => {
        if (slow) await new Promise((r) => setTimeout(r, 40_000));
        return server.fetch(input, init);
      },
    }).doc(DOC);
    await a.load();
    await a.append(enc("1"));
    const got: string[] = [];
    a.onUpdate((data) => got.push(dec(data)));
    slow = true;
    peerEdit(server, "large");
    await pass(70_000);
    expect(got).toEqual(["large"]);
    a.close();
  });

  test("a socket that closes right after hello is not reopened every second", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    let opened = 0;
    class Dying extends HandSocket {
      constructor(url: string) {
        super(url);
        opened += 1;
        setTimeout(() => {
          this.deliver({ type: "hello", clientId: `c${opened}` });
          this.onclose?.({ code: 1011 });
        }, 0);
      }
    }
    const a = client(server, { webSocket: Dying as unknown as typeof WebSocket }).doc(DOC);
    await a.load();
    await pass(300_000);
    opened = 0;
    await pass(300_000);
    expect(opened).toBeGreaterThan(5);
    expect(opened).toBeLessThan(40); // every 15 s or so, not every second
    a.close();
  });

  test("a hidden page neither polls nor renews; it reads at once when visible again", async () => {
    jest.useFakeTimers();
    const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
    const show = (state: string) => {
      page.visibilityState = state;
      page.dispatchEvent(new Event("visibilitychange"));
    };
    (globalThis as { document?: unknown }).document = page;
    try {
      const server = new FakeSyncServer();
      const a = client(server).doc(DOC);
      const items = await replica(a);
      await pass(500);
      show("hidden");
      server.dropSockets(4403); // the lease ran out
      const before = server.requestCount;
      peerEdit(server, "while hidden");
      await pass(120_000);
      expect(server.requestCount).toBe(before);
      expect(server.socketCount).toBe(0);
      show("visible");
      await pass(50);
      expect(items).toEqual(["while hidden"]);
      await pass(100);
      expect(a.live).toBe(true);
      // Nobody came back to the page this time, so the wait is the usual one.
      server.dropSockets(4403);
      await a.catchUp();
      await pass(2_500);
      expect(a.live).toBe(false);
      await pass(20_000);
      expect(a.live).toBe(true);
      a.close();
    } finally {
      // biome-ignore lint/performance/noDelete: `typeof document` must be "undefined" again
      delete (globalThis as { document?: unknown }).document;
    }
  });
});

// Nothing a server says, short of refusing an edit, may clear unsent edits or
// what the client already has.
describe("sdk.sync doc: a replaced log", () => {
  /** Two servers behind one address; `at` is the one that answers. */
  function switched() {
    const s = {
      good: new FakeSyncServer(),
      other: new FakeSyncServer(),
      at: "good" as "good" | "other",
    };
    s.good.refuseSockets(true);
    const ws = client(s.good, { fetch: (input, init) => s[s.at].fetch(input, init) });
    return Object.assign(s, { ws });
  }

  test.each([
    ["an empty document", 0],
    ["a lower head", 1],
    ["the same head", 3],
    ["a higher head", 5],
  ])("%s: the edit is held for its own log, one made meanwhile is not", async (_name, rows) => {
    jest.useFakeTimers();
    const s = switched();
    for (let i = 0; i < rows; i++) peerEdit(s.other, "old");
    for (const text of ["1", "2", "3"]) peerEdit(s.good, text);
    const a = s.ws.doc(DOC);
    const got: string[] = [];
    await a.load();
    a.onUpdate((data) => got.push(dec(data)));

    // An outage, then the wrong server, then the right one.
    s.good.setOffline(true);
    const saved = a.append(enc("mine"));
    await pass(5_000);
    s.at = "other";
    await pass(60_000);
    expect(a.unsaved).toEqual({ count: 1, reason: "doc_log_replaced" });
    expect(a.seq).toBe(rows);
    expect(got).toEqual(["", ...Array(rows).fill("old")]); // "": drop all you had
    expect(log(s.other)?.seq ?? 0).toBe(rows); // nothing went into the wrong log
    // Made on what the other log gave, so it belongs there.
    const later = a.append(enc("later"));
    await pass(1_000);
    expect(await later).toEqual({ seq: rows + 1 });
    expect(a.unsaved).toEqual({ count: 1, reason: "doc_log_replaced" });

    s.good.setOffline(false);
    s.at = "good";
    await pass(20_000);
    expect(await saved).toEqual({ seq: 4 });
    expect(log(s.good)).toEqual({ seq: 4, snapshotSeq: 0, updates: 4 });
    expect(log(s.other)?.seq).toBe(rows + 1);
    expect(got.slice(1 + rows)).toEqual(["", "1", "2", "3"]);
    expect(a.unsaved).toEqual({ count: 0, reason: null });
    a.close();
  });

  test("an edit made while there is no log goes into the first there is", async () => {
    jest.useFakeTimers();
    const s = switched();
    peerEdit(s.good, "1");
    const a = s.ws.doc(DOC);
    await a.load();
    const got: string[] = [];
    a.onUpdate((data) => got.push(dec(data)));
    s.at = "other";
    await pass(4_000);
    s.other.setOffline(true);
    const saved = a.append(enc("mine"));
    await pass(100);
    s.at = "good";
    await pass(20_000);
    expect(await saved).toEqual({ seq: 2 });
    expect(got).toEqual(["", "1"]); // to the caller, someone else wrote first
    a.close();
  });

  test("an edit that the new log already has counts as stored", async () => {
    jest.useFakeTimers();
    const s = switched();
    let body = "";
    const a = client(s.good, {
      fetch: async (input, init) => {
        const res = await s[s.at].fetch(input, init);
        if (!isAppend(input) || body) return res;
        // Restored to just after the edit, whose answer is lost.
        body = String(init?.body);
        for (const b of [{ op: crypto.randomUUID(), data: btoa("1") }, JSON.parse(body)])
          await s.other.fetch(input, {
            method: "POST",
            body: JSON.stringify({ ...b, logId: undefined }),
          });
        s.at = "other";
        throw new TypeError("lost");
      },
    }).doc(DOC);
    peerEdit(s.good, "1");
    await a.load();
    const saved = a.append(enc("mine"));
    await pass(10_000);
    expect(await saved).toEqual({ seq: 2 });
    expect(a.unsaved).toEqual({ count: 0, reason: null });
    expect(log(s.other)?.seq).toBe(2);
    a.close();
  });

  test("readFrom() gives nothing of another log", async () => {
    const s = switched();
    peerEdit(s.good, "1");
    const a = s.ws.doc(DOC);
    await a.load();
    peerEdit(s.other, "other");
    s.at = "other";
    await expect(a.readFrom(0)).rejects.toMatchObject({ code: "doc_log_replaced" });
    a.close();
  });

  test.each([
    ["the log it loads", 2],
    ["one that is still empty then", 0],
  ])("an edit stored in another log before load() hides no update of %s", async (_name, rows) => {
    jest.useFakeTimers();
    const s = switched();
    for (let i = 1; i <= rows; i++) peerEdit(s.good, `${i}`);
    const a = client(s.good, {
      fetch: async (input, init) => {
        if (isAppend(input)) return s.other.fetch(input, init);
        await new Promise((r) => setTimeout(r, 500));
        return s.good.fetch(input, init);
      },
    }).doc(DOC);
    for (let i = 0; i < rows; i++) peerEdit(s.other, "x");
    const loaded = a.load();
    const saved = a.append(enc("mine"));
    await pass(1_000);
    expect(await saved).toEqual({ seq: rows + 1 });
    expect((await loaded).seq).toBe(rows);
    const got: string[] = [];
    a.onUpdate((data) => got.push(dec(data)));
    peerEdit(s.good, "next");
    await pass(5_000);
    expect(got.filter((text) => text)).toEqual(["next"]);
    a.close();
  });

  test("without load() there is no log to hold an edit for", async () => {
    jest.useFakeTimers();
    const s = switched();
    const a = s.ws.doc(DOC);
    const first = a.append(enc("1"));
    await pass(100);
    expect(await first).toEqual({ seq: 1 });
    s.at = "other";
    const second = a.append(enc("2"));
    await pass(5_000);
    expect(log(s.other)?.seq).toBe(1);
    expect(await second).toEqual({ seq: 1 });
    a.close();
  });

  test("an edit stored while load() reads the still empty log is not given back as new", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    server.refuseSockets(true);
    const a = client(server, {
      fetch: async (input, init) => {
        const res = await server.fetch(input, init);
        await new Promise((r) => setTimeout(r, isAppend(input) ? 100 : 500));
        return res;
      },
    }).doc(DOC);
    const got: string[] = [];
    a.onUpdate((data) => got.push(dec(data)));
    const loaded = a.load();
    const saved = a.append(enc("mine"));
    await pass(1_000);
    expect(await saved).toEqual({ seq: 1 });
    expect((await loaded).seq).toBe(0);
    peerEdit(server, "theirs");
    await pass(5_000);
    expect(got).toEqual(["theirs"]);
    a.close();
  });

  test("a late answer about the old log's snapshot says nothing about the new log", async () => {
    jest.useFakeTimers();
    const s = switched();
    for (const text of ["1", "2", "3"]) peerEdit(s.good, text);
    peerEdit(s.other, "other");
    const a = client(s.good, {
      fetch: async (input, init) => {
        const res = await s[s.at].fetch(input, init);
        if (String(input).endsWith("/snapshot")) await new Promise((r) => setTimeout(r, 9_000));
        return res;
      },
    }).doc(DOC);
    await a.load();
    const stored = a.snapshot(enc("123"), 3);
    await pass(100);
    s.at = "other";
    await pass(10_000);
    await stored;
    expect(a.seq).toBe(1);
    expect(a.snapshotSeq).toBe(0);
    a.close();
  });

  test("a hidden page with a held edit still finds its log again", async () => {
    jest.useFakeTimers();
    const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
    (globalThis as { document?: unknown }).document = page;
    try {
      const s = switched();
      peerEdit(s.good, "1");
      const a = s.ws.doc(DOC);
      await a.load();
      s.at = "other";
      const saved = a.append(enc("mine"));
      await pass(4_000);
      page.visibilityState = "hidden";
      s.at = "good";
      await pass(20_000);
      expect(log(s.good)?.seq).toBe(2);
      expect(await saved).toEqual({ seq: 2 });
      a.close();
    } finally {
      // biome-ignore lint/performance/noDelete: `typeof document` must be "undefined" again
      delete (globalThis as { document?: unknown }).document;
    }
  });

  test("the first retry after an outage reads before it writes", async () => {
    const s = switched();
    peerEdit(s.good, "1");
    const a = s.ws.doc(DOC);
    await a.load();
    s.good.setOffline(true);
    const saved = a.append(enc("mine"));
    await until(() => a.unsaved.reason !== null);
    s.at = "other";
    dispatchEvent(new Event("online")); // retries at once, before any poll
    await until(() => a.unsaved.reason === "doc_log_replaced");
    expect(log(s.other)).toBeNull();
    s.good.setOffline(false);
    s.at = "good";
    dispatchEvent(new Event("online"));
    expect(await saved).toEqual({ seq: 2 });
    a.close();
  });

  test("the first edit after an outage does not land in another log", async () => {
    jest.useFakeTimers();
    const s = switched();
    peerEdit(s.good, "1");
    const a = s.ws.doc(DOC);
    await a.load();
    s.good.setOffline(true);
    await pass(4_000); // a poll fails; nothing is unsent
    s.at = "other";
    const saved = a.append(enc("mine"));
    await pass(20_000);
    expect(log(s.other)).toBeNull();
    expect(a.unsaved).toEqual({ count: 1, reason: "doc_log_replaced" });
    s.good.setOffline(false);
    s.at = "good";
    await pass(20_000);
    expect(await saved).toEqual({ seq: 2 });
    a.close();
  });

  test("the same after the socket dropped", async () => {
    jest.useFakeTimers();
    const s = switched();
    s.good.refuseSockets(false);
    peerEdit(s.good, "1");
    const a = s.ws.doc(DOC);
    await a.load();
    await pass(500);
    expect(a.live).toBe(true);
    s.good.dropSockets();
    s.at = "other";
    await pass(50);
    const saved = a.append(enc("mine"));
    await pass(1_000);
    expect(log(s.other)).toBeNull();
    s.at = "good";
    await pass(20_000);
    expect(await saved).toEqual({ seq: 2 });
    a.close();
  });

  test("a retry whose read fails is refused by a server with another log", async () => {
    jest.useFakeTimers();
    const [good, other] = [new FakeSyncServer(), new FakeSyncServer()];
    good.refuseSockets(true);
    let down = false;
    const a = client(good, {
      // Appends come back first, on the wrong server.
      fetch: (input, init) => (down && isAppend(input) ? other : good).fetch(input, init),
    }).doc(DOC);
    peerEdit(good, "1");
    await a.load();
    good.setOffline(true);
    const saved = a.append(enc("mine"));
    await pass(500);
    down = true;
    await pass(60_000);
    expect(log(other)).toBeNull();
    expect(a.unsaved).toEqual({ count: 1, reason: "doc_log_replaced" });
    good.setOffline(false);
    down = false;
    await pass(20_000);
    expect(await saved).toEqual({ seq: 2 });
    a.close();
  });

  test("a late refusal by the wrong server is not handed to the caller", async () => {
    jest.useFakeTimers();
    const s = switched();
    for (const text of ["1", "2", "3"]) peerEdit(s.good, text);
    let slow = true;
    const ws = client(s.good, {
      fetch: async (input, init) => {
        const res = await s[s.at].fetch(input, init);
        if (isAppend(input) && slow) {
          slow = false;
          await new Promise((r) => setTimeout(r, 5_000));
        }
        return res;
      },
    });
    const a = ws.doc(DOC);
    await a.load();
    s.at = "other";
    const saved = a.append(enc("mine"));
    await pass(100);
    s.at = "good"; // the next poll finds it before the 409 is here
    await pass(20_000);
    expect(await saved).toEqual({ seq: 4 });
    expect(log(s.other)).toBeNull();
    a.close();
  });

  test("another log is read whole once, not with every poll", async () => {
    jest.useFakeTimers();
    const s = switched();
    for (const text of ["1", "2", "3"]) peerEdit(s.good, text);
    peerEdit(s.other, "1");
    let whole = 0;
    const a = client(s.good, {
      fetch: (input, init) => {
        if (String(input).endsWith("after=0")) whole += 1;
        return s[s.at].fetch(input, init);
      },
    }).doc(DOC);
    await a.load();
    expect(a.unsaved).toEqual({ count: 0, reason: null });
    s.at = "other";
    whole = 0;
    await pass(60_000);
    expect(a.seq).toBe(1);
    expect(whole).toBe(1);
    s.at = "good";
    await pass(60_000);
    expect(a.seq).toBe(3);
    expect(a.unsaved).toEqual({ count: 0, reason: null });
    expect(whole).toBe(2);
    a.close();
  });

  test("a try that reaches the wrong server is not stored there", async () => {
    jest.useFakeTimers();
    const s = switched();
    for (const text of ["1", "2", "3"]) peerEdit(s.good, text);
    const a = s.ws.doc(DOC);
    await a.load();
    s.at = "other"; // nothing has failed yet, so the edit goes out
    const saved = a.append(enc("mine"));
    await pass(30_000);
    expect(log(s.other)).toBeNull();
    expect(a.unsaved).toEqual({ count: 1, reason: "doc_log_replaced" });
    s.at = "good";
    await pass(20_000);
    expect(await saved).toEqual({ seq: 4 });
    a.close();
  });

  test("a page that is hidden sends no edit of the old log to the new one", async () => {
    jest.useFakeTimers();
    const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
    (globalThis as { document?: unknown }).document = page;
    try {
      const s = switched();
      peerEdit(s.good, "1");
      peerEdit(s.other, "x");
      let up = true;
      const ws = client(s.good, {
        fetch: async (input, init) =>
          isAppend(input) && !up ? new Promise(() => {}) : s[s.at].fetch(input, init),
      });
      const orState = { marker: enc("marker"), state: () => enc("merged") };
      const [strict, merging] = [ws.doc(DOC), ws.doc(DOC)];
      await strict.load();
      await merging.load();
      up = false;
      strict.append(enc("strict")).catch(() => {});
      merging.append(enc("merging"), { orState }).catch(() => {});
      s.at = "other";
      // Read, so both know the new log, and before either has tried again.
      await Promise.all([strict.catchUp(), merging.catchUp()]);
      up = true;
      page.visibilityState = "hidden";
      page.dispatchEvent(new Event("visibilitychange"));
      await pass(5_000);
      const { snapshot, updates } = await ws.doc(DOC).readFrom();
      expect([snapshot && dec(snapshot), updates.map(dec)]).toEqual(["merged", []]);
      expect(strict.unsaved).toEqual({ count: 1, reason: "doc_log_replaced" });
      strict.close();
      merging.close();
    } finally {
      // biome-ignore lint/performance/noDelete: `typeof document` must be "undefined" again
      delete (globalThis as { document?: unknown }).document;
    }
  });

  test("when the new log stays, close() hands the held edits back, and new handles go on", async () => {
    jest.useFakeTimers();
    const s = switched();
    for (const text of ["1", "2", "3"]) peerEdit(s.good, text);
    const a = s.ws.doc(DOC);
    await a.load();
    const got: string[] = [];
    a.onUpdate((data) => got.push(dec(data)));
    s.at = "other";
    const refused: unknown[] = [];
    for (const text of ["mine", "later"])
      a.append(enc(text)).catch((e) => refused.push([text, e.code]));
    await pass(10_000);
    for (const text of ["x", "y", "z"]) peerEdit(s.other, text);
    await pass(20_000);
    expect(got).toEqual(["", "x", "y", "z"]);
    expect(refused).toEqual([]);
    expect(a.unsaved).toEqual({ count: 2, reason: "doc_log_replaced" });
    a.close();
    await pass(100);
    expect(refused).toEqual([
      ["mine", "doc_log_replaced"],
      ["later", "doc_log_replaced"],
    ]);
    const b = s.ws.doc(DOC);
    await b.load();
    expect(await b.append(enc("mine again"))).toEqual({ seq: 4 });
    b.close();
    expect(log(s.other)?.updates).toBe(4);
  });

  test("an edit that finds its log replaced after close() is handed back too", async () => {
    jest.useFakeTimers();
    const s = switched();
    peerEdit(s.good, "1");
    const a = s.ws.doc(DOC);
    await a.load();
    s.good.setOffline(true);
    let code = "";
    a.append(enc("mine")).catch((e) => {
      code = e.code;
    });
    a.close();
    await pass(1_000);
    s.at = "other";
    await pass(20_000);
    expect(code).toBe("doc_log_replaced");
    expect(a.unsaved.count).toBe(0);
    expect(log(s.other)).toBeNull();
  });

  test("an update of another log is not applied, nor one still waiting when the log is replaced", async () => {
    jest.useFakeTimers();
    const s = switched();
    peerEdit(s.good, "1");
    const logId = await logIdOf(s.good);
    const a = client(s.good, {
      webSocket: HandSocket as unknown as typeof WebSocket,
      fetch: (input, init) => s[s.at].fetch(input, init),
    }).doc(DOC);
    await a.load();
    await pass(100);
    const frame = (logId: string | null, seq: number, text: string) =>
      HandSocket.last.deliver({
        type: "update",
        logId,
        seq,
        op: crypto.randomUUID(),
        data: btoa(text),
      });
    HandSocket.last.deliver({ type: "hello", clientId: "c1" });
    await pass(100);
    const got: string[] = [];
    a.onUpdate((data) => got.push(dec(data)));
    frame(crypto.randomUUID(), 2, "stray"); // the next seq, of some other log
    await pass(1_000);
    expect(got).toEqual([]);
    expect(a.seq).toBe(1);

    frame(logId, 3, "3"); // 2 never came
    for (const n of [1, 2]) peerEdit(s.other, `other ${n}`);
    s.at = "other";
    await pass(1_000);
    peerEdit(s.other, "other 3");
    HandSocket.last.onclose?.({ code: 1006 }); // the next poll reads
    await pass(4_000);
    expect(got).toEqual(["", "other 1", "other 2", "other 3"]);
    a.close();
  });

  test("a log replaced between two pages is read again from its start", async () => {
    jest.useFakeTimers();
    const s = switched();
    const body = "x".repeat(250_000);
    for (let i = 0; i < 20; i++) peerEdit(s.good, `old ${i}:${body}`);
    for (let i = 0; i < 25; i++) peerEdit(s.other, `new ${i}:${body}`);
    const a = client(s.good, {
      fetch: async (input, init) => {
        const res = await s[s.at].fetch(input, init);
        s.at = "other";
        return res;
      },
    }).doc(DOC);
    const { updates } = await a.load();
    expect(updates.map((u) => dec(u).split(":")[0])).toEqual(
      [...Array(25).keys()].map((i) => `new ${i}`),
    );
    expect(a.seq).toBe(25);
    a.close();
  });

  test("a snapshot of the old log does not replace the new one's updates", async () => {
    jest.useFakeTimers();
    const s = switched();
    for (const text of ["1", "2", "3"]) peerEdit(s.good, text);
    for (const text of ["a", "b", "c", "d"]) peerEdit(s.other, text);
    const a = s.ws.doc(DOC);
    await a.load();
    s.at = "other";
    await expect(a.snapshot(enc("123"), a.seq)).rejects.toMatchObject({ status: 409 });
    expect(log(s.other)).toEqual({ seq: 4, snapshotSeq: 0, updates: 4 });
    a.close();
  });

  test("a log that restarted and grew past us is delivered from its start", async () => {
    jest.useFakeTimers();
    const s = switched();
    for (const text of ["1", "2", "3"]) peerEdit(s.good, text);
    const a = s.ws.doc(DOC);
    await a.load();
    const got: string[] = [];
    a.onUpdate((data) => got.push(dec(data)));
    s.at = "other";
    peerEdit(s.other, "new 1");
    await pass(4_000);
    expect(got).toEqual(["", "new 1"]);
    for (const n of [2, 3, 4]) peerEdit(s.other, `new ${n}`);
    await pass(4_000);
    expect(got).toEqual(["", "new 1", "new 2", "new 3", "new 4"]);
    expect(a.seq).toBe(4);
    expect(await a.append(enc("mine"))).toEqual({ seq: 5 });
    a.close();
  });

  test("a deleted document looks empty, and still refuses the edit with its reason", async () => {
    jest.useFakeTimers();
    const s = switched();
    peerEdit(s.good, "1");
    const a = s.ws.doc(DOC);
    await a.load();
    s.good.seed("ws", [{ ...DOC, metadata: {} }]);
    s.good.remove("ws", DOC.ns, DOC.collection, DOC.id);
    await pass(4_000); // a poll sees the empty log first
    await expect(a.append(enc("x"))).rejects.toMatchObject({ code: "doc_deleted" });
    a.close();
  });

  test("access ended: the socket stays away until a read succeeds; nothing is lost", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    let signedIn = true;
    const a = client(server, {
      fetch: async (input, init) =>
        signedIn ? server.fetch(input, init) : new Response("{}", { status: 401 }),
    }).doc(DOC);
    await a.load();
    await pass(500);
    await a.append(enc("1"));
    signedIn = false;
    server.dropSockets(4403);
    const saved = a.append(enc("2"));
    await pass(120_000);
    expect(server.socketCount).toBe(0);
    expect(a.unsaved).toEqual({ count: 1, reason: "sign_in_again" });
    expect(a.seq).toBe(1);
    signedIn = true;
    await pass(16_000);
    expect(await saved).toEqual({ seq: 2 });
    expect(log(server)?.updates).toBe(2);
    await pass(3_000);
    expect(a.live).toBe(true);
    a.close();
  });
});

describe("sdk.sync doc: an edit in several updates", () => {
  /** Two parts; `again` and `state` say what they were asked with. */
  function inTwo(has: (updates: string[]) => boolean = () => true) {
    const asked: string[][] = [];
    const states: boolean[] = [];
    const orState = {
      marker: enc("marker"),
      state: (_: unknown, replaced: boolean) => {
        states.push(replaced);
        return enc("state");
      },
      again: ({ updates }: { updates: Uint8Array[] }) => {
        asked.push(updates.map(dec));
        return has(updates.map(dec)) ? null : [enc("p1 again"), enc("p2 again")];
      },
    };
    return { orState, asked, states, parts: [enc("p1"), enc("p2")] };
  }

  test("answers that never come hold up none of its updates", async () => {
    const server = new FakeSyncServer();
    const a = client(server, {
      fetch: async (input, init) => {
        const res = await server.fetch(input, init);
        return isAppend(input) ? new Promise(() => {}) : res;
      },
    }).doc(DOC);
    await a.load();
    await until(() => a.live);
    const { parts, orState, asked } = inTwo();
    const saved = a.append(parts, { orState });
    await until(() => log(server)?.seq === 2, 500); // the broadcasts show them stored
    expect(a.unsaved.reason).toBeNull();
    expect(await saved).toEqual({ seq: 2 });
    expect(asked).toEqual([]); // nothing came between them
    a.close();
  });

  test("with another's update in between the log is asked; what it lacks is sent again", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    let sent = 0;
    const a = client(server, {
      fetch: async (input, init) => {
        // All that was stored since the first of them can take longer than 15 s to read.
        if (String(input).endsWith("?after=1") && sent)
          await new Promise((r) => setTimeout(r, 20_000));
        const res = await server.fetch(input, init);
        if (isAppend(input) && ++sent === 1) peerEdit(server, "peer");
        return res;
      },
    }).doc(DOC);
    peerEdit(server, "0");
    await a.load();
    await pass(100);
    const { parts, orState, asked } = inTwo((updates) => updates.includes("p2 again"));
    const saved = a.append(parts, { orState });
    await pass(30_000);
    expect(asked).toEqual([["p1", "peer", "p2"]]);
    expect(await saved).toEqual({ seq: 6 });
    expect(log(server)?.seq).toBe(6);
    a.close();
  });

  test("a snapshot just after the last of them is looked into", async () => {
    const server = new FakeSyncServer();
    const b = client(server).doc(DOC);
    await b.load();
    let sent = 0;
    const a = client(server, {
      fetch: async (input, init) => {
        const res = await server.fetch(input, init);
        if (isAppend(input) && ++sent === 2) {
          await b.catchUp();
          await b.snapshot(enc("all"), 2);
        }
        return res;
      },
    }).doc(DOC);
    await a.load();
    const { parts, orState } = inTwo();
    const snapshots: unknown[] = [];
    const again = (log: SyncDocLoad) => {
      snapshots.push(log.snapshot && dec(log.snapshot));
      return null;
    };
    expect(await a.append(parts, { orState: { ...orState, again } })).toEqual({ seq: 2 });
    expect(snapshots).toEqual(["all"]);
    a.close();
    b.close();
  });

  test.each([
    ["before", 0],
    ["during", 1_000],
  ])("a log replaced %s the last look gets the edit too", async (_, delay) => {
    jest.useFakeTimers();
    const [server, other] = [new FakeSyncServer(), new FakeSyncServer()];
    for (const s of [server, other]) s.refuseSockets(true);
    peerEdit(other, "x");
    let current = server;
    let sent = 0;
    const a = client(server, {
      fetch: async (input, init) => {
        const res = await current.fetch(input, init);
        if (isAppend(input) && ++sent === 2) current = other;
        else if (sent === 2 && String(input).endsWith("?after=2")) {
          sent++;
          if (delay) void a.catchUp(); // finds the new log while this one is on its way
          await new Promise((r) => setTimeout(r, delay));
        }
        return res;
      },
    }).doc(DOC);
    await a.load();
    const { parts, orState, states } = inTwo();
    const saved = a.append(parts, { orState });
    await pass(6_000);
    expect(states).toEqual([true]);
    expect(await saved).toEqual({ seq: 2 });
    expect(log(other)).toEqual({ seq: 2, snapshotSeq: 2, updates: 0 });
    a.close();
  });

  test("our own whole state shows in onUpdate, in its place", async () => {
    jest.useFakeTimers();
    for (const isLive of [true, false]) {
      const server = new FakeSyncServer();
      if (!isLive) server.refuseSockets(true);
      const a = client(server).doc(DOC);
      const seen: string[] = [];
      a.onUpdate((data, { seq }) => seen.push(`${seq} ${dec(data)}`));
      await a.load();
      await pass(100);
      peerEdit(server, "1");
      await pass(4_000);
      if (!isLive) server.loseNextAnswer(); // then a read shows it
      const { orState } = inTwo();
      const saved = a.append(new Uint8Array(300 * 1024), { orState });
      await pass(4_000);
      await saved;
      expect(a.snapshotSeq).toBe(2); // so nobody here stores another for it
      peerEdit(server, "3");
      await pass(4_000);
      expect(seen).toEqual(["1 1", isLive ? "2 " : "2 state", "3 3"]);
      a.close();
    }
  });

  test("others writing first again and again does not make the wait longer", async () => {
    jest.useFakeTimers();
    const random = spyOn(Math, "random").mockReturnValue(0.99);
    const server = new FakeSyncServer();
    let conflicts = 0;
    const a = client(server, {
      fetch: (input, init) => {
        if (isAppend(input) && conflicts < 6) {
          conflicts++;
          peerEdit(server, "peer");
        }
        return server.fetch(input, init);
      },
    }).doc(DOC);
    await a.load();
    await pass(100);
    const { orState } = inTwo();
    const saved = a.append(new Uint8Array(300 * 1024), { orState });
    await pass(14_000); // it would be over 40 s
    expect(await Promise.race([saved, "waiting"])).toEqual({ seq: 7 });
    random.mockRestore();
    a.close();
  });

  test("256 KiB get through a line of 15 KB/s", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    server.refuseSockets(true);
    const a = client(server, {
      fetch: async (input, init) => {
        await new Promise((r) => setTimeout(r, String(init?.body ?? "").length / 15));
        if (init?.signal?.aborted) throw init.signal.reason;
        return server.fetch(input, init);
      },
    }).doc(DOC);
    const loading = a.load();
    await pass(100);
    await loading;
    const big = new Uint8Array(256 * 1024);
    const saved = a.append(big);
    await pass(60_000);
    expect(await Promise.race([saved, "waiting"])).toEqual({ seq: 1 });
    // The next one needs no failure first.
    const next = a.append(big);
    await pass(26_000);
    expect(await Promise.race([next, "waiting"])).toEqual({ seq: 2 });
    a.close();
  });

  test("our edit that a read shows comes back only with a replay, which has all of the log", async () => {
    jest.useFakeTimers();
    for (const replaced of [false, true]) {
      const server = new FakeSyncServer();
      server.refuseSockets(true);
      peerEdit(server, "1");
      const [logId, newId] = [await logIdOf(server), crypto.randomUUID()];
      let isNew = false;
      const a = client(server, {
        fetch: async (input, init) => {
          const body = String(init?.body).replace(newId, String(logId));
          const res = await server.fetch(input, init?.body ? { ...init, body } : init);
          if (!isNew) return res;
          return new Response((await res.text()).replace(String(logId), newId), res);
        },
      }).doc(DOC);
      const seen: string[] = [];
      await a.load();
      a.onUpdate((data, info) => seen.push(`${info.seq} ${dec(data)}`));
      server.loseNextAnswer();
      const saved = a.append(enc("2"));
      await pass(50);
      isNew = replaced;
      await pass(6_000);
      expect(await saved).toEqual({ seq: 2 });
      expect(seen).toEqual(replaced ? ["0 ", "1 1", "2 2"] : []);
      a.close();
    }
  });

  test("once an edit is saved again, a refused read is not held against the document", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    let refuse = false;
    const a = client(server, {
      fetch: async (input, init) =>
        refuse ? new Response("{}", { status: 401 }) : server.fetch(input, init),
    }).doc(DOC);
    await a.load();
    await pass(100);
    refuse = true;
    void a.catchUp();
    await pass(100);
    expect([a.live, a.unsaved]).toEqual([true, { count: 0, reason: "sign_in_again" }]);
    refuse = false;
    void a.append(enc("x"));
    await pass(100);
    expect(a.unsaved).toEqual({ count: 0, reason: null });
    a.close();
  });
});

describe("sdk.sync doc: the page goes away", () => {
  const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const hide = () => {
    page.visibilityState = "hidden";
    page.dispatchEvent(new Event("visibilitychange"));
  };
  beforeEach(() => {
    page.visibilityState = "visible";
    (globalThis as { document?: unknown }).document = page;
  });
  afterEach(() => {
    // biome-ignore lint/performance/noDelete: `typeof document` must be "undefined" again
    delete (globalThis as { document?: unknown }).document;
  });
  const reads = async (server: FakeSyncServer) => {
    const d = client(server).doc(DOC);
    const { updates } = await d.load();
    d.close();
    return updates.map(dec);
  };
  /** What runs before any timer: all that a page still does when it goes. */
  const tick = async () => {
    for (let i = 0; i < 50; i++) await Promise.resolve();
  };
  /** Requests take 100 ms to the server. Those that don't outlive the page end with it. */
  function browser(server: Pick<FakeSyncServer, "fetch">) {
    const sent: { op: string; outlives: boolean }[] = [];
    const state = { gone: false, sent };
    const fetch: Fetch = async (input, init) => {
      if (state.gone) return new Promise(() => {});
      const outlives = init?.keepalive === true;
      if (isAppend(input)) sent.push({ op: opOf(init), outlives });
      await new Promise((r) => setTimeout(r, 100));
      return state.gone && !outlives ? new Promise(() => {}) : server.fetch(input, init);
    };
    return { state, fetch };
  }

  test("an edit under way when the page goes is stored, once", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    const { state, fetch } = browser(server);
    const a = client(server, { fetch }).doc(DOC);
    await Promise.all([a.load(), pass(200)]);
    a.append(enc("last")).catch(() => {});
    await pass(50);
    hide();
    globalThis.dispatchEvent(new Event("pagehide")); // the other thing a page may say then
    await tick();
    state.gone = true;
    await pass(500);
    expect(await reads(server)).toEqual(["last"]);
    expect(state.sent.map((s) => s.outlives)).toEqual([false, true]);
    expect(new Set(state.sent.map((s) => s.op)).size).toBe(1);
    a.close();
  });

  test("also after close(), and from a page that was hidden already", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    const { state, fetch } = browser(server);
    const a = client(server, { fetch }).doc(DOC);
    await Promise.all([a.load(), pass(200)]);
    a.append(enc("1")).catch(() => {});
    await pass(50);
    a.close();
    page.visibilityState = "hidden"; // no event: it was so all along
    const left = spyOn(page, "removeEventListener");
    globalThis.dispatchEvent(new Event("pagehide"));
    await tick();
    expect(left).not.toHaveBeenCalled();
    state.gone = true;
    await pass(500);
    expect(left).toHaveBeenCalled(); // all is stored: it has left the page
    left.mockRestore();
    expect(await reads(server)).toEqual(["1"]);
  });

  test("a request that fails as the page is hidden is made again the next time", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    let fails = false;
    const { state, fetch } = browser({
      fetch: async (input, init) => {
        if (fails && isAppend(input)) throw new TypeError("Failed to fetch");
        return server.fetch(input, init);
      },
    });
    const a = client(server, { fetch }).doc(DOC);
    await Promise.all([a.load(), pass(200)]);
    fails = true;
    a.append(enc("1")).catch(() => {});
    await pass(50);
    hide();
    await pass(300);
    page.visibilityState = "visible";
    fails = false;
    state.sent.length = 0;
    hide(); // before the queue's next try
    await tick();
    expect(state.sent.map((s) => s.outlives)).toEqual([true]);
    state.gone = true;
    await pass(500);
    expect(await reads(server)).toEqual(["1"]);
    a.close();
  });

  test("what waits behind a marker leaves with it", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    const { state, fetch } = browser(server);
    const a = client(server, { fetch }).doc(DOC);
    await Promise.all([a.load(), pass(200)]);
    const orState = { marker: enc("marker"), state: () => enc("state") };
    a.append(enc("marker"), { marker: true }).catch(() => {});
    a.append(enc("typed"), { orState }).catch(() => {});
    hide();
    await tick();
    state.gone = true;
    await pass(500);
    expect((await reads(server)).sort()).toEqual(["marker", "typed"]);
    a.close();
  });

  test("the last part of an edit leaves with the page, and so does what waits behind it", async () => {
    for (const at of [150, 250]) {
      // While the last part is on its way, and while the log is read to see that it counts.
      jest.useFakeTimers();
      page.visibilityState = "visible";
      const server = new FakeSyncServer();
      const { state, fetch } = browser(server);
      const a = client(server, { fetch }).doc(DOC);
      await Promise.all([a.load(), pass(200)]);
      const orState = { marker: enc("marker"), state: () => enc("state"), again: () => null };
      a.append([enc("p1"), enc("p2")], { orState }).catch(() => {});
      a.append(enc("typed"), { orState }).catch(() => {});
      await pass(at);
      state.sent.length = 0;
      hide();
      await tick();
      expect(state.sent).toHaveLength(at === 150 ? 2 : 1);
      state.gone = true;
      await pass(500);
      expect(await reads(server)).toEqual(["p1", "p2", "typed"]);
      a.close();
    }
  });

  test("a sign-in token that ran out is asked for once, also by a request that outlives the page", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    const { fetch } = browser({
      fetch: async (input, init) => {
        if (new Headers(init?.headers).get("authorization") === "Bearer new" || !isAppend(input))
          return server.fetch(input, init);
        // The one that outlives the page is refused first.
        if (!init?.keepalive) await new Promise((r) => setTimeout(r, 100));
        return new Response("{}", { status: 401 });
      },
    });
    let ranOut = false;
    let asked = 0;
    const token = async () => {
      if (!ranOut) return "old";
      asked++;
      await new Promise((r) => setTimeout(r, 200));
      return "new";
    };
    const sdk = new UnifiedAI({
      apiUrl: server.baseUrl,
      token,
      fetch: fetch as unknown as typeof globalThis.fetch,
    });
    const a = sdk.sync.workspace("ws", { webSocket: server.WebSocket }).doc(DOC);
    await Promise.all([a.load(), pass(200)]);
    a.append(enc("1")).catch(() => {});
    await pass(50);
    hide();
    await tick();
    ranOut = true; // both requests are out, with the old one
    await pass(300);
    expect(asked).toBe(1);
    await pass(1_000);
    expect(await reads(server)).toEqual(["1"]);
    a.close();
  });

  test("a page about to go does not ask for news", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    const a = client(server).doc(DOC);
    await a.load();
    await pass(500);
    const before = server.requestCount;
    globalThis.dispatchEvent(new Event("pagehide")); // still said to be visible
    await pass(100);
    expect(server.requestCount).toBe(before);
    a.close();
  });

  test("a hidden page keeps the order of edits that only the app can merge", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    const { state, fetch } = browser(server);
    const a = client(server, { fetch }).doc(DOC);
    await Promise.all([a.load(), pass(200)]);
    const all = ["1", "2", "3"].map((s) => a.append(enc(s)));
    await pass(50);
    hide();
    await tick();
    expect(new Set(state.sent.map((s) => s.op)).size).toBe(1); // "2" waits for "1"
    await pass(1_000);
    await Promise.all(all);
    expect(await reads(server)).toEqual(["1", "2", "3"]);
    a.close();
  });

  test("a page that stays asks once, however many edits it had", async () => {
    jest.useFakeTimers();
    const server = new FakeSyncServer();
    const { state, fetch } = browser(server);
    const a = client(server, { fetch }).doc(DOC);
    await Promise.all([a.load(), pass(200)]);
    await Promise.all([a.append(enc("1")), pass(500)]);
    hide();
    await pass(1_000);
    expect(state.sent).toHaveLength(1); // nothing is unsaved: nothing is sent
    a.close();
  });
});
