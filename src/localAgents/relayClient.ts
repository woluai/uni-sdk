// Client side of the cross-device **agent relay**.
//
// Wire contract: UnifiedApp `apps/desktop/docs/agent-relay.md`. Peers are
// unified-api `modules/relay/` (the server) and the desktop's
// `agentCli/relayHost.ts` (the machine that actually runs the CLIs). This is a
// port of the desktop frontend's `src/agentCli/relayClient.ts` with Vue's `ref`
// replaced by the SDK's own `Observable` — the frames are byte-identical.
//
// A "client" here is any signed-in surface that wants to drive ANOTHER
// machine's Claude Code / Cursor. It lists the account's online hosts over
// plain HTTP, then opens one WebSocket per host it uses. Run-level frames are
// deliberately identical to the loopback bridge's, so `transport.ts` maps both
// backends onto the same lane surface and the CLIs' raw NDJSON lines reach the
// unchanged translators either way.
//
// Nothing here connects on import: `listRelayHosts()` is a GET, and
// `connectRelayHost()` is only called once a source has actually been chosen.
import { Observable } from "../core/_internal/observable";
import { dispatchRunEvent } from "./_internal/runEvents";
import { localAgentsConfig, relayWsBase, unifiedApiUrl, unifiedToken } from "./config";
import { type LocalAgentDirListing, normalizeDirListing } from "./dirListing";

export interface RelayCapabilities {
  claudeCode: { found: boolean };
  cursor: { found: boolean };
}

export interface RelayHost {
  deviceId: string;
  deviceName: string;
  capabilities: RelayCapabilities;
  connectedAt?: string;
}

export type ApprovalState = "unknown" | "pending" | "approved" | "denied";

export interface RelayDetectResult {
  claudeCode: { found: boolean; path: string | null };
  cursor: { found: boolean; path: string | null };
}

export interface RelayRunHandlers {
  onLine(line: string): void;
  onExit(exit: { code: number | null; canceled: boolean; stderr: string }): void;
  onMcpList?(id: string): void;
  onMcpCall?(id: string, name: string, args: unknown): void;
}

export interface RelayStartArgs {
  runId: string;
  lane: "claude-code" | "cursor";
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

/** Request/response frames time out; a run's stream does not (it can think for minutes). */
const REQUEST_TIMEOUT_MS = 30_000;
/**
 * A polling host opens its socket on its next poll after a knock, so a 4404
 * right after one means "not yet". Longer than one poll, shorter than ready().
 */
const WAKE_TIMEOUT_MS = 10_000;
const WAKE_RETRY_MS = 500;
/** The hub sends no pings; the client keeps the socket warm with a literal "ping". */
const PING_INTERVAL_MS = 25_000;
/** A ticket this close to expiry is replaced rather than reused. */
const TICKET_REFRESH_MARGIN_MS = 5_000;
/** Reconnect backoff, doubling to the ceiling. */
const BACKOFF_MIN_MS = 500;
const BACKOFF_MAX_MS = 15_000;
/** The hub takes nothing new on a connection 6 h old, so new work gets a new one before that. */
const RENEW_AFTER_MS = 5.5 * 60 * 60_000;
const DECLINED = "That computer declined this device.";

// ── Host listing ────────────────────────────────────────────────────────────

/**
 * The account's currently online hosts. A plain authenticated GET — listing is
 * NOT a connection, so it is safe to call while merely deciding which compute
 * source to offer, and it raises no consent anywhere.
 *
 * Goes through the ordinary `/api/v1/*` path the rest of the SDK uses (a dev
 * proxy handles it in standalone dev); only the WebSockets below need an
 * absolute base.
 */
export async function listRelayHosts(): Promise<RelayHost[]> {
  const token = await unifiedToken();
  if (!token) return [];
  const base = unifiedApiUrl().replace(/\/+$/, "");
  const res = await fetch(`${base}/api/v1/relay/hosts`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`Relay host listing failed (HTTP ${res.status}).`);
  const data = (await res.json()) as unknown;
  const rows = Array.isArray(data) ? data : ((data as { hosts?: unknown })?.hosts ?? []);
  if (!Array.isArray(rows)) return [];
  return rows.filter(isRelayHost);
}

function isRelayHost(value: unknown): value is RelayHost {
  const v = value as RelayHost | null;
  return !!v && typeof v.deviceId === "string" && typeof v.deviceName === "string";
}

// ── Presence, status, knock ─────────────────────────────────────────────────
//
// A sharing desktop holds no socket until someone needs one: it polls `/presence`,
// clients poll `/status` and `/knock` a host to bring its socket up
// (agent-relay.md § On-demand sockets). All plain HTTP, like the listing above.

export interface RelayHostStatus {
  deviceId: string;
  /** A host socket is up, so connecting needs no knock. */
  socket: boolean;
  /** When its capabilities last changed: re-read the listing if this moved. */
  capabilitiesAt: number;
  /** Conversations with a turn running on that host. */
  working: string[];
  /** Conversations waiting on the user there → what they wait for. */
  awaiting: Record<string, string>;
}

export interface RelayStatus {
  hosts: RelayHostStatus[];
  /** Moves on every chat write; null when the server has seen none since it started. */
  chatSync: number | null;
}

export interface RelayPresence {
  deviceId: string;
  deviceName?: string;
  working?: string[];
  awaiting?: Record<string, string>;
  capabilities?: Record<string, unknown>;
}

export interface RelayPresenceAnswer {
  /** A client wants this host's socket. */
  wake: boolean;
  chatSync: number | null;
  /** The server has no capabilities for this host, as after a restart. */
  sendCapabilities: boolean;
}

async function relayFetch(path: string, init: RequestInit = {}): Promise<Response | null> {
  const token = await unifiedToken();
  if (!token) return null;
  const base = unifiedApiUrl().replace(/\/+$/, "");
  return fetch(`${base}/api/v1/relay${path}`, {
    ...init,
    headers: { ...init.headers, Authorization: `Bearer ${token}` },
  });
}

/** `relayFetch`'s body, or null when signed out or the server didn't answer 2xx. */
async function relayJson<T>(path: string, init?: RequestInit): Promise<T | null> {
  const res = await relayFetch(path, init).catch(() => null);
  return res?.ok ? ((await res.json()) as T) : null;
}

function postJson(body: unknown): RequestInit {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

/** Who is online and what they run. Null when signed out or the server didn't answer. */
export async function relayStatus(): Promise<RelayStatus | null> {
  return relayJson<RelayStatus>("/status");
}

/**
 * Ask a polling host to open its socket. Null when the server didn't answer, in
 * which case the connect attempt still tells the caller where things stand.
 */
export async function knockRelayHost(
  deviceId: string,
): Promise<{ online: boolean; socket: boolean } | null> {
  return relayJson(`/knock/${encodeURIComponent(deviceId)}`, { method: "POST" });
}

/**
 * A host's poll. `status` lets it tell "this device isn't yours" (403, stop
 * polling) from a passing failure (try again next poll); 0 means signed out.
 */
export async function postRelayPresence(
  presence: RelayPresence,
): Promise<{ status: number; answer: RelayPresenceAnswer | null }> {
  const res = await relayFetch("/presence", postJson(presence));
  if (!res) return { status: 0, answer: null };
  return {
    status: res.status,
    answer: res.ok ? ((await res.json()) as RelayPresenceAnswer) : null,
  };
}

// ── WebSocket URL ───────────────────────────────────────────────────────────

/**
 * Relay WebSockets connect to unified-api DIRECTLY rather than through the
 * local proxies the HTTP calls use: dev proxies do not handle upgrades
 * reliably. `relayWsBase()` resolves the absolute unified-api base (see
 * config.ts), so `/relay/*` hangs off it directly.
 */
export function relayWsUrl(path: string): string {
  const url = new URL(`${relayWsBase()}/relay${path}`);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

interface RelayTicket {
  url: string;
  ticket: string;
  /** Epoch ms; 0 when the ticket's expiry could not be read (never reused). */
  expiresAt: number;
}

/** A refused ticket request; `fatal` means retrying on a timer cannot help. */
class RelayTicketError extends Error {
  constructor(
    message: string,
    readonly fatal: boolean,
  ) {
    super(message);
  }
}

/** Tickets are `<base64url JSON {x: expiry ms}>.<sig>`; only the expiry is read here. */
function ticketExpiry(ticket: string): number {
  try {
    const b64 = (ticket.split(".")[0] ?? "").replace(/-/g, "+").replace(/_/g, "/");
    const x = (JSON.parse(atob(b64)) as { x?: unknown }).x;
    return typeof x === "number" ? x : 0;
  } catch {
    return 0;
  }
}

/**
 * One-use-ish credential for the hub's WebSocket. The WebSocket is served by
 * the Cloudflare hub, not unified-api, so unified-api mints a short-lived
 * ticket (POST /relay/ticket, normal auth) and the hub URL to present it to.
 */
async function fetchRelayTicket(hostDeviceId: string): Promise<RelayTicket> {
  // Display hints only — the trust anchor is the ticket. Without them the host's
  // approval card can only show an opaque id, and a consent prompt the user
  // cannot recognize is one they will click through.
  const res = await relayFetch(
    "/ticket",
    postJson({ hostDeviceId, deviceId: clientDeviceId(), deviceName: clientDeviceName() }),
  );
  if (!res) throw new RelayTicketError("Not signed in.", true);
  if (res.status === 503) {
    // Final only when there is no hub. Any other 503 passes, such as a sign-in that couldn't be checked.
    const { code } = (await res.json().catch(() => ({}))) as { code?: string };
    throw new RelayTicketError("The relay hub isn't available right now.", code === "no_hub");
  }
  if (res.status === 401) throw new RelayTicketError("Relay sign-in was refused.", true);
  if (!res.ok) throw new RelayTicketError(`Relay ticket failed (HTTP ${res.status}).`, false);
  const body = (await res.json()) as { url?: unknown; ticket?: unknown };
  if (typeof body.url !== "string" || typeof body.ticket !== "string") {
    throw new RelayTicketError("Relay ticket response was malformed.", false);
  }
  return {
    url: body.url.replace(/^http/, "ws"),
    ticket: body.ticket,
    expiresAt: ticketExpiry(body.ticket),
  };
}

/**
 * Browsers cannot set headers on a WebSocket handshake, so the token rides the
 * subprotocol (agent-relay.md § WS auth). The server echoes the selected
 * subprotocol back.
 */
export async function bearerSubprotocol(): Promise<string | null> {
  const token = await unifiedToken();
  return token ? `unified-bearer.${token}` : null;
}

/**
 * This surface's own identity, for the host's client list and block list.
 * Deliberately
 * client-local and not an auth input: a browser tab has no registered device id,
 * and inventing one the server trusted would be a hole — the contract has the
 * server report `deviceVerified: false` for exactly this case. Stable across
 * reloads so a block the user set stays set across them.
 */
const CLIENT_ID_KEY = "unified.agentRelay.clientId";

export function clientDeviceId(): string {
  try {
    const existing = globalThis.localStorage?.getItem(CLIENT_ID_KEY);
    if (existing) return existing;
    const fresh = crypto.randomUUID();
    globalThis.localStorage?.setItem(CLIENT_ID_KEY, fresh);
    return fresh;
  } catch {
    return "browser";
  }
}

export function clientDeviceName(): string {
  const name = localAgentsConfig().clientName?.trim() || "UnifiedAI app";
  if (typeof location === "undefined") return name;
  return `${name} (${location.host})`;
}

// ── Connection ──────────────────────────────────────────────────────────────

/** Something under way, and the socket it goes over. */
interface OnSocket {
  ws: WebSocket | null;
}

interface Pending extends OnSocket {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface Run extends OnSocket {
  handlers: RelayRunHandlers;
}

export interface RelayConnection {
  readonly deviceId: string;
  /** Observable so a UI can render live state without polling. */
  readonly approval: Observable<ApprovalState>;
  readonly connected: Observable<boolean>;
  readonly host: Observable<RelayHost | null>;
  readonly lastError: Observable<string | null>;
  /** Resolves once the socket is attached AND the host has approved this device. */
  ready(timeoutMs?: number): Promise<void>;
  detect(): Promise<RelayDetectResult>;
  cursorModels(json: boolean): Promise<string>;
  pickFolder(): Promise<string | null>;
  listDir(path?: string): Promise<LocalAgentDirListing>;
  /**
   * The repository each path belongs to, index-for-index, `null` where there is
   * none. Batched because a caller learns a run's paths together and the host
   * answers with filesystem stats — one round trip rather than a walk over the
   * wire. A host that restricts remote access answers `null` for anything
   * outside the grant, indistinguishable from "not in a repo".
   */
  repoRoots(paths: string[]): Promise<Array<string | null>>;
  startRun(args: RelayStartArgs, handlers: RelayRunHandlers): Promise<void>;
  stopRun(runId: string): void;
  mcpResult(id: string, result: unknown): void;
  close(): void;
}

/**
 * Open (or reuse) the connection to one host. Connections are cached per
 * deviceId for the app session — a second caller gets the live socket rather
 * than a second `client-open` on the host. The object outlives its sockets:
 * `ready()` replaces one that is too old for new work.
 */
const connections = new Map<string, RelayConnection>();

export function connectRelayHost(deviceId: string): RelayConnection {
  const existing = connections.get(deviceId);
  if (existing) return existing;
  const conn = createConnection(deviceId);
  connections.set(deviceId, conn);
  return conn;
}

/** Drop a cached connection ("disconnect", source switch). */
export function closeRelayHost(deviceId: string): void {
  connections.get(deviceId)?.close();
  connections.delete(deviceId);
}

export function closeAllRelayHosts(): void {
  for (const id of [...connections.keys()]) closeRelayHost(id);
}

function createConnection(deviceId: string): RelayConnection {
  const approval = new Observable<ApprovalState>("unknown");
  const connected = new Observable(false);
  const host = new Observable<RelayHost | null>(null);
  const lastError = new Observable<string | null>(null);

  const pending = new Map<string, Pending>();
  const runs = new Map<string, Run>();
  /** The socket each tool call came over: its answer goes back there. */
  const calls = new Map<string, WebSocket>();
  const readyWaiters: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];

  /** The one new work goes over. One set aside lives on in what it still has in `runs` and `pending`. */
  let socket: WebSocket | null = null;
  let age = 0;
  let agedAt = 0;
  let backoff = BACKOFF_MIN_MS;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let closedByUs = false;
  let opening = false;
  /** While set and in the future, a 4404 means the knocked host hasn't opened yet. */
  let wakeUntil = 0;
  /** Reused across 4404 wake retries; dropped near expiry or after a refused open. */
  let ticket: RelayTicket | null = null;

  /**
   * How long `socket` has been open, by the wall clock, which also counts sleep. Added up at every
   * ping, so a clock set back loses one ping's worth at most, and one set forward renews once.
   */
  function socketAge(): number {
    const now = Date.now();
    age += Math.max(0, now - agedAt);
    agedAt = now;
    return age;
  }

  /** Leave `socket` to what it still has under way, so that the next `open()` makes a new one. */
  function setAside(): void {
    const old = socket;
    socket = null;
    wakeUntil = 0;
    closeIfDone(old);
    approval.set("unknown");
    connected.set(false);
  }

  function closeIfDone(ws: WebSocket | null): void {
    const busy = [...runs.values(), ...pending.values()].some((entry) => entry.ws === ws);
    if (ws !== socket && !busy) ws?.close();
  }

  function settleReady(): void {
    if (approval.get() !== "approved" || !connected.get()) return;
    while (readyWaiters.length) readyWaiters.shift()?.resolve();
  }

  function failReady(message: string): void {
    while (readyWaiters.length) readyWaiters.shift()?.reject(new Error(message));
  }

  /** A terminal answer: record it and release everyone waiting on `ready()`. */
  function refuse(message: string): void {
    lastError.set(message);
    failReady(message);
  }

  /**
   * Why a `ready()` wait ran out. A socket that never opened is a CONNECTION
   * failure — reporting it as "not approved" invents a refusal the host never
   * made and sends the user hunting for an approval prompt that isn't there.
   */
  function notReadyReason(): string {
    if (!connected.get()) return lastError.get() ?? "Couldn't reach that computer.";
    if (approval.get() === "denied") return DECLINED;
    return "That computer didn't answer in time.";
  }

  function send(frame: Record<string, unknown>, ws = socket): void {
    if (ws?.readyState !== 1 /* OPEN */) {
      throw new Error("Not connected to that computer.");
    }
    ws.send(JSON.stringify(frame));
  }

  /** `send` for a frame nothing waits on: a dead socket already ended what it was about. */
  function trySend(frame: Record<string, unknown>, ws?: WebSocket | null): void {
    try {
      send(frame, ws);
    } catch {}
  }

  function request(frame: Record<string, unknown>, timeoutMs: number | null = REQUEST_TIMEOUT_MS) {
    const id = crypto.randomUUID();
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const entry: Pending = { resolve, reject, ws: socket };
      if (timeoutMs !== null) {
        entry.timer = setTimeout(() => {
          takePending(id);
          reject(new Error("The other computer didn't answer in time."));
        }, timeoutMs);
      }
      pending.set(id, entry);
      try {
        send({ ...frame, id });
      } catch (err) {
        takePending(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** Forget something under way. A socket set aside closes with its last. */
  function take<T extends OnSocket>(from: Map<string, T>, id: string): T | undefined {
    const entry = from.get(id);
    from.delete(id);
    if (entry) closeIfDone(entry.ws);
    return entry;
  }

  /** Claim a waiting request: forget it and stop its clock. */
  function takePending(id: string): Pending | undefined {
    const entry = take(pending, id);
    clearTimeout(entry?.timer);
    return entry;
  }

  /** One inbound frame → local state / handlers. Exported behavior under test. */
  function handleFrame(frame: Record<string, unknown>, ws: WebSocket): void {
    // `approval` and `host` are about the socket in use, not about one set aside.
    if (ws !== socket && (frame.type === "attached" || frame.type === "approval")) return;
    switch (frame.type) {
      case "attached": {
        const h = frame.host as RelayHost | undefined;
        if (h && typeof h.deviceId === "string") host.set(h);
        // The host answers with `approval`; ask explicitly so a host that only
        // pushes on change still tells us where we stand.
        trySend({ type: "approve?" });
        break;
      }
      case "approval": {
        const state = frame.state;
        approval.set(
          state === "approved" || state === "pending" || state === "denied" ? state : "unknown",
        );
        if (approval.get() === "approved") settleReady();
        if (approval.get() === "denied") refuse(DECLINED);
        break;
      }
      case "host-closed":
        // A host with nothing to do closes its socket. Only a run it took with it is news.
        if (runs.size) lastError.set("That computer went offline.");
        endAllRuns("the host went offline", ws);
        break;
      // ALLOWLIST, not a formality: a reply whose type is missing here is
      // silently dropped and its caller waits out the full timeout instead of
      // failing. Adding a request verb means adding its result here too.
      case "detect-result":
      case "cursor-models-result":
      case "pick-folder-result":
      case "list-dir-result":
      case "repo-root-result":
        if (typeof frame.id === "string") takePending(frame.id)?.resolve(frame);
        break;
      case "exit": {
        const runId = typeof frame.runId === "string" ? frame.runId : "";
        const run = take(runs, runId);
        if (run) dispatchRunEvent("exit", frame, run.handlers);
        break;
      }
      case "line":
      case "mcp-list":
      case "mcp-call": {
        const run = typeof frame.runId === "string" ? runs.get(frame.runId) : undefined;
        if (!run) break;
        if (frame.type !== "line" && typeof frame.id === "string") calls.set(frame.id, ws);
        dispatchRunEvent(frame.type, frame, run.handlers);
        break;
      }
      case "error": {
        const message = typeof frame.message === "string" ? frame.message : "Relay error";
        lastError.set(message);
        if (typeof frame.id === "string") takePending(frame.id)?.reject(new Error(message));
        if (typeof frame.runId === "string") {
          const run = take(runs, frame.runId);
          run?.handlers.onExit({ code: null, canceled: false, stderr: message });
        }
        break;
      }
    }
  }

  /**
   * Every in-flight run dies with its socket (without `ws`: all of them).
   * Surfacing it as a normal `exit` (rather than leaving the turn hanging
   * forever) lets the lane's existing failure path render it — the CLI on the
   * far side is genuinely gone.
   */
  function endAllRuns(reason: string, ws?: WebSocket): void {
    for (const [runId, run] of [...runs]) {
      if (ws && run.ws !== ws) continue;
      take(runs, runId);
      run.handlers.onExit({
        code: null,
        canceled: false,
        stderr: `Relay connection lost: ${reason}`,
      });
    }
    for (const [id, entry] of [...pending]) {
      if (ws && entry.ws !== ws) continue;
      takePending(id)?.reject(new Error(`Relay connection lost: ${reason}`));
    }
  }

  function reportOffline(): void {
    wakeUntil = 0;
    refuse("That computer is offline.");
  }

  async function open(): Promise<void> {
    if (closedByUs || opening || socket) return;
    opening = true;
    try {
      await connect();
    } finally {
      opening = false;
    }
  }

  async function connect(): Promise<void> {
    if (!wakeUntil) wakeUntil = Date.now() + WAKE_TIMEOUT_MS;
    const knock = await knockRelayHost(deviceId);
    if (closedByUs) return;
    if (knock && !knock.online) return reportOffline();
    // Tickets live 60 s, so one is fetched per attempt only when the cached
    // one is spent; a 4404 wake retry arrives well inside that.
    if (!ticket || ticket.expiresAt - Date.now() < TICKET_REFRESH_MARGIN_MS) {
      try {
        ticket = await fetchRelayTicket(deviceId);
      } catch (err) {
        if (closedByUs) return;
        const message = err instanceof Error ? err.message : String(err);
        if (err instanceof RelayTicketError && err.fatal) return refuse(message);
        lastError.set(message);
        scheduleRetry();
        return;
      }
      if (closedByUs) return;
    }
    let ws: WebSocket;
    try {
      ws = new WebSocket(`${ticket.url}?ticket=${encodeURIComponent(ticket.ticket)}`);
    } catch (err) {
      lastError.set(err instanceof Error ? err.message : String(err));
      scheduleRetry();
      return;
    }
    let opened = false;
    let ping: ReturnType<typeof setInterval> | undefined;
    socket = ws;
    age = 0;
    agedAt = Date.now();

    ws.onopen = () => {
      opened = true;
      ping = setInterval(() => {
        // The close event of a dead network can come late.
        if (ws.readyState !== 1 /* OPEN */) return clearInterval(ping);
        socketAge();
        ws.send("ping");
      }, PING_INTERVAL_MS);
      connected.set(true);
      backoff = BACKOFF_MIN_MS;
      lastError.set(null);
    };
    // A socket that opens is not attached yet: 4404 arrives after the upgrade.
    ws.onmessage = (event: MessageEvent) => {
      if (typeof event.data !== "string" || event.data === "pong") return;
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(event.data) as Record<string, unknown>;
      } catch {
        return;
      }
      handleFrame(frame, ws);
    };
    ws.onclose = (event: CloseEvent) => {
      clearInterval(ping);
      // Set aside, or closed by us: only what it had under way ends with it.
      if (socket !== ws) return endAllRuns("socket closed", ws);
      connected.set(false);
      // A handshake the hub refused (1006 and friends) means the ticket is bad.
      if (!opened && event.code < 4000) ticket = null;
      socket = null;
      endAllRuns("socket closed", ws);
      // 4403 (not your device) is a terminal answer, not a transient failure.
      if (event.code === 4403) {
        wakeUntil = 0;
        approval.set("denied");
        return refuse("That computer isn't yours to use.");
      }
      // 4404 means no socket yet. Right after a knock that is the host on its way.
      if (event.code === 4404) {
        if (Date.now() >= wakeUntil) return reportOffline();
        return scheduleRetry(WAKE_RETRY_MS);
      }
      wakeUntil = 0;
      // A host with nothing to do closes its socket, and waking it again costs the
      // user money, so only reconnect for a caller who is waiting. ready() reopens.
      if (readyWaiters.length) scheduleRetry();
    };
    ws.onerror = () => {
      if (socket === ws) lastError.set("Relay connection error.");
    };
  }

  /** Reopen later: after `fixedMs`, or after the next backoff step. One timer at a time. */
  function scheduleRetry(fixedMs?: number): void {
    if (closedByUs || retryTimer) return;
    const delay = fixedMs ?? backoff;
    if (fixedMs === undefined) backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void open();
    }, delay);
  }

  void open();

  /** One request/response verb, once the host has approved us. */
  async function ask(frame: Record<string, unknown>, timeoutMs?: number | null) {
    await conn.ready();
    return request(frame, timeoutMs);
  }

  const conn: RelayConnection = {
    deviceId,
    approval,
    connected,
    host,
    lastError,

    ready(timeoutMs = REQUEST_TIMEOUT_MS) {
      // All new work passes here, also from whoever has held this object for hours.
      if (socket && approval.get() === "approved" && socketAge() >= RENEW_AFTER_MS) setAside();
      if (connected.get() && approval.get() === "approved") return Promise.resolve();
      if (approval.get() === "denied") {
        return Promise.reject(new Error(DECLINED));
      }
      if (!retryTimer) void open();
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(notReadyReason())), timeoutMs);
        readyWaiters.push({
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
        });
        settleReady();
      });
    },

    async detect() {
      const frame = await ask({ type: "detect" });
      return {
        claudeCode: normalizeDetect(frame.claudeCode),
        cursor: normalizeDetect(frame.cursor),
      };
    },

    async cursorModels(json: boolean) {
      const frame = await ask({ type: "cursor-models", format: json ? "json" : "text" });
      return typeof frame.output === "string" ? frame.output : "";
    },

    async pickFolder() {
      // No timeout: this blocks on a native dialog on the other machine.
      const frame = await ask({ type: "pick-folder" }, null);
      return typeof frame.path === "string" ? frame.path : null;
    },

    async listDir(path?: string) {
      // Default timeout: unlike `pick-folder` this never waits on a human.
      const frame = await ask({ type: "list-dir", ...(path !== undefined ? { path } : {}) });
      return normalizeDirListing(frame);
    },

    async repoRoots(paths: string[]) {
      if (!paths.length) return [];
      const frame = await ask({ type: "repo-root", paths });
      const roots = Array.isArray(frame.roots) ? frame.roots : [];
      // Never trust the host to have kept the shape: callers index this against
      // their own array, so pad/trim to the length they asked about.
      return paths.map((_, i) => {
        const r = roots[i];
        return typeof r === "string" && r ? r : null;
      });
    },

    async startRun(args, handlers) {
      await conn.ready();
      // Register BEFORE sending, so a host that answers instantly can't beat us.
      runs.set(args.runId, { handlers, ws: socket });
      try {
        send({ type: "start", ...args });
      } catch (err) {
        take(runs, args.runId);
        throw err;
      }
    },

    stopRun(runId: string) {
      trySend({ type: "stop", runId }, runs.get(runId)?.ws);
    },

    mcpResult(id: string, result: unknown) {
      trySend({ type: "mcp-result", id, result }, calls.get(id));
      calls.delete(id);
    },

    close() {
      closedByUs = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      endAllRuns("disconnected");
      socket?.close();
      socket = null;
      connected.set(false);
    },
  };
  return conn;
}

function normalizeDetect(value: unknown): { found: boolean; path: string | null } {
  const v = value as { found?: unknown; path?: unknown } | null;
  return {
    found: v?.found === true,
    path: typeof v?.path === "string" ? v.path : null,
  };
}
