import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  type Action,
  ActionError,
  type ActionHandlerOptions,
  createActionHandler,
  write,
} from "../../src/server";

// A stand-in for Wolu: a key pair, its JWKS, and the signed request.
const b64url = (data: ArrayBuffer | Uint8Array | string) =>
  Buffer.from(data as Uint8Array).toString("base64url");

async function makeKey(kid: string) {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid };
  return { kid, privateKey: pair.privateKey, jwk };
}
type Key = Awaited<ReturnType<typeof makeKey>>;

let wolu: ReturnType<typeof Bun.serve>;
let key: Key;
let stranger: Key;
let baseUrl: string;
const seen: { path: string; auth: string | null; body: unknown }[] = [];
let jwksFetches = 0;

beforeAll(async () => {
  key = await makeKey("k1");
  stranger = await makeKey("k1"); // same id, another key: a forger
  wolu = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/.well-known/jwks.json") {
        jwksFetches += 1;
        return Response.json({ keys: [key.jwk] });
      }
      const body = req.method === "POST" ? await req.json() : null;
      seen.push({ path: url.pathname + url.search, auth: req.headers.get("authorization"), body });
      if (url.pathname === "/api/v1/storage/get") {
        const { id } = body as { id: string };
        const metadata = id === "gone" ? { deletedAt: "x" } : { title: "Groceries" };
        if (id === "new") return Response.json({ record: null });
        return Response.json({ record: { id, metadata, version: 7 } });
      }
      if (url.pathname === "/api/v1/storage/query-v2") {
        return Response.json({
          records: [{ id: "a", metadata: { n: 1 }, version: 3 }],
          nextCursor: "c",
        });
      }
      return Response.json({ code: "forbidden" }, { status: 403 });
    },
  });
  baseUrl = `http://127.0.0.1:${wolu.port}`;
});
afterAll(() => wolu.stop(true));

let ran = 0;
const actions: Record<string, Action> = {
  add: {
    description: "add",
    effect: "edit",
    params: {
      type: "object",
      properties: { id: { type: "string", minLength: 1 }, n: { type: "integer" } },
      required: ["id"],
      additionalProperties: false,
    },
    async run(args, { data, userId }) {
      ran += 1;
      const list = await data.get("lists", args.id);
      if (!list) throw new ActionError("No such list", "no_list");
      return {
        result: { userId, title: list.title },
        writes: [write.patch("lists", args.id, { n: args.n })],
      };
    },
  },
  pages: {
    description: "pages",
    effect: "read",
    params: { type: "object" },
    run: async (_args, { data }) => ({
      result: await data.list("lists", { where: [{ field: "n", op: "gt", value: 0 }], limit: 1 }),
    }),
  },
  boom: {
    description: "boom",
    effect: "read",
    params: { type: "object" },
    run: () => {
      throw new Error("secret detail");
    },
  },
};

const handler = (options: Partial<ActionHandlerOptions> = {}) =>
  createActionHandler({ app: "todo", actions, baseUrl, ...options });

interface Tamper {
  signer?: Key;
  header?: Record<string, unknown>;
  claims?: Record<string, unknown>;
  body?: Record<string, unknown>;
  /** Change the bytes after they were signed. */
  alter?: (body: string) => string;
}

let n = 0;
async function signed(action: string, args: unknown, t: Tamper = {}): Promise<Request> {
  const id = `req-${++n}`;
  const body = JSON.stringify({
    id,
    app: "todo",
    action,
    args,
    user: { id: "pair-1" },
    api: { baseUrl, token: "ro-token" },
    sentAt: Date.now(),
    ...t.body,
  });
  const signer = t.signer ?? key;
  const now = Math.floor(Date.now() / 1000);
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  const head = b64url(
    JSON.stringify({ alg: "ES256", kid: signer.kid, typ: "wolu-action+jwt", ...t.header }),
  );
  const claims = b64url(
    JSON.stringify({
      iss: "wolu",
      aud: "app:todo",
      jti: id,
      iat: now,
      exp: now + 60,
      sha256: Buffer.from(hash).toString("hex"),
      ...t.claims,
    }),
  );
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    signer.privateKey,
    new TextEncoder().encode(`${head}.${claims}`),
  );
  return new Request("https://app.test/actions", {
    method: "POST",
    headers: { "wolu-signature": `${head}.${claims}.${b64url(signature)}` },
    body: t.alter ? t.alter(body) : body,
  });
}

const answer = async (res: Response) => ({ status: res.status, ...(await res.json()) });

describe("createActionHandler", () => {
  test("runs a signed request: read-only data client, then writes in the answer", async () => {
    seen.length = 0;
    const res = await handler()(await signed("add", { id: "l1", n: 2 }));
    expect(await answer(res)).toEqual({
      status: 200,
      result: { userId: "pair-1", title: "Groceries" },
      writes: [{ collection: "lists", id: "l1", patch: { n: 2 }, expectVersion: 7 }],
    });
    expect(seen).toEqual([
      {
        path: "/api/v1/storage/get",
        auth: "Bearer ro-token",
        body: { ns: "todo", collection: "lists", id: "l1" },
      },
    ]);
  });

  test("a write names the version its record was read at, and only then", async () => {
    const run: Action["run"] = async (_args, { data }) => {
      await data.get("lists", "new");
      await data.get("lists", "gone");
      await data.list("lists");
      return {
        writes: ["new", "gone", "a", "unread"].map((id) => write.replace("lists", id, {})),
      };
    };
    const copy: Action = { description: "", effect: "edit", params: { type: "object" }, run };
    const res = await handler({ actions: { copy } })(await signed("copy", {}));
    const { writes } = (await res.json()) as { writes: { id: string; expectVersion?: number }[] };
    expect(writes.map((w) => [w.id, w.expectVersion])).toEqual([
      ["new", 0],
      ["gone", 7],
      ["a", 3],
      ["unread", undefined],
    ]);
  });

  test("list leaves deleted records out and hands back the cursor", async () => {
    seen.length = 0;
    const res = await handler()(await signed("pages", {}));
    expect(await answer(res)).toEqual({
      status: 200,
      result: { records: [{ n: 1, id: "a" }], next: "c" },
    });
    expect(seen[0]?.body).toEqual({
      ns: "todo",
      collection: "lists",
      query: {
        limit: 1,
        where: [
          { field: "n", op: "gt", value: 0 },
          { field: "deletedAt", op: "exists", value: false },
        ],
      },
    });
  });

  const now = () => Math.floor(Date.now() / 1000);
  const refused: [string, () => Tamper][] = [
    ["forged with another key", () => ({ signer: stranger })],
    ["unknown key id", () => ({ header: { kid: "k9" } })],
    ["no signature algorithm", () => ({ header: { alg: "none" } })],
    ["a sign-in token's type", () => ({ header: { typ: "JWT" } })],
    ["another issuer", () => ({ claims: { iss: "eve" } })],
    ["another app's audience", () => ({ claims: { aud: "app:docs" } })],
    ["expired", () => ({ claims: { exp: now() - 120 } })],
    ["good for too long", () => ({ claims: { exp: now() + 3600 } })],
    ["no expiry", () => ({ claims: { exp: undefined } })],
    ["altered body", () => ({ alter: (b) => b.replace('"l1"', '"l2"') })],
    ["a body id that is not the signed one", () => ({ body: { id: "other" } })],
    ["a body for another app", () => ({ body: { app: "docs" } })],
  ];
  for (const [name, tamper] of refused) {
    test(`refuses: ${name}`, async () => {
      ran = 0;
      const res = await handler()(await signed("add", { id: "l1" }, tamper()));
      expect(await answer(res)).toMatchObject({ status: 401, code: "bad_signature" });
      expect(ran).toBe(0);
    });
  }

  test("refuses a request with no signature, without reading its body", async () => {
    const request = new Request("https://app.test", { method: "POST", body: "x" });
    expect((await handler()(request)).status).toBe(401);
    expect(request.bodyUsed).toBe(false);
  });

  test("refuses a repeated request", async () => {
    ran = 0;
    const handle = handler();
    const request = await signed("add", { id: "l1" });
    const again = request.clone();
    expect((await handle(request)).status).toBe(200);
    expect(await answer(await handle(again))).toMatchObject({
      status: 409,
      code: "repeated_request",
    });
    expect(ran).toBe(1);
  });

  test("a shared replay store refuses a repeat on another instance", async () => {
    const ids = new Set<string>();
    const replayStore = {
      add: async (id: string) => {
        if (ids.has(id)) return false;
        ids.add(id);
        return true;
      },
    };
    const request = await signed("add", { id: "l1" });
    const again = request.clone();
    expect((await handler({ replayStore })(request)).status).toBe(200);
    expect((await handler({ replayStore })(again)).status).toBe(409);
  });

  test("validates the arguments before the action runs", async () => {
    ran = 0;
    const handle = handler();
    for (const args of [{}, { id: "" }, { id: 1 }, { id: "a", n: 1.5 }, { id: "a", x: 1 }, []]) {
      const res = await handle(await signed("add", args));
      expect(await answer(res)).toMatchObject({ status: 400, code: "invalid_args" });
    }
    expect(ran).toBe(0);
  });

  test("unknown actions, prototype names included, and other methods", async () => {
    for (const name of ["nope", "constructor", "__proto__"]) {
      expect((await handler()(await signed(name, {}))).status).toBe(404);
    }
    expect((await handler()(new Request("https://app.test"))).status).toBe(405);
  });

  test("an ActionError is told to the person; any other error is not", async () => {
    const handle = handler();
    const refusal = await handle(await signed("add", { id: "gone" }));
    expect(await answer(refusal)).toEqual({
      status: 200,
      result: { refused: "No such list", code: "no_list" },
    });
    const log = console.error;
    console.error = () => {};
    try {
      const failed = await answer(await handle(await signed("boom", {})));
      expect(failed).toEqual({ status: 500, code: "action_failed", message: "action_failed" });
    } finally {
      console.error = log;
    }
  });

  test("keys are fetched once and forged key ids do not fetch again", async () => {
    jwksFetches = 0;
    const handle = handler();
    await handle(await signed("pages", {}));
    await handle(await signed("pages", {}));
    for (let i = 0; i < 5; i++) {
      await handle(await signed("pages", {}, { header: { kid: `forged-${i}` } }));
    }
    expect(jwksFetches).toBe(1);
  });

  test("503 when Wolu's keys can't be fetched", async () => {
    const log = console.error;
    console.error = () => {};
    try {
      const handle = handler({ baseUrl: `${baseUrl}/nowhere` });
      expect((await handle(await signed("pages", {}))).status).toBe(503);
    } finally {
      console.error = log;
    }
  });

  test("a schema Wolu would not take fails at startup", () => {
    const bad: Action = { ...actions.pages!, params: { type: "object", pattern: "x" } };
    expect(() => handler({ actions: { bad } })).toThrow(/"pattern" isn't supported/);
  });
});
