// Cloud saves of one record go out one at a time, a second apart, newest value
// only. See CloudStorageBackend's `lanes`.
import { describe, expect, test } from "bun:test";
import { UnifiedAI } from "../../src/core/client";
import { CloudStorageBackend } from "../../src/resources/storage/cloud";

interface Doc extends Record<string, unknown> {
  id: string;
  n: number;
}

/** A server that records every /put-v2 (with when it arrived) and every /delete. */
function server(opts: { failFirst?: boolean; delayMs?: number } = {}) {
  const puts: Array<{
    id: string;
    n: number;
    versioned: boolean;
    at: number;
    expectVersion?: number;
  }> = [];
  const order: string[] = [];
  let version = 0;
  let failed = false;
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname.replace("/api/v1/storage", "");
    const b = JSON.parse(String(init?.body ?? "{}"));
    const json = (v: unknown, status = 200) =>
      new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
    if (path === "/delete") {
      order.push("delete");
      return json({ deleted: true });
    }
    if (path !== "/put-v2") return json({});
    puts.push({
      id: b.id,
      n: b.metadata.n,
      versioned: b.versioned,
      at: Date.now(),
      expectVersion: b.expectVersion,
    });
    order.push(`put:${b.metadata.n}`);
    if (b.expectVersion !== undefined && b.expectVersion !== version) {
      return json({ error: "version_conflict", code: "version_conflict" }, 409);
    }
    if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
    if (opts.failFirst && !failed) {
      failed = true;
      return json({ message: "no" }, 400);
    }
    return json({ id: b.id, version: ++version, updatedAt: Date.now() });
  }) as unknown as typeof fetch;
  const sdk = new UnifiedAI({
    apiUrl: "https://example.test",
    fetch: fakeFetch,
    token: "t",
    appId: "a",
  });
  const ns = sdk.storage.namespace();
  return {
    puts,
    order,
    docs: ns.collection<Doc>("docs", { key: "id" }),
    versions: ns.collection<Doc>("versions", { key: "id", versioned: true }),
  };
}

describe("cloud storage saves, one record", () => {
  test("a burst sends the first value at once and then only the newest", async () => {
    const s = server();
    const refs = await Promise.all([1, 2, 3, 4, 5].map((n) => s.docs.put({ id: "d", n })));
    expect(s.puts.map((p) => p.n)).toEqual([1, 5]);
    expect(s.puts[1]!.at - s.puts[0]!.at).toBeGreaterThanOrEqual(990);
    // 2, 3 and 4 were replaced by 5, so they report the save that was sent.
    expect(refs.map((r) => r.version)).toEqual([1, 2, 2, 2, 2]);
  });

  test("a value put while a save is on the wire is sent after it, never beside it", async () => {
    const s = server({ delayMs: 50 });
    const first = s.docs.put({ id: "d", n: 1 });
    await new Promise((r) => setTimeout(r, 10));
    const second = s.docs.put({ id: "d", n: 2 });
    expect(s.puts.length).toBe(1);
    expect((await first).version).toBe(1);
    expect((await second).version).toBe(2);
    expect(s.puts.map((p) => p.n)).toEqual([1, 2]);
  });

  test("different records do not wait for each other", async () => {
    const s = server();
    const started = Date.now();
    await Promise.all([
      s.docs.put({ id: "a", n: 1 }),
      s.docs.put({ id: "b", n: 2 }),
      s.docs.put({ id: "c", n: 3 }),
    ]);
    expect(s.puts.length).toBe(3);
    expect(Date.now() - started).toBeLessThan(500);
  });

  test("a failed save rejects its callers and the next save still goes out", async () => {
    const s = server({ failFirst: true });
    await expect(s.docs.put({ id: "d", n: 1 })).rejects.toBeDefined();
    expect((await s.docs.put({ id: "d", n: 2 })).version).toBe(1);
    expect(s.puts.map((p) => p.n)).toEqual([1, 2]);
  });

  test("every save of a versioned record is sent", async () => {
    const s = server();
    await Promise.all([1, 2, 3].map((n) => s.versions.put({ id: "v", n })));
    expect(s.puts.map((p) => p.n)).toEqual([1, 2, 3]);
  });

  test("a conditional save is sent as written, and a stale one rejects with conflict", async () => {
    const s = server();
    const [first, second] = await Promise.allSettled([
      s.docs.put({ id: "d", n: 1 }, { expectVersion: 0 }),
      s.docs.put({ id: "d", n: 2 }, { expectVersion: 0 }),
    ]);
    expect(first).toMatchObject({ status: "fulfilled", value: { version: 1 } });
    expect(second).toMatchObject({ status: "rejected", reason: { code: "conflict" } });
    expect(s.puts.map((p) => [p.n, p.expectVersion])).toEqual([
      [1, 0],
      [2, 0],
    ]);
    expect((await s.docs.put({ id: "d", n: 3 }, { expectVersion: 1 })).version).toBe(2);
  });

  test("a delete waits for a save that is still queued", async () => {
    const s = server();
    void s.docs.put({ id: "d", n: 1 });
    void s.docs.put({ id: "d", n: 2 });
    await s.docs.delete("d");
    expect(s.order).toEqual(["put:1", "put:2", "delete"]);
  });
});

interface WireBody {
  metadata?: { n: { a: number }; pad?: string };
  version?: number;
  blobB64?: string;
}

/** A server that records every write as it arrives, and holds the first until `release()`. */
function held() {
  const wire: Array<{ path: string; body: WireBody }> = [];
  let release: (status?: number) => void = () => {};
  const gate = new Promise<number>((r) => {
    release = (status = 200) => r(status);
  });
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname.replace("/api/v1/storage", "");
    const gzipped = new Headers(init?.headers).get("content-encoding") === "gzip";
    const raw = new Uint8Array(await new Response(init?.body).arrayBuffer());
    const text = new TextDecoder().decode(gzipped ? Bun.gunzipSync(raw) : raw);
    wire.push({ path, body: JSON.parse(text) });
    const version = wire.length;
    const status = version === 1 ? await gate : 200;
    return new Response(JSON.stringify({ id: "d", version, updatedAt: 1, message: "no" }), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  const sdk = new UnifiedAI({
    apiUrl: "https://example.test",
    fetch: fakeFetch,
    token: "t",
    appId: "a",
    retry: false,
  });
  const ns = sdk.storage.namespace();
  return {
    sdk,
    wire,
    release: (status?: number) => release(status),
    /** `path:value` of every request, in the order they arrived. */
    log: () =>
      wire.map((w) => `${w.path.slice(1)}:${w.body.metadata?.n.a ?? w.body.version ?? ""}`),
    docs: ns.collection<Nested>("docs", { key: "id" }),
    versions: ns.collection<Nested>("versions", { key: "id", versioned: true }),
  };
}

interface Nested extends Record<string, unknown> {
  id: string;
  // Nested: the facade copies only the top level of a record.
  n: { a: number };
}

/** Long enough for a put to reach its lane. */
const tick = () => new Promise((r) => setTimeout(r, 5));

describe("cloud storage saves, call order and call-time values", () => {
  for (const [kind, expected] of [
    ["versions", ["put-v2:1", "put-v2:2", "revert:7", "put-v2:3"]],
    ["docs", ["put-v2:1", "put-v2:2", "revert:7", "put-v2:3"]],
  ] as const) {
    test(`a revert takes its turn among the saves (${kind})`, async () => {
      const s = held();
      const col = s[kind];
      const all = [col.put({ id: "d", n: { a: 1 } })];
      await tick();
      all.push(col.put({ id: "d", n: { a: 2 } }));
      await tick();
      all.push(col.revert("d", 7));
      await tick();
      all.push(col.put({ id: "d", n: { a: 3 } }));
      await tick();
      expect(s.log()).toEqual(["put-v2:1"]);
      s.release();
      await Promise.all(all);
      expect(s.log()).toEqual([...expected]);
    });
  }

  for (const [kind, expected] of [
    ["versions", ["put-v2:1", "put-v2:2", "put-v2:3"]],
    ["docs", ["put-v2:1", "put-v2:3"]],
  ] as const) {
    test(`a waiting save keeps the value it was called with (${kind})`, async () => {
      const s = held();
      const doc = { id: "d", n: { a: 1 } };
      const all = [s[kind].put(doc)];
      await tick();
      for (const a of [2, 3]) {
        doc.n.a = a;
        all.push(s[kind].put(doc));
        await tick();
      }
      doc.n.a = 99;
      s.release();
      await Promise.all(all);
      expect(s.log()).toEqual([...expected]);
    });
  }

  test("put() and patch() read their argument before the caller's next line", async () => {
    const s = held();
    const doc = { id: "d", n: { a: 1 } };
    const all = [s.versions.put(doc)];
    for (const a of [2, 3]) {
      doc.n = { a }; // no wait in between
      all.push(s.versions.put(doc));
    }
    doc.n = { a: 99 };
    s.release();
    await Promise.all(all);
    expect(s.log()).toEqual(["put-v2:1", "put-v2:2", "put-v2:3"]);
  });

  test("the backend reads a request before put() returns, compressed or not", async () => {
    const s = held();
    const backend = new CloudStorageBackend(s.sdk);
    const metadata = { n: { a: 1 }, pad: "" };
    const blob = new Uint8Array([1]);
    const req = { ns: "a", collection: "c", id: "d", metadata, versioned: true };
    const all = [backend.put(req)];
    for (const pad of ["", "x".repeat(20_000)]) {
      metadata.n.a++;
      metadata.pad = pad;
      blob[0] = metadata.n.a;
      all.push(backend.put({ ...req, blob, blobEncoding: "binary" }));
    }
    metadata.n.a = 99;
    blob[0] = 99;
    await tick();
    s.release();
    await Promise.all(all);
    expect(s.log()).toEqual(["put-v2:1", "put-v2:2", "put-v2:3"]);
    expect(s.wire.slice(1).map((w) => w.body.blobB64)).toEqual(["Ag==", "Aw=="]);
    expect(s.wire[2]?.body.metadata?.pad).toHaveLength(20_000);
  });

  for (const kind of ["versions", "docs"] as const) {
    test(`a failed save rejects only its own caller; the rest go out in order (${kind})`, async () => {
      const s = held();
      const col = s[kind];
      const first = col.put({ id: "d", n: { a: 1 } });
      // Not `expect().rejects` yet: bun blocks on it, and the release is below.
      const failed = first.catch((err: unknown) => err);
      await tick();
      const rest = [col.put({ id: "d", n: { a: 2 } })];
      await tick();
      rest.push(col.revert("d", 7));
      await tick();
      rest.push(col.put({ id: "d", n: { a: 3 } }));
      await tick();
      s.release(400);
      expect(await failed).toMatchObject({ status: 400 });
      expect((await Promise.all(rest)).map((r) => r.version)).toEqual([2, 3, 4]);
      expect(s.log()).toEqual(["put-v2:1", "put-v2:2", "revert:7", "put-v2:3"]);
    });
  }
});
