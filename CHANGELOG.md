# Changelog

## Unreleased

### Breaking

- **Logo helpers moved to `@unifiedai/sdk/logos`.** `getProviderLogo`,
  `getModelLogo`, `listProviderLogos` (and the `LogoTheme` /
  `ProviderLogoInput` / `ModelLogoInput` types) are no longer exported from
  the root or `/node` entries. The ~58 KB generated logo table now stays out
  of the core bundle. Update imports to `@unifiedai/sdk/logos`.
- **`FakeSyncServer` and `FakeSyncServerOptions` moved to
  `@unifiedai/sdk/testing`.** Test doubles no longer ship in production
  bundles. Update imports to
  `@unifiedai/sdk/testing`.
- **Calendar removed.** `sdk.calendar` and calendar-specific date, recurrence,
  and sync-adapter exports are no longer available.
- **`actions.registerApp` no longer takes `oauthClientId`.** Only an operator links an
  app to an OAuth client; unified-api answers 403 `oauth_client_taken`.
- **Projects need a grant.** The server now answers an app without the person's grant
  on the namespace `projects` with 403 `storage_not_granted`, for every call of
  `sdk.projects` and `sdk.references`. A screen that gives an app access has to offer
  `projects`. In the same way an app needs a grant on `files` to list or read uploads
  and to name a `file_id` it didn't upload itself, and one on another app's namespace
  to see (read) or invoke (write) that app's actions.

### Deprecated

- **`sdk.artifacts` and `sdk.memory`.** unified-api no longer serves
  `/api/v1/artifacts` or `/api/v1/memory/events`, so every call fails. Use
  `sdk.projects` links with `sdk.references.resolve`, and `sdk.storage` for
  memory. Both will be removed in a later release.

### Added

- **A big query that is repeated brings only the rows that changed.** The client
  keeps the pages of 64 KB and more that it read (at most about 8 MB of text) and
  tells the server which rows it has. Needs unified-api on Workers; an older one
  answers as before.
- **`sdk.actions.accountApps()` and `runAccount()`**: read and change an app's
  data in the account through the server, with the app not installed. A big
  change comes back as `needs_approval` and is only made once the person allows
  it. Needs a server with `/api/v1/apps/actions`.
- **Sign in with a QR code.** `sdk.bootstrap({ qr: { onCode } })` on the node
  client, or `signInWithQr` from either entry. The person scans it with a phone
  that is signed in to Wolu; the app gets the same token set as from the browser.
  Needs a server with `client: "app"` on `/auth/qr`. (a949586)
- **`signal` for `bootstrap` and `signInWithBrowser`**, to stop waiting for one
  way of signing in and offer the other. (a949586)
- **`put(value, { expectVersion })`** writes only if the record is still at the
  version the caller read (0: it must not exist yet); otherwise it changes
  nothing and rejects with code `conflict`. The check and the write are one step
  on the server (unified-db 20261214120000), so of two writers who read the same
  version only the first lands.
- **`Collection.patch(id, fields)`** changes some fields of a stored record and
  leaves the rest and the blob as they are; `null` removes a field. Two devices
  patching different fields both keep their change.
- **`select` on `query()` and `page()`** returns only the named fields of each
  record, read out of the document by the database.
- `headers` on `RequestOptions`, `chat.completions.create` options and
  `agent.run`: extra request headers for one call (a host's trace id, say). They
  go on every step of a run and cannot replace the SDK's own headers.
- **Namespace sharing** (`sdk.storage.grants` / `sdk.sync.grants`) — any
  marketplace app can expose a namespaced storage/sync resource to other apps
  (`{ type: "app", appId }`) and authenticated agents (`{ type: "agent" }`)
  without baking domain types into the SDK. Local backends enforce grants;
  cloud backends map `403 storage_not_granted` / `sync_not_granted`.
  Opt-in agent packs: `storageTools(ns)` and `syncTools(ws, ns)`. Local
  UnifiedApp/desktop path: inject a shared `grantStore` (or use
  `createLocalSharingRuntime()` from `@unifiedai/sdk/testing`). Production
  unified-api deploy is out of scope.
- **Pro-gated cloud persistence.** Free (`plans.id = 0`) hitting cloud
  storage/fs/sync paths gets `PlanRequiredError` (`code: "plan_required"`,
  HTTP 403, `requiredPlan` / `currentPlanId`). Injected local backends are
  not gated. Local-dev models the gate via `FakeSyncServer({ cloudPlanId: 0 })`.
  Helper: `isCloudPlan` / `PLAN_FREE_ID`. `x-unified-caller: agent`
  when `callerKind: "agent"`.
- `X-Unified-App` request header from the client's `appId`, so a shared
  `uapi_` testing key can still attribute usage per app (honored by
  unified-api on own-credential API keys only).
- `ForbiddenError` (403) — credential accepted but not permitted (app-scoped
  token, disabled key). Terminal: refreshing won't help.
- `isUnifiedSdkError: true` marker on every SDK error, so SDK errors stay
  recognizable when a bundler duplicates class identities and `instanceof`
  breaks. `UnifiedError`, `UnifiedAIError`, `AuthenticationError`,
  `UnifiedAIAuthError`, and `StreamInterruptedError` preserve the standard
  ES2022 `cause` value.
- All subsystem error codes (storage, fs, sync, auth/bootstrap, streaming,
  client-side) are now registered in the `UnifiedErrorCode` union, built via
  a shared `subsystemError()` factory. Unregistered strings still compile.
- New subpath exports: `@unifiedai/sdk/logos` and `@unifiedai/sdk/testing`
  (see Breaking above).
- TypeDoc now generates API reference pages for all four public entry points.
- Client/per-request context compression for chat, messages, and responses,
  plus usage-display helpers `summarizeUsage`, `formatTokenCount`, `formatUsd`,
  and `formatTimeUntil`.
- Public node `Env`/`EnvReader` types for injected environment configuration.
- Public `SSEMessage` and node `DiscoveryRecord` types, completing the
  exported signatures of `parseSSE` and `DiscoveryReader`.
- **OAuth auto-bootstrap.** With no `token` configured, the first request on
  a node client bootstraps lazily. Failed attempts remain retryable; success
  or sign-out disarms implicit bootstrap so a signed-out client never silently
  reopens a browser.
- `onAuthEvent` hook: observability into the auth flow via an `AuthEvent`
  union (`keychain_lookup`, `handoff_attempt`, `handoff_result`,
  `browser_pkce_start`, `refresh_start`, `refresh_success`,
  `refresh_failure`, `sign_out`). Listeners run synchronously and thrown
  listener errors are isolated from auth.
- `signInTimeoutMs` option: bounds the browser sign-in wait (default 5
  minutes); expiry rejects with the new `auth_timeout` code and closes the
  loopback listener.
- Proactive OAuth refresh: access tokens refresh 60 seconds before expiry by
  default. `refreshSkewSeconds` configures the lead time (`0` disables it);
  proactive and reactive 401 refreshes share one single-flight operation.
- New `browser_open_failed` error code when the system browser can't be
  launched; the error identifies the failed opener and underlying process
  failure.
- `UNIFIEDAI_HANDOFF_TOKEN` env var: forwarded verbatim as an
  `x-handoff-token` header on desktop handoff requests (absent → header
  omitted).
- Trusted-token refresh failure now transitions `sdk.session` to `expired`
  and emits one `expired` event instead of leaving observable state stale.
- JSDoc on `appId` / `token` options documenting how the two auth modes
  coexist.
- Runnable source examples for browser trusted-token auth, Node OAuth
  streaming chat, and file upload progress.
- **`webTools()`** opt-in agent tool pack (`web_search` + `web_fetch`) —
  DuckDuckGo HTML search (no API key) plus SSRF-hardened page fetch. Compose
  with `fsTools()` into `sdk.agent.run({ tools })`. Pluggable `SearchBackend`
  for SearXNG later. Intended for Node/CLI/node-service (browser CORS blocks
  DuckDuckGo unless you inject a custom backend).

### Changed

- `get()` on a collection with a blob field reads the record and its blob in one
  request, and a save with a text blob sends it as text in a gzipped body (about a
  fifth of the bytes). Both work as before against a gateway without the routes.
- Writes to one record (`put`, `patch`, `delete`) go out one at a time, in the
  order they were called. Saves of a versioned record used to go out side by side.
- **Relay WebSocket auth** (`d2f8588`) — the client requests a short-lived hub
  ticket from unified-api and opens the Cloudflare relay URL with it, instead of
  upgrading through unified-api with a bearer subprotocol. One ticket covers
  host-wake (4404) retries while it is still valid; near-expiry and refused
  handshakes fetch a fresh ticket. Open sockets send a literal `ping` every 25 s.
- After a 401, a request is sent again only if the token provider returns a new
  token. An empty or unchanged token now fails at once with the same
  `auth_retry_still_unauthorized` error (status 401, the first response's body
  and headers) instead of being resent. A same-token resend could only succeed
  if the 401 came from a transient server-side token lookup error; that 401 is
  now surfaced instead of retried. In trusted-token mode, an empty or unchanged
  token no longer emits `refreshed` before `expired`.

- **`sdk.sync` polls less.** From every 5 seconds to every 60 while nothing changes,
  not at all while the page is hidden, and at once when it is shown again.
- PROTOCOL.md matches unified-api again: what a program may reach and with which
  grants, `/storage/*`, projects, references and members, actions, sync parameters,
  error codes, and what the cloud no longer serves.

### Fixed

- A sync edit that fails no longer puts back an older row over a newer one that came
  from the server in the meantime. An edit the server refuses is handed back with its
  ops through `workspace.onRefused()`.
- `sdk.sync` shows an edit as the server will store it: without `null` fields inside
  objects and lists, without the old blob after a `replace`, and with the version left
  alone when nothing changed. A row that was read can be changed at any depth without
  changing the view. An edit whose answer was lost comes back within seconds if it was
  stored. A first load that broke off is complete even when the database was restored
  before it went on.
- `SyncOp.bytes` is the blob's size, a number. It took the bytes themselves, which the
  server always refused.
- A listing of the account's computers that fails no longer empties the list: the known
  ones stay and `getLocalAgentStatus().relayHostsUnknown` says so. `listRelayHosts()`
  rejects with the server's status and code. One account's computers are never listed for
  the next: the list goes at a sign-out or when the account changes, and a host in
  trusted-token mode says it at once with `forgetRelayHosts()`.
- `sdk.sync`: another device's change to a row edited here just after no longer stays
  hidden, an accepted edit no longer vanishes when an older poll answer arrives, and
  several failed edits of one row all leave the view. Snapshots hold no edit the server
  has not accepted, and none is written after `stop()`.
- **The node client signs in at `wolu.ai` by default, and `apiUrl` is
  `https://api.wolu.ai`.** The old default addresses under `unifiedai.app` no
  longer exist. (a949586)
- **Security: `web_fetch` blocks disguised private addresses.** A trailing dot
  (`localhost.`) or an IPv6 address carrying a private IPv4 one
  (`[::ffff:127.0.0.1]`, NAT64, 6to4) passed the host check, so an agent could
  read local services or cloud metadata. All of `fe80::/10` is now blocked too.
- `sdk.agent.run` merges a tool call's streamed arguments in one pass. It parsed
  the whole text again for every delta, so a large `write_file` got slower the
  longer it streamed. The merged text and the parsed input are unchanged.
- A bridge client's run stream (`openRunEvents`) recovers from a dead port as
  its requests already did: on a network failure it asks for the port again and
  retries once. A run opens that stream first, so a desktop that restarted on
  another port, or a forwarded port whose machine stopped, failed every run
  with "Load failed".
- GitHub installs (`github:greedyafinc/uni-sdk#…`) resolve `.`, `./app`,
  `./logos`, and the other documented subpaths on a default `bun install`.
  `dist/` JS and `.d.ts` are committed; `prepare` skips the rebuild inside
  `node_modules` so `trustedDependencies` is no longer required (and no
  longer fails `bun install` when set).

### Changed

- **Shared SSE stream factory.** `messages` and `responses` streams now throw
  `StreamInterruptedError` when reading an established SSE response fails,
  matching `chat` — previously only `chat` surfaced read failures as typed
  errors.
- **Lazy resource getters.** All 22 resources are memoized lazy getters —
  constructed on first access instead of ~22 allocations at client
  construction.
- **Minified browser build** (~98 KB) and a `sideEffects` glob in
  `package.json` for better tree-shaking by consumers.
- `@napi-rs/keyring` is now an **optionalDependency** — install failures no
  longer break the SDK; the keychain is treated as unavailable.
- Internal consolidation: shared `sleep`/`poll`, MIME lookup,
  `fetchWithTimeout`, discovery-file, chunked-base64, and upload-progress
  helpers; shared KV keys/records/query and namespace/backend machinery for
  storage/fs/sync; a single ms-based `Retry-After` parser; dead node-only
  shims (`browser-auth.ts`, node `pkce.ts`, node `token-endpoint.ts`) deleted
  in favor of the shared core implementations.

### Fixed

- **Windows browser opener** now uses `rundll32 url.dll,FileProtocolHandler`
  instead of `cmd /c start`: cmd.exe re-parses its command line, so unquoted
  `&` separators in OAuth query strings truncated the URL and executed the
  remainder as shell commands.
- **Keychain unavailability no longer aborts bootstrap** — a locked or
  missing OS keychain falls through to the next token source.
- **Discovery-file handoff 404 falls through to browser PKCE** — a stale
  discovery file is not authoritative (env-injected handoff 404s still
  surface as `app_not_installed`, since the desktop set the port for this
  exact process).
- **Desktop handoff requests are bounded at 3 s** — a hung desktop no longer
  stalls bootstrap.
- **Loopback callback hardened against state races** — a callback with a
  mismatched `state` is answered with a 400 and the listener keeps waiting
  for the genuine redirect instead of consuming the pending flow.
- **`signOut()` race** — tokens are snapshotted, local state is cleared
  first, then the snapshot is revoked (best-effort, bounded), so a concurrent
  `bootstrap()` can no longer have its fresh session destroyed by a trailing
  clear.
- **Bootstrap/sign-out race** — if sign-out lands during an in-flight auth
  ladder, bootstrap now rejects with `code: "aborted"`, cannot resurrect the
  session or emit a late `signedIn`, and revokes any token family minted by
  the cancelled flow.
- **`references.resync` RangeError** on large payloads, fixed by the shared
  chunked base64 codec in `core/_internal/base64.ts`.

## 0.2.0

### Added

- Typed HTTP error hierarchy (UNI-84). Every resource (`chat`, `messages`,
  `responses`, `embeddings`, `images`, `models`, `usage`) now throws a
  status-specific subclass of `UnifiedAIError`:
  - `BadRequestError` (400)
  - `AuthenticationError` (401)
  - `NotFoundError` (404)
  - `RateLimitError` (429, generic throttling — exposes `retryAfter`)
  - `UsageLimitError` (429, plan quota exhausted — exposes `periodCost`,
    `limit`, `resetAt`, `isUsageLimit: true`)
  - `ServerError` (5xx)
- `UnifiedAIError` base now carries `headers` and `requestId` (read from
  `x-request-id` / `request-id`).
- `buildHttpError(message, status, body, headers?)` factory exported for
  consumers building custom transports on top of `Core`.

### Changed

- **Breaking-ish — `err.code` values changed for 400 and 429.** Previously
  any non-`{401,403,404,5xx}` failure surfaced as `code: "request_failed"`.
  Now: 400 → `"bad_request"`, 429 throttling → `"rate_limited"`, 429 quota
  exhausted → `"usage_limit_exceeded"`. Consumers branching on
  `err.code === "request_failed"` for those statuses must update. Prefer
  `instanceof` against the new subclasses going forward.
- **Breaking-ish — `UnifiedAIHttpErrorCode` union widened.** Added members
  `"bad_request"`, `"rate_limited"`, `"usage_limit_exceeded"`. Exhaustive
  `switch (err.code)` statements typed against this union will now fail
  to compile until the new cases are added.
- **`UnifiedAIAuthError` now extends `AuthenticationError`** (which extends
  `UnifiedAIError`). Existing `instanceof UnifiedAIAuthError` and
  `instanceof UnifiedError` checks keep working, and 401 refresh-failure
  errors now surface response headers and `requestId`. Previously
  `UnifiedAIAuthError` extended `UnifiedError` directly and dropped both.
- Consumers checking `error.message` strings for 401/429/etc. should
  switch to `instanceof`. All thrown values still subclass `Error`, so
  generic catch-all handlers keep working.

### Notes

- `RateLimitError` and `UsageLimitError` are **siblings**, not
  parent/child. A generic retry wrapper that only catches `RateLimitError`
  will *not* intercept `UsageLimitError` — which is the intended design,
  since retrying a quota-exhausted request will keep failing. Code that
  wants to log all 429s uniformly should catch both explicitly.
