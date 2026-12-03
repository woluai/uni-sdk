// Cloud saves of one record go out one at a time, a second apart, newest value
// only. See CloudStorageBackend's `lanes`.
import { describe, expect, test } from "bun:test";
import { UnifiedAI } from "../../src/core/client";

interface Doc extends Record<string, unknown> {
  id: string;
  n: number;
}

/** A server that records every /put-v2 (with when it arrived) and every /delete. */
function server(opts: { failFirst?: boolean; delayMs?: number } = {}) {
  const puts: Array<{ id: string; n: number; versioned: boolean; at: number }> = [];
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
    puts.push({ id: b.id, n: b.metadata.n, versioned: b.versioned, at: Date.now() });
    order.push(`put:${b.metadata.n}`);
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

  test("a delete waits for a save that is still queued", async () => {
    const s = server();
    void s.docs.put({ id: "d", n: 1 });
    void s.docs.put({ id: "d", n: 2 });
    await s.docs.delete("d");
    expect(s.order).toEqual(["put:1", "put:2", "delete"]);
  });
});
