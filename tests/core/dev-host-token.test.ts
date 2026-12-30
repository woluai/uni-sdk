// An app on its own site keeps its sign-in through an outage, and lets go of it when refused.
import { afterAll, beforeEach, expect, test } from "bun:test";

const KEY = "unifiedai.dev-oauth.dev-app";
const store = new Map<string, string>();
const storage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
};
const g = globalThis as Record<string, unknown>;
const before = {
  location: g.location,
  localStorage: g.localStorage,
  sessionStorage: g.sessionStorage,
  fetch: g.fetch,
  history: g.history,
};
let went = "";
g.location = {
  origin: "https://docs.test",
  href: "https://docs.test/#/doc/w1/d1",
  pathname: "/",
  search: "",
  assign: (u: string) => (went = u),
};
g.localStorage = g.sessionStorage = storage;
const { devToken, getSdk } = await import("../../src/app/dev-host-api");
afterAll(() => void Object.assign(g, before));

beforeEach(() => {
  went = "";
  store.clear();
  store.set(
    KEY,
    JSON.stringify({
      access_token: "a",
      refresh_token: "r",
      token_type: "Bearer",
      expires_in: 1,
      expires_at: 0,
    }),
  );
});

test("an outage is not a sign-out", async () => {
  for (const answer of [
    async () => new Response("", { status: 502 }),
    async () => new Response("", { status: 429 }),
    async () => Promise.reject(new TypeError("offline")),
  ]) {
    g.fetch = answer;
    await expect(devToken()).rejects.toThrow();
    expect(store.has(KEY)).toBe(true);
    expect(went).toBe("");
  }
});

test("a refused refresh signs in again", async () => {
  g.fetch = async () => new Response("", { status: 400 });
  void devToken();
  await Bun.sleep(20);
  expect(store.has(KEY)).toBe(false);
  expect(went).toContain("client_id=");
});

/** Answers by path; a token is good until it is in `dead`. */
function server(dead: Set<string>, refresh: () => Response) {
  const seen: string[] = [];
  g.fetch = async (url: string, init: RequestInit) => {
    if (String(url).includes("/oauth/token")) return refresh();
    const auth = new Headers(init.headers).get("authorization") ?? "";
    seen.push(auth);
    return dead.has(auth)
      ? new Response("{}", { status: 401 })
      : Response.json({ user: { id: "u" } });
  };
  return seen;
}
const good = (access_token: string) => ({
  access_token,
  refresh_token: "r",
  user_id: "u",
  client_id: "c",
  expires_at: 4e9,
});

test("a refused token that has not run out is renewed; when it can't be, an app may keep its page", async () => {
  store.set(KEY, JSON.stringify(good("a")));
  const seen = server(new Set(["Bearer a"]), () => Response.json(good("b")));
  await getSdk().users.me();
  expect(seen).toEqual(["Bearer a", "Bearer b"]);
  expect(went).toBe("");

  // Turned off: half a minute on, neither the token nor a new one.
  const now = Date.now;
  Date.now = () => now() + 60_000;
  let signIn = () => {};
  const keep = (e: Event) => {
    e.preventDefault();
    signIn = (e as CustomEvent).detail.signIn;
  };
  addEventListener("unified:signed-out", keep);
  try {
    server(new Set(["Bearer b"]), () => new Response("{}", { status: 400 }));
    await expect(getSdk().users.me()).rejects.toMatchObject({ status: 401 });
    expect([went, store.has(KEY)]).toEqual(["", false]);
    signIn();
    await Bun.sleep(20);
    expect(went).toContain("client_id=");
  } finally {
    Date.now = now;
    removeEventListener("unified:signed-out", keep);
  }
});

test("signing in comes back to the address it started from; declining stays there", async () => {
  let at = "";
  g.history = { replaceState: (_: unknown, __: string, u: string) => (at = u) };
  for (const answer of ["code=1", "error=access_denied"]) {
    store.clear();
    went = "";
    Object.assign(g.location as object, { pathname: "/", search: "" });
    void devToken().catch(() => {});
    await Bun.sleep(20);
    const state = new URL(went).searchParams.get("state");
    went = "";
    Object.assign(g.location as object, {
      pathname: "/callback",
      search: `?${answer}&state=${state}`,
    });
    g.fetch = async () => Response.json(good("new"));
    const back = await import(`../../src/app/dev-host-api?${answer}`);
    if (answer.startsWith("code")) expect(await back.devToken()).toBe("new");
    else await expect(back.devToken()).rejects.toMatchObject({ status: 401 });
    expect([at, went]).toEqual(["https://docs.test/#/doc/w1/d1", ""]);
  }
});
