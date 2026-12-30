import { describe, expect, test } from "bun:test";
import {
  AccessNeededError,
  ForbiddenError,
  type ItemRef,
  UnifiedAI,
  buildHttpError,
} from "../../src";

const REF: ItemRef = { app: "plugins/wb", type: "board", id: "a/b", workspaceId: "ws" };
const ITEM = "/api/v1/items/ws/plugins%2Fwb/board/a%2Fb";

/** A client whose every call is recorded and answered by `answer`. */
function client(answer: (path: string) => Response | unknown = () => ({})) {
  const calls: { method: string; path: string; body: unknown; type: string | null }[] = [];
  const sdk = new UnifiedAI({
    apiUrl: "https://api.test",
    token: "t",
    retry: false,
    fetch: (async (url: string, init: RequestInit) => {
      const path = url.replace("https://api.test", "");
      const headers = new Headers(init.headers);
      calls.push({
        method: init.method ?? "GET",
        path,
        body: typeof init.body === "string" ? JSON.parse(init.body) : init.body,
        type: headers.get("content-type"),
      });
      const out = answer(path);
      return out instanceof Response ? out : Response.json(out);
    }) as unknown as typeof fetch,
  });
  return { sdk, calls };
}

describe("sdk.items", () => {
  test("each call reaches its route with its body", async () => {
    const { sdk, calls } = client((path) =>
      path.endsWith("/access") ? { people: [] } : { picture: "abc" },
    );
    await sdk.items.list({ app: "docs", scope: "shared", limit: 5, before: 9, q: "a b" });
    await sdk.items.get(REF);
    await sdk.items.text(REF);
    await sdk.items.rename(REF, "New");
    await sdk.items.remove(REF);
    await sdk.items.edit(REF, [{ op: "append", text: "x" }], { expectSeq: 3 });
    await sdk.items.access.list(REF);
    await sdk.items.access.search(REF, "ana r");
    await sdk.items.access.set(REF, "u/1", "viewer");
    await sdk.items.access.remove(REF, "u/1");
    const id = await sdk.items.addPicture(REF, new Blob(["x"], { type: "image/png" }));
    expect(id).toBe("abc");
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /api/v1/items?app=docs&scope=shared&limit=5&before=9&q=a+b",
      `GET ${ITEM}`,
      `GET ${ITEM}/text`,
      `PATCH ${ITEM}`,
      `DELETE ${ITEM}`,
      `POST ${ITEM}/edits`,
      `GET ${ITEM}/access`,
      `GET ${ITEM}/access/people?q=ana+r`,
      `PUT ${ITEM}/access/u%2F1`,
      `DELETE ${ITEM}/access/u%2F1`,
      `POST ${ITEM}/pictures`,
    ]);
    expect(calls[3]?.body).toEqual({ title: "New" });
    expect(calls[5]?.body).toEqual({ edits: [{ op: "append", text: "x" }], expectSeq: 3 });
    expect(calls[8]?.body).toEqual({ role: "viewer" });
    expect(calls[10]?.type).toBe("image/png");
  });

  test("thumb and picture come back as Blobs", async () => {
    const { sdk, calls } = client(
      () => new Response("png!", { headers: { "content-type": "image/png" } }),
    );
    const thumb = await sdk.items.thumb(REF);
    const picture = await sdk.items.picture(REF, "abc");
    expect([thumb.type, await thumb.text(), picture.type]).toEqual([
      "image/png",
      "png!",
      "image/png",
    ]);
    expect(calls.map((c) => c.path)).toEqual([`${ITEM}/thumb`, `${ITEM}/pictures/abc`]);
  });
});

describe("sdk.memories and sdk.appAccess", () => {
  test("routes and bodies", async () => {
    const { sdk, calls } = client((path) => (path.endsWith("/search") ? { memories: [] } : []));
    expect(await sdk.memories.search("tea", { limit: 3 })).toEqual([]);
    await sdk.memories.suggest({ text: "likes tea", ref: REF });
    expect(await sdk.appAccess.list()).toEqual([]);
    await sdk.appAccess.approve("plugins/wb", ["items", "chat"], { itemTypes: [] });
    await sdk.appAccess.turnOff("plugins/wb");
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /api/v1/memories/search",
      "POST /api/v1/memories/suggest",
      "GET /api/v1/app-access",
      "PUT /api/v1/app-access/plugins%2Fwb",
      "DELETE /api/v1/app-access/plugins%2Fwb",
    ]);
    expect(calls[0]?.body).toEqual({ query: "tea", limit: 3 });
    expect(calls[1]?.body).toEqual({ text: "likes tea", ref: REF });
    expect(calls[3]?.body).toEqual({ scopes: ["items", "chat"], itemTypes: [] });
  });
});

describe("AccessNeededError", () => {
  test("403 access_needed carries the scope, and is a ForbiddenError", async () => {
    const { sdk } = client(() =>
      Response.json({ code: "access_needed", scope: "memory.read" }, { status: 403 }),
    );
    const err = await sdk.memories.search("x").catch((e) => e);
    expect(err).toBeInstanceOf(AccessNeededError);
    expect(err).toBeInstanceOf(ForbiddenError);
    expect([err.code, err.scope, err.status]).toEqual(["access_needed", "memory.read", 403]);
  });

  test("a binary route throws it too; other 403s do not", async () => {
    const { sdk } = client(() =>
      Response.json({ code: "access_needed", scope: "app.read:docs" }, { status: 403 }),
    );
    await expect(sdk.items.thumb(REF)).rejects.toBeInstanceOf(AccessNeededError);
    expect(buildHttpError("m", 403, { code: "access_needed" })).not.toBeInstanceOf(
      AccessNeededError,
    );
    expect(buildHttpError("m", 403, { code: "nope", scope: "x" })).not.toBeInstanceOf(
      AccessNeededError,
    );
  });
});

describe("sdk.projects.addLink", () => {
  test("an item goes by its address alone, the whole of it", async () => {
    const { sdk, calls } = client();
    await sdk.projects.addLink("p/1", { item: { ...REF, fragment: { page: 2 } } });
    await sdk.projects.addLink("p/1", { item: REF, label: "Plan", role: "primary" });
    expect(calls.map((c) => [c.method, c.path, c.body])).toEqual([
      ["POST", "/api/v1/projects/p%2F1/links", { item: REF }],
      ["POST", "/api/v1/projects/p%2F1/links", { item: REF, label: "Plan", role: "primary" }],
    ]);
  });

  test("the two forms can't be mixed", () => {
    const { sdk } = client();
    const add = (input: Parameters<typeof sdk.projects.addLink>[1]) => input;
    // @ts-expect-error an item takes no collection
    add({ item: REF, collection: "boards" });
    // @ts-expect-error nor a target of its own
    add({ item: REF, targetApp: "docs", targetKind: "object", artifactType: "document" });
    // @ts-expect-error nor a snapshot
    add({ item: REF, snapshot: { content: "x" } });
    // @ts-expect-error one of the two is needed
    add({ label: "x" });
    expect(
      add({ targetApp: "docs", targetKind: "file", path: "a", artifactType: "file" }).item,
    ).toBeUndefined();
  });
});
