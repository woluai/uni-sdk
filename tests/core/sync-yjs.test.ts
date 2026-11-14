import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import { UnifiedAI } from "../../src/core/client";
import { FakeSyncServer } from "../../src/testing";
import { bindYDoc } from "../../src/yjs";

const DOC = { ns: "docs", collection: "documents", id: "d1" };

function open(server: FakeSyncServer) {
  const sdk = new UnifiedAI({
    apiUrl: server.baseUrl,
    token: "t",
    fetch: server.fetch as unknown as typeof fetch,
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
});
