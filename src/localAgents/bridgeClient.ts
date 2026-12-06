// Browser client for the UnifiedApp desktop app's loopback **agent bridge**.
//
// Wire contract: UnifiedApp `apps/desktop/docs/agent-bridge.md` (server:
// `src-tauri/src/agent_bridge.rs`). This is a port of the desktop frontend's
// own `src/agentCli/bridgeClient.ts` — the two speak the identical wire, so a
// contract change has to land in all three.
//
// The bridge lets ANY browser page (an external marketplace app running
// standalone on localhost, the web client, …) drive the DESKTOP machine's
// Claude Code / Cursor CLIs. Everything here is plain `fetch` against
// `127.0.0.1:<port>`; the only state kept is the discovered port and the
// pairing token, both in localStorage.
//
// Nothing in this module contacts the bridge on import. Discovery is cheap
// (five small GETs) but PAIRING raises a consent modal on the user's desktop,
// so `pairBridge()` is only ever called from an explicit user action — or
// silently re-issued when a token we already had is rejected (the origin is
// then already approved, so the desktop re-mints without a prompt; see the
// contract's "Pairing" section).
//
// Browser-safe: no `node:` builtins, no keychain, no framework.

// `localAgentsConfig` supplies the DISPLAY name; `unifiedToken` supplies the
// caller's account credential, which is what lets pairing skip the consent
// prompt entirely (see `pairBridge`).
import { localAgentsConfig, unifiedToken } from "./config";
import { type LocalAgentDirListing, normalizeDirListing } from "./dirListing";

/** Ports the desktop server tries, in order (agent-bridge.md § Discovery). */
export const BRIDGE_PORTS = [47825, 47826, 47827, 47828, 47829] as const;

const PORT_KEY = "unified.agentBridge.port";
const TOKEN_KEY = "unified.agentBridge.token";

/** `/health`'s service marker — a random loopback server on 47825 is not us. */
const SERVICE = "unified-agent-bridge";

/** Probing five dead ports must not stall a page; each attempt is capped. */
const PROBE_TIMEOUT_MS = 1200;
/** Ordinary request budget. `pick-folder` is deliberately exempt (it blocks on a dialog). */
const REQUEST_TIMEOUT_MS = 15_000;

export interface BridgeDetectResult {
  claudeCode: { found: boolean; path: string | null };
  cursor: { found: boolean; path: string | null };
  /**
   * This machine's identity — the SAME `deviceId` the desktop registers with on
   * the agent relay, plus the account's name for it. Present only on the
   * AUTHENTICATED `/detect` (never on the unauthenticated `/health`), and null
   * on a desktop that has no auth state yet.
   *
   * Their whole purpose is de-duplication: a browser paired to this desktop can
   * see that a relay host in its `GET /hosts` listing IS the machine on the
   * other end of the loopback bridge, and offer one device row instead of two.
   */
  deviceId?: string | null;
  deviceName?: string | null;
}

export interface BridgeStartBody {
  lane: "claude-code" | "cursor";
  runId: string;
  prompt: string;
  model: string | null;
  effort?: string | null;
  /** Claude Code only; the caller's system instructions. */
  systemPrompt?: string | null;
  resume?: string | null;
  workspace?: string | null;
  trustWorkspace?: boolean;
  extraDirs?: string[];
  mcp: boolean;
}

export interface BridgeRunHandlers {
  onLine(line: string): void;
  onExit(exit: { code: number | null; canceled: boolean; stderr: string }): void;
  onMcpList?(id: string): void;
  onMcpCall?(id: string, name: string, args: unknown): void;
  /** Transport-level failure (stream died before `exit`). */
  onError?(message: string): void;
}

export interface BridgeEventStream {
  close(): void;
}

// ── Local storage helpers (fail-soft: private mode / quota / no DOM) ─────────

function readLocal(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function writeLocal(key: string, value: string | null): void {
  try {
    if (value === null) globalThis.localStorage?.removeItem(key);
    else globalThis.localStorage?.setItem(key, value);
  } catch {
    // fail-soft — worst case we re-probe / re-pair next load
  }
}

export function bridgeOrigin(port: number): string {
  return `http://127.0.0.1:${port}`;
}

async function probe(port: number): Promise<boolean> {
  try {
    const res = await fetch(`${bridgeOrigin(port)}/health`, {
      method: "GET",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!res.ok) return false;
    const body = (await res.json()) as { service?: unknown };
    return body?.service === SERVICE;
  } catch {
    return false;
  }
}

/**
 * A human label for the consent modal — the browser's origin is shown by the
 * desktop alongside it. `configureLocalAgents({ clientName })` overrides the
 * generic product name, so a surface the user already recognizes (the web
 * client, a named marketplace app) is named as itself on the card rather than
 * as "some UnifiedAI app".
 */
export function defaultPairName(): string {
  const name = localAgentsConfig().clientName?.trim() || "UnifiedAI app";
  if (typeof location === "undefined") return `${name} (browser)`;
  return `${name} — ${location.host}`;
}

interface RequestOptions {
  method?: string;
  body?: unknown;
  /** Omit the timeout — used by `pick-folder`, which blocks on a native dialog. */
  noTimeout?: boolean;
}

/** What makes a bridge client other than the default one. */
export interface BridgeClientOptions {
  /**
   * Where this client's bridge listens on loopback: a port, or a function asked
   * again after a network failure (a tunnel that was reopened on a new port).
   * Given, the client never probes the port range and keeps its token in memory
   * instead of in this origin's localStorage, so it never touches the pairing
   * with the bridge on this machine.
   */
  port: number | ((fresh: boolean) => number | Promise<number>);
  /**
   * Get a token from the bridge at `origin` (its `POST /pair`), however this
   * bridge is paired with. Omitted, the client pairs like the default one: by
   * account credential, else the host's consent prompt.
   */
  pair?: (origin: string) => Promise<string>;
}

/**
 * One bridge, one port, one token. `createBridgeClient()` with no options is
 * the bridge on this machine, found by probing and paired by origin — the
 * module-level exports below are that instance. With `{ port, pair }` it is a
 * second, independent client for a bridge reached some other way (a forwarded
 * port to another machine's agent host), sharing no state with the first.
 */
export function createBridgeClient(options?: BridgeClientOptions) {
  // In-memory for an instance with its own port; localStorage for the default.
  let ownToken: string | null = null;
  let cachedPort: number | null = null;
  /** A completed scan that found nothing — see `discover`. */
  let scanFoundNothing = false;

  /** The pairing token from a previous session (or, for an instance with its own port, from this one), if any. */
  function token(): string | null {
    return options ? ownToken : readLocal(TOKEN_KEY);
  }

  function setToken(value: string | null): void {
    if (options) ownToken = value;
    else writeLocal(TOKEN_KEY, value);
  }

  /**
   * Find the running bridge, preferring the port that worked last time.
   * Returns null when nothing is listening.
   */
  async function discover(force = false): Promise<number | null> {
    if (options) {
      if (!force && cachedPort !== null) return cachedPort;
      try {
        cachedPort = typeof options.port === "function" ? await options.port(force) : options.port;
      } catch {
        cachedPort = null;
      }
      return cachedPort;
    }
    if (!force && cachedPort !== null) return cachedPort;
    // "Nothing is listening" is an answer worth remembering too. Every port in the
    // range has to time out before we can conclude it, and resolving a source is a
    // per-surface call — so without this, a page with no desktop pays the whole
    // sequential scan again on every resolve. Cleared by `invalidatePort`,
    // which every explicit refresh path already calls, so a desktop launched after
    // the page still gets found.
    if (!force && scanFoundNothing) return null;

    const remembered = Number(readLocal(PORT_KEY));
    const order: number[] = BRIDGE_PORTS.includes(remembered as (typeof BRIDGE_PORTS)[number])
      ? [remembered, ...BRIDGE_PORTS.filter((p) => p !== remembered)]
      : [...BRIDGE_PORTS];

    for (const port of order) {
      if (await probe(port)) {
        cachedPort = port;
        writeLocal(PORT_KEY, String(port));
        return port;
      }
    }
    cachedPort = null;
    scanFoundNothing = true;
    writeLocal(PORT_KEY, null);
    return null;
  }

  /** Drop both memoized verdicts so the next call re-probes (or re-asks for the port). */
  function invalidatePort(): void {
    cachedPort = null;
    scanFoundNothing = false;
  }

  /** Whether the bridge is reachable at all (no pairing required). */
  async function health(): Promise<{ ok: boolean; port: number | null }> {
    const port = await discover(true);
    if (options) return { ok: port !== null && (await probe(port)), port };
    return { ok: port !== null, port };
  }

  async function requirePort(): Promise<number> {
    const port = await discover();
    if (port === null) throw new Error("The desktop app isn't running on this machine.");
    return port;
  }

  /**
   * Ask the host for a token for this origin.
   *
   * A caller SIGNED IN AS THE HOST'S OWN USER is let straight through: the
   * account credential travels in `token`, the host resolves it against
   * unified-api, and a match mints without a prompt — silent or not, first time
   * or not. Being signed in as the user IS the permission; asking a second time
   * in a modal only taught people to click Allow.
   *
   * Without a credential there is nothing to check, and the loopback bridge is
   * reachable by any page on the machine — so that case still PARKS on the host's
   * consent prompt (120s, then 403) and must only be reached from an explicit
   * user action. `silent: true` skips the prompt and takes the 403 instead.
   *
   * An instance made with its own `pair` asks that instead, every time.
   */
  async function pair(name = defaultPairName(), silent = false): Promise<string> {
    const port = await discover(true);
    if (port === null) throw new Error("The desktop app isn't running on this machine.");
    if (options?.pair) {
      const minted = await options.pair(bridgeOrigin(port));
      if (typeof minted !== "string" || !minted) throw new Error("Pairing returned no token.");
      setToken(minted);
      return minted;
    }
    // Best effort: a signed-out surface simply pairs the old way.
    const account = await unifiedToken();
    const res = await fetch(`${bridgeOrigin(port)}/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name,
        ...(silent ? { silent: true } : {}),
        ...(account ? { token: account } : {}),
      }),
    });
    if (res.status === 403) throw new Error("The desktop app declined this connection.");
    if (!res.ok) throw new Error(`Pairing failed (HTTP ${res.status}).`);
    const body = (await res.json()) as { token?: unknown };
    if (typeof body?.token !== "string" || !body.token)
      throw new Error("Pairing returned no token.");
    setToken(body.token);
    return body.token;
  }

  /**
   * Silent (re-)pair — never prompts, so it is safe on a page-load path.
   *
   * It succeeds in two cases: the caller is signed in as the host's user, or the
   * origin was approved by hand once before. Either way the host answers without
   * bothering anybody, and a refusal surfaces as a normal error rather than a
   * surprise modal.
   */
  let reauthorizing: Promise<string> | null = null;
  function ensureToken(): Promise<string> {
    if (!reauthorizing) {
      reauthorizing = pair(defaultPairName(), true).finally(() => {
        reauthorizing = null;
      });
    }
    return reauthorizing;
  }

  async function send(path: string, opts: RequestOptions, bearer: string): Promise<Response> {
    const port = await requirePort();
    return await fetch(`${bridgeOrigin(port)}${path}`, {
      method: opts.method ?? "GET",
      headers: {
        Authorization: `Bearer ${bearer}`,
        ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      ...(opts.noTimeout ? {} : { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }),
    });
  }

  /**
   * One authenticated round-trip, retried once through a silent re-pair when the
   * host restarted (tokens are in-memory server-side, so a restart 401s every
   * client that was paired before it). An instance with its own `pair` has no
   * stored approval to wait for, so it pairs on first use too.
   */
  async function authed(path: string, opts: RequestOptions = {}): Promise<Response> {
    const bearer = token() ?? (options?.pair ? await ensureToken() : null);
    if (!bearer) throw new Error("Not connected to the desktop app.");
    let res: Response;
    try {
      res = await send(path, opts, bearer);
    } catch {
      // Network-level failure (fetch itself rejected, not an HTTP status): the
      // cached port may be stale — e.g. the desktop restarted on a different
      // port. Re-probe the range once and retry once; do not loop.
      invalidatePort();
      await discover(true);
      res = await send(path, opts, bearer);
    }
    if (res.status === 401) {
      const fresh = await ensureToken();
      res = await send(path, opts, fresh);
    }
    if (!res.ok) throw new Error(`Agent bridge request failed (HTTP ${res.status}).`);
    return res;
  }

  /** One authenticated JSON round-trip to any route — for a verb this client has no named method for. */
  async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
    const res = await authed(path, opts);
    const text = await res.text();
    return (text ? JSON.parse(text) : null) as T;
  }

  /**
   * SSE over `fetch`, not `EventSource`.
   *
   * `EventSource` cannot set an `Authorization` header, and the contract makes
   * every endpoint but `/health` bearer-authenticated. The alternatives were a
   * token in the query string (leaks into logs/history and would have to be a
   * documented exception to the bearer rule) or reading the stream ourselves —
   * which is what this does. The wire format is unchanged: named SSE events with
   * JSON `data`, exactly as the contract specifies.
   *
   * Resolves once the response HEADERS are in, so the caller can `await` this and
   * then `POST /runs` with the stream provably attached (agent-bridge.md: "Clients
   * must open the SSE stream before POST /runs").
   */
  async function openRunEvents(
    runId: string,
    handlers: BridgeRunHandlers,
  ): Promise<BridgeEventStream> {
    const controller = new AbortController();
    const bearer = token() ?? (options?.pair ? await ensureToken() : null);
    if (!bearer) throw new Error("Not connected to the desktop app.");

    const attach = async (b: string): Promise<Response> =>
      await fetch(`${bridgeOrigin(await requirePort())}/runs/${encodeURIComponent(runId)}/events`, {
        headers: { Authorization: `Bearer ${b}`, Accept: "text/event-stream" },
        signal: controller.signal,
      });

    let res: Response;
    try {
      res = await attach(bearer);
    } catch {
      // As in `authed`: the cached port may be stale (the desktop restarted on another
      // port, or a forwarded port's machine stopped). A run opens this stream first, so
      // without this every run fails until something else refreshes the port.
      invalidatePort();
      await discover(true);
      res = await attach(bearer);
    }
    if (res.status === 401) res = await attach(await ensureToken());
    if (!res.ok || !res.body) {
      controller.abort();
      throw new Error(`Could not open the run stream (HTTP ${res.status}).`);
    }

    void pump(res.body, handlers, controller.signal);
    return { close: () => controller.abort() };
  }

  return {
    token,
    /**
     * Whether this origin has paired before. Source selection uses this as the
     * auto-activation gate: a page that has never paired must not probe its way
     * into raising a consent modal on somebody's desktop at page load.
     */
    hasToken: (): boolean => !!token(),
    /** Forget the token ("Disconnect", or a 401 we could not re-pair through). */
    clearToken: (): void => setToken(null),
    discover,
    invalidatePort,
    health,
    pair,
    ensureToken,
    request,
    detect: (): Promise<BridgeDetectResult> => request<BridgeDetectResult>("/detect"),
    async cursorModels(json: boolean): Promise<string> {
      const body = await request<{ output?: string }>(
        `/cursor/models?format=${json ? "json" : "text"}`,
      );
      return body?.output ?? "";
    },
    async startRun(body: BridgeStartBody): Promise<void> {
      await authed("/runs", { method: "POST", body });
    },
    async stopRun(runId: string): Promise<void> {
      await authed(`/runs/${encodeURIComponent(runId)}/stop`, { method: "POST", body: {} });
    },
    async mcpResult(id: string, result: unknown): Promise<void> {
      await authed("/mcp/result", { method: "POST", body: { id, result } });
    },
    /** List a directory on the bridge's machine (omit `path` for the default root). */
    async listDir(path?: string): Promise<LocalAgentDirListing> {
      const body = await request<unknown>("/list-dir", {
        method: "POST",
        body: path !== undefined ? { path } : {},
      });
      return normalizeDirListing(body);
    },
    /** Opens the host's native folder dialog. Long request; one at a time. */
    async pickFolder(): Promise<string | null> {
      const body = await request<{ path?: string | null }>("/pick-folder", {
        method: "POST",
        body: {},
        noTimeout: true,
      });
      return body?.path ?? null;
    },
    openRunEvents,
  };
}

export type BridgeClient = ReturnType<typeof createBridgeClient>;

// ── The bridge on this machine ──────────────────────────────────────────────
// One default instance; these are its methods under the names every caller
// already imports.

const local = createBridgeClient();

export const bridgeToken = local.token;
export const hasBridgeToken = local.hasToken;
export const clearBridgeToken = local.clearToken;
export const discoverBridge = local.discover;
export const invalidateBridgePort = local.invalidatePort;
export const bridgeHealth = local.health;
export const pairBridge = local.pair;
export const ensureBridgeToken = local.ensureToken;
export const bridgeDetect = local.detect;
export const bridgeCursorModels = local.cursorModels;
export const bridgeStartRun = local.startRun;
export const bridgeStopRun = local.stopRun;
export const bridgeMcpResult = local.mcpResult;
export const bridgeListDir = local.listDir;
export const bridgePickFolder = local.pickFolder;
export const openRunEvents = local.openRunEvents;

// ── Run event stream ────────────────────────────────────────────────────────

async function pump(
  body: ReadableStream<Uint8Array>,
  handlers: BridgeRunHandlers,
  signal: AbortSignal,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let sawExit = false;
  const trackingHandlers: BridgeRunHandlers = {
    ...handlers,
    onExit: (exit) => {
      sawExit = true;
      handlers.onExit(exit);
    },
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      // SSE frames are separated by a blank line; tolerate CRLF.
      let split: number;
      while ((split = indexOfFrameEnd(buffer)) !== -1) {
        const frame = buffer.slice(0, split);
        buffer = buffer.slice(split).replace(/^(\r?\n){2}/, "");
        dispatchFrame(frame, trackingHandlers);
      }
    }
    if (!sawExit && !signal.aborted) {
      handlers.onError?.("Agent bridge stream ended before the run finished");
    }
  } catch (err) {
    if (!signal.aborted) {
      handlers.onError?.(err instanceof Error ? err.message : String(err));
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

function indexOfFrameEnd(buffer: string): number {
  const lf = buffer.indexOf("\n\n");
  const crlf = buffer.indexOf("\r\n\r\n");
  if (lf === -1) return crlf;
  if (crlf === -1) return lf;
  return Math.min(lf, crlf);
}

/** Parse one `event:`/`data:` frame and route it. Exported for tests. */
export function dispatchFrame(frame: string, handlers: BridgeRunHandlers): void {
  let name = "message";
  const dataLines: string[] = [];
  for (const rawLine of frame.split(/\r?\n/)) {
    if (rawLine.startsWith(":")) continue; // comment / keep-alive
    const colon = rawLine.indexOf(":");
    const field = colon === -1 ? rawLine : rawLine.slice(0, colon);
    const value = colon === -1 ? "" : rawLine.slice(colon + 1).replace(/^ /, "");
    if (field === "event") name = value;
    else if (field === "data") dataLines.push(value);
  }
  if (!dataLines.length) return;
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(dataLines.join("\n")) as Record<string, unknown>;
  } catch {
    return;
  }
  switch (name) {
    case "line":
      if (typeof data.line === "string") handlers.onLine(data.line);
      break;
    case "exit":
      handlers.onExit({
        code: typeof data.code === "number" ? data.code : null,
        canceled: data.canceled === true,
        stderr: typeof data.stderr === "string" ? data.stderr : "",
      });
      break;
    case "mcp-list":
      if (typeof data.id === "string") handlers.onMcpList?.(data.id);
      break;
    case "mcp-call":
      if (typeof data.id === "string" && typeof data.name === "string") {
        handlers.onMcpCall?.(data.id, data.name, data.arguments);
      }
      break;
  }
}
