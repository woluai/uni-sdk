import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";

// relayClient's job is frame handling: turning a JSON WebSocket into typed
// request/response calls and per-run streams. The socket itself is faked so the
// assertions are about frames, not networking. Credential + base URL come from
// `configureLocalAgents`, same as local-agents.test.ts.

function makeStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => [...map.keys()][i] ?? null,
    removeItem: (k: string) => void map.delete(k),
    setItem: (k: string, v: string) => void map.set(k, v),
  } as unknown as Storage;
}
(globalThis as { localStorage?: Storage }).localStorage = makeStorage();

class FakeSocket {
  static last: FakeSocket | null = null;
  static all: FakeSocket[] = [];
  static readonly OPEN = 1;
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  /** Literal (non-JSON) text frames, i.e. the client's keepalive "ping". */
  texts: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(
    readonly url: string,
    readonly protocols?: string[],
  ) {
    FakeSocket.last = this;
    FakeSocket.all.push(this);
  }
  send(data: string) {
    if (data === "ping") return void this.texts.push(data);
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close() {
    this.readyState = 3;
  }
  /** Drive the handshake the way the server would. */
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  deliver(frame: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  serverClose(code: number) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
  /** Frames of one type, in order. */
  ofType(type: string) {
    return this.sent.filter((f) => f.type === type);
  }
}

const realWs = (globalThis as { WebSocket?: unknown }).WebSocket;
(globalThis as { WebSocket?: unknown }).WebSocket = FakeSocket;

const { UnifiedAI } = await import("../../src/core/client");
const { configureLocalAgents } = await import("../../src/localAgents/config");
const { closeAllRelayHosts, connectRelayHost, knockRelayHost, postRelayPresence, relayStatus } =
  await import("../../src/localAgents/relayClient");

/** The socket is opened after an awaited token fetch; let that microtask land. */
async function flush(times = 4) {
  for (let i = 0; i < times; i++) await new Promise((r) => setTimeout(r, 0));
}

/** An attached, approved connection plus its fake socket. */
async function attached(deviceId = "dev-1") {
  const conn = connectRelayHost(deviceId);
  await flush();
  return { conn, ws: approve(FakeSocket.last!, deviceId) };
}

/** The hub lets a socket in, and the host approves it. */
function approve(ws: FakeSocket, deviceId = "dev-1") {
  ws.open();
  ws.deliver({
    type: "attached",
    host: { deviceId, deviceName: "Studio", capabilities: {} },
  });
  ws.deliver({ type: "approval", state: "approved" });
  return ws;
}

const realFetch = globalThis.fetch;
let knocks: string[] = [];
let tickets: Array<{ body: Record<string, unknown>; auth: string | null }> = [];
let ticketN = 0;
let ticketTtlMs = 60_000;
let ticketAnswer: (() => Response) | null = null;
/** A hub ticket the way the server mints it: base64url JSON (x = expiry ms) + "." + sig. */
function mintTicket(): string {
  const payload = Buffer.from(JSON.stringify({ x: Date.now() + ticketTtlMs, n: ++ticketN }));
  return `${payload.toString("base64url")}.sig`;
}
let knockAnswer: () => Response = () => Response.json({ online: true, socket: true });

beforeEach(() => {
  closeAllRelayHosts();
  FakeSocket.last = null;
  FakeSocket.all = [];
  knocks = [];
  tickets = [];
  ticketN = 0;
  ticketTtlMs = 60_000;
  ticketAnswer = null;
  knockAnswer = () => Response.json({ online: true, socket: true });
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (String(url).endsWith("/relay/ticket")) {
      tickets.push({
        body: JSON.parse(String(init?.body)),
        auth: new Headers(init?.headers).get("Authorization"),
      });
      return (
        ticketAnswer?.() ??
        Response.json({ url: "wss://hub.test/connect/dev", ticket: mintTicket() })
      );
    }
    knocks.push(String(url));
    return knockAnswer();
  }) as unknown as typeof fetch;
  configureLocalAgents({
    client: new UnifiedAI({ apiUrl: "http://localhost:3141", token: "unified-token" }),
    wsBaseUrl: "http://localhost:3141/api/v1",
  });
});

afterEach(() => {
  closeAllRelayHosts();
  globalThis.fetch = realFetch;
  // `configureLocalAgents` merges into module-level state shared with every
  // other test file in this run — clear it back out so this file's client /
  // wsBaseUrl don't leak into local-agents.test.ts's own assertions.
  configureLocalAgents({ client: undefined, wsBaseUrl: undefined });
});

// Restored once the file is done — NOT per test: every test in here needs the
// fake, and a per-test restore silently hands the rest of them the real one.
process.on("beforeExit", () => {
  (globalThis as { WebSocket?: unknown }).WebSocket = realWs;
});

describe("approval gate", () => {
  test("asks for the state on attach and reflects the answer", async () => {
    const conn = connectRelayHost("dev-1");
    await flush();
    const ws = FakeSocket.last!;
    ws.open();
    ws.deliver({ type: "attached", host: { deviceId: "dev-1", deviceName: "Studio" } });

    expect(ws.ofType("approve?")).toHaveLength(1);
    expect(conn.approval.get()).toBe("unknown");
    expect(conn.host.get()?.deviceName).toBe("Studio");

    ws.deliver({ type: "approval", state: "pending" });
    expect(conn.approval.get()).toBe("pending");
    ws.deliver({ type: "approval", state: "approved" });
    expect(conn.approval.get()).toBe("approved");
  });

  test("a denial fails the waiters instead of hanging the turn", async () => {
    const conn = connectRelayHost("dev-1");
    await flush();
    const ws = FakeSocket.last!;
    ws.open();
    const pending = conn.ready(50);
    ws.deliver({ type: "approval", state: "denied" });
    await expect(pending).rejects.toThrow(/declined/i);
    expect(conn.approval.get()).toBe("denied");
  });
});

describe("request/response frames", () => {
  test("detect round-trips by id", async () => {
    const { conn, ws } = await attached();
    const promise = conn.detect();
    await flush(1);

    const sent = ws.ofType("detect")[0]!;
    expect(typeof sent.id).toBe("string");
    ws.deliver({
      type: "detect-result",
      id: sent.id,
      claudeCode: { found: true, path: "/usr/bin/claude" },
      cursor: { found: false },
    });

    expect(await promise).toEqual({
      claudeCode: { found: true, path: "/usr/bin/claude" },
      cursor: { found: false, path: null },
    });
  });

  test("cursor-models carries the format and returns the raw output", async () => {
    const { conn, ws } = await attached();
    const promise = conn.cursorModels(false);
    await flush(1);
    const sent = ws.ofType("cursor-models")[0]!;
    expect(sent.format).toBe("text");
    ws.deliver({ type: "cursor-models-result", id: sent.id, output: "auto\n" });
    expect(await promise).toBe("auto\n");
  });

  test("list-dir round-trips by id and normalizes the listing", async () => {
    const { conn, ws } = await attached();
    const promise = conn.listDir("/repo");
    await flush(1);

    const sent = ws.ofType("list-dir")[0]!;
    expect(typeof sent.id).toBe("string");
    expect(sent.path).toBe("/repo");
    ws.deliver({
      type: "list-dir-result",
      id: sent.id,
      path: "/repo",
      parent: "/",
      home: "/Users/me",
      sep: "/",
      entries: [
        { name: "app", path: "/repo/app", git: true },
        { name: "junk" }, // no path — dropped by normalization
      ],
      restricted: true,
      root: "/repo",
    });

    expect(await promise).toEqual({
      path: "/repo",
      parent: "/",
      home: "/Users/me",
      sep: "/",
      entries: [{ name: "app", path: "/repo/app", git: true }],
      restricted: true,
      // The picker anchors its breadcrumb here and offers nothing above it.
      // Normalization rebuilds the listing field by field, so a dropped `root`
      // would quietly un-anchor the fence rather than fail.
      root: "/repo",
    });
  });

  test("repo-root round-trips by id and is padded to the caller's own array", async () => {
    const { conn, ws } = await attached();
    const promise = conn.repoRoots(["/repo/a.ts", "/repo/b.ts", "/loose.txt"]);
    await flush(1);

    const sent = ws.ofType("repo-root")[0]!;
    expect(typeof sent.id).toBe("string");
    expect(sent.paths).toEqual(["/repo/a.ts", "/repo/b.ts", "/loose.txt"]);
    // Short reply on purpose: the caller indexes the result against the array it
    // passed, so a host that answers with fewer entries must not shift them.
    ws.deliver({ type: "repo-root-result", id: sent.id, roots: ["/repo", null] });

    expect(await promise).toEqual(["/repo", null, null]);
  });

  test("an empty ask never reaches the wire", async () => {
    const { conn, ws } = await attached();
    expect(await conn.repoRoots([])).toEqual([]);
    await flush(1);
    expect(ws.ofType("repo-root")).toHaveLength(0);
  });

  test("list-dir omits the path field when listing the default root", async () => {
    const { conn, ws } = await attached();
    const promise = conn.listDir();
    await flush(1);
    const sent = ws.ofType("list-dir")[0]!;
    expect(sent).not.toHaveProperty("path");
    ws.deliver({ type: "list-dir-result", id: sent.id, home: "/Users/me", sep: "/", entries: [] });
    expect((await promise).path).toBeNull();
  });

  test("an error frame rejects the matching list-dir", async () => {
    const { conn, ws } = await attached();
    const promise = conn.listDir("/forbidden");
    await flush(1);
    const sent = ws.ofType("list-dir")[0]!;
    ws.deliver({ type: "error", id: sent.id, message: "path not allowed" });
    await expect(promise).rejects.toThrow("path not allowed");
  });

  test("an error frame rejects the matching request", async () => {
    const { conn, ws } = await attached();
    const promise = conn.pickFolder();
    await flush(1);
    const sent = ws.ofType("pick-folder")[0]!;
    ws.deliver({ type: "error", id: sent.id, message: "dialog unavailable" });
    await expect(promise).rejects.toThrow("dialog unavailable");
  });
});

describe("run streaming", () => {
  test("lines and exit reach only the handlers of that runId", async () => {
    const { conn, ws } = await attached();
    const lines: string[] = [];
    let exit: unknown = null;
    await conn.startRun(
      {
        runId: "run-1",
        lane: "claude-code",
        prompt: "hi",
        model: "opus",
        resume: null,
        workspace: null,
        trustWorkspace: false,
        extraDirs: [],
        mcp: true,
      },
      { onLine: (l) => lines.push(l), onExit: (e) => (exit = e) },
    );

    expect(ws.ofType("start")[0]).toMatchObject({ runId: "run-1", lane: "claude-code" });

    ws.deliver({ type: "line", runId: "other", line: "nope" });
    ws.deliver({ type: "line", runId: "run-1", line: '{"type":"system"}' });
    expect(lines).toEqual(['{"type":"system"}']);

    ws.deliver({ type: "exit", runId: "run-1", code: 0, canceled: false, stderr: "" });
    expect(exit).toEqual({ code: 0, canceled: false, stderr: "" });

    // The run is finished, so a late line for it is dropped rather than
    // resurrecting a settled turn.
    ws.deliver({ type: "line", runId: "run-1", line: "late" });
    expect(lines).toHaveLength(1);
  });

  test("MCP round-trips are routed per run and answered on the same socket", async () => {
    const { conn, ws } = await attached();
    const seen: unknown[] = [];
    await conn.startRun(
      {
        runId: "run-2",
        lane: "cursor",
        prompt: "hi",
        model: null,
        resume: null,
        workspace: null,
        trustWorkspace: false,
        extraDirs: [],
        mcp: true,
      },
      {
        onLine: () => {},
        onExit: () => {},
        onMcpList: (id) => seen.push({ list: id }),
        onMcpCall: (id, name, args) => seen.push({ id, name, args }),
      },
    );

    ws.deliver({ type: "mcp-list", runId: "run-2", id: "m1" });
    ws.deliver({ type: "mcp-call", runId: "run-2", id: "m2", name: "t", arguments: { a: 1 } });
    expect(seen).toEqual([{ list: "m1" }, { id: "m2", name: "t", args: { a: 1 } }]);

    conn.mcpResult("m2", { content: [], isError: false });
    expect(ws.ofType("mcp-result")[0]).toMatchObject({ id: "m2" });
  });

  test("a dropped socket ends in-flight runs rather than leaving the turn hanging", async () => {
    const { conn, ws } = await attached();
    let exit: { stderr: string } | null = null;
    await conn.startRun(
      {
        runId: "run-3",
        lane: "cursor",
        prompt: "hi",
        model: null,
        resume: null,
        workspace: null,
        trustWorkspace: false,
        extraDirs: [],
        mcp: false,
      },
      { onLine: () => {}, onExit: (e) => (exit = e as { stderr: string }) },
    );

    ws.serverClose(1006);
    expect(exit).not.toBeNull();
    expect(exit!.stderr).toMatch(/connection lost/i);
    expect(conn.connected.get()).toBe(false);
  });

  test("a 4404 past the wake window stops retrying and says the host is offline", async () => {
    const conn = connectRelayHost("dev-9");
    await flush();
    const ws = FakeSocket.last!;
    ws.open();
    FakeSocket.last = null;
    const realNow = Date.now;
    Date.now = () => realNow() + 11_000;
    try {
      ws.serverClose(4404);
    } finally {
      Date.now = realNow;
    }
    await new Promise((r) => setTimeout(r, 520));
    // No replacement socket was constructed.
    expect(FakeSocket.last).toBeNull();
    expect(conn.lastError.get()).toMatch(/offline/i);
  });

  test("close code 4403 sets approval to denied and does not retry", async () => {
    const conn = connectRelayHost("dev-10");
    await flush();
    const ws = FakeSocket.last!;
    ws.open();
    FakeSocket.last = null;
    ws.serverClose(4403);
    await flush();
    // No replacement socket was constructed.
    expect(FakeSocket.last).toBeNull();
    expect(conn.approval.get()).toBe("denied");
    expect(conn.lastError.get()).toMatch(/isn't yours/i);
  });

  test("a ready() wait on a socket that never opened blames the connection, not approval", async () => {
    const conn = connectRelayHost("dev-11");
    await flush();
    // The socket was constructed but never opened: the host never saw this
    // client, so the failure must not be reported as a refusal.
    await expect(conn.ready(5)).rejects.toThrow(/reach that computer/i);
    expect(conn.approval.get()).not.toBe("denied");
  });
});

describe("on-demand sockets", () => {
  test("knocks before connecting", async () => {
    connectRelayHost("dev-1");
    await flush();
    expect(knocks).toEqual(["http://localhost:3141/api/v1/relay/knock/dev-1"]);
    expect(FakeSocket.last).not.toBeNull();
  });

  test("an offline answer fails the waiter and opens no socket", async () => {
    knockAnswer = () => Response.json({ online: false, socket: false });
    const conn = connectRelayHost("dev-1");
    const ready = conn.ready(200);
    await expect(ready).rejects.toThrow(/offline/i);
    expect(FakeSocket.last).toBeNull();
    expect(conn.lastError.get()).toMatch(/offline/i);
  });

  test("a knock the server can't answer still tries the socket", async () => {
    knockAnswer = () => new Response("nope", { status: 500 });
    connectRelayHost("dev-1");
    await flush();
    expect(FakeSocket.last).not.toBeNull();
  });

  test("a 4404 right after a knock retries until the host opens", async () => {
    knockAnswer = () => Response.json({ online: true, socket: false });
    const conn = connectRelayHost("dev-1");
    const ready = conn.ready(5_000);
    await flush();
    const first = FakeSocket.last!;
    first.serverClose(4404);
    expect(conn.lastError.get()).toBeNull();

    await new Promise((r) => setTimeout(r, 520));
    await flush();
    const second = FakeSocket.last!;
    expect(second).not.toBe(first);
    second.open();
    second.deliver({ type: "attached", host: { deviceId: "dev-1", deviceName: "Studio" } });
    second.deliver({ type: "approval", state: "approved" });
    await ready;
    // Each attempt knocks, so a host that closed between two tries is woken again.
    expect(knocks.length).toBe(2);
  });

  test("a normal close with nobody waiting does not reconnect, and ready() reopens", async () => {
    const { conn, ws } = await attached();
    await conn.ready(100);
    ws.deliver({ type: "host-closed" });
    ws.serverClose(1000);
    // Going idle is not an error, and nothing should wake the host again.
    expect(conn.lastError.get()).toBeNull();
    await new Promise((r) => setTimeout(r, 600));
    expect(FakeSocket.last).toBe(ws);
    const before = knocks.length;

    const ready = conn.ready(1_000);
    await flush();
    const next = FakeSocket.last!;
    expect(next).not.toBe(ws);
    expect(knocks.length).toBe(before + 1);
    next.open();
    next.deliver({ type: "attached", host: { deviceId: "dev-1", deviceName: "Studio" } });
    next.deliver({ type: "approval", state: "approved" });
    await ready;
  });

  test("a socket lost mid-run reports it and does not reconnect on its own", async () => {
    const { conn, ws } = await attached();
    const exits: unknown[] = [];
    await conn.startRun(
      { runId: "r1", lane: "claude-code", prompt: "x", model: null, mcp: false },
      { onLine() {}, onExit: (e) => exits.push(e) },
    );
    ws.deliver({ type: "host-closed" });
    expect(conn.lastError.get()).toMatch(/offline/i);
    ws.serverClose(1000);
    expect(exits).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 600));
    expect(FakeSocket.last).toBe(ws);
  });

  test("status and presence speak the wire", async () => {
    knockAnswer = () => Response.json({ hosts: [], chatSync: 3 });
    expect(await relayStatus()).toEqual({ hosts: [], chatSync: 3 });

    knockAnswer = () => Response.json({ wake: true, chatSync: 3, sendCapabilities: false });
    expect(await postRelayPresence({ deviceId: "dev-1" })).toEqual({
      status: 200,
      answer: { wake: true, chatSync: 3, sendCapabilities: false },
    });

    knockAnswer = () => new Response("no", { status: 403 });
    expect(await postRelayPresence({ deviceId: "dev-1" })).toEqual({ status: 403, answer: null });
    expect(await knockRelayHost("dev-1")).toBeNull();
    expect(await relayStatus()).toBeNull();
  });
});

describe("hub ticket", () => {
  test("fetches a ticket, then opens the hub URL with it and no subprotocol", async () => {
    connectRelayHost("dev-1");
    await flush();
    expect(tickets.length).toBe(1);
    expect(tickets[0]?.auth).toBe("Bearer unified-token");
    expect(tickets[0]?.body.hostDeviceId).toBe("dev-1");
    expect(typeof tickets[0]?.body.deviceId).toBe("string");
    expect(typeof tickets[0]?.body.deviceName).toBe("string");
    const ws = FakeSocket.last!;
    expect(ws.url).toStartWith("wss://hub.test/connect/dev?ticket=");
    expect(ws.protocols).toBeUndefined();
  });

  test("one ticket serves every 4404 wake retry", async () => {
    knockAnswer = () => Response.json({ online: true, socket: false });
    connectRelayHost("dev-1");
    await flush();
    const first = FakeSocket.last!;
    first.serverClose(4404);
    await new Promise((r) => setTimeout(r, 520));
    await flush();
    const second = FakeSocket.last!;
    expect(second).not.toBe(first);
    expect(second.url).toBe(first.url);
    expect(tickets.length).toBe(1);
  });

  test("a ticket within 5 s of expiry is replaced before reconnecting", async () => {
    knockAnswer = () => Response.json({ online: true, socket: false });
    ticketTtlMs = 4_000;
    connectRelayHost("dev-1");
    await flush();
    const first = FakeSocket.last!;
    first.serverClose(4404);
    await new Promise((r) => setTimeout(r, 520));
    await flush();
    expect(tickets.length).toBe(2);
    expect(FakeSocket.last!.url).not.toBe(first.url);
  });

  test("a handshake the hub refuses drops the ticket", async () => {
    knockAnswer = () => Response.json({ online: true, socket: true });
    const conn = connectRelayHost("dev-1");
    await flush();
    FakeSocket.last!.serverClose(1006); // never opened
    const ready = conn.ready(2_000).catch(() => {});
    await flush();
    expect(tickets.length).toBe(2);
    conn.close();
    await ready;
  });

  test("503 says the hub is unavailable and opens no socket", async () => {
    ticketAnswer = () => Response.json({ message: "no hub", code: "no_hub" }, { status: 503 });
    const conn = connectRelayHost("dev-1");
    await expect(conn.ready(500)).rejects.toThrow(/hub isn't available/i);
    expect(FakeSocket.last).toBeNull();
    expect(conn.lastError.get()).toMatch(/hub isn't available/i);
  });

  test("503 because the sign-in could not be checked is tried again", async () => {
    ticketAnswer = () =>
      tickets.length > 1
        ? Response.json({ url: "wss://hub.test/connect/dev", ticket: mintTicket() })
        : Response.json({ message: "try again", code: "auth_unavailable" }, { status: 503 });
    const conn = connectRelayHost("dev-1");
    conn.ready(5_000).catch(() => {});
    for (let i = 0; i < 40 && !FakeSocket.last; i++) await new Promise((r) => setTimeout(r, 50));
    expect(tickets.length).toBe(2);
    expect(FakeSocket.last).not.toBeNull();
    conn.close();
  });

  test("401 fails with a sign-in message and opens no socket", async () => {
    ticketAnswer = () => new Response("no", { status: 401 });
    const conn = connectRelayHost("dev-1");
    await expect(conn.ready(500)).rejects.toThrow(/sign-in was refused/i);
    expect(FakeSocket.last).toBeNull();
  });

  test("sends a literal ping every 25 s while open and ignores pong", async () => {
    const realSetInterval = globalThis.setInterval;
    const timers: Array<{ fn: () => void; ms: number }> = [];
    globalThis.setInterval = ((fn: () => void, ms: number) => {
      timers.push({ fn, ms });
      return timers.length as unknown as ReturnType<typeof setInterval>;
    }) as unknown as typeof setInterval;
    try {
      const { ws } = await attached();
      expect(timers.map((t) => t.ms)).toEqual([25_000]);
      expect(ws.texts).toEqual([]);
      timers[0]?.fn();
      timers[0]?.fn();
      expect(ws.texts).toEqual(["ping", "ping"]);
      expect(() => ws.onmessage?.({ data: "pong" })).not.toThrow();
    } finally {
      globalThis.setInterval = realSetInterval;
    }
  });
});

// The hub takes nothing new on a connection six hours old: it stays for the runs it has, or is closed 4001.
describe("a connection near the end of its time", () => {
  const MINUTE = 60_000;
  const RENEW = 5.5 * 60 * MINUTE;
  const pass = (ms: number) => void setSystemTime(new Date(Date.now() + ms));
  type Conn = ReturnType<typeof connectRelayHost>;

  beforeEach(() => void setSystemTime(new Date(Date.UTC(2026, 0, 1))));
  afterEach(() => void setSystemTime());

  async function run(conn: Conn, runId: string) {
    const lines: string[] = [];
    const exits: Array<{ code: number | null; stderr: string }> = [];
    await conn.startRun(
      { runId, lane: "claude-code", prompt: "x", model: null, mcp: true },
      { onLine: (l) => lines.push(l), onExit: (e) => exits.push(e) },
    );
    return { lines, exits };
  }
  /** Ask for a folder on whichever socket it goes to, and answer it there. */
  async function listed(conn: Conn, ws: FakeSocket) {
    const listing = conn.listDir("/repo");
    await flush(1);
    const id = ws.ofType("list-dir").at(-1)?.id;
    ws.deliver({ type: "list-dir-result", id, path: "/repo", home: "/", sep: "/", entries: [] });
    return (await listing).path;
  }

  test("a younger one is kept", async () => {
    const { conn, ws } = await attached();
    await run(conn, "r1");
    pass(RENEW - 1);
    expect(await listed(conn, ws)).toBe("/repo");
    await run(conn, "r2");
    expect([FakeSocket.all.length, ws.readyState]).toEqual([1, 1]);
  });

  test("new work gets a new one, and the old one ends with its last run", async () => {
    const { conn, ws: old } = await attached();
    const [r1, r2] = [await run(conn, "r1"), await run(conn, "r2")];
    pass(RENEW);
    // The holder's own object, not a new connectRelayHost().
    const listing = conn.listDir("/repo");
    await flush();
    const ws = approve(FakeSocket.last!);
    await flush();
    expect([ws === old, old.ofType("list-dir").length, ws.ofType("list-dir").length]).toEqual([
      false,
      0,
      1,
    ]);
    ws.deliver({ type: "list-dir-result", id: ws.ofType("list-dir")[0]!.id, path: "/repo" });
    expect((await listing).path).toBe("/repo");
    const r3 = await run(conn, "r3");
    expect([old.ofType("start").length, ws.ofType("start").length]).toEqual([2, 1]);

    // What belongs to a run goes over the connection that started it.
    old.deliver({ type: "line", runId: "r1", line: "a" });
    old.deliver({ type: "mcp-call", runId: "r1", id: "t1", name: "t", arguments: {} });
    old.deliver({ type: "mcp-list", runId: "r1", id: "t2" });
    ws.deliver({ type: "mcp-call", runId: "r3", id: "t3", name: "t", arguments: {} });
    for (const id of ["t1", "t2", "t3"]) conn.mcpResult(id, {});
    conn.stopRun("r1");
    conn.stopRun("r3");
    expect(r1.lines).toEqual(["a"]);
    expect(old.ofType("mcp-result").map((f) => f.id)).toEqual(["t1", "t2"]);
    expect(ws.ofType("mcp-result").map((f) => f.id)).toEqual(["t3"]);
    expect(old.ofType("stop").map((f) => f.runId)).toEqual(["r1"]);
    expect(ws.ofType("stop").map((f) => f.runId)).toEqual(["r3"]);

    old.deliver({ type: "exit", runId: "r1", code: 0 });
    expect([r1.exits.length, old.readyState]).toEqual([1, 1]);
    old.deliver({ type: "exit", runId: "r2", code: 0 });
    expect([r2.exits.length, old.readyState]).toEqual([1, 3]);
    // Its close is no news to the connection in use, nor to that one's run.
    old.serverClose(1005);
    expect([conn.connected.get(), conn.approval.get(), r3.exits.length]).toEqual([
      true,
      "approved",
      0,
    ]);
    expect(await listed(conn, ws)).toBe("/repo");
    expect(FakeSocket.all).toHaveLength(2);
  });

  test("an idle one is closed at once", async () => {
    const { conn, ws: old } = await attached();
    pass(RENEW);
    const ready = conn.ready();
    expect([old.readyState, conn.connected.get()]).toEqual([3, false]);
    await flush();
    approve(FakeSocket.last!);
    await ready;
  });

  test("two callers at the same moment share the new one", async () => {
    const { conn, ws: old } = await attached();
    await run(conn, "r1");
    pass(RENEW);
    const both = Promise.all([conn.ready(), run(connectRelayHost("dev-1"), "r2")]);
    await flush();
    const ws = approve(FakeSocket.last!);
    await both;
    expect([FakeSocket.all.length, tickets.length]).toEqual([2, 2]);
    expect([old.readyState, ws.ofType("start").length]).toEqual([1, 1]);
  });

  test("what the old one says of itself is not taken for the new one", async () => {
    const { conn, ws: old } = await attached();
    const r1 = await run(conn, "r1");
    pass(RENEW);
    let ready = 0;
    const first = conn.ready().then(() => ready++);
    await flush();
    const ws = FakeSocket.last!;
    ws.open();
    // Open, but the host has not let it in yet: who asks now waits as well.
    const second = conn.ready().then(() => ready++);
    old.deliver({ type: "approval", state: "approved" });
    await flush();
    expect(ready).toBe(0);
    approve(ws);
    await Promise.all([first, second]);
    // The hub ends it a day after it opened: its run is told, and nothing else ends.
    const r2 = await run(conn, "r2");
    const listing = conn.listDir("/repo");
    await flush(1);
    old.onerror?.();
    old.serverClose(4001);
    expect(conn.lastError.get()).toBeNull();
    ws.deliver({ type: "list-dir-result", id: ws.ofType("list-dir")[0]!.id, path: "/repo" });
    expect((await listing).path).toBe("/repo");
    expect([r1.exits.length, r2.exits.length, conn.connected.get()]).toEqual([1, 0, true]);
    expect(r1.exits[0]?.stderr).toMatch(/connection lost/i);
  });

  test("when no new one can be had the caller is told why, and the old one's runs go on", async () => {
    const { conn, ws: old } = await attached();
    const r1 = await run(conn, "r1");
    pass(RENEW);
    knockAnswer = () => Response.json({ online: false, socket: false });
    await expect(conn.listDir("/repo")).rejects.toThrow("That computer is offline.");
    await expect(run(conn, "r2")).rejects.toThrow("That computer is offline.");
    knockAnswer = () => Response.json({ online: true, socket: true });
    ticketAnswer = () => new Response("no", { status: 401 });
    await expect(conn.listDir("/repo")).rejects.toThrow("Relay sign-in was refused.");
    expect([FakeSocket.all.length, old.readyState, r1.exits.length]).toEqual([1, 1, 0]);
    old.deliver({ type: "line", runId: "r1", line: "a" });
    old.deliver({ type: "mcp-list", runId: "r1", id: "t1" });
    conn.mcpResult("t1", {});
    conn.stopRun("r1");
    expect([r1.lines.length, old.ofType("mcp-result").length, old.ofType("stop").length]).toEqual([
      1, 1, 1,
    ]);

    // The next try is a first try again.
    ticketAnswer = null;
    const ready = conn.ready();
    await flush();
    approve(FakeSocket.last!);
    await ready;
    expect([FakeSocket.all.length, old.readyState]).toEqual([2, 1]);
  });

  test("a host still on its way to the new one is waited for", async () => {
    const { conn } = await attached();
    await run(conn, "r1");
    pass(RENEW);
    const ready = conn.ready();
    await flush();
    FakeSocket.last!.serverClose(4404);
    await new Promise((r) => setTimeout(r, 520));
    await flush();
    expect(FakeSocket.all).toHaveLength(3);
    approve(FakeSocket.last!);
    await ready;
  });

  test("a clock set forward costs one new connection, not one per call", async () => {
    const { conn } = await attached();
    pass(365 * 24 * 60 * MINUTE);
    const ready = conn.ready();
    await flush();
    const ws = approve(FakeSocket.last!);
    await ready;
    for (let i = 0; i < 3; i++) await listed(conn, ws);
    expect(FakeSocket.all).toHaveLength(2);
  });

  test("a clock set back does not make it younger", async () => {
    const realSetInterval = globalThis.setInterval;
    let ping = () => {};
    globalThis.setInterval = ((fn: () => void) => {
      ping = fn;
      return 0;
    }) as unknown as typeof setInterval;
    try {
      const { conn, ws: old } = await attached();
      pass(RENEW - MINUTE);
      ping();
      pass(-48 * 60 * MINUTE);
      ping();
      expect(await listed(conn, old)).toBe("/repo");
      // Asleep, so nothing ran meanwhile.
      pass(MINUTE);
      const ready = conn.ready();
      await flush();
      expect(FakeSocket.all).toHaveLength(2);
      approve(FakeSocket.last!);
      await ready;
      // The new one starts its own time.
      pass(RENEW - 1);
      await conn.ready();
      expect(FakeSocket.all).toHaveLength(2);
    } finally {
      globalThis.setInterval = realSetInterval;
    }
  });

  test("a folder dialog still open keeps the old one, and close() ends both", async () => {
    const { conn, ws: old } = await attached();
    const picked = conn.pickFolder();
    await flush(1);
    pass(RENEW);
    const r1 = run(conn, "r1");
    await flush();
    const ws = approve(FakeSocket.last!);
    const { exits } = await r1;
    expect(old.readyState).toBe(1);
    conn.close();
    await expect(picked).rejects.toThrow(/disconnected/);
    expect([exits.length, old.readyState, ws.readyState]).toEqual([1, 3, 3]);
  });
});
