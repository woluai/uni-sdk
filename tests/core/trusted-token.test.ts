import { describe, expect, test } from "bun:test";
import type { SessionEvent } from "../../src/core/session";
import { UnifiedAI, UnifiedAIAuthError, UnifiedError } from "../../src/index";

// Exercises the browser-safe UnifiedAI directly from source. These tests
// stand alone — they do not require a build artifact.

describe("browser UnifiedAI (trusted-token mode)", () => {
  test("bootstrap is a no-op when token is supplied", async () => {
    const sdk = new UnifiedAI({ token: "abc" });
    await expect(sdk.bootstrap()).resolves.toBeUndefined();
  });

  test("bootstrap rejects with not_implemented when no token configured", async () => {
    const sdk = new UnifiedAI();
    await expect(sdk.bootstrap()).rejects.toBeInstanceOf(UnifiedError);
    await expect(sdk.bootstrap()).rejects.toMatchObject({ code: "not_implemented" });
  });

  test("identity throws when not in a subclass", () => {
    const sdk = new UnifiedAI({ token: "abc" });
    expect(() => sdk.identity()).toThrow(UnifiedError);
  });

  test("token provider can be a string or async function", async () => {
    let calls = 0;
    const captured: Request[] = [];
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      captured.push(new Request(input as string, init));
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;

    const sdk = new UnifiedAI({
      apiUrl: "https://example.test",
      fetch: fakeFetch,
      token: async () => {
        calls++;
        return `dynamic-token-${calls}`;
      },
    });

    await sdk.usage.get();
    await sdk.usage.get();

    expect(calls).toBe(2);
    const auth1 = captured[0]?.headers.get("authorization");
    const auth2 = captured[1]?.headers.get("authorization");
    expect(auth1).toBe("Bearer dynamic-token-1");
    expect(auth2).toBe("Bearer dynamic-token-2");
  });

  test("empty token string omits the Authorization header", async () => {
    let captured: Request | undefined;
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      captured = new Request(input as string, init);
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;

    const sdk = new UnifiedAI({
      apiUrl: "https://example.test",
      fetch: fakeFetch,
      token: "",
    });

    await sdk.usage.get();
    expect(captured?.headers.has("authorization")).toBe(false);
  });

  test("appId stamps X-Unified-App on every request", async () => {
    let captured: Request | undefined;
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      captured = new Request(input as string, init);
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;

    const sdk = new UnifiedAI({
      apiUrl: "https://example.test",
      fetch: fakeFetch,
      token: "test-token",
      appId: "notes",
    });

    await sdk.usage.get();
    expect(captured?.headers.get("x-unified-app")).toBe("notes");
  });

  test("empty appId omits X-Unified-App", async () => {
    let captured: Request | undefined;
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      captured = new Request(input as string, init);
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;

    const sdk = new UnifiedAI({
      apiUrl: "https://example.test",
      fetch: fakeFetch,
      token: "test-token",
    });

    await sdk.usage.get();
    expect(captured?.headers.has("x-unified-app")).toBe(false);
  });

  test("single-flight: concurrent 401s share exactly one refresh", async () => {
    // The SDK calls the provider once per request to get the initial token
    // (cheap read, no coalescing), then ONCE per 401 burst for refresh
    // (single-flighted). So with N concurrent 401s we expect N + 1 total
    // calls. A regression that loses the single-flight gating would produce
    // N + N calls (one refresh per retry).
    const N = 5;
    let providerCalls = 0;
    let refreshCalls = 0;
    const STALE = "stale-token";
    const FRESH = "fresh-token";

    // Hold the refresh call until every concurrent request has observed
    // its 401. This is what proves coalescing: if the SDK kicked off N
    // refreshes instead of one, we'd see refreshCalls === N.
    let releaseRefresh: (value: string) => void = () => {};
    const refreshGate = new Promise<string>((resolve) => {
      releaseRefresh = resolve;
    });

    const fakeFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const auth = (init?.headers as Record<string, string> | undefined)?.authorization ?? "";
      if (auth.endsWith(STALE)) return new Response("", { status: 401 });
      if (auth.endsWith(FRESH))
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      throw new Error(`unexpected auth header: ${auth}`);
    }) as unknown as typeof fetch;

    const sdk = new UnifiedAI({
      apiUrl: "https://example.test",
      fetch: fakeFetch,
      token: () => {
        providerCalls++;
        // First N calls are the per-request initial reads; everything after
        // is a refresh attempt (which we'd like to be exactly 1).
        if (providerCalls <= N) return STALE;
        refreshCalls++;
        return refreshGate;
      },
    });

    const inflight = Promise.all(Array.from({ length: N }, () => sdk.usage.get()));

    // Let microtasks settle so every initial fetch has issued + seen its 401,
    // and the SDK has had a chance to kick off the refresh path.
    await new Promise((r) => setTimeout(r, 10));

    expect(providerCalls).toBe(N + 1); // N initial reads + 1 refresh start
    expect(refreshCalls).toBe(1);

    releaseRefresh(FRESH);
    await inflight;

    // No further provider calls happen after the burst clears.
    expect(providerCalls).toBe(N + 1);
    expect(refreshCalls).toBe(1);
  });

  test("failed trusted refresh marks the session expired and notifies observers", async () => {
    const fakeFetch = (async () =>
      new Response(JSON.stringify({ message: "nope" }), {
        status: 401,
      })) as unknown as typeof fetch;
    let calls = 0;
    const providerFailure = new Error("keychain locked");
    const sdk = new UnifiedAI({
      apiUrl: "https://example.test",
      fetch: fakeFetch,
      token: async () => {
        calls++;
        if (calls === 1) return "stale-token";
        throw providerFailure; // refresh path fails terminally
      },
    });
    const events: SessionEvent[] = [];
    sdk.session.onChange((e) => events.push(e));
    expect(sdk.session.status).toBe("active");

    let thrown: unknown;
    try {
      await sdk.usage.get();
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(UnifiedAIAuthError);
    expect((thrown as UnifiedAIAuthError).code).toBe("auth_refresh_failed");
    // The provider's original failure rides along as Error.cause.
    expect((thrown as Error).cause).toBe(providerFailure);
    // The host learns auth is dead: status flips and an expired event fires.
    expect(sdk.session.status).toBe("expired");
    expect(sdk.session.isAuthenticated()).toBe(false);
    expect(events.map((e) => e.type)).toContain("expired");
  });

  test("retry that still 401s after refresh marks the session expired", async () => {
    const fakeFetch = (async () =>
      new Response(JSON.stringify({ message: "still no" }), {
        status: 401,
      })) as unknown as typeof fetch;
    let calls = 0;
    const sdk = new UnifiedAI({
      apiUrl: "https://example.test",
      fetch: fakeFetch,
      token: async () => `rejected-token-${++calls}`,
    });
    const events: SessionEvent[] = [];
    sdk.session.onChange((e) => events.push(e));

    let thrown: unknown;
    try {
      await sdk.usage.get();
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(UnifiedAIAuthError);
    expect((thrown as UnifiedAIAuthError).code).toBe("auth_retry_still_unauthorized");
    expect(sdk.session.status).toBe("expired");
    // The refresh to a new token emits `refreshed` before the retried request
    // fails again; the terminal state must still be a single `expired`.
    expect(events.map((e) => e.type)).toEqual(["refreshed", "expired"]);
  });
  describe("401 when the provider has no new token", () => {
    function counting401() {
      let requests = 0;
      const seen: string[] = [];
      const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        requests++;
        seen.push(new Request(input as string, init).headers.get("authorization") ?? "");
        return new Response(JSON.stringify({ message: "token rejected" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof fetch;
      return { fakeFetch, count: () => requests, seen };
    }

    for (const [label, refreshed] of [
      ["the same token", "dead-token"],
      ["an empty token", ""],
    ] as const) {
      test(`refresh returning ${label} sends 1 request, not 2`, async () => {
        const { fakeFetch, count } = counting401();
        let calls = 0;
        const sdk = new UnifiedAI({
          apiUrl: "https://example.test",
          fetch: fakeFetch,
          token: async () => (calls++ === 0 ? "dead-token" : refreshed),
        });
        const events: SessionEvent[] = [];
        sdk.session.onChange((e) => events.push(e));

        let thrown: unknown;
        try {
          await sdk.usage.get();
        } catch (err) {
          thrown = err;
        }
        expect(count()).toBe(1);
        expect(calls).toBe(2); // initial read + one refresh attempt
        // Callers see the same error the second 401 used to produce.
        expect(thrown).toBeInstanceOf(UnifiedAIAuthError);
        expect((thrown as UnifiedAIAuthError).code).toBe("auth_retry_still_unauthorized");
        expect((thrown as UnifiedAIAuthError).status).toBe(401);
        expect((thrown as UnifiedAIAuthError).body).toEqual({ message: "token rejected" });
        expect(sdk.session.status).toBe("expired");
        // No new token is not a refresh: only `expired` fires, no `refreshed`.
        expect(events.map((e) => e.type)).toEqual(["expired"]);
      });
    }

    test("refresh returning a new token still resends once", async () => {
      const { fakeFetch, count, seen } = counting401();
      let calls = 0;
      const sdk = new UnifiedAI({
        apiUrl: "https://example.test",
        fetch: fakeFetch,
        token: async () => `token-${++calls}`,
      });

      let thrown: unknown;
      try {
        await sdk.usage.get();
      } catch (err) {
        thrown = err;
      }
      expect(count()).toBe(2);
      expect(seen).toEqual(["Bearer token-1", "Bearer token-2"]);
      expect((thrown as UnifiedAIAuthError).code).toBe("auth_retry_still_unauthorized");
    });
  });
});
