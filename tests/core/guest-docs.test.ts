import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import { type ItemRef, type ItemRole, UnifiedAI } from "../../src";
import { bindYDoc } from "../../src/yjs";

const REF: ItemRef = { app: "docs", type: "document", id: "d 1", workspaceId: "theirs" };
const TYPE = { collection: "documents" };
const enc = (s: string) => new TextEncoder().encode(s);

/** unified-api as one guest sees it: their role, the item's log and its socket. */
function server(start: ItemRole | null) {
  const state = {
    role: start as ItemRole | null,
    /** Refuses the log while still answering for the item. */
    logRefused: false,
    requests: [] as string[],
    sockets: [] as FakeSocket[],
  };

  class FakeSocket {
    readyState = 0;
    sent: Record<string, unknown>[] = [];
    onmessage: ((e: { data: string }) => void) | null = null;
    onclose: ((e: { code: number }) => void) | null = null;
    constructor(readonly url: string) {
      state.sockets.push(this);
      setTimeout(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.receive({ type: "hello", clientId: `c${state.sockets.length}` });
      }, 0);
    }
    send(text: string) {
      this.sent.push(JSON.parse(text));
    }
    receive(frame: unknown) {
      this.onmessage?.({ data: JSON.stringify(frame) });
    }
    close(code = 1000) {
      this.readyState = 3;
      setTimeout(() => this.onclose?.({ code }), 0);
    }
  }

  const fetch = (async (url: string, init: RequestInit) => {
    const { pathname } = new URL(url);
    state.requests.push(`${init.method ?? "GET"} ${pathname}`);
    if (!state.role || (state.logRefused && pathname.startsWith("/api/v1/sync/"))) {
      return Response.json({ code: "forbidden" }, { status: 403 });
    }
    if (pathname.startsWith("/api/v1/items/")) return Response.json({ role: state.role });
    return Response.json({ seq: 0, snapshotSeq: 0, snapshot: null, updates: [] });
  }) as unknown as typeof globalThis.fetch;

  const sdk = new UnifiedAI({ apiUrl: "https://api.test", token: "t", retry: false, fetch });
  const open = () =>
    sdk.sync.openItem(REF, TYPE, { webSocket: FakeSocket as unknown as typeof WebSocket });
  return { state, open, last: () => state.sockets.at(-1)! };
}

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const DOC = { ns: "docs", collection: "documents", id: "d 1" };

describe("sdk.sync.openItem", () => {
  test("a guest gets a socket for that one item; the owner the workspace's", async () => {
    for (const role of ["editor", "owner"] as const) {
      const s = server(role);
      const doc = await s.open();
      await doc.load();
      await tick();
      const url = new URL(s.last().url);
      expect(url.pathname).toBe("/api/v1/sync/theirs/live");
      expect(url.searchParams.get("item")).toBe(role === "owner" ? null : "docs/document/d%201");
      expect([doc.role, doc.readOnly, doc.ref]).toEqual([role, false, DOC]);
      expect(s.last().sent[0]).toEqual({ type: "join", doc: DOC });
      doc.close();
    }
  });

  test("a viewer is read-only before anything is sent", async () => {
    const s = server("viewer");
    const doc = await s.open();
    await doc.load();
    await tick();
    expect(doc.readOnly).toBe(true);
    await expect(doc.append(enc("x"))).rejects.toMatchObject({ code: "read_only" });
    await expect(doc.snapshot(enc("x"), 0)).rejects.toMatchObject({ code: "read_only" });
    expect(s.last().sent.filter((f) => f.type === "update")).toEqual([]);
    expect(s.state.requests.filter((r) => r.startsWith("POST"))).toEqual([]);
    doc.close();
  });

  test("bindYDoc: a viewer seeds and stores nothing, and is told so", async () => {
    const s = server("viewer");
    const doc = await s.open();
    const ydoc = new Y.Doc();
    const errors: unknown[] = [];
    const binding = await bindYDoc(doc, ydoc, {
      seed: (scratch) => scratch.getText("html").insert(0, "seed"),
      onError: (e) => errors.push((e as { code?: string }).code),
    });
    expect(ydoc.getText("html").toString()).toBe("");
    ydoc.getText("html").insert(0, "typed");
    await binding.flush();
    expect(errors).toEqual(["read_only"]);
    expect(s.state.requests.filter((r) => r.startsWith("POST"))).toEqual([]);
    binding.unbind();
    doc.close();
  });

  test("a read_only nack turns an editor into a viewer", async () => {
    const s = server("editor");
    const doc = await s.open();
    const seen: string[] = [];
    doc.onAccess((a) => seen.push(a));
    await doc.load();
    await tick();
    const sent = doc.append(enc("x")).catch((e) => e.code);
    const frame = s.last().sent.find((f) => f.type === "update")!;
    s.last().receive({ type: "nack", doc: DOC, ref: frame.ref, code: "read_only" });
    expect(await sent).toBe("read_only");
    expect([doc.role, doc.readOnly, seen]).toEqual(["viewer", true, ["viewer"]]);
    doc.close();
  });

  test("presence carries the server's name for each person", async () => {
    const s = server("editor");
    const doc = await s.open();
    await doc.load();
    await tick();
    const user = { id: "u2", name: "Sam" };
    s.last().receive({ type: "presence", doc: DOC, clientId: "c9", userId: "u2", user, state: 1 });
    expect(doc.presence()).toEqual([{ clientId: "c9", userId: "u2", user, state: 1 }]);
    doc.close();
  });

  test("removed (4403): closed for good, pending writes rejected, no reconnect", async () => {
    const s = server("editor");
    const doc = await s.open();
    const seen: string[] = [];
    doc.onAccess((a) => seen.push(a));
    await doc.load();
    await tick();
    const pending = doc.append(enc("x")).catch((e) => e.code);
    s.state.role = null;
    s.last().close(4403);
    expect(await pending).toBe("access_ended");
    expect([doc.ended, doc.readOnly, seen, doc.presence()]).toEqual([true, true, ["ended"], []]);
    await expect(doc.append(enc("y"))).rejects.toMatchObject({ code: "access_ended" });
    const requests = s.state.requests.length;
    await tick(1300); // past the first reconnect delay
    expect(s.state.sockets).toHaveLength(1);
    expect(s.state.requests).toHaveLength(requests);
  });

  test("a dropped socket reconnects and reads the role again", async () => {
    const s = server("editor");
    const doc = await s.open();
    await doc.load();
    await tick();
    s.state.role = "viewer";
    s.last().close(1006);
    await tick(1300);
    expect(s.state.sockets).toHaveLength(2);
    expect([doc.role, doc.ended]).toEqual(["viewer", false]);
    doc.close();
  });

  test("removed while offline: the refused read ends it and reconnecting stops", async () => {
    const s = server("editor");
    const doc = await s.open();
    await doc.load();
    await tick();
    s.state.role = null;
    s.last().close(1006);
    await tick(10);
    // The append goes over HTTP, is refused, and the item is asked for again.
    await expect(doc.append(enc("x"))).rejects.toMatchObject({ status: 403 });
    await tick(1300);
    expect([doc.ended, s.state.sockets.length]).toEqual([true, 1]);
  });

  test("refused at open or at load leaves no socket behind", async () => {
    const gone = server(null);
    await expect(gone.open()).rejects.toMatchObject({ status: 403 });
    expect(gone.state.sockets).toHaveLength(0);

    const half = server("editor");
    half.state.logRefused = true;
    const doc = await half.open();
    await expect(doc.load()).rejects.toMatchObject({ status: 403 });
    await tick(1300);
    expect(half.state.sockets.length).toBeLessThanOrEqual(1);
    expect(half.state.sockets.every((w) => w.readyState === 3)).toBe(true);
  });
});
