import type { Core } from "../../core/core";
// The live socket for one workspace: `WS /api/v1/sync/:workspaceId/live` on
// unified-api (PROTOCOL.md "Sync live socket"). It carries document updates,
// presence and pokes; it never carries record data.
//
// It connects to unified-api DIRECTLY, like the relay socket: dev proxies and
// the desktop's loopback proxy drop the upgrade. The base resolves as
// `wsBaseUrl` option → the host's `configureLocalAgents({ wsBaseUrl })` → the
// client's absolute `apiUrl` → the page origin.
//
// Lifecycle: open while something holds it (`retain()`), close 60 s after the
// page is hidden or when the last holder releases — an idle socket keeps a
// Cloud Run instance billing. Reconnects with backoff. With no WebSocket at
// all, `connected` stays false and callers fall back to HTTP polling.
import { localAgentsConfig } from "../../localAgents/config";
import { emit } from "./emit";

export const HIDDEN_CLOSE_MS = 60_000;
const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 30_000;

export type LiveFrame = { type: string; [k: string]: unknown };

export interface LiveSocketOptions {
  wsBaseUrl?: string;
  /** Injected for tests / node; defaults to `globalThis.WebSocket`. */
  webSocket?: typeof WebSocket;
  /**
   * A socket for one shared item (`<app>/<type>/<id>`, each part encoded), as a
   * guest opens it. When the server closes it with 4403 it stays closed.
   */
  item?: string;
  onAccessEnded?: () => void;
}

/** The server's close code for "your access ended". */
const CLOSE_FORBIDDEN = 4403;

export type Listener = (frame: LiveFrame) => void;

function withApiPrefix(base: string): string {
  const trimmed = base.replace(/\/+$/, "");
  return /\/v\d+$/.test(trimmed) ? trimmed : `${trimmed}/api/v1`;
}

export function liveSocketUrl(
  client: Core,
  workspaceId: string,
  explicit?: string,
  item?: string,
): string {
  const api = client.apiUrl.trim();
  const configured = localAgentsConfig().wsBaseUrl?.trim();
  const base =
    (explicit?.trim() && withApiPrefix(explicit.trim())) ||
    (configured && withApiPrefix(configured)) ||
    (/^https?:\/\//i.test(api) && withApiPrefix(api)) ||
    `${typeof location !== "undefined" ? location.origin : "http://localhost"}/api/v1`;
  const url = new URL(`${base}/sync/${encodeURIComponent(workspaceId)}/live`);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  if (item) url.searchParams.set("item", item);
  return url.toString();
}

export class LiveSocket {
  /** Server-assigned id for this connection (from `hello`); null while closed. */
  clientId: string | null = null;
  private ws: WebSocket | null = null;
  private refused = false;
  private holders = 0;
  private readonly listeners = new Set<Listener>();
  private readonly connectListeners = new Set<(connected: boolean) => void>();
  private backoff = BACKOFF_MIN_MS;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private hiddenTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly WS: typeof WebSocket | undefined;
  private readonly onVisibility = () => this.visibilityChanged();
  /** Joined doc rooms with how many local handles hold each (one server join per room). */
  private readonly joins = new Map<string, { doc: unknown; count: number }>();

  constructor(
    private readonly client: Core,
    private readonly workspaceId: string,
    private readonly opts: LiveSocketOptions = {},
  ) {
    this.WS = opts.webSocket ?? (globalThis as { WebSocket?: typeof WebSocket }).WebSocket;
  }

  /** True once the server said `hello` on the current connection. */
  get connected(): boolean {
    return this.clientId !== null;
  }

  /** Keep the socket open. Returns the release function. */
  retain(): () => void {
    this.holders += 1;
    if (this.holders === 1) {
      if (typeof document !== "undefined")
        document.addEventListener("visibilitychange", this.onVisibility);
      this.connect();
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.holders -= 1;
      if (this.holders === 0) {
        if (typeof document !== "undefined")
          document.removeEventListener("visibilitychange", this.onVisibility);
        this.disconnect();
      }
    };
  }

  onFrame(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Fires `true` after each `hello` (so holders re-join and resend) and `false` on each drop. */
  onConnection(listener: (connected: boolean) => void): () => void {
    this.connectListeners.add(listener);
    return () => this.connectListeners.delete(listener);
  }

  /** Join a doc room (refcounted across local handles; re-joined after each reconnect). */
  join(key: string, doc: unknown): void {
    const j = this.joins.get(key);
    if (j) j.count += 1;
    else {
      this.joins.set(key, { doc, count: 1 });
      this.send({ type: "join", doc });
    }
  }

  leave(key: string): void {
    const j = this.joins.get(key);
    if (!j) return;
    j.count -= 1;
    if (j.count > 0) return;
    this.joins.delete(key);
    this.send({ type: "leave", doc: j.doc });
  }

  /**
   * Hand a frame to every local listener except `from` — so another handle on
   * the same document (the server skips this whole socket) still sees an
   * update this one stored.
   */
  echo(frame: LiveFrame, from: Listener): void {
    for (const l of this.listeners) if (l !== from) emit([l], frame);
  }

  /** Send when connected; false means the caller should use HTTP instead. */
  send(frame: LiveFrame): boolean {
    if (!this.connected || !this.ws) return false;
    try {
      this.ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  /** The server can be reached again: don't sit out the rest of a long wait. */
  wake(): void {
    this.backoff = BACKOFF_MIN_MS;
    if (this.retryTimer) void this.connect();
  }

  private hidden(): boolean {
    return typeof document !== "undefined" && document.visibilityState === "hidden";
  }

  private visibilityChanged(): void {
    if (!this.hidden()) {
      if (this.hiddenTimer) clearTimeout(this.hiddenTimer);
      this.hiddenTimer = null;
      if (this.holders > 0 && !this.ws) this.connect();
      return;
    }
    if (this.hiddenTimer || !this.ws) return;
    this.hiddenTimer = setTimeout(() => {
      this.hiddenTimer = null;
      if (this.hidden()) this.disconnect();
    }, HIDDEN_CLOSE_MS);
  }

  private async connect(): Promise<void> {
    if (!this.WS || this.ws || this.refused || this.holders === 0 || this.hidden()) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const token = await (this.client as Core & { accessToken?: () => Promise<string> })
      .accessToken?.()
      .catch(() => "");
    if (this.ws || this.holders === 0) return;
    const url = liveSocketUrl(this.client, this.workspaceId, this.opts.wsBaseUrl, this.opts.item);
    let ws: WebSocket;
    try {
      ws = token ? new this.WS(url, [`unified-bearer.${token}`]) : new this.WS(url);
    } catch {
      return this.scheduleRetry();
    }
    this.ws = ws;
    ws.onmessage = (e) => {
      let frame: LiveFrame;
      try {
        frame = JSON.parse(String(e.data)) as LiveFrame;
      } catch {
        return;
      }
      if (frame.type === "hello") {
        this.clientId = String(frame.clientId);
        this.backoff = BACKOFF_MIN_MS;
        for (const j of this.joins.values()) this.send({ type: "join", doc: j.doc });
        emit(this.connectListeners, true);
        return;
      }
      emit(this.listeners, frame);
    };
    ws.onclose = (e) => {
      if (this.ws !== ws) return;
      this.ws = null;
      const was = this.connected;
      this.clientId = null;
      if (this.opts.item && e?.code === CLOSE_FORBIDDEN) {
        this.refused = true;
        return this.opts.onAccessEnded?.();
      }
      if (was) emit(this.connectListeners, false);
      this.scheduleRetry();
    };
  }

  private scheduleRetry(): void {
    if (this.holders === 0 || this.hidden() || this.retryTimer) return;
    const delay = this.backoff;
    this.backoff = Math.min(this.backoff * 2, BACKOFF_MAX_MS);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.connect();
    }, delay);
  }

  private disconnect(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.hiddenTimer) clearTimeout(this.hiddenTimer);
    this.retryTimer = this.hiddenTimer = null;
    const ws = this.ws;
    this.ws = null;
    const was = this.connected;
    this.clientId = null;
    try {
      ws?.close(1000);
    } catch {
      // already closed
    }
    if (was) emit(this.connectListeners, false);
  }
}
