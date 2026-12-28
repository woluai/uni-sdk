import type { Core } from "../../core/core";
// The live socket for one open document: `WS …/docs/:ns/:collection/:id/live` on
// unified-api (PROTOCOL.md "Sync live socket"). It only RECEIVES: stored updates
// and other people's presence. The one thing sent on it is our own presence;
// edits are saved over HTTP (doc.ts), so nothing is lost when it is down.
//
// It connects to unified-api DIRECTLY, like the relay socket: dev proxies and
// the desktop's loopback proxy drop the upgrade. The base resolves as
// `wsBaseUrl` option → the host's `configureLocalAgents({ wsBaseUrl })` → the
// client's absolute `apiUrl` → the page origin.
//
// Lifecycle: open from `open()` to `close()`. Reconnects with a jittered backoff,
// not while the page is hidden, and after 4403 (access ended) not until a read
// succeeds. A connection can be dead without a `close`, so one on which nothing
// comes after a renewal is replaced. With no WebSocket at all, `connected` stays
// false and the document polls over HTTP.
import { localAgentsConfig } from "../../localAgents/config";
import { emit } from "./emit";

const [RETRY_MIN_MS, RETRY_MAX_MS] = [3000, 20_000];
/** The server says something on the socket with each renewal. It may be behind a large update. */
const SIGN_WAIT_MS = 10_000;
const ACCESS_ENDED = 4403;

export type LiveFrame = { type: string; [k: string]: unknown };

export interface LiveSocketOptions {
  wsBaseUrl?: string;
  /** Injected for tests / node; defaults to `globalThis.WebSocket`. */
  webSocket?: typeof WebSocket;
}

/** Wait before try `tries` (from 1): `minMs` up to a doubling cap, spread so clients don't return at once. */
export function retryDelay(tries: number, maxMs: number, minMs = 1000): number {
  return minMs + Math.random() * (Math.min(maxMs, minMs * 2 ** tries) - minMs);
}

export function pageHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

function withApiPrefix(base: string): string {
  const trimmed = base.replace(/\/+$/, "");
  return /\/v\d+$/.test(trimmed) ? trimmed : `${trimmed}/api/v1`;
}

/** `path` is the route below the API prefix, e.g. `/sync/:ws/docs/…/live`. */
export function liveSocketUrl(client: Core, path: string, explicit?: string): string {
  const api = client.apiUrl.trim();
  const configured = localAgentsConfig().wsBaseUrl?.trim();
  const base =
    (explicit?.trim() && withApiPrefix(explicit.trim())) ||
    (configured && withApiPrefix(configured)) ||
    (/^https?:\/\//i.test(api) && withApiPrefix(api)) ||
    `${typeof location !== "undefined" ? location.origin : "http://localhost"}/api/v1`;
  const url = new URL(`${base}${path}`);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

export class LiveSocket {
  /** Server-assigned id for this connection (from `hello`); null while down. */
  clientId: string | null = null;
  /** How many frames have come. */
  heard = 0;
  private ws: WebSocket | null = null;
  private opened = false;
  /** The server ended our access: stay away until `allow()`. */
  private barred = false;
  /** Someone looks at the page again, and we were barred: connect as soon as we may. */
  private awaited = false;
  private tries = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly WS: typeof WebSocket | undefined;

  constructor(
    private readonly client: Core,
    private readonly path: string,
    private readonly opts: LiveSocketOptions,
    private readonly onFrame: (frame: LiveFrame) => void,
    /** `true` after each `hello`, `false` on each drop. */
    private readonly onConnection: (connected: boolean) => void,
  ) {
    this.WS = opts.webSocket ?? (globalThis as { WebSocket?: typeof WebSocket }).WebSocket;
  }

  /** True once the server said `hello` on the current connection. */
  get connected(): boolean {
    return this.clientId !== null;
  }

  open(): void {
    this.opened = true;
    void this.connect();
  }

  close(): void {
    this.opened = false;
    this.disconnect();
  }

  /** Connect now instead of waiting out the backoff (the page is visible again). */
  wake(): void {
    this.awaited = this.barred;
    if (!this.barred) void this.connect();
  }

  /** A read succeeded, so a socket the server closed for lost access may come back. */
  allow(): void {
    if (!this.barred) return;
    this.barred = false;
    if (this.awaited) void this.connect();
    else this.scheduleRetry();
    this.awaited = false;
  }

  /**
   * The server knows connection `clientId`, so the next drop starts the backoff anew. It said
   * so on the connection too: if that doesn't come soon, the connection is dead. `before`: what
   * `heard` was when the renewal was asked for.
   */
  renewed(clientId: string, before: number): void {
    this.tries = 0;
    if (this.heard > before) return;
    setTimeout(() => this.heard > before || this.drop(clientId), SIGN_WAIT_MS);
  }

  /** Connection `clientId` is of no use any more: replace it. */
  drop(clientId: string): void {
    if (this.clientId !== clientId) return;
    this.disconnect();
    this.scheduleRetry();
  }

  /** Send if connected; otherwise the frame is dropped. */
  send(frame: LiveFrame): void {
    if (!this.connected) return;
    try {
      this.ws?.send(JSON.stringify(frame));
    } catch {
      // closing: `onclose` follows
    }
  }

  private async connect(): Promise<void> {
    if (!this.WS || this.ws || !this.opened || pageHidden()) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const token = await (this.client as Core & { accessToken?: () => Promise<string> })
      .accessToken?.()
      .catch(() => "");
    if (this.ws || !this.opened) return;
    const url = liveSocketUrl(this.client, this.path, this.opts.wsBaseUrl);
    let ws: WebSocket;
    try {
      ws = token ? new this.WS(url, [`unified-bearer.${token}`]) : new this.WS(url);
    } catch {
      return this.scheduleRetry();
    }
    this.ws = ws;
    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      this.heard++;
      let frame: LiveFrame;
      try {
        frame = JSON.parse(String(e.data)) as LiveFrame;
      } catch {
        return;
      }
      if (frame.type === "hello") {
        this.clientId = String(frame.clientId);
        emit([this.onConnection], true);
        return;
      }
      emit([this.onFrame], frame);
    };
    ws.onclose = (e) => {
      if (this.ws !== ws) return;
      this.barred = e.code === ACCESS_ENDED;
      this.disconnect();
      this.scheduleRetry();
    };
  }

  private scheduleRetry(): void {
    if (!this.opened || this.barred || pageHidden() || this.retryTimer) return;
    this.retryTimer = setTimeout(
      () => {
        this.retryTimer = null;
        void this.connect();
      },
      retryDelay(++this.tries, RETRY_MAX_MS, RETRY_MIN_MS),
    );
  }

  private disconnect(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const ws = this.ws;
    this.ws = null;
    const was = this.connected;
    this.clientId = null;
    try {
      ws?.close(1000);
    } catch {
      // already closed
    }
    if (was) emit([this.onConnection], false);
  }
}
