// What a cloud save and read put on the wire: text blobs as text, large bodies
// gzipped, a record and its blob in one trip, and what happens on an older gateway.
import { describe, expect, test } from "bun:test";
import { UnifiedAI } from "../../src/core/client";

interface Doc extends Record<string, unknown> {
  id: string;
  title?: string;
  data?: string | Uint8Array;
}

interface Call {
  path: string;
  gzipped: boolean;
  bytes: number;
  body: Record<string, unknown>;
}

type Reply = { status?: number; json: unknown };

function client(reply: (call: Call) => Reply | Promise<Reply>) {
  const calls: Call[] = [];
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = new Uint8Array(await new Response(init?.body).arrayBuffer());
    const gzipped = new Headers(init?.headers).get("content-encoding") === "gzip";
    const call = {
      path: new URL(String(input)).pathname.replace("/api/v1/storage", ""),
      gzipped,
      bytes: raw.length,
      body: JSON.parse(new TextDecoder().decode(gzipped ? Bun.gunzipSync(raw) : raw)),
    };
    expect(new Headers(init?.headers).get("content-type")).toBe("application/json");
    calls.push(call);
    const { status = 200, json } = await reply(call);
    return new Response(JSON.stringify(json), { status });
  }) as unknown as typeof fetch;
  const sdk = new UnifiedAI({
    apiUrl: "https://example.test",
    fetch: fakeFetch,
    token: "t",
    appId: "a",
    retry: false,
  });
  const docs = sdk.storage.namespace().collection<Doc>("docs", { key: "id", blob: "data" });
  return { calls, docs, sdk };
}

const ref = (version = 1): Reply => ({ json: { id: "d", version, updatedAt: 1 } });
const noRoute: Reply = { status: 404, json: { status: "NOT_FOUND", message: "NOT_FOUND" } };
const long = "héllo 🙂 ".repeat(5000);

describe("saves", () => {
  test("a large text blob goes out as text in a gzipped body", async () => {
    const { calls, docs } = client(() => ref());
    await docs.put({ id: "d", title: "T", data: long });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      path: "/put-v2",
      gzipped: true,
      body: { id: "d", metadata: { id: "d", title: "T" }, blobText: long, blobEncoding: "utf8" },
    });
    expect(calls[0]!.bytes).toBeLessThan(long.length / 10);
  });

  test("bytes go out as base64, and a small body is not compressed", async () => {
    const { calls, docs } = client(() => ref());
    await docs.put({ id: "d", data: new Uint8Array([1, 2, 3]) });
    await docs.put({ id: "e", title: "no blob" });
    expect(calls.map((c) => c.gzipped)).toEqual([false, false]);
    expect(calls[0]!.body).toMatchObject({ blobB64: "AQID", blobEncoding: "binary" });
    expect(Object.keys(calls[1]!.body).sort()).toEqual([
      "collection",
      "id",
      "metadata",
      "ns",
      "versioned",
    ]);
  });

  test("a gateway without /put-v2 gets the old body, and is asked only once", async () => {
    const { calls, docs } = client((c) => (c.path === "/put-v2" ? noRoute : ref()));
    await docs.put({ id: "d", data: "text" });
    await docs.put({ id: "e", data: "more" });
    expect(calls.map((c) => c.path)).toEqual(["/put-v2", "/put", "/put"]);
    expect(calls[1]!.body).toMatchObject({ blobB64: btoa("text"), blobEncoding: "utf8" });
  });

  test("a refused save is not sent again the old way", async () => {
    const { calls, docs } = client(() => ({ status: 413, json: { code: "metadata_too_large" } }));
    await expect(docs.put({ id: "d", data: "text" })).rejects.toMatchObject({ status: 413 });
    expect(calls).toHaveLength(1);
  });

  test("saves of a versioned record go out one by one, in order", async () => {
    let open = 0;
    const { calls, sdk } = client(async (c) => {
      expect(++open).toBe(1);
      await Bun.sleep(5);
      open--;
      return ref(c.body.metadata ? 1 : 2);
    });
    const docs = sdk.storage
      .namespace()
      .collection<Doc>("v", { key: "id", blob: "data", versioned: true });
    // The first is far slower to compress than the last.
    await Promise.all([long, "two", "three"].map((data) => docs.put({ id: "d", data })));
    expect(calls.map((c) => c.body.blobText)).toEqual([long, "two", "three"]);
  });
});

describe("reads", () => {
  const record = { id: "d", metadata: { id: "d" }, version: 1, hasBlob: true };

  test("a record and its blob come in one trip", async () => {
    const text = client(() => ({
      json: { record: { ...record, blobEncoding: "utf8" }, blobText: long },
    }));
    expect(await text.docs.get("d")).toEqual({ id: "d", data: long });
    expect(text.calls.map((c) => [c.path, c.body.includeBlob])).toEqual([["/get", true]]);
    const bytes = client(() => ({
      json: { record: { ...record, blobEncoding: "binary" }, blobB64: "AQID" },
    }));
    expect(await bytes.docs.get("d")).toEqual({ id: "d", data: new Uint8Array([1, 2, 3]) });
    expect(bytes.calls).toHaveLength(1);
  });

  test("an empty text blob reads back as an empty string", async () => {
    const { docs } = client(() => ({
      json: { record: { ...record, blobEncoding: "utf8" }, blobText: "" },
    }));
    expect(await docs.get("d")).toEqual({ id: "d", data: "" });
  });

  test("a blob the answer left out is read on its own, as from an older gateway", async () => {
    const { calls, docs } = client((c) => ({
      json:
        c.path === "/get"
          ? { record: { ...record, blobEncoding: "utf8" } }
          : { blobB64: btoa("late") },
    }));
    expect(await docs.get("d")).toEqual({ id: "d", data: "late" });
    expect(calls.map((c) => c.path)).toEqual(["/get", "/read-blob"]);
  });

  test("a collection without a blob field does not ask for one", async () => {
    const { calls, sdk } = client(() => ({ json: { record: { ...record, hasBlob: false } } }));
    await sdk.storage.namespace().collection<Doc>("plain", { key: "id" }).get("d");
    expect(calls[0]!.body.includeBlob).toBeUndefined();
  });
});

describe("patch", () => {
  test("sends only the fields, and returns null for a record that is not there", async () => {
    const { calls, docs } = client((c) =>
      c.body.id === "d" ? ref(4) : { status: 404, json: { code: "record_not_found" } },
    );
    expect(await docs.patch("d", { title: null })).toMatchObject({ version: 4 });
    expect(calls[0]).toMatchObject({ path: "/patch", body: { id: "d", patch: { title: null } } });
    expect(await docs.patch("gone", { title: "x" })).toBeNull();
  });

  test("a gateway without the route is an error, not a missing record", async () => {
    const { docs } = client(() => noRoute);
    await expect(docs.patch("d", { title: "x" })).rejects.toMatchObject({ status: 404 });
  });

  test("refuses the key and the blob field", async () => {
    const { calls, docs } = client(() => ref());
    await expect(docs.patch("d", { id: "e" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(docs.patch("d", { data: "x" })).rejects.toMatchObject({ code: "invalid_input" });
    expect(calls).toHaveLength(0);
  });

  test("goes out between the saves it was called between", async () => {
    const { calls, docs } = client(async () => {
      await Bun.sleep(5);
      return ref();
    });
    await Promise.all([
      docs.put({ id: "d", title: "1" }),
      docs.patch("d", { title: "2" }),
      docs.put({ id: "d", title: "3" }),
    ]);
    expect(calls.map((c) => c.path)).toEqual(["/put-v2", "/patch", "/put-v2"]);
    expect(calls.at(-1)!.body.metadata).toMatchObject({ title: "3" });
  });
});
