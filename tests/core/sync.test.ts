import { describe, expect, test } from "bun:test";
import { UnifiedAI } from "../../src/core/client";
import {
  type SnapshotBackend,
  type SyncTiming,
  WorkspaceSync,
  encodeSnapshot,
} from "../../src/resources/sync";
import { FakeSyncServer } from "../../src/testing";

const NS = "app";
const COL = "notes";

function makeSdk(server: FakeSyncServer, backend?: SnapshotBackend): UnifiedAI {
  return new UnifiedAI({
    apiUrl: server.baseUrl,
    token: "t",
    fetch: server.fetch as unknown as typeof fetch,
    ...(backend ? { sync: backend } : {}),
  });
}

/** In-memory SnapshotBackend double with call counters. */
class MemSnapshotBackend implements SnapshotBackend {
  readonly store = new Map<string, Uint8Array>();
  clears = 0;
  saves = 0;
  load(workspaceId: string): Promise<Uint8Array | null> {
    return Promise.resolve(this.store.get(workspaceId) ?? null);
  }
  save(workspaceId: string, bytes: Uint8Array): Promise<void> {
    this.saves += 1;
    this.store.set(workspaceId, bytes);
    return Promise.resolve();
  }
  clear(workspaceId: string): Promise<void> {
    this.clears += 1;
    this.store.delete(workspaceId);
    return Promise.resolve();
  }
}

async function until(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("until() timed out");
    await new Promise((r) => setTimeout(r, 2));
  }
}

describe("sdk.sync — bootstrap + delta", () => {
  test("bootstrap paging assembles the full record set across pages", async () => {
    const server = new FakeSyncServer();
    const count = 1001; // > PAGE_LIMIT (500) → forces 3 pages
    server.seed(
      "ws",
      Array.from({ length: count }, (_, i) => ({
        ns: NS,
        collection: COL,
        id: `n${i}`,
        metadata: { i },
      })),
    );
    const ws = makeSdk(server).sync.workspace("ws");
    await ws.sync();
    const rows = ws.collection(NS, COL).list();
    expect(rows).toHaveLength(count);
    expect(ws.collection(NS, COL).get("n0")?.metadata.i).toBe(0);
    expect(ws.collection(NS, COL).get("n1000")?.metadata.i).toBe(1000);
    expect(server.requestCount).toBeGreaterThan(1); // multiple bootstrap pages
    await ws.stop();
  });

  test("delta applies changes in order", async () => {
    const server = new FakeSyncServer();
    const ws = makeSdk(server).sync.workspace("ws");
    await ws.sync();
    expect(ws.collection(NS, COL).list()).toHaveLength(0);

    server.applyOps("ws", [{ ns: NS, collection: COL, id: "a", replace: { v: 1 } }]);
    await ws.sync();
    expect(ws.collection(NS, COL).get("a")?.metadata.v).toBe(1);

    server.applyOps("ws", [{ ns: NS, collection: COL, id: "a", replace: { v: 2 } }]);
    server.applyOps("ws", [{ ns: NS, collection: COL, id: "b", replace: { v: 9 } }]);
    await ws.sync();
    expect(ws.collection(NS, COL).get("a")?.metadata.v).toBe(2);
    expect(ws.collection(NS, COL).get("b")?.metadata.v).toBe(9);
    await ws.stop();
  });

  test("tombstone via delta removes the local record", async () => {
    const server = new FakeSyncServer();
    server.seed("ws", [{ ns: NS, collection: COL, id: "a", metadata: { v: 1 } }]);
    const ws = makeSdk(server).sync.workspace("ws");
    await ws.sync();
    expect(ws.collection(NS, COL).get("a")).not.toBeNull();

    server.remove("ws", NS, COL, "a");
    await ws.sync();
    expect(ws.collection(NS, COL).get("a")).toBeNull();
    expect(ws.collection(NS, COL).list()).toHaveLength(0);
    await ws.stop();
  });
});

describe("sdk.sync — optimistic apply", () => {
  test("apply is visible immediately, before the POST resolves", async () => {
    const server = new FakeSyncServer();
    const ws = makeSdk(server).sync.workspace("ws");
    await ws.sync();
    const p = ws.apply([{ ns: NS, collection: COL, id: "a", patch: { v: 1 } }]);
    // Synchronous optimistic write — visible before awaiting the network.
    expect(ws.collection(NS, COL).get("a")?.metadata.v).toBe(1);
    await p;
    expect(ws.collection(NS, COL).get("a")?.metadata.v).toBe(1);
    await ws.stop();
  });

  test("apply-echo arriving via delta is deduped (no double-notify, no regress)", async () => {
    const server = new FakeSyncServer();
    const ws = makeSdk(server).sync.workspace("ws");
    await ws.sync();
    let fires = 0;
    ws.collection(NS, COL).subscribe(() => {
      fires += 1;
    });
    await ws.apply([{ ns: NS, collection: COL, id: "a", patch: { v: 1 } }]);
    expect(fires).toBe(1); // one optimistic notify
    // The applied row now arrives again via a delta poll — must be a no-op.
    await ws.sync();
    expect(fires).toBe(1);
    expect(ws.collection(NS, COL).get("a")?.metadata.v).toBe(1);
    await ws.stop();
  });

  test("server failure rolls every touched record back to its pre-image", async () => {
    const server = new FakeSyncServer();
    server.seed("ws", [{ ns: NS, collection: COL, id: "a", metadata: { v: 1 } }]);
    const ws = makeSdk(server).sync.workspace("ws");
    await ws.sync();
    server.setApplyFailing(true);
    await expect(
      ws.apply([
        { ns: NS, collection: COL, id: "a", patch: { v: 2 } }, // mutate existing
        { ns: NS, collection: COL, id: "b", patch: { v: 5 } }, // create new
      ]),
    ).rejects.toBeTruthy();
    // Exact rollback: existing restored to pre-image, new record removed.
    expect(ws.collection(NS, COL).get("a")?.metadata.v).toBe(1);
    expect(ws.collection(NS, COL).get("b")).toBeNull();
    await ws.stop();
  });

  test("a refused edit goes back to what the server sent meanwhile, not to what was there before", async () => {
    const server = new FakeSyncServer();
    server.seed("ws", [
      { ns: NS, collection: COL, id: "a", metadata: { v: 1 } },
      { ns: NS, collection: COL, id: "b", metadata: { v: 1 } },
      { ns: NS, collection: COL, id: "c", metadata: { v: 1 } },
    ]);
    let refuse = () => {};
    const sdk = new UnifiedAI({
      apiUrl: server.baseUrl,
      token: "t",
      fetch: (async (input: string, init?: RequestInit) => {
        if (!String(input).includes("/apply")) return server.fetch(input, init);
        await new Promise<void>((resolve) => {
          refuse = resolve;
        });
        return Response.json({ code: "storage_not_granted" }, { status: 403 });
      }) as unknown as typeof fetch,
    });
    const ws = sdk.sync.workspace("ws");
    await ws.sync();
    const patch = { v: 2 };
    const edit = ws.apply(["a", "b", "c"].map((id) => ({ ns: NS, collection: COL, id, patch })));
    // Another device saves one row and deletes another before the answer is here.
    server.applyOps("ws", [
      { ns: NS, collection: COL, id: "a", patch: { v: 9 } },
      { ns: NS, collection: COL, id: "b", delete: true },
    ]);
    await ws.sync();
    refuse();
    await expect(edit).rejects.toMatchObject({ status: 403 });
    await ws.sync();
    const rows = ws.collection(NS, COL);
    expect(["a", "b", "c"].map((id) => rows.get(id)?.metadata.v)).toEqual([9, undefined, 1]);
    await ws.stop();
  });

  test("null patch value removes a metadata key — optimistically and via delta", async () => {
    const server = new FakeSyncServer();
    server.seed("ws", [{ ns: NS, collection: COL, id: "a", metadata: { x: 1, y: 2 } }]);
    const ws = makeSdk(server).sync.workspace("ws");
    await ws.sync();

    // Optimistic: y removed synchronously.
    const p = ws.apply([{ ns: NS, collection: COL, id: "a", patch: { y: null } }]);
    expect(ws.collection(NS, COL).get("a")?.metadata).toEqual({ x: 1 });
    await p;
    expect(ws.collection(NS, COL).get("a")?.metadata).toEqual({ x: 1 });

    // Via delta: a foreign null-patch drops x too.
    server.applyOps("ws", [{ ns: NS, collection: COL, id: "a", patch: { x: null } }]);
    await ws.sync();
    expect(ws.collection(NS, COL).get("a")?.metadata).toEqual({});
    await ws.stop();
  });
});

describe("sdk.sync — epoch reset", () => {
  test("409 clears store, calls backend.clear, re-bootstraps, notifies subscribers", async () => {
    const server = new FakeSyncServer();
    const backend = new MemSnapshotBackend();
    server.seed("ws", [{ ns: NS, collection: COL, id: "a", metadata: { v: 1 } }]);
    const ws = makeSdk(server, backend).sync.workspace("ws");
    await ws.sync();
    let fires = 0;
    ws.collection(NS, COL).subscribe(() => {
      fires += 1;
    });

    // A record added AFTER the current cursor, then an epoch bump.
    server.applyOps("ws", [{ ns: NS, collection: COL, id: "b", replace: { v: 2 } }]);
    server.bumpEpoch("ws");

    await ws.sync(); // delta → 409 → full reset + re-bootstrap
    expect(backend.clears).toBe(1);
    expect(ws.collection(NS, COL).get("a")?.metadata.v).toBe(1);
    expect(ws.collection(NS, COL).get("b")?.metadata.v).toBe(2);
    expect(fires).toBeGreaterThanOrEqual(1); // notified with fresh post-bootstrap state
    await ws.stop();
  });
});

describe("sdk.sync — snapshots", () => {
  test("save/load round-trips through an in-memory SnapshotBackend", async () => {
    const server = new FakeSyncServer();
    const backend = new MemSnapshotBackend();
    server.seed("ws", [
      { ns: NS, collection: COL, id: "a", metadata: { v: 1 } },
      { ns: NS, collection: COL, id: "b", metadata: { v: 2 } },
    ]);
    const ws1 = makeSdk(server, backend).sync.workspace("ws");
    await ws1.sync();
    await ws1.stop(); // flushes a snapshot synchronously
    expect(backend.saves).toBeGreaterThanOrEqual(1);

    const ws2 = makeSdk(server, backend).sync.workspace("ws");
    await ws2.start(); // hydrates from the snapshot
    expect(ws2.collection(NS, COL).get("a")?.metadata.v).toBe(1);
    expect(ws2.collection(NS, COL).get("b")?.metadata.v).toBe(2);
    await ws2.stop();
  });

  test("corrupt snapshot bytes are ignored (no throw)", async () => {
    const server = new FakeSyncServer();
    const backend = new MemSnapshotBackend();
    backend.store.set("ws", new Uint8Array([0x01, 0x02, 0x03, 0xff]));
    server.seed("ws", [{ ns: NS, collection: COL, id: "a", metadata: { v: 1 } }]);
    const ws = makeSdk(server, backend).sync.workspace("ws");
    await ws.start(); // must not throw over the corrupt snapshot
    await ws.sync();
    expect(ws.collection(NS, COL).get("a")?.metadata.v).toBe(1);
    await ws.stop();
  });

  test("snapshot for a different workspaceId is ignored", async () => {
    const server = new FakeSyncServer();
    const backend = new MemSnapshotBackend();
    // A valid snapshot, but stamped with the WRONG workspaceId.
    backend.store.set(
      "ws",
      encodeSnapshot(
        "other-ws",
        null,
        [
          {
            ns: NS,
            collection: COL,
            id: "zzz",
            metadata: { v: 99 },
            version: 1,
            deleted: false,
            syncId: 1,
            createdAt: 0,
            updatedAt: 0,
            hasBlob: false,
          },
        ],
        0,
      ),
    );
    const ws = makeSdk(server, backend).sync.workspace("ws");
    await ws.start();
    await ws.sync();
    expect(ws.collection(NS, COL).get("zzz")).toBeNull(); // mismatched snapshot not applied
    await ws.stop();
  });

  test("hydrate-then-delta: snapshot rows visible synchronously, then delta updates them", async () => {
    const server = new FakeSyncServer();
    const backend = new MemSnapshotBackend();
    server.applyOps("ws", [{ ns: NS, collection: COL, id: "a", replace: { v: 1 } }]);
    const ws1 = makeSdk(server, backend).sync.workspace("ws");
    await ws1.sync();
    await ws1.stop(); // snapshot has a@{v:1} + a delta cursor

    // The server moves on past the snapshot cursor.
    server.applyOps("ws", [{ ns: NS, collection: COL, id: "a", replace: { v: 2 } }]);

    const ws2 = makeSdk(server, backend).sync.workspace("ws");
    await ws2.start();
    // Synchronously readable straight from the snapshot (stale value).
    expect(ws2.collection(NS, COL).get("a")?.metadata.v).toBe(1);
    // Background delta catch-up brings it current.
    await ws2.sync();
    expect(ws2.collection(NS, COL).get("a")?.metadata.v).toBe(2);
    await ws2.stop();
  });
});

describe("sdk.sync — poll backoff & offline", () => {
  test("backoff ramps to the 60s cap, flips offline after 2 failures, recovers to live", async () => {
    const server = new FakeSyncServer();
    server.setOffline(true); // every bootstrap/delta fails
    const sdk = makeSdk(server);
    const captured: number[] = [];
    const timing: SyncTiming = {
      now: () => Date.now(),
      // Record each requested delay; yield on a real macrotask so the loop spins.
      sleep: (ms) =>
        new Promise<void>((r) => {
          captured.push(ms);
          setTimeout(r, 0);
        }),
    };
    const ws = new WorkspaceSync(sdk, "ws", null, { pollIntervalMs: 5000 }, timing);
    void ws.start();

    // Let the failing loop ramp until it hits (and plateaus at) the 60s cap.
    await until(() => captured.filter((d) => d === 60_000).length >= 2);
    expect(ws.status.get().state).toBe("offline");
    // The documented failing schedule: base, then doubling to the cap.
    expect(captured.slice(0, 5)).toEqual([5000, 10_000, 20_000, 40_000, 60_000]);

    // Recover: the next poll succeeds → live, and an immediate (0ms) extra poll.
    const before = captured.length;
    server.setOffline(false);
    await until(() => ws.status.get().state === "live");
    expect(captured.slice(before)).toContain(0);
    await ws.stop();
  });
});

describe("sdk.sync — a quiet or hidden feed", () => {
  /** Time stands still until `pass()` or `on()`: each wait the loop asks for, and how it ends. */
  function clock() {
    const waits: number[] = [];
    let end: (() => void) | null = null;
    let now = 1_000_000;
    const timing: SyncTiming = {
      now: () => now,
      sleep: (ms, signal) =>
        new Promise<void>((resolve) => {
          waits.push(ms);
          end = resolve;
          signal?.addEventListener("abort", () => resolve(), { once: true });
        }),
    };
    /** The current wait runs out; resolves once the loop waits again. */
    const pass = async () => {
      const n = waits.length;
      now += waits[n - 1] ?? 0;
      end?.();
      await until(() => waits.length > n);
    };
    /** Time goes on in the middle of a wait. */
    const on = (ms: number) => void (now += ms);
    return { waits, timing, pass, on };
  }
  const note = { ns: NS, collection: COL, id: "a" };

  test("polls back off to 60 s while nothing changes, and start over at a change or a local write", async () => {
    const server = new FakeSyncServer();
    server.seed("ws", [{ ...note, metadata: { v: 1 } }]);
    const { waits, timing, pass } = clock();
    const ws = new WorkspaceSync(makeSdk(server), "ws", null, {}, timing);
    await ws.start();
    await until(() => waits.length === 1);
    for (let i = 0; i < 5; i++) await pass();
    expect(waits).toEqual([5000, 10_000, 20_000, 40_000, 60_000, 60_000]);

    // Another device writes: the poll that brings it is followed by quick ones.
    server.seed("ws", [{ ...note, metadata: { v: 2 } }]);
    await pass();
    expect(ws.collection(NS, COL).get("a")?.metadata.v).toBe(2);
    await pass();
    await pass();
    expect(waits.slice(6)).toEqual([5000, 10_000, 20_000]);

    // Our own write cuts the long wait short, and its echo is no news.
    await ws.apply([{ ...note, patch: { v: 3 } }]);
    await until(() => waits.length === 10);
    await pass();
    expect(waits.slice(9)).toEqual([5000, 10_000]);

    // So does one with no answer: the server may have it, and the view doesn't.
    await pass();
    server.setApplyFailing(true);
    await expect(ws.apply([{ ...note, patch: { v: 4 } }])).rejects.toMatchObject({ status: 500 });
    await until(() => waits.length === 13);
    expect(waits.slice(11)).toEqual([20_000, 5000]);
    await ws.stop();
  });

  test("writes closer together than the interval don't put the next poll off", async () => {
    const server = new FakeSyncServer();
    const { waits, timing, pass, on } = clock();
    const ws = new WorkspaceSync(makeSdk(server), "ws", null, {}, timing);
    await ws.start();
    await until(() => waits.length === 1);
    await pass();
    await pass(); // into a wait of 20 s
    const seen = waits.length;
    server.seed("ws", [{ ...note, id: "theirs", metadata: { v: 9 } }]);
    for (let i = 1; i <= 4; i++) {
      on(1200);
      await ws.apply([{ ...note, patch: { v: i } }]);
      await until(() => waits.length === seen + i);
    }
    // Five seconds after the last poll, however many writes there were.
    expect(waits.slice(seen)).toEqual([3800, 2600, 1400, 200]);
    await pass();
    expect(ws.collection(NS, COL).get("theirs")?.metadata.v).toBe(9);

    // Later than that already: at once. And a clock set back makes no wait longer.
    await pass();
    on(6000);
    await ws.apply([{ ...note, patch: { v: 5 } }]);
    await until(() => waits.at(-1) === 0);
    await pass();
    on(-3_600_000);
    await ws.apply([{ ...note, patch: { v: 6 } }]);
    await until(() => waits.length > seen + 8);
    expect(waits.at(-1)).toBe(5000);
    await ws.stop();
  });

  test("a hidden page is not polled for; shown again, it is at once", async () => {
    const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
    const show = (visibilityState: string) => {
      page.visibilityState = visibilityState;
      page.dispatchEvent(new Event("visibilitychange"));
    };
    const had = Object.getOwnPropertyDescriptor(globalThis, "document");
    Object.defineProperty(globalThis, "document", { configurable: true, value: page });
    try {
      const server = new FakeSyncServer();
      const sdk = makeSdk(server);
      const ws = new WorkspaceSync(
        sdk,
        "ws",
        null,
        { pollIntervalMs: 1000 },
        {
          now: () => Date.now(),
          sleep: () => new Promise((r) => setTimeout(r, 1)),
        },
      );
      await ws.start();
      await until(() => server.requestCount > 5);
      show("hidden");
      await new Promise((r) => setTimeout(r, 20)); // one already out
      const before = server.requestCount;
      server.seed("ws", [{ ...note, metadata: { v: 1 } }]);
      await new Promise((r) => setTimeout(r, 50));
      expect([server.requestCount, ws.collection(NS, COL).get("a")]).toEqual([before, null]);
      show("visible");
      await until(() => ws.collection(NS, COL).get("a") !== null);

      // Stopped while hidden: the loop is over, and showing the page starts nothing.
      show("hidden");
      await new Promise((r) => setTimeout(r, 20));
      await ws.stop();
      const stopped = server.requestCount;
      show("visible");
      await new Promise((r) => setTimeout(r, 20));
      expect(server.requestCount).toBe(stopped);

      // Shown in the middle of a long wait: no need to sit it out.
      const { waits, timing } = clock();
      const other = new WorkspaceSync(sdk, "ws", null, {}, timing);
      await other.start();
      await until(() => waits.length === 1);
      const polled = server.requestCount;
      show("hidden");
      show("visible");
      await until(() => server.requestCount > polled);
      await other.stop();
    } finally {
      if (had) Object.defineProperty(globalThis, "document", had);
      else Reflect.deleteProperty(globalThis, "document");
    }
  });

  test("an edit the server refuses is handed back with its ops; one that never got there only rejects", async () => {
    const server = new FakeSyncServer();
    let status = 0;
    const sdk = new UnifiedAI({
      apiUrl: server.baseUrl,
      token: "t",
      fetch: (async (input: string, init?: RequestInit) =>
        status && String(input).includes("/apply")
          ? Response.json({ error: { message: "no", code: "forbidden" } }, { status })
          : (server.fetch as unknown as typeof fetch)(input, init)) as unknown as typeof fetch,
    });
    const ws = new WorkspaceSync(sdk, "ws");
    await ws.apply([{ ...note, replace: { v: 1 } }]);
    const back: Array<{ ops: unknown; status: unknown }> = [];
    const off = ws.onRefused(({ ops, error }) =>
      back.push({ ops, status: (error as { status?: number }).status }),
    );
    const ops = [{ ...note, patch: { v: 2 } }];

    status = 403;
    await expect(ws.apply(ops)).rejects.toMatchObject({ status: 403 });
    expect(back).toEqual([{ ops, status: 403 }]);
    expect(ws.collection(NS, COL).get("a")?.metadata.v).toBe(1);

    status = 503;
    await expect(ws.apply(ops)).rejects.toMatchObject({ status: 503 });
    off();
    status = 409;
    await expect(ws.apply(ops)).rejects.toMatchObject({ status: 409 });
    expect(back).toHaveLength(1);
  });
});

describe("sdk.sync — edits and polls crossing", () => {
  const row = { ns: NS, collection: COL, id: "a" };

  /** A device whose requests can be held back, and answered with `status` instead of by the server. */
  function device(server: FakeSyncServer, backend: SnapshotBackend | null = null) {
    const holds: Array<{
      path: string;
      at: "sent" | "answered";
      status?: number;
      go: Promise<void>;
    }> = [];
    const sdk = new UnifiedAI({
      apiUrl: server.baseUrl,
      token: "t",
      fetch: (async (input: string, init?: RequestInit) => {
        const i = holds.findIndex((h) => String(input).includes(h.path));
        const [hold] = i < 0 ? [] : holds.splice(i, 1);
        if (hold?.at === "sent") await hold.go;
        if (hold?.status) return Response.json({ code: "refused" }, { status: hold.status });
        const res = await server.fetch(input, init);
        if (hold?.at === "answered") await hold.go;
        return res;
      }) as unknown as typeof fetch,
    });
    const ws = new WorkspaceSync(sdk, "ws", backend);
    return {
      ws,
      shown: () => ws.collection(NS, COL).get("a")?.metadata,
      /** Hold the next request to `path`; returns what lets it go on. */
      hold(path: string, at: "sent" | "answered", status?: number): () => void {
        let go = () => {};
        holds.push({
          path,
          at,
          ...(status ? { status } : {}),
          go: new Promise((resolve) => {
            go = resolve;
          }),
        });
        return go;
      },
    };
  }

  function seeded(): FakeSyncServer {
    const server = new FakeSyncServer();
    server.seed("ws", [{ ...row, metadata: { title: "old", done: false } }]);
    return server;
  }

  test("another device's change from just before an accepted edit is shown", async () => {
    const server = seeded();
    const { ws, shown } = device(server);
    await ws.sync();
    let fires = 0;
    ws.collection(NS, COL).subscribe(() => fires++);
    server.applyOps("ws", [{ ...row, patch: { title: "new" } }]);
    await ws.apply([{ ...row, patch: { done: true } }]);
    await ws.apply([{ ...row, patch: { more: 1 } }]);
    await ws.sync();
    expect(shown()).toEqual({ title: "new", done: true, more: 1 });
    expect(fires).toBe(3);
    await ws.stop();
  });

  test("an older poll answer that arrives while an edit is out doesn't take the edit away", async () => {
    const server = seeded();
    const { ws, shown, hold } = device(server);
    await ws.sync();
    server.applyOps("ws", [{ ...row, patch: { title: "new" } }]);
    const answerPoll = hold("/delta", "answered");
    const poll = ws.sync();
    await new Promise((r) => setTimeout(r, 2)); // the server has read the row
    const answerEdit = hold("/apply", "answered");
    const edit = ws.apply([{ ...row, patch: { done: true } }]);
    answerPoll();
    await poll;
    expect(shown()).toEqual({ title: "new", done: true });
    answerEdit();
    await edit;
    await ws.sync();
    expect(shown()).toEqual({ title: "new", done: true });
    await ws.stop();
  });

  for (const status of [403, 503]) {
    test(`two edits of one row that both fail (${status}) both leave the view`, async () => {
      const { ws, shown, hold } = device(seeded());
      await ws.sync();
      const answers = ["first", "second"].map((title) => {
        const go = hold("/apply", "sent", status);
        const edit = ws.apply([{ ...row, patch: { title } }]);
        return { go, edit };
      });
      for (const { go, edit } of answers) {
        go();
        await expect(edit).rejects.toMatchObject({ status });
      }
      expect(shown()).toEqual({ title: "old", done: false });
      await ws.stop();
    });
  }

  test("accepted edits stay in the view when their answers arrive in the other order", async () => {
    const { ws, shown, hold } = device(seeded());
    await ws.sync();
    const answerFirst = hold("/apply", "answered");
    const first = ws.apply([{ ...row, patch: { title: "mine" } }]);
    await ws.apply([{ ...row, patch: { done: true } }]);
    expect(shown()).toEqual({ title: "mine", done: true });
    answerFirst();
    await first;
    expect(shown()).toEqual({ title: "mine", done: true });
    await ws.stop();
  });

  test("an answer that arrives after the first load doesn't bring back a row deleted meanwhile", async () => {
    const server = seeded();
    const { ws, shown, hold } = device(server);
    const answer = hold("/apply", "answered");
    const edit = ws.apply([{ ...row, patch: { done: true } }]);
    await new Promise((r) => setTimeout(r, 2)); // stored
    server.remove("ws", NS, COL, "a");
    await ws.sync();
    answer();
    await edit;
    await ws.sync();
    expect(shown()).toBeUndefined();
    await ws.stop();
  });

  test("a snapshot has no edit that is still out", async () => {
    const server = seeded();
    const backend = new MemSnapshotBackend();
    const { ws, hold } = device(server, backend);
    await ws.sync();
    const refuse = hold("/apply", "sent", 403);
    const edit = ws.apply([{ ...row, patch: { title: "refused" } }]);
    await ws.stop();
    refuse();
    await expect(edit).rejects.toMatchObject({ status: 403 });
    const next = device(server, backend);
    await next.ws.start();
    await next.ws.sync();
    expect(next.shown()).toEqual({ title: "old", done: false });
    await next.ws.stop();
  });

  test("a snapshot taken right after an accepted edit doesn't hide what came before the edit", async () => {
    const server = seeded();
    const backend = new MemSnapshotBackend();
    const { ws } = device(server, backend);
    await ws.sync();
    server.applyOps("ws", [{ ...row, patch: { title: "new" } }]);
    await ws.apply([{ ...row, patch: { done: true } }]);
    await ws.stop();
    const next = device(server, backend);
    await next.ws.start();
    await next.ws.sync();
    expect(next.shown()).toEqual({ title: "new", done: true });
    await next.ws.stop();
  });

  test("an answer that arrives after stop() saves no snapshot", async () => {
    const backend = new MemSnapshotBackend();
    const { ws, hold } = device(seeded(), backend);
    await ws.sync();
    const answer = hold("/apply", "answered");
    const edit = ws.apply([{ ...row, patch: { done: true } }]);
    await ws.stop();
    await backend.clear("ws"); // the person signed out
    answer();
    await edit;
    await new Promise((r) => setTimeout(r, 2100)); // a save comes 2 s after a change
    expect(backend.store.size).toBe(0);
  });

  // A field is undefined or null at some depth, a blob comes and goes, the caller goes on using
  // its object: what is shown is what the server has, before and after its answer.
  for (const [name, ops] of Object.entries({
    "null fields in objects and lists": [
      {
        patch: { a: { x: null, y: { z: null, w: 1 } }, l: [null, { q: null, w: 1 }], title: null },
      },
      { replace: { a: { x: null } } },
    ],
    "a field that is undefined": [{ patch: { title: undefined, done: true } }],
    "a blob, and a replace that drops it": [
      { patch: {}, blobHash: "ab".repeat(32), blobEncoding: "gzip", bytes: 3 },
      { patch: { done: true } },
      { replace: { title: "whole" } },
    ],
  })) {
    test(`an edit shows what the server will have: ${name}`, async () => {
      const server = seeded();
      const { ws } = device(server);
      await ws.sync();
      const here = () => {
        const { metadata, hasBlob, blobEncoding } = ws.collection(NS, COL).get("a") ?? {};
        return JSON.stringify({ metadata, hasBlob, blobEncoding });
      };
      for (const op of ops) {
        const edit = ws.apply([{ ...row, ...op }]);
        const shown = here();
        await edit;
        const other = device(server).ws;
        await other.sync();
        const { metadata, hasBlob, blobEncoding } = other.collection(NS, COL).get("a") ?? {};
        expect(shown).toBe(JSON.stringify({ metadata, hasBlob, blobEncoding }));
        expect(here()).toBe(shown);
      }
      await ws.stop();
    });
  }

  test("changing a row that was read, or the object that was sent, changes nothing in the view", async () => {
    const { ws, shown, hold } = device(seeded());
    await ws.sync();
    await ws.apply([{ ...row, patch: { tags: ["a"] } }]);
    const read = ws.collection(NS, COL).get("a")?.metadata as { tags: string[] };
    read.tags.push("b");
    const refuse = hold("/apply", "sent", 403);
    const edit = ws.apply([{ ...row, patch: read }]);
    read.tags.push("c");
    expect(shown()).toMatchObject({ tags: ["a", "b"] });
    refuse();
    await expect(edit).rejects.toMatchObject({ status: 403 });
    expect(shown()).toMatchObject({ tags: ["a"] });
    await ws.stop();
  });

  test("an edit that changes nothing leaves the version where the server has it", async () => {
    const { ws } = device(seeded());
    await ws.sync();
    const version = () => ws.collection(NS, COL).get("a")?.version;
    await ws.apply([{ ...row, patch: { done: true } }]);
    expect(version()).toBe(2);
    await ws.apply([{ ...row, patch: { done: true } }]);
    expect(version()).toBe(2);
    await ws.sync();
    expect(version()).toBe(2);
    await ws.stop();
  });

  /** A server that answers the next requests as told. */
  function scripted(answers: unknown[]): WorkspaceSync {
    const request = async () => {
      const next = answers.shift();
      if (next instanceof Error) throw next;
      return next;
    };
    return new WorkspaceSync({ request } as unknown as UnifiedAI, "ws");
  }
  const listed = (id: string, syncId: number, metadata: object) => ({
    ...row,
    id,
    metadata,
    version: 1,
    deleted: false,
    syncId,
    createdAt: 1,
    updatedAt: 1,
    hasBlob: false,
  });
  const nothing = { records: [], cursor: "c", hasMore: false };

  test("a first load that broke off is begun anew, also when the database was restored since", async () => {
    const ws = scripted([
      {
        records: [listed("a", 9, { title: "undone by the restore" })],
        cursor: "p",
        complete: false,
      },
      new Error("offline"),
      { records: [listed("a", 4, { title: "restored" })], cursor: "c", complete: true },
      nothing,
    ]);
    await expect(ws.sync()).rejects.toThrow("offline");
    await ws.sync();
    expect(ws.collection(NS, COL).get("a")?.metadata).toEqual({ title: "restored" });
    await ws.stop();
  });

  test("a batch answered in part: only what the feed then brings is there", async () => {
    const ws = scripted([
      { records: [], cursor: "c", complete: true },
      nothing,
      { results: [{ ...row, id: "a", syncId: 1, version: 1 }] },
      { records: [listed("a", 1, { n: 1 })], cursor: "c", hasMore: false },
    ]);
    await ws.sync();
    await ws.apply(["a", "b"].map((id) => ({ ...row, id, patch: { n: 1 } })));
    await ws.sync();
    const rows = ws.collection(NS, COL).list();
    expect(rows.map((r) => [r.id, r.metadata, r.version])).toEqual([["a", { n: 1 }, 1]]);
    await ws.stop();
  });
});

describe("sdk.sync — listWorkspaces (discovery)", () => {
  test("returns the caller's workspaces with id, name, kind, role", async () => {
    const server = new FakeSyncServer();
    server.registerWorkspace("ws-personal", { name: "Personal", kind: "personal", role: "owner" });
    server.registerWorkspace("ws-team", { name: "Acme", kind: "team", role: "member" });

    const list = await makeSdk(server).sync.listWorkspaces();
    expect(list).toContainEqual({
      id: "ws-personal",
      name: "Personal",
      kind: "personal",
      role: "owner",
    });
    expect(list).toContainEqual({ id: "ws-team", name: "Acme", kind: "team", role: "member" });
    expect(list).toHaveLength(2);
  });
});

describe("sdk.sync — head + filtered delta", () => {
  const seedChat = (server: FakeSyncServer) =>
    server.seed("w1", [
      {
        ns: "chat",
        collection: "messages",
        id: "m1",
        metadata: { conversationId: "c1", content: "big" },
      },
      { ns: "notes", collection: "notes", id: "n1", metadata: { title: "x" } },
    ]);

  test("head is a cursor from which a delta sees only what came after", async () => {
    const server = new FakeSyncServer();
    seedChat(server);
    const sdk = makeSdk(server);
    const cursor = await sdk.sync.head("w1");
    expect((await sdk.sync.delta("w1", { cursor })).records).toEqual([]);

    server.applyOps("w1", [
      { ns: "chat", collection: "conversations", id: "c2", patch: { title: "t" } },
    ]);
    const page = await sdk.sync.delta("w1", { cursor });
    expect(page.records.map((r) => r.id)).toEqual(["c2"]);
    expect((await sdk.sync.delta("w1", { cursor: page.cursor })).records).toEqual([]);
  });

  test("ns narrows, thin drops the payload, tombstones have no conversationId", async () => {
    const server = new FakeSyncServer();
    const sdk = makeSdk(server);
    const cursor = await sdk.sync.head("w1");
    seedChat(server);

    const all = await sdk.sync.delta("w1", { cursor });
    expect(all.records.map((r) => r.id)).toEqual(["m1", "n1"]);

    const chat = await sdk.sync.delta("w1", { cursor, ns: "chat", thin: true });
    expect(chat.records.map((r) => [r.id, r.metadata])).toEqual([["m1", { conversationId: "c1" }]]);

    server.applyOps("w1", [{ ns: "chat", collection: "messages", id: "m1", delete: true }]);
    const gone = await sdk.sync.delta("w1", { cursor: chat.cursor, ns: "chat", thin: true });
    expect(gone.records.map((r) => [r.id, r.deleted, r.metadata])).toEqual([["m1", true, {}]]);
  });

  test("a bumped epoch answers 409", async () => {
    const server = new FakeSyncServer();
    const sdk = makeSdk(server);
    const cursor = await sdk.sync.head("w1");
    server.bumpEpoch("w1");
    await expect(sdk.sync.delta("w1", { cursor })).rejects.toMatchObject({ status: 409 });
  });
});
