// How the local-agent module gets its unified-api credential and base URL.
//
// The relay half (agent-relay.md) is an ordinary unified-api surface: `GET
// /api/v1/relay/hosts` over HTTP and a WebSocket whose bearer rides the
// `Sec-WebSocket-Protocol` value. Both need the SAME credential the caller's
// `UnifiedAI` already sends — a `uapi_` key, an OAuth access token, an internal
// JWT — so this module never reads env vars or invents a second auth path. The
// host wires its client in once with `configureLocalAgents({ client })` and the
// relay reads through it.
//
// The loopback bridge half needs none of this: it is authenticated by its own
// pairing token and works signed-out.

import type { UnifiedAI } from "../core/client";

export interface LocalAgentsConfig {
  /**
   * The client whose credential and API base URL the relay reuses. `client
   * .accessToken()` supplies the WS subprotocol bearer and the `GET /hosts`
   * Authorization header; `client.apiUrl` supplies the base.
   */
  client?: UnifiedAI | undefined;
  /**
   * Absolute unified-api origin+base for WebSockets (`sdk.sync` documents), when the client
   * is configured RELATIVE (`apiUrl: ""`, i.e. a dev proxy serves `/api/v1/*`).
   *
   * HTTP through a dev proxy is fine, but an upgrade through one is not
   * reliable — the desktop client connects its relay sockets directly to
   * unified-api for exactly this reason. Supply the absolute base here (e.g.
   * `https://api.unifiedai.dev/api/v1`) to do the same. When omitted and the
   * client is relative, the page's own origin is used, which works only if the
   * dev server proxies WebSocket upgrades.
   *
   * Explicitly `undefined` clears a previously configured value, since the
   * merge in `configureLocalAgents` is a spread.
   */
  wsBaseUrl?: string | undefined;
  /** Display label for this surface on the desktop's pairing / approval card. */
  clientName?: string | undefined;
}

let config: LocalAgentsConfig = {};

/**
 * Point the local-agent module at a configured SDK client. Idempotent; a later
 * call replaces the previous configuration (fields are merged, so passing only
 * `{ client }` keeps a previously set `wsBaseUrl`).
 */
export function configureLocalAgents(next: LocalAgentsConfig): void {
  config = { ...config, ...next };
}

export function localAgentsConfig(): Readonly<LocalAgentsConfig> {
  return config;
}

/** The bearer unified-api accepts from this surface; null when signed out, or when there was none to be had. */
export async function unifiedToken(): Promise<string | null> {
  return signedInToken().catch(() => null);
}

/** The same, but it rejects when there is a session and its token could not be had. */
export async function signedInToken(): Promise<string | null> {
  const client = config.client;
  if (!client) return null;
  try {
    return (await client.accessToken()) || null;
  } catch (err) {
    if (client.session?.status === "signed_out") return null;
    throw err;
  }
}

/** The base every unified-api HTTP path hangs off (`""` = relative). */
export function unifiedApiUrl(): string {
  return config.client?.apiUrl ?? "";
}
