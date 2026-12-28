// A query asked again brings only the rows that changed, and never another account's.
import { describe, expect, test } from "bun:test";
import { bytesToBase64Url } from "../../src/core/_internal/base64";
import { UnifiedAI } from "../../src/core/client";

interface Memory extends Record<string, unknown> {
  id: string;
  text: string;
  tags?: string[];
}

const jwt = (sub: string, n = 0) =>
  ["{}", JSON.stringify({ sub, n }), "sig"]
    .map((part) => bytesToBase64Url(new TextEncoder().encode(part)))
    .join(".");

/** One account's rows as the server has them: each write takes the workspace's next sync id. */
class Rows {
  epoch = 1;
  private n = 0;
  rows: { syncId: number; record: { id: string; metadata: Memory; version: number } }[] = [];
  put(id: string, text: string) {
    this.drop(id);
    const metadata = { id, text, tags: ["a"] };
    this.rows.push({ syncId: ++this.n, record: { id, metadata, version: 1 } });
    this.rows.sort((a, b) => (a.record.id < b.record.id ? -1 : 1));
  }
  drop(id: string) {
    this.rows = this.rows.filter((r) => r.record.id !== id);
  }
}

interface Held {
  epoch?: number;
  syncIds: number[];
}
interface Call {
  held: Held | undefined;
  query: Record<string, unknown>;
  bytes: number;
  answer: { records?: unknown[]; same?: true };
}

/** `/query-v2` as unified-api answers it (modules/storage/service.ts queryHeld). */
function api(accounts: Record<string, Rows>, first: string) {
  const calls: Call[] = [];
  const at = {
    token: first,
    refused: null as string | null,
    /** Something between that puts the rows of an answer in a plain page. */
    plain: false,
    before: async () => {},
  };
  const fetch = (async (_url: string, init: RequestInit) => {
    await at.before();
    const token = String(new Headers(init.headers).get("authorization")).slice(7);
    if (token === at.refused) return new Response("{}", { status: 401 });
    const { held, query } = JSON.parse(String(init.body)) as Pick<Call, "held" | "query">;
    const { rows, epoch } = accounts[token]!;
    const limit = (query.limit as number | undefined) ?? 1000;
    const from = query.after ? rows.findIndex((r) => r.record.id > String(query.after)) : 0;
    const page = rows.slice(from, from + limit);
    const next = rows.length > from + limit ? { nextCursor: page.at(-1)!.record.id } : {};
    const ids = page.map((r) => r.syncId);
    const known = held?.epoch === epoch ? held.syncIds : null;
    const records = page
      .filter((r) => !known?.includes(r.syncId))
      .map((r) => ({ ...r.record, ...(held ? { syncId: r.syncId } : {}) }));
    const answer =
      !held || at.plain
        ? { records, ...next }
        : known && JSON.stringify(known) === JSON.stringify(ids)
          ? { epoch, same: true as const, ...next }
          : { epoch, syncIds: ids, records, ...next };
    const text = JSON.stringify(answer);
    calls.push({ held, query, bytes: text.length, answer });
    return new Response(text);
  }) as unknown as typeof globalThis.fetch;
  const sdk = new UnifiedAI({
    apiUrl: "https://example.test",
    fetch,
    token: () => at.token,
    appId: "memory",
    retry: false,
  });
  const memories = sdk.storage.namespace().collection<Memory>("memories", { key: "id" });
  return { calls, at, memories, last: () => calls.at(-1)! };
}

const texts = (rows: Memory[]) => rows.map((r) => `${r.id}:${r.text}`);
const ada = jwt("ada");
const ben = jwt("ben");

describe("a query asked again", () => {
  test("985 rows unchanged cost a few bytes, one changed and one gone bring one row", async () => {
    const rows = new Rows();
    const id = (i: number) => `m${String(i).padStart(4, "0")}`;
    for (let i = 0; i < 985; i++) rows.put(id(i), "x".repeat(1800));
    const { memories, last, calls } = api({ [ada]: rows }, ada);
    const all = await memories.query({ limit: 990 });
    expect(all).toHaveLength(985);
    expect(last().held).toEqual({ syncIds: [] });
    expect(last().bytes).toBeGreaterThan(1_700_000);

    expect(await memories.query({ limit: 990 })).toEqual(all);
    expect(last().answer.same).toBe(true);
    expect(last().bytes).toBeLessThan(100);

    rows.put(id(3), "new");
    rows.drop(id(7));
    const now = await memories.query({ limit: 990 });
    expect(last().answer.records).toHaveLength(1);
    expect(texts(now)).toEqual(texts(rows.rows.map((r) => r.record.metadata)));
    expect(calls).toHaveLength(3);
  });

  test("each query and each page of it is held by itself", async () => {
    const rows = new Rows();
    for (const id of ["a", "b", "c", "d", "e"]) rows.put(id, "1");
    const { memories, calls } = api({ [ada]: rows }, ada);
    const walk = async () => {
      const first = await memories.page({ limit: 2 });
      const second = await memories.page({ limit: 2, after: first.nextCursor! });
      return texts([...first.items, ...second.items]);
    };
    expect(await walk()).toEqual(["a:1", "b:1", "c:1", "d:1"]);
    rows.put("d", "2");
    expect(await walk()).toEqual(["a:1", "b:1", "c:1", "d:2"]);
    expect(calls.map((c) => c.answer.records?.length ?? "same")).toEqual([2, 2, "same", 1]);
    await memories.query({ where: { text: "1" } });
    expect(calls.at(-1)!.held).toEqual({ syncIds: [] });
  });

  test("what a caller does to a row it was given stays with that caller", async () => {
    const rows = new Rows();
    rows.put("a", "1");
    const { memories, last } = api({ [ada]: rows }, ada);
    for (let i = 0; i < 2; i++) (await memories.query())[0]!.tags!.push("mine");
    expect((await memories.query())[0]!.tags).toEqual(["a"]);
    expect(last().answer.same).toBe(true);
  });

  test("after a restore the numbers held count for nothing", async () => {
    const rows = new Rows();
    rows.put("a", "now");
    const { memories } = api({ [ada]: rows }, ada);
    await memories.query();
    const old = new Rows();
    old.put("a", "then");
    Object.assign(rows, { rows: old.rows, epoch: 2 });
    expect(texts(await memories.query())).toEqual(["a:then"]);
  });

  test("an answer that no longer says what it left out is asked for again, whole", async () => {
    const rows = new Rows();
    for (const id of ["a", "b"]) rows.put(id, "1");
    const { memories, at, calls } = api({ [ada]: rows }, ada);
    await memories.query();
    at.plain = true; // as the desktop's proxy does once a row is kept on the computer
    rows.put("b", "2");
    expect(texts(await memories.query())).toEqual(["a:1", "b:2"]);
    expect(calls.map((c) => c.held?.syncIds.length)).toEqual([0, 2, 0]);
    // From then on nothing is held, so one request is enough again.
    expect(texts(await memories.query())).toEqual(["a:1", "b:2"]);
    expect(calls).toHaveLength(4);
  });
});

describe("another account", () => {
  /** Both have a row with sync id 1 in epoch 1. */
  const two = () => {
    const [hers, his] = [new Rows(), new Rows()];
    hers.put("a", "hers");
    his.put("a", "his");
    return { [ada]: hers, [ben]: his };
  };

  test("is never shown the rows held for the one before", async () => {
    const { memories, at, last } = api(two(), ada);
    expect(texts(await memories.query())).toEqual(["a:hers"]);
    at.token = ben;
    expect(texts(await memories.query())).toEqual(["a:his"]);
    expect(last().held).toEqual({ syncIds: [] });
    at.token = ada;
    expect(texts(await memories.query())).toEqual(["a:hers"]);
    expect(last().held).toEqual({ syncIds: [] });
  });

  test("not when it signs in between a 401 and the retry", async () => {
    const { memories, at, calls } = api(two(), ada);
    await memories.query();
    at.refused = ada;
    at.before = async () => void (at.token = ben);
    expect(texts(await memories.query())).toEqual(["a:his"]);
    expect(calls.at(-1)!.held).toEqual({ syncIds: [] });
  });

  test("not when it signs in while an answer is on its way", async () => {
    const { memories, at } = api(two(), ada);
    let arrive = () => {};
    at.before = () => new Promise((r) => (arrive = r));
    const hers = memories.query();
    await Bun.sleep(1);
    const release = arrive;
    at.token = ben;
    at.before = async () => {};
    expect(texts(await memories.query())).toEqual(["a:his"]);
    release();
    expect(texts(await hers)).toEqual(["a:hers"]);
    expect(texts(await memories.query())).toEqual(["a:his"]);
  });

  test("a new token of the same person still names what is held", async () => {
    const accounts = two();
    const later = jwt("ada", 2);
    accounts[later] = accounts[ada]!;
    const { memories, at, last } = api(accounts, ada);
    await memories.query();
    at.token = later;
    expect(texts(await memories.query())).toEqual(["a:hers"]);
    expect(last().answer.same).toBe(true);
  });

  test("behind a token that doesn't say whose it is, nothing is held", async () => {
    const accounts = { "launch-secret": two()[ada]! };
    const { memories, last } = api(accounts, "launch-secret");
    expect(texts(await memories.query())).toEqual(["a:hers"]);
    accounts["launch-secret"] = two()[ben]!; // the desktop signed someone else in
    expect(texts(await memories.query())).toEqual(["a:his"]);
    expect(last().held).toBeUndefined();
  });
});
