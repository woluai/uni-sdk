import { describe, expect, test } from "bun:test";
import { signInWithBrowser } from "../../src/auth/browser-sign-in";
import { type QrSignInArgs, signInWithQr } from "../../src/auth/qr-sign-in";
import { InMemoryKeychain } from "../../src/node/_internal/keychain";
import { createNodeLoopback } from "../../src/node/_internal/loopback";
import { type AuthEvent, UnifiedAI } from "../../src/node/index";

const TOKENS = {
  access_token: "a",
  refresh_token: "r",
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  user_id: "u",
  client_id: "peak",
};
const URLS = {
  authorizeUrl: "https://w.test/oauth/authorize",
  tokenUrl: "https://w.test/api/oauth/token",
};

/** Wolu's side: each check of a code gets the next of `answers`; a number is a bare status, 0 no answer. */
function wolu(answers: (string | number)[], claim: [number, object] = [200, TOKENS]) {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  let made = 0;
  const reply = (status: number, body: object) => new Response(JSON.stringify(body), { status });
  const fetch = (async (url: string, init: RequestInit) => {
    const path = url.replace("https://w.test/api/auth/qr", "");
    calls.push({ path, body: JSON.parse(String(init.body)) });
    if (path === "") return reply(200, { id: `id${++made}`, secret: `s${made}` });
    if (path.endsWith("/claim")) return reply(...claim);
    if (path.endsWith("/cancel")) return reply(200, { ok: true });
    const next = answers.shift() ?? "pending";
    if (next === 0) throw new TypeError("offline");
    if (typeof next === "number") return reply(next, {});
    return reply(200, { status: next, approver_initials: "AB" });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls, sent: (end: string) => calls.filter((c) => c.path.endsWith(end)) };
}

function run(server: ReturnType<typeof wolu>, more: Partial<QrSignInArgs> = {}) {
  const codes: string[] = [];
  const onCode = (url: string) => void codes.push(url);
  const args = { clientId: "peak", ...URLS, fetch: server.fetch, pollMs: 1, onCode, ...more };
  return { codes, end: signInWithQr(args).catch((e) => e.code) };
}

describe("signInWithQr", () => {
  test("shows the code, says who scanned it, and returns the app's own tokens", async () => {
    const server = wolu(["pending", "scanned", "scanned", "approved"]);
    const scans: string[] = [];
    const { codes, end } = run(server, { deviceName: "Mac", onScanned: (i) => void scans.push(i) });
    expect(await end).toEqual(TOKENS);
    expect(codes).toEqual(["https://w.test/qr/id1"]); // the secret is never in the picture
    expect(scans).toEqual(["AB"]);
    expect(server.calls[0]?.body).toEqual({ client: "app", client_id: "peak", device_name: "Mac" });
    expect(server.sent("/claim")).toEqual([{ path: "/id1/claim", body: { secret: "s1" } }]);
    expect(server.sent("/cancel")).toEqual([]);
  });

  test("keeps the code through a lost connection and a busy server", async () => {
    const server = wolu([0, 503, 429, "approved"]);
    const { codes, end } = run(server);
    expect(await end).toEqual(TOKENS);
    expect(codes).toHaveLength(1);
  });

  test("shows a new code when one runs out, and stops after six", async () => {
    const some = run(wolu(["expired", 404, "approved"]));
    expect(await some.end).toEqual(TOKENS);
    expect(some.codes).toHaveLength(3);
    const all = run(wolu(Array(20).fill("expired")));
    expect(await all.end).toBe("auth_timeout");
    expect(all.codes).toHaveLength(6);
  });

  test("declined, refused at the end, and a server without it", async () => {
    expect(await run(wolu(["scanned", "denied"])).end).toBe("auth_user_cancelled");
    expect(await run(wolu(["approved"], [410, {}])).end).toBe("auth_token_exchange_failed");
    expect(await run(wolu(["approved"], [200, { user: {} }])).end).toBe(
      "auth_token_exchange_failed",
    );
    const none = { ...wolu([]), fetch: (async () => new Response("no", { status: 404 })) as never };
    expect(await run(none).end).toBe("auth_token_exchange_failed");
  });

  test("abort drops the code, so it can't be approved later", async () => {
    const server = wolu([]);
    const stop = new AbortController();
    const { end } = run(server, { signal: stop.signal, onCode: () => stop.abort() });
    expect(await end).toBe("aborted");
    expect(server.sent("/cancel")).toEqual([{ path: "/id1/cancel", body: { secret: "s1" } }]);
    expect(server.sent("/claim")).toEqual([]);
  });
});

describe("choosing how to sign in", () => {
  const client = (
    fetch: typeof globalThis.fetch,
    events: AuthEvent[] = [],
    opened: string[] = [],
  ) =>
    new UnifiedAI({
      appId: "peak",
      ...URLS,
      fetch,
      keychain: new InMemoryKeychain(),
      env: { read: () => ({ handoffPort: undefined, clientId: undefined }) },
      discovery: { read: async () => null },
      openUrl: (url) => void opened.push(url),
      onAuthEvent: (e) => void events.push(e),
    });

  test("bootstrap({ qr }) signs in without a browser", async () => {
    const events: AuthEvent[] = [];
    const opened: string[] = [];
    const codes: string[] = [];
    const sdk = client(wolu(["approved"]).fetch, events, opened);
    await sdk.bootstrap({ qr: { onCode: (url) => void codes.push(url) } });
    expect(sdk.identity()).toEqual({ user_id: "u", client_id: "peak" });
    expect(codes).toHaveLength(1);
    expect(opened).toEqual([]);
    expect(events.map((e) => e.type)).toEqual(["keychain_lookup", "qr_start"]);
  });

  test("aborting the browser frees bootstrap for a QR code", async () => {
    const sdk = client(wolu(["approved"]).fetch);
    const stop = new AbortController();
    const browser = sdk.bootstrap({ signal: stop.signal }).catch((e) => e.code);
    setTimeout(() => stop.abort(), 20);
    expect(await browser).toBe("aborted");
    await sdk.bootstrap({ qr: { onCode: () => {} } });
    expect(sdk.identity().client_id).toBe("peak");
  });

  test("signInWithBrowser closes its listener on abort, and opens nothing if already aborted", async () => {
    const stop = new AbortController();
    let redirect = "";
    const args = { clientId: "peak", ...URLS, loopback: createNodeLoopback(), signal: stop.signal };
    const openUrl = (url: string) => {
      redirect = new URL(url).searchParams.get("redirect_uri") ?? "";
      stop.abort();
    };
    expect(await signInWithBrowser({ ...args, openUrl }).catch((e) => e.code)).toBe("aborted");
    expect(await fetch(redirect).catch(() => "closed")).toBe("closed");
    let opened = false;
    const again = signInWithBrowser({ ...args, openUrl: () => void (opened = true) });
    expect(await again.catch((e) => e.code)).toBe("aborted");
    expect(opened).toBe(false);
  });
});
