import { describe, expect, test } from "bun:test";
import { signInWithBrowser } from "../../src";
import { UnifiedAI } from "../../src/node";

const tokens = (access: string) => ({
  access_token: access,
  refresh_token: `r-${access}`,
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  user_id: "u",
  client_id: "app",
});

/** A browser that always says yes, and remembers where it was sent. */
function browser() {
  const opened: URL[] = [];
  return {
    opened,
    openUrl: (url: string) => void opened.push(new URL(url)),
    loopback: {
      start: async () => ({
        redirectUri: "http://127.0.0.1:1/callback",
        waitForCode: async () => "code",
      }),
      stop: async () => {},
    },
  };
}

describe("asking for a scope", () => {
  test("signInWithBrowser sends it space separated, and nothing without one", async () => {
    const b = browser();
    const ask = {
      clientId: "app",
      authorizeUrl: "https://wolu.test/oauth/authorize",
      tokenUrl: "https://wolu.test/token",
      fetch: (async () => Response.json(tokens("a"))) as unknown as typeof fetch,
      openUrl: b.openUrl,
      loopback: b.loopback,
    };
    await signInWithBrowser(ask);
    await signInWithBrowser({ ...ask, scope: ["memory.read", "app.read:docs"] });
    expect(b.opened.map((u) => u.searchParams.get("scope"))).toEqual([
      null,
      "memory.read app.read:docs",
    ]);
  });

  test("requestAccess signs in again with the scope and the next call carries on", async () => {
    const b = browser();
    const kept = new Map([["app", tokens("old")]]);
    const bearers: string[] = [];
    const sdk = new UnifiedAI({
      appId: "app",
      apiUrl: "https://api.test",
      retry: false,
      openUrl: b.openUrl,
      loopback: b.loopback,
      keychain: {
        get: async (id) => kept.get(id) ?? null,
        set: async (id, t) => void kept.set(id, t),
        clear: async (id) => void kept.delete(id),
      },
      fetch: (async (url: string, init: RequestInit) => {
        if (url.endsWith("/oauth/token")) return Response.json(tokens("new"));
        const bearer = new Headers(init.headers).get("authorization")!;
        bearers.push(bearer);
        return bearer === "Bearer new"
          ? Response.json({ memories: [] })
          : Response.json({ code: "access_needed", scope: "memory.read" }, { status: 403 });
      }) as unknown as typeof fetch,
    });
    const err = await sdk.memories.search("x").catch((e) => e);
    expect(err.scope).toBe("memory.read");
    await sdk.requestAccess([err.scope]);
    expect(await sdk.memories.search("x")).toEqual([]);
    expect(b.opened[0]?.searchParams.get("scope")).toBe("memory.read");
    expect(bearers).toEqual(["Bearer old", "Bearer new"]);
    expect(kept.get("app")?.access_token).toBe("new");
    await sdk.signOut().catch(() => {});
  });

  test("declining leaves the session as it was", async () => {
    const sdk = new UnifiedAI({
      appId: "app",
      keychain: { get: async () => tokens("old"), set: async () => {}, clear: async () => {} },
      openUrl: () => {},
      loopback: {
        start: async () => ({
          redirectUri: "http://127.0.0.1:1/callback",
          waitForCode: async () => {
            throw new Error("declined");
          },
        }),
        stop: async () => {},
      },
    });
    await sdk.bootstrap();
    await expect(sdk.requestAccess(["memory.read"])).rejects.toThrow("declined");
    expect(await sdk.accessToken()).toBe("old");
  });

  test("with a host token there is nothing to ask through", async () => {
    await expect(new UnifiedAI({ token: "t" }).requestAccess(["chat"])).rejects.toMatchObject({
      code: "not_implemented",
    });
  });
});
