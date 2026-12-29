// A big query that is repeated: only the rows that changed are sent, and what the caller gets is
// what the server has, whatever happened in between.
import { describe, expect, test } from "bun:test";
import { UnifiedAI } from "../../src/core/client";
import { HeldPages } from "../../src/resources/storage/heldPages";

interface Note extends Record<string, unknown> {
  id: string;
  text: string;
}
interface Row {
  id: string;
  metadata: Note;
  syncId: number;
}
interface Ask {
  collection: string;
  query: { after?: string; limit?: number; where?: { value: string }[] };
  held?: { epoch?: string; syncIds: number[] };
}

/** unified-api's `/query-v2`, one workspace per token, each counting its rows from 1. */
function server() {
  const spaces = new Map<string, { rows: Row[]; last: number; epoch: string }>();
  const space = (token: string) => {
    const known = spaces.get(token) ?? { rows: [], last: 0, epoch: `${token}:1` };
    spaces.set(token, known);
    return known;
  };
  const state = {
    token: "ann",
    old: false,
    /** Something in between that passes on the rows of an answer and nothing else. */
    bare: false,
    /** This token is refused, once the server is asked. */
    refused: null as string | null,
    asks: [] as Ask[],
    /** Records sent by each answer. */
    sent: [] as number[],
    before: undefined as undefined | (() => Promise<void> | void),
    space,
    put(id: string, text: string, token?: string): void {
      const s = space(token ?? state.token);
      const row = { id, metadata: { id, text }, syncId: ++s.last };
      s.rows = [...s.rows.filter((r) => r.id !== id), row].sort((a, b) => (a.id < b.id ? -1 : 1));
    },
    remove(id: string): void {
      const s = space(state.token);
      s.rows = s.rows.filter((r) => r.id !== id);
    },
  };
  const fetch = (async (_: RequestInfo | URL, init?: RequestInit) => {
    const raw = init?.body;
    const text =
      typeof raw === "string"
        ? raw
        : await new Response(
            new Response(raw as BodyInit).body?.pipeThrough(new DecompressionStream("gzip")),
          ).text();
    const ask = JSON.parse(text) as Ask;
    state.asks.push(ask);
    const token = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "") ?? "";
    if (token === state.refused) {
      const signIn = state.before;
      state.before = undefined;
      await signIn?.();
      return new Response("{}", { status: 401 });
    }
    const { rows: all, epoch } = space(token);
    const one = ask.query.where?.[0]?.value;
    const rows = one === undefined ? all : all.filter((r) => r.id === one);
    const from = ask.query.after ? rows.findIndex((r) => r.id === ask.query.after) + 1 : 0;
    const page = rows.slice(from, from + 100);
    const next = rows.length > from + 100 ? { nextCursor: page[page.length - 1]?.id } : {};
    const syncIds = page.map((r) => r.syncId);
    const known = ask.held?.epoch === epoch ? ask.held.syncIds : [];
    const plain = page.map(({ syncId: _id, ...r }) => r);
    const fresh = page.filter((r) => !known.includes(r.syncId));
    const same = page.length > 0 && JSON.stringify(known) === JSON.stringify(syncIds);
    const answer =
      state.old || !ask.held
        ? { records: plain, ...next }
        : same
          ? { epoch, same: true, ...next }
          : { epoch, syncIds, records: fresh, ...next };
    const between = "records" in answer ? { records: answer.records, ...next } : { records: [] };
    state.sent.push("records" in answer ? (answer.records?.length ?? 0) : 0);
    const now = state.before;
    state.before = undefined;
    await now?.();
    return Response.json(state.bare ? between : answer);
  }) as unknown as typeof globalThis.fetch;
  const sdk = new UnifiedAI({
    apiUrl: "https://example.test",
    fetch,
    token: () => state.token,
    appId: "notes",
  });
  const notes = sdk.storage.namespace().collection<Note>("notes", { key: "id" });
  const has = (token = state.token) => space(token).rows.map((r) => r.metadata);
  return Object.assign(state, { notes, has });
}

const BIG = "a memory ".repeat(200);
const id = (n: number) => `n${String(n).padStart(3, "0")}`;
function filled(count = 80) {
  const s = server();
  for (let n = 0; n < count; n++) s.put(id(n), `${n} ${BIG}`);
  return s;
}

describe("a big query that is repeated", () => {
  test("brings nothing when nothing changed, and only what did when something did", async () => {
    const s = filled();
    expect(await s.notes.query()).toEqual(s.has());
    expect(await s.notes.query()).toEqual(s.has());
    s.put(id(3), "changed");
    s.put("n0035", "new, in the middle");
    s.remove(id(7));
    expect(await s.notes.query()).toEqual(s.has());
    s.remove(id(3));
    s.put(id(3), "made again");
    expect(await s.notes.query()).toEqual(s.has());
    expect(await s.notes.query()).toEqual(s.has());
    expect(s.sent).toEqual([80, 0, 2, 1, 0]);
  });

  test("goes on page by page", async () => {
    const s = filled(250);
    expect(await s.notes.query()).toEqual(s.has());
    s.put(id(120), "changed");
    expect(await s.notes.query()).toEqual(s.has());
    expect(s.sent).toEqual([100, 100, 50, 0, 1, 0]);
  });

  test("is not changed by a caller that changes what it was given", async () => {
    const s = filled();
    for (const note of await s.notes.query()) note.text = "mine";
    for (const note of await s.notes.query()) note.text = "mine";
    expect(await s.notes.query()).toEqual(s.has());
  });

  test("never mixes two accounts, though their rows have the same numbers", async () => {
    const s = filled();
    for (let n = 0; n < 80; n++) s.put(id(n), `bob's ${n} ${BIG}`, "bob");
    await s.notes.query();
    s.token = "bob";
    expect(await s.notes.query()).toEqual(s.has("bob"));
    s.token = "ann";
    expect(await s.notes.query()).toEqual(s.has("ann"));
    // Nothing of the one before was kept.
    expect(s.sent).toEqual([80, 80, 80]);
  });

  test("is asked for whole when another answer came in between", async () => {
    const s = filled();
    await s.notes.query();
    // This answer is about the ids of the first; by the time it is here, the second has replaced them.
    s.before = async () => {
      s.put(id(1), "changed");
      await s.notes.query();
    };
    const [late] = await Promise.all([s.notes.query()]);
    expect(late).toEqual(s.has());
    expect(s.asks.map((a) => !a.held)).toEqual([false, false, false, true]);
  });

  test("is read whole from a server that does not know `held`", async () => {
    const s = filled();
    s.old = true;
    expect(await s.notes.query()).toEqual(s.has());
    expect(await s.notes.query()).toEqual(s.has());
    expect([s.sent, s.asks[1]?.held]).toEqual([[80, 80], { syncIds: [] }]);
  });

  test("another query starts with nothing held", async () => {
    const s = filled();
    await s.notes.query();
    expect(await s.notes.query({ where: { id: id(3) } })).toEqual(s.has().slice(3, 4));
    expect(s.asks[1]?.held).toEqual({ syncIds: [] });
    await s.notes.query();
    expect(s.sent).toEqual([80, 1, 0]);
  });

  test("holds nothing of before a restore, though the numbers are the same", async () => {
    const s = filled();
    await s.notes.query();
    const space = s.space("ann");
    space.rows = space.rows.map((r) => ({ ...r, metadata: { id: r.id, text: `then ${BIG}` } }));
    space.epoch = "ann:2";
    expect(await s.notes.query()).toEqual(s.has());
    expect(await s.notes.query()).toEqual(s.has());
    expect(s.sent).toEqual([80, 80, 0]);
  });

  test("is asked for whole when an answer does not say which rows it left out", async () => {
    const s = filled();
    await s.notes.query();
    s.bare = true; // as the desktop's proxy does once a row is kept on the computer
    s.put(id(2), "changed");
    expect(await s.notes.query()).toEqual(s.has());
    // From then on nothing is named, so one request is enough again.
    expect(await s.notes.query()).toEqual(s.has());
    expect(s.asks.map((a) => a.held?.syncIds.length)).toEqual([0, 80, undefined, 0]);
  });
});

describe("a big query while the sign-in changes", () => {
  function two() {
    const s = filled();
    for (let n = 0; n < 80; n++) s.put(id(n), `bob's ${n} ${BIG}`, "bob");
    return s;
  }

  test("someone else signs in between a 401 and the retry", async () => {
    const s = two();
    await s.notes.query();
    s.refused = "ann";
    s.before = () => {
      s.token = "bob";
    };
    expect(await s.notes.query()).toEqual(s.has("bob"));
    expect(await s.notes.query()).toEqual(s.has("bob"));
    expect(s.sent).toEqual([80, 80, 0]);
  });

  test("someone else signs in while an answer is on its way", async () => {
    const s = two();
    s.before = async () => {
      s.token = "bob";
      expect(await s.notes.query()).toEqual(s.has("bob"));
    };
    expect(await s.notes.query()).toEqual(s.has("ann"));
    expect(await s.notes.query()).toEqual(s.has("bob"));
  });

  test("an answer that needs rows no longer held is asked for again, by whoever is signed in", async () => {
    const s = two();
    await s.notes.query();
    s.before = async () => {
      s.token = "bob";
      await s.notes.query();
    };
    expect(await s.notes.query()).toEqual(s.has("bob"));
  });

  test("a new token of the same person still uses what is held", async () => {
    const s = two();
    await s.notes.query();
    const { rows, last, epoch } = s.space("ann");
    Object.assign(s.space("ann, later"), { rows, last, epoch });
    s.token = "ann, later";
    expect(await s.notes.query()).toEqual(s.has("ann"));
    expect(s.sent).toEqual([80, 0]);
  });

  test("the person behind one and the same token changes", async () => {
    const s = two();
    await s.notes.query();
    const bobs = s.has("bob");
    Object.assign(s.space("ann"), s.space("bob"));
    expect(await s.notes.query()).toEqual(bobs);
    expect(s.sent).toEqual([80, 80]);
  });
});

test("only big pages are held, the oldest go first, and one too big is not held at all", () => {
  const pages = new HeldPages(400_000);
  const take = (key: string, chars: number, syncId = 1) => {
    const row = { id: "a", metadata: { t: "x".repeat(chars) }, syncId } as never;
    pages.take(key, pages.ask(key), { epoch: "e", syncIds: [syncId], records: [row] });
  };
  const held = () => ["small", "huge", "a", "b", "c"].filter((k) => pages.ask(k).epoch);
  take("small", 1_000);
  take("huge", 250_000);
  take("a", 150_000);
  take("b", 150_000);
  expect(held()).toEqual(["a", "b"]);
  pages.ask("a");
  take("c", 150_000);
  expect(held()).toEqual(["a", "c"]);
  // One that has grown too big does not stay as it was.
  take("a", 250_000, 2);
  expect(held()).toEqual(["c"]);
  // A row that is named but neither sent nor held: the page is not whole.
  const short = { epoch: "e", syncIds: [1, 9], records: [] };
  expect(pages.take("c", pages.ask("c"), short)).toBeNull();
  // Another account, or a restored workspace.
  pages.take("small", pages.ask("small"), { epoch: "f", syncIds: [], records: [] });
  expect(held()).toEqual([]);
});
