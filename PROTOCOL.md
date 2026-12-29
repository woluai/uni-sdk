# Auth Protocol

Language-agnostic wire contract for `@unifiedai/sdk` and any future Rust/Go/Python ports.
Reimplement against this document and a Rust SDK should be able to read tokens
written by the TS SDK (and vice versa) without re-authenticating the user.

## Identifiers

- `client_id` — assigned per marketplace app at registration. Stable string.
- `user_id` — assigned per UnifiedAI user. Returned in token responses; SDKs never
  derive it themselves.

## Token shape

All token endpoints return and all SDKs persist the same JSON object:

```json
{
  "access_token": "string",
  "refresh_token": "string",
  "expires_at": 0,
  "user_id": "string",
  "client_id": "string"
}
```

`expires_at` is a Unix timestamp in seconds.

## Userinfo

`GET /api/v1/me` resolves the authenticated user's profile from the gateway.
Accepts any credential type unified-api honors on the Authorization header —
an OAuth access token, an app token, or a `uapi_` key — so any SDK caller can
hit it without first knowing which kind of token it holds.

```json
{
  "user": {
    "id": "string",
    "email": "string | null",
    "first_name": "string | null",
    "last_name": "string | null",
    "display_name": "string | null",
    "created_at": "string",
    "account_type": 0
  },
  "client": {
    "id": "string | null",
    "app_name": "string"
  }
}
```

`client.id` is the OAuth `client_id` for an OAuth-authenticated call, and
`null` for non-OAuth credentials (app token, `uapi_` key). `user.email` is
`null` when the identity provider didn't supply one.

`GET /api/v1/users/:id` resolves any user id to their public display info —
e.g. rendering project-member names in a shared workspace. Any authenticated
caller (same credential types as `/me`) may look up any id; because the
lookup isn't scoped to the caller's own account, the response is deliberately
narrower than `/me` and by design never includes `email` or `account_type`:

```json
{
  "user": {
    "id": "string",
    "first_name": "string | null",
    "last_name": "string | null",
    "display_name": "string | null",
    "created_at": "string"
  }
}
```

An unknown id returns `404` with body `{ "code": "user_not_found", ... }`,
which SDKs surface through their normal HTTP error mapping (e.g. the TS SDK's
`NotFoundError`) — no special-casing required.

`GET /api/v1/users?ids=<comma-separated>` batch-resolves multiple ids in one
round trip — e.g. rendering a list of project members without N+1 calls to
the by-id route. Same field set as the by-id route (no `email`/`account_type`):

```json
{
  "users": [
    {
      "id": "string",
      "first_name": "string | null",
      "last_name": "string | null",
      "display_name": "string | null",
      "created_at": "string"
    }
  ]
}
```

Found-only semantics: unknown or malformed ids in the list are silently
omitted from `users` rather than erroring — an absent id means "not found,"
not "request failed." Order of the returned `users` is unspecified. The
gateway caps at 100 ids after its own dedupe (`400` `"too_many_ids"` beyond
that) and rejects an empty id list (`400` `"invalid_ids"`); SDKs should dedupe
client-side before sending and reject locally rather than relying on the
server for a request that's already known to be too large — the TS SDK's
`sdk.users.list()` does this: short-circuiting to `{ users: [] }` for an
empty deduped list without a network call, and throwing a client-side
`UnifiedError` (`code: "invalid_input"`) above the 100-id cap instead of
truncating or round-tripping to the gateway's `400`.

## Per-request app attribution

`user_activity.app_name` (the dimension user analytics charts by) is
**server-derived from the credential**:

| Credential | `app_name` |
|---|---|
| Internal app-token JWT | JWT `app` claim |
| OAuth access token | `sessions.client_id` |
| `uapi_` API key | `api_keys.app_name`, unless overridden below |

A `uapi_` key is pinned to one `app_name` at create time, which collapses
attribution when one testing key is shared across apps. SDKs that know
their `appId` MUST send it as:

```
X-Unified-App: <slug>
```

`<slug>` matches `^[a-z0-9][a-z0-9-]{0,63}$` (same as `/auth/app-token`).
unified-api honors the header **only** on own-credential `uapi_` keys (and
auth bypass). Internal JWTs and OAuth tokens ignore it — a client cannot
relabel a server-issued app identity. Malformed values are ignored and the
key's stored `app_name` is kept.

The TypeScript SDK sends this header automatically when `appId` is set on
the client (`new UnifiedAI({ token, appId })`).

## Bootstrap order

An SDK MUST resolve tokens in this order on first call to `bootstrap()`:

1. **Keychain hit.** Read OS keychain entry for `(SERVICE, client_id)`. If a valid
   `TokenSet` is present, use it and stop. If the keychain itself is
   inaccessible (`keychain_unavailable`), fall through to the next step —
   an unusable secret store must not block sign-in.
2. **Env-var handoff.** If `UNIFIEDAI_HANDOFF_PORT` is set, `POST` to the desktop
   handoff endpoint on that port (see below). On `handoff_unreachable`, fall
   through. On 404 (`app_not_installed`), surface the error — do not fall back:
   the desktop injected the port into this exact process, so its answer is
   authoritative.
3. **Discovery-file handoff.** Read the discovery file (see below). If present
   and valid, `POST` to the desktop handoff endpoint on the file's port. Fall
   through on `handoff_unreachable` **and** on 404 (`app_not_installed`) —
   unlike step 2, a discovery file may be stale (a desktop that has since
   uninstalled or re-registered apps), so its 404 is not authoritative and the
   SDK proceeds to browser PKCE.
4. **Browser PKCE.** Open the user's system browser to the authorize URL with
   a loopback `redirect_uri`. Exchange the resulting code for tokens at the
   token URL.

Persist the resulting `TokenSet` to the keychain in steps 2–4.
The TypeScript node SDK invokes the same ladder lazily on the first API request
when no trusted `token` is configured. A failed lazy attempt leaves the ladder
eligible for a later request; success or `signOut()` disarms implicit
bootstrap until the caller explicitly invokes `bootstrap()` again.

## Desktop handoff endpoint

The desktop runs an HTTP server on `127.0.0.1` (loopback only).

```
POST /handoff
Content-Type: application/json
Body: { "client_id": "<string>" }

200 → TokenSet JSON
404 → app_not_installed
```

Any connection failure or non-200/non-404 response → `handoff_unreachable` (SDK
falls through to the next step). SDKs SHOULD bound the handoff request with a
short deadline (recommended: 3 seconds, the TS SDK default) and treat a timeout
as `handoff_unreachable` — a hung desktop must not stall bootstrap.

If `UNIFIEDAI_HANDOFF_TOKEN` is set, SDKs MUST forward it verbatim as an
`x-handoff-token` header so the desktop can bind the handoff to the process it
launched; when unset, the header is omitted (back-compat).

## Desktop discovery file

When the desktop starts, it writes a JSON record describing how to reach its
handoff endpoint. SDKs read this file after the environment handoff is absent
or fails with a fall-through error such as `handoff_unreachable`.

| OS | Path |
| --- | --- |
| macOS, Linux | `~/.woluai/desktop.json` |
| Windows | `%APPDATA%\WoluAI\desktop.json` |

Each desktop environment has its own folder: the paths above are prod's, and a
dev or local build uses `~/.woluai-dev` / `~/.woluai-local` (`WoluAI-dev` /
`WoluAI-local` on Windows). SDKs pick the folder from `WOLUAI_ENV` (`dev`,
`local`; unset or `prod` means prod), which the desktop sets on the processes it
spawns. The same folder holds `ecosystem.json` (below).

```json
{ "port": 0, "pid": 0, "started_at": 0 }
```

`started_at` is a Unix timestamp in seconds. The desktop SHOULD remove this
file on clean shutdown but SDKs MUST tolerate stale files (the handoff probe
will fail and the SDK will fall through).

## Browser PKCE

Standard OAuth2 authorization-code flow with PKCE (RFC 7636, S256).

Authorize URL: `https://wolu.ai/oauth/authorize`

Query params:
- `client_id`
- `redirect_uri` — `http://127.0.0.1:<ephemeral>/callback`
- `response_type=code`
- `code_challenge`
- `code_challenge_method=S256`
- `state` — random per-request token; the loopback listener MUST ignore
  callbacks carrying a code with a mismatched state (answer the HTTP request
  with an error, keep listening) so a local process racing the browser cannot
  consume the pending flow; a mismatched state that reaches the waiter is
  rejected as `auth_state_mismatch`. SDKs SHOULD bound the wait for the
  redirect (recommended: 5 minutes) and reject with `auth_timeout`, closing
  the listener.

Token URL: `https://wolu.ai/api/oauth/token`

```
POST /oauth/token
Content-Type: application/json
Body: {
  "grant_type": "authorization_code",
  "code": "<from callback>",
  "code_verifier": "<original verifier>",
  "client_id": "<string>",
  "redirect_uri": "<must match authorize>"
}

200 → TokenSet JSON
```

The SDK MUST bind the loopback server before opening the browser and close it
after the callback (or on cancellation).

## QR code

The same result as Browser PKCE, approved on a phone that is signed in to Wolu.
For an app without a browser or a keyboard at hand. The routes sit beside the
token URL, with `/oauth/token` replaced by `/auth/qr`. All are `POST` with JSON.

| Route | Body | Answer |
| --- | --- | --- |
| `/auth/qr` | `{ "client": "app", "client_id", "device_name"? }` | `{ id, secret, expires_at }`; 400 when the client isn't registered |
| `/auth/qr/<id>/status` | `{ "secret" }` | `{ status, expires_at, approver_initials? }`; 404 when unknown |
| `/auth/qr/<id>/claim` | `{ "secret" }` | TokenSet JSON, once; 410 when not approved, too late or used |
| `/auth/qr/<id>/cancel` | `{ "secret" }` | `{ ok: true }` |

1. Create a request and draw `<authorize URL's origin>/qr/<id>` as a QR code. The
   SDK MUST keep `secret` to itself: it is what ties the claim to this app, as the
   PKCE verifier does in the browser flow.
2. Ask for the status every 2 seconds. It goes `pending` → `scanned` → `approved`,
   or to `denied` (`auth_user_cancelled`), `expired` or `cancelled`. No answer, 429
   and 5xx mean ask again.
3. On `approved`, claim within 60 seconds. The TokenSet belongs to `client_id`,
   and is refreshed and revoked like any other.

A code lasts 2 minutes. SDKs SHOULD show a new one when it runs out, up to 6 in
all, then reject with `auth_timeout`. When the person leaves, SDKs MUST cancel the
request, so that a code nobody waits for can't be approved.

The phone shows the client's registered name, `device_name`, and whether both are
on the same network.

## Token refresh

OAuth clients refresh through the same token URL:

```
POST /oauth/token
Content-Type: application/json
Body: {
  "grant_type": "refresh_token",
  "refresh_token": "<current refresh_token>",
  "client_id": "<string>"
}

200 → replacement TokenSet JSON
```

The server rotates refresh tokens, so an SDK MUST replace the entire stored
`TokenSet` atomically rather than updating only `access_token`. Concurrent
callers MUST share one refresh operation; a proactive expiry refresh and a
reactive 401 refresh must not spend the same rotating token twice.

SDKs SHOULD refresh shortly before `expires_at` (TS SDK default: 60 seconds)
and MUST retain the reactive 401→refresh→single retry path. A refresh failure
clears the unusable local session and surfaces `auth_refresh_failed`; a
successful refresh that races a sign-out MUST be discarded rather than
re-persisting tokens after the user ended the session.

## Sign-out / token revocation

`signOut()` MUST snapshot the current tokens, then clear local state, then
revoke the snapshot — in that order:

1. **Snapshot** the `TokenSet` to revoke (in-memory first, keychain fallback)
   while it is still intact, so the original `refresh_token` is available to
   send to `/oauth/revoke`.
2. **Clear local state** (in-memory session + keychain entry) BEFORE issuing
   the revoke call. Revocation is a network round-trip; if local state stayed
   live during that window, a concurrent `bootstrap()` could establish a fresh
   session that a trailing clear would then destroy. Clearing first closes the
   race: the snapshot lives in a local variable and any subsequently created
   session is owned by the new bootstrap, untouched by this sign-out.
3. **Revoke the snapshot** server-side, best-effort.

```
POST /oauth/revoke
Content-Type: application/json
Body: {
  "token": "<refresh_token>",
  "token_type_hint": "refresh_token",
  "client_id": "<string>"
}

200 → {}   (also for unknown tokens, per RFC 7009 §2.2)
503 → { "error": "server_error" }   // nothing was revoked; the tokens still work
```

Per RFC 7009 the server revokes the entire token family (the supplied token
and any rotated children). SDKs MUST treat the call as best-effort: network
failure, 4xx, or 5xx MUST NOT fail `signOut()` — local state is already
cleared by the time the call is made, and SDKs SHOULD bound it with a short
deadline (TS SDK default: 5 seconds) so a hung server cannot stall sign-out. The
default revoke URL is derived from the token URL by replacing `/oauth/token`
with `/oauth/revoke`; it can be overridden via the `UNIFIEDAI_REVOKE_URL` env
var or an explicit `revokeUrl` option.

## Keychain storage

Tokens persist in the OS-native secret store. SDKs in any language read/write
the same entries by using these locations:

| OS | Service / target | Account |
| --- | --- | --- |
| macOS | Keychain service `com.unifiedai.sdk` | `client_id` |
| Windows | Credential Manager target `com.unifiedai.sdk/<client_id>` | `client_id` |
| Linux | Secret Service collection `default`, attributes `{ service: "com.unifiedai.sdk", account: "<client_id>" }` | — |

Stored value is the `TokenSet` JSON, UTF-8.

## Environment variables

| Name | Purpose |
| --- | --- |
| `UNIFIEDAI_HANDOFF_PORT` | Desktop handoff endpoint port. Set by the desktop when it launches an installed app. |
| `WOLUAI_ENV` | Which desktop environment's discovery folder to read: `dev` → `~/.woluai-dev`, `local` → `~/.woluai-local`; unset or `prod` → `~/.woluai`. Set by the desktop when it launches an installed app. |
| `UNIFIEDAI_HANDOFF_TOKEN` | Optional per-launch shared secret, forwarded verbatim as the `x-handoff-token` header on handoff requests. Absent → header omitted. |
| `UNIFIEDAI_CLIENT_ID` | Optional fallback client_id when the SDK is not configured with one. |
| `UNIFIEDAI_TOKEN_URL` | Override the OAuth token endpoint URL (testing / staging). |
| `UNIFIEDAI_REVOKE_URL` | Override the OAuth revoke endpoint URL. Defaults to `tokenUrl` with `/oauth/token` → `/oauth/revoke`. |
| `UNIFIEDAI_AUTHORIZE_URL` | Override the OAuth authorize endpoint URL (testing / staging). |
| `UNIFIEDAI_API_URL` | Override the base URL for `/api/v1/*` and `/v1/messages` requests. Defaults to `https://api.unifiedai.app`. |
| `UNIFIEDAI_ECOSYSTEM_URL` | Authoritative local Ecosystem API base injected into a desktop-launched child process. Use with `UNIFIEDAI_ECOSYSTEM_TOKEN`. |
| `UNIFIEDAI_ECOSYSTEM_TOKEN` | Bearer token paired with `UNIFIEDAI_ECOSYSTEM_URL` for the local Ecosystem API. |

## Context compression

`POST /api/v1/chat/completions`, `POST /v1/messages`, and
`POST /api/v1/responses` accept an OPTIONAL boolean `compression` field in the
request body. Absent or `false` means off — off is the default.

```
POST /api/v1/chat/completions
Content-Type: application/json
Body: {
  "model": "<string>",
  "messages": [...],
  "compression": true
}
```

When `true`, the gateway deterministically compresses conversation context
server-side before the call reaches the provider: tool outputs and long
assistant text in older turns may be rewritten in place. User messages and the
system prompt are never modified, the last 4 messages are protected, and
messages are never added or removed. Compressed content carries
`"[compressed: <description>]"` markers, which MAY appear in context the model
sees and echoes.

SDKs SHOULD expose both a client-level default and a per-request value; the
per-request value MUST take precedence (an explicit per-request `false`
overrides a client default of `true`). When neither is set, SDKs MUST omit the
`compression` key from the wire body entirely.

Savings are observable through usage telemetry (character counts before/after
compression per call). There are no new error codes: requesting compression
never fails a call — surfaces without support simply ignore the parameter.

## Ecosystem API

The **Ecosystem API** is the server-side surface that gives standalone apps (and
external agents over MCP) the same interconnection services embedded apps get
from the desktop shell: projects, artifacts, memory, and cross-app actions. It
is a **contract, not a place** — it has two hostings that MUST expose identical
routes, shapes, and policy order:

- **Cloud hosting** — unified-api under `UNIFIEDAI_API_URL` at `/api/v1/*`,
  authenticated by a `uapi_` key, an internal ES256 JWT, or an OAuth access token.
  Who asks, and what it may reach, is under *What a program may reach* below. It
  serves **projects, references and actions**. `/artifacts` and `/memory/*` are
  not served there any more: every call is a 404.
- **Local hosting** — a loopback listener in the running desktop app serving the
  SAME routes from the data already on the machine (local memory ledger,
  `sdk.storage`, the project cache, artifact snapshots). See *Local ecosystem
  hosting & discovery* below. It works fully offline and is the only home of
  data the user never opted into syncing.

An SDK MUST resolve which hosting to use transparently (local first, cloud
fallback) — apps never choose a hosting explicitly. Every route below is
relative to the resolved hosting's base.

### Attribution & taint (normative)

Every write carries a **taint origin** that the **server assigns from the
resolved credential** — clients MUST NOT self-declare it, and any origin-like
field in a request body MUST be ignored. Origins:

| Caller | Taint origin |
| --- | --- |
| Shell host (internal ES256 JWT) | `host` |
| App via OAuth (`oauth_clients.id = <id>`) | `app:<id>` |
| Standalone app (OAuth, no shell attestation) | `app:<id>` (server also records a `standalone` flag) |
| External agent over MCP | `mcp-external` |

A client authenticated with an app token therefore **cannot** upload a
`host`-origin event; the server re-stamps origin on ingest. This is the wire
form of the memory-system taint rule.

### What a program may reach

In the cloud, the server reads who asks from the **credential alone**; no header
or body field changes it.

| Credential | Asks as |
| --- | --- |
| Internal ES256 JWT of Wolu's own clients | the person |
| Internal ES256 JWT with another `app` claim | that app |
| OAuth access token | the app, by its `client_id` |
| `uapi_` key | the person's key |
| `uagt_` key, or an agent's token | that agent |

An app and an agent are **programs**. An app reaches its own namespace (an OAuth
client's is set at registration) and those the person granted it, an agent only
those granted to it. Everything else is
**403 `storage_not_granted`**. A key reaches every namespace except `chat`. The
namespaces `chat`, `projects`, `files`, `drive` and `images` belong to no app, so
every program needs a grant for them:

| To | A program needs |
| --- | --- |
| read or write records or files under another namespace | a grant on that namespace |
| use any project, link or reference route | a grant on **`projects`**: read to look, write to change |
| list, read or delete the person's uploads (`/files`) | a grant on **`files`**, except to read or delete one the program uploaded itself |
| name a `file_id` in a model call | a grant on `files`, except for what the program uploaded itself |
| upload a file | nothing; an agent needs write on `files` |
| see another app's actions | read on that app's namespace |
| invoke another app's action | write on that app's namespace |

- Only the **person** gives access: `POST /capabilities` on their own signed-in
  session, body `{ ns, grantee_kind?, grantee_id? | grantee_app?, workspace_id?,
  can_read?, can_write? }`. No app or key can, so an app that gets
  `storage_not_granted` MUST ask the person to allow it in Wolu.
- A grant without `workspace_id` is for all the person's workspaces; with one, for
  that workspace only. In a team, records go by the grants of the team's owner, and
  projects by the person's own; in a team someone else owns, only those without
  `workspace_id` count.
- The apps `planner`, `notes` and `design` start with a grant on `projects`, which the person
  can take back.
- Records and files of `peak` are written only by that app, signed in with OAuth. Anyone else,
  the person included, gets 403 `use_app_actions` and uses its account actions (below).
- A `file_id` the caller may not read is answered as one that doesn't exist.
- `uagt_` keys (`Authorization: Bearer`) work on `/storage/*` and `/sync/*` alone; elsewhere they get 403
  `agent_key_not_allowed`.

### Project policy

Every project carries a policy: who may contribute memory/artifacts to it, and
whether external agents may read it. It is part of the `Project` object. Only the
**person** may change it (a program or key: 403 `storage_not_granted`). The cloud
hosting stores it; what it gates, artifacts and memory, only the local hosting serves.

```json
{
  "autoCapture": "off | ask | on",
  "appContrib": "off | embedded-only | all",
  "mcpRead": false,
  "perApp": { "<appId>": { "memory": true, "artifacts": true } }
}
```

- `appContrib = "embedded-only"` excludes standalone (OAuth) callers; `"all"`
  admits them; `"off"` admits none.
- `mcpRead` gates whether an external agent (`mcp-external`) may read the
  project's artifacts/memory.
- `perApp` overrides the coarse toggles for a specific app id.

```
GET    /projects?archived=1            → { projects }   // the person's own and those shared with them; without it, active ones only
POST   /projects                       Body: { id?, workspaceId?, name, metadata? }  → Project
GET    /projects/:id                   → { project }    // null: no such project, or not theirs to see
PATCH  /projects/:id                   Body: { policy?, name?, metadata?, archived? }  → Project
DELETE /projects/:id                   → { deleted }    // false: not the owner, or no such project

GET    /projects/:id/links             → { links: ProjectLink[] }
POST   /projects/:id/links             Body: { linkId?, targetApp, targetKind, collection?, id?, path?, fragment?,
                                               artifactType, label?, role?, addedByApp?, snapshotB64?,
                                               snapshotEncoding?, snapshotPreview? }  → ProjectLink
DELETE /projects/:id/links/:linkId     → { deleted }    // false: no such link, too low a role, or a project or link the caller can't see

GET    /references/:linkId/resolve     → { reference }
POST   /references/:linkId/resync      Body: { snapshotB64, snapshotEncoding?, snapshotPreview? }  → { reference }

GET    /projects/:id/members           → { members: [{ userId, role }] }
POST   /projects/:id/members           Body: { userId, role? }   → { projectId, userId, role }
DELETE /projects/:id/members/:userId   → { removed }
```

- A `Project` is `{ id, name, myRole, metadata, archived, policy, createdAt,
  updatedAt }`. `myRole` is what the person asking may do: a `viewer` reads, an `editor`
  also adds and removes links, the `owner` also changes, shares and deletes the project.
  Too low a role is 403 `project_forbidden`; a change to a project the person can't see is
  404 `project_not_found`. Reading the links or members of one gives an empty list.
- **Every one of these routes needs the `projects` grant from an app or agent** (see *What
  a program may reach*). Adding a link also needs read on `targetApp`. For an agent, and an
  app that signed in with OAuth, `links` leaves out what is in namespaces it may not read,
  and `resolve` refuses that with 403 `storage_not_granted`.
- **Members.** Whoever sees the project may read them, a program or key as well. Adding and
  removing is the person's alone: 403 `storage_not_granted` for a program or key. `role` is
  `editor`, or anything else for `viewer`, also when it is left out; the answer has the role
  that was given. The owner shares and removes; anyone may remove themselves.
- `id`, `linkId`: a UUID the client chose, so that the same request sent twice makes
  one. An `id` that is taken by something else is 409 `id_conflict`.
- Omitting `policy` on PATCH leaves it unchanged; policy fields are merged
  shallowly (a partial `policy` patches only the named keys).
- `resolve` answers a part from the snapshot taken when it was linked (`stale: true`
  once the original changed) and a whole artifact as it is now (`found: false` when it
  is gone, or whoever linked it has left the project). A linked chat is shown only to who
  may read that chat. Only whoever added a link may `resync` it, while they may edit the
  project (else 403 `project_forbidden`).

### Artifacts

> Local hosting only. The cloud no longer serves these routes; use project links and
> `/references/:linkId/resolve`.

An **Artifact** is a canonical, self-contained export of an app's work
(a design, doc, sheet) — independent of app-internal state and of whether the
producing app is currently running. It is the representation the main chat, other
apps, and external agents consume.

```json
// Artifact — the record
{
  "id": "string",
  "projectId": "string | null",
  "appId": "string",   // producing app, SERVER-attributed, never self-declared
  "kind": "string",    // open vocab, namespaced: "docs/document", "sheets/spreadsheet", "design/canvas"
  "title": "string",
  "version": 0,          // current version pointer
  "createdAt": 0,        // epoch ms
  "updatedAt": 0
}

// ArtifactVersion — an immutable snapshot
{
  "artifactId": "string",
  "version": 0,          // monotonic, server-assigned
  "content": {},         // canonical machine-readable JSON; per-kind, owned by the producing app; MUST be self-contained (no refs into app-private storage)
  "previewRef": { "bucket": "string", "path": "string", "mime": "string" }, // optional rendered preview; fetch a signed URL via GET .../preview
  "text": "string",      // REQUIRED plain-text projection for search/embedding/LLM context
  "contributedBy": "string", // client attribution, SERVER-stamped
  "createdAt": 0
}
```

- `text` is **required** on every version — it is what makes artifacts uniformly
  queryable (chat search, memory link-events, MCP context) without knowing the
  kind. An app that cannot render text forgoes searchability.
- Versions are **whole snapshots** (no deltas). The append-only version list is
  what lets chat reference an artifact "as of" a prior version.
- `content` schema is owned by the producing app and published via its manifest
  `kinds` field so consumers (including external agents) can interpret it;
  `previewRef` + `text` keep an artifact useful to consumers that cannot.

```
GET  /artifacts?projectId=&kind=          → { artifacts: Artifact[] }   // projectId REQUIRED in v1 (local hosting); kind filter is Phase 2
POST /artifacts                            Body: { projectId?, kind, title, content, text, previewB64?, previewMime? }
                                           → { artifact, version }         // creates the artifact + version 1
GET  /artifacts/:id                        → { artifact, latest }          // latest = newest ArtifactVersion
POST /artifacts/:id/versions               Body: { content, text, previewB64?, previewMime? }
                                           → { artifact, version }         // appends a version, bumps the pointer
GET  /artifacts/:id/versions/:v            → { version }                   // content + text (preview via signed URL)
GET  /artifacts/:id/preview?v=             → { url, mime }                 // signed URL to the version's preview (defaults to latest)
```

A chat reference is `artifact://<id>@<version>`, resolved through these routes.

### Memory

> Local hosting only. The cloud no longer serves these routes; memory lives in
> app-namespaced storage.

The memory ledger is **append-only events**. A write is a batch append; the
server stamps `id`, `createdAt`, and (per the taint rule above) `taintOrigin`.
Writes from untrusted callers (`app:*`, `mcp-external`) are **proposals**,
surfaced for confirmation in the owning app; first-party (`host`) writes apply
directly.

```json
// MemoryEvent — on read
{
  "id": "string",
  "projectId": "string | null",
  "type": "string",       // append vocabulary: "observation" | "summary" | "tombstone" | ...
  "content": {},          // event payload (ledger-defined)
  "taintOrigin": "string",// SERVER-stamped (host | app:<id> | mcp-external)
  "provenance": {},       // source refs
  "salience": {},         // optional salience inputs
  "status": "applied | proposed",
  "seq": 0,                // monotonic append cursor (the value echoed back as `cursor`)
  "createdAt": 0
}
```

```
POST /memory/events                 Body: { projectId?, events: [{ type, content, provenance?, salience? }] }
                                    → { events: MemoryEvent[] }   // each with server-stamped id/origin/status
GET  /memory/events?since=&projectId=  → { events: MemoryEvent[], cursor }   // append-only sync; `since` is the opaque `seq` cursor
POST /memory/query                  Body: { projectId?, query, k, hybrid? }
                                    → { results }
```

`hybrid: true` requests RRF-fused lexical+vector ranking (the `mcp-external` read
path); omitted/false is lexical-only. Ranking is still caller-class gated server-side —
the flag can only *request* hybrid, never widen what the caller may read.

`results` shape is hosting-dependent: the **cloud** hosting returns `[{ event, score }]`
(RRF-fused for `mcp-external`); the **local** hosting returns the grant-gated,
per-caller-redacted memory items directly (no score — it uses the full client-side
scorer for ordering). Callers MUST treat an item's presence, not a numeric score, as
the contract.

- A **tombstone** is itself an append (`type: "tombstone"`, `content` naming the
  target event id) — deletions never mutate history.
- `POST /memory/query` ranking is caller-class gated: lexical (`tsvector`) for
  shell/standalone callers; RRF-fused lexical+vector for the `mcp-external` read
  path (vector rows populated lazily, so a not-yet-embedded row contributes only
  its lexical score). The local hosting serves this query with the full
  client-side retrieval scorer (MMR/salience/epoch).

### Action registry

Standalone apps participate in cross-app actions by **declaring** the same
`ActionSpec` embedded apps use, then serving invocations over a **pull** channel
(so a CLI behind NAT needs no reachable HTTPS endpoint). An optional push webhook
is available for apps that can host one.

```
# Developer app identity (the platform-first root; appId is developer-chosen + unique)
POST /registry/apps                 Body: { appId, display?, declaredScopes? }  → RegisteredApp
GET  /registry/apps                 → { apps: RegisteredApp[] }     // the caller's own registered apps
GET  /registry/whoami               → { appId, scopes }             // resolve the caller's app identity (class-4 enroll)

# Action declaration + discovery
POST /registry/actions              Body: { actions: ActionSpec[] }   // appId is SERVER-derived from the credential
GET  /registry/actions?appId=       → { actions: RegisteredAction[] } // those the caller may see, each with a `live` flag

# Pull-based invocation transport
POST /registry/invocations              Body: { appId, actionId, args }  → { id } | { status: "offline" }   // invoker enqueues
GET  /registry/invocations/pending      → { invocations: [{ id, appId, actionId, args, createdAt }] }   // the app pulls (and clears) its work; marks it live
POST /registry/invocations/:id/respond  Body: { result } | { error }   // only the TARGET app may respond
GET  /registry/invocations/:id          → { status: "pending" } | { status: "done", result?, error? }   // whoever asked polls the result
POST /registry/webhook                  Body: { url }   // optional: push invocations here instead of pull (https + public host)
```

- **Registering apps** is for the person or their key; a program gets 403
  `storage_not_granted`. An `appId` that is an OAuth client's id is that client's
  alone, and only an operator links the two: 403 **`oauth_client_taken`** for such an
  `appId`, and for any `oauthClientId` in the body. Another developer's `appId` is
  409. `RegisteredApp.oauthClientId` is there to read.
- **Whose actions a caller registers, pulls and answers** is the app its credential
  proves, or the name of the person's key. An agent serves none (403).
- **A program needs a grant.** The person and their keys see and invoke every action.
  A program sees its own and those of apps whose namespace it may read; the others are
  left out of the list, not refused. To invoke another app's action it needs **write**
  on that app's namespace, else 403 `storage_not_granted`.
- **Who reads a result.** The program that asked, and the person or their key. For another
  program the invocation is a 404. A finished result is dropped as it is handed over, so it
  can be read **once**.
- Wire action names remain `<appId>__<actionId>` — identical to the in-shell
  path, so the (embedded)/(standalone) surfaces cannot drift. `ActionSpec` is the
  exact shape from the shell (`src/apps/types.ts`); it is not redefined here.
- **Liveness is explicit:** an app is *live* if it pulled its inbox in the last 30 seconds or
  registered a webhook. The chat agent loop treats actions of a non-live app as
  unavailable and falls back to that app's artifacts.
- A registered webhook makes delivery **push-only** (not also enqueued), so an app
  that both handles the push and polls can't execute one invocation twice.

**Account actions** are run by the server itself, on an app's data in the account, with the app
not installed. (SDK: `sdk.actions.accountApps()` and `runAccount()`.)

```
GET  /apps/actions                   → { apps: [{ id, name, actions: [{ id, description, effect, params }] }] }
POST /apps/:app/actions/:action      Body: { args? } | { approvalId }
                                     → { status: "done", result }
                                     | { status: "needs_approval", approval: { id, summary, preview, view?, expiresAt } }
                                     | { status: "changed" }
```

`needs_approval`: it is a big change and nothing is written. Once the person allowed it from their
own sign-in, the same call with `approvalId` makes it. `changed`: the data is not what the change was
worked out from any more, and nothing was written. `preview` is lines of text. `view`,
`{ kind, … }`, is the same change as data, for an app that draws its own card of that `kind`; it is
only in this answer and not kept with the approval.

### Embedded apps

An **embedded app** is a web bundle the desktop shell loads in-process: a
`manifest.json` next to an ES-module `app.js` (and, optionally, a separate
`search.js`). The SDK-side toolkit for authors is `@unifiedai/sdk/app` (helpers),
`@unifiedai/sdk/app/vite` (build plugin), `@unifiedai/sdk/host-api` +
`/host-api/ambient` (bridge types), and `@unifiedai/sdk/app/testkit` (contract
tests); the practical tutorial is [APP_GUIDE.md](APP_GUIDE.md). This section is
the normative contract between an app bundle and any host that loads it.

#### Manifest

```json
{
  "id": "string",        // app id: developer-chosen, unique, no "__"
  "name": "string",      // display name
  "version": "string",   // bundle version; hosts use it as a cache key
  "icon": "string",      // host icon name
  "kind": "web",         // bundle kind; embedded web remotes are "web"
  "module": "app.js",    // the ES-module entry the host imports to mount the app
  "actions": [ /* ActionSpec[] — see below */ ],
  "search": {            // optional: declares a cross-app search provider
    "entry": "search.js",   // separate ES-module chunk, imported lazily
    "kinds": ["doc"]        // lowercase kinds this provider can return
  }
}
```

Each `actions[]` entry is the same `ActionSpec` the standalone action registry
declares (it is deliberately **one shape**, so the embedded and standalone
surfaces cannot drift):

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | string | Bare action id, `/^[a-zA-Z0-9-]+$/` — no `__`. |
| `title` | string | Consent-prompt label / MCP tool title. |
| `description` | string | Model-facing description, written for an LLM caller. |
| `params` | JSON Schema | Param schema. Validated host-side; emitted verbatim as the MCP `inputSchema`. |
| `tier` | `"safe"` \| `"privileged"` | Default `"safe"`. `"privileged"` ⇒ verified apps only. |
| `mutates` | boolean | Whether a successful invocation writes anything. **Defaults to `true` (fail-closed)**: an action that omits it is treated as a write and refused on read-only paths. |
| `surfaces` | boolean | A successful invocation puts something on screen in this app. Default `false`. |
| `exposeToMcp` | boolean | Opt in to the external MCP surface. Default `false`. |

Wire action names are `<appId>__<actionId>` (e.g. `docs__createDocument`) —
identical to the standalone registry above. An app that can surface an artifact
MUST declare the ecosystem-standard `openArtifact` action **verbatim** from
`OPEN_ARTIFACT_SPEC` in `@unifiedai/sdk` (hosts may assert deep equality); at
runtime it registers a handler for it, typically via `makeOpenArtifactAdapter`.
Handlers are registered from the module scope of `module` through the host
bridge's `registerActions` — the host attributes them to the loaded app's id,
never to a self-reported one.

#### Sandboxed panels and header widgets

A desktop plugin may declare a panel without an in-process `module`:

```json
{
  "id": "usage-dashboard",
  "name": "Usage dashboard",
  "version": "1.0.0",
  "kind": "web",
  "surfaces": {
    "header": { "icon": "gauge", "title": "Usage", "opens": "popover", "badge": true },
    "panel": { "embed": "embed/index.html", "title": "Usage" }
  },
  "permissions": { "net": ["https://usage.example.com"] }
}
```

Bundle `@unifiedai/sdk/app/embed` into the panel page. It runs in an
opaque-origin sandbox and talks only to its parent via messages marked
`__unifiedEmbed: true`. Register `onInit` and `onTheme` before calling `ready()`.
Both callbacks receive the host's theme; `onInit` also receives `payload`,
`fill`, and optional CSS `tokens`, while `onTheme` receives tokens as its
optional second argument. `fill` means the host owns the frame size.

The SDK exposes these existing desktop verbs:

| Helper | Request | Result |
| --- | --- | --- |
| `hostFetch(url, options?)` | `t: "fetch"`, `id`, `url`, optional `method`, `headers`, `body`, `maxAge` | `{ status, body, age }` |
| `badge(text)` | `t: "badge"`, `text` | No reply; host trims to 8 characters. |
| `widget(items)` | `t: "widget"`, `items` | No reply; empty array clears the widget. |

`hostFetch` defaults to GET; the host supports GET, POST, and HEAD. The URL's
HTTPS origin must be declared in `permissions.net`, and the user must grant
network access. A hidden `?surface=badge` frame never prompts: the visible
panel obtains consent first. SDK requests time out after 60 seconds to allow
for consent; timeout stops waiting, not an already dispatched HTTP request.
HTTP errors resolve with their status and body. Host failures reject with
`EmbedError`, preserving `code` (for example `E_DENIED`); an SDK timeout uses
`timeout`. Hosts without the network broker report an error.

`maxAge` opts into host caching in **seconds**, capped at one hour. The host
shares cached results and concurrent requests across frames of the same app,
keyed by method, URL, headers, and body. HTTP error responses are cached too;
transport failures are not. `age` is whole seconds since fetching the result.
Caching is off when `maxAge` is omitted; only opt in for requests safe to reuse.

A widget item has optional `icon` and `label`, and a `values` array of
`{ text, level?, title? }`. Levels are `calm`, `warn`, or `alarm`. The host
renders plain text and applies these caps: 4 items, 2 values per item, 6
characters per value, 80 per title, and 40 per label. `icon` names a key in
`surfaces.header.icons` (bundle-relative SVG/PNG assets); an unknown key uses
the app's glyph. A widget takes precedence over the simple badge. Permission
checks, cache isolation, and widget sanitization remain the host's responsibility.

#### Search provider load contract

When `manifest.search.entry` is present, the host dynamically imports that
module (never at app mount — search entries must not pull in the app UI) and
instantiates a provider from it:

- The module MUST export `createSearchProvider` — as a named export or as the
  default export — matching `CreateSearchProvider` from `@unifiedai/sdk`.
- The host calls it with a `SearchProviderContext`:
  `{ sdk, appId, limits?, protocolVersion? }`. `appId` is host-assigned; `sdk`
  is the host's authenticated SDK instance. `limits` and `protocolVersion` are
  OPTIONAL runtime truth a host MAY push where its live values differ from the
  documented defaults; when absent the provider assumes the constants below.
- The factory returns a `SearchProvider` (sync or async): `{ kinds?, search(req) }`.
  The host fans a query out across installed apps' providers, passing each a
  `SearchRequest` (`query`, host-tokenized `terms`, `kinds?`, `limit`, `signal`,
  `hints?`). Providers MUST honor `signal` and return hits in rank order — the
  host fuses results by RANK, not by raw score.

#### Host limits (`SEARCH_PROTOCOL_VERSION` 1)

These are PROTOCOL CONSTANTS (exported as `HOST_LIMITS` from
`@unifiedai/sdk/app`), not host tunables: a provider is written against exactly
these numbers, so a host MUST honor them as stated and MAY only **lower** a cap
alongside a bump of `SEARCH_PROTOCOL_VERSION` — silently tightening one strands
every already-shipped provider on the old contract. (Raising a cap, and pushing
the raised value via `SearchProviderContext.limits`, is compatible.)

| Limit | Value | Host behavior past it |
| --- | --- | --- |
| `PER_PROVIDER_REQUEST_LIMIT` | 10 | The `limit` the host passes each provider; extra hits are truncated. |
| `TITLE_MAX` | 200 chars | `title` silently truncated. |
| `SNIPPET_MAX` | 300 chars | `snippet` silently truncated. |
| `CONTAINER_TITLE_MAX` | 120 chars | `containerTitle` silently truncated. |
| `PREVIEW_MAX_BYTES` | 2048 | JSON-serialized `preview` silently discarded (rest of the hit kept). |
| `PER_PROVIDER_TIMEOUT_MS` | 1500 ms | Per-provider budget, INCLUDING module load; the request `signal` aborts and the provider's hits are dropped. |

A host additionally bounds the whole fan-out with a total budget
(the reference shell uses 2500 ms). The total budget is **host-discretionary**
— it is not part of the provider contract, since each provider already sees it
only as its per-provider `signal`.

#### Hit sanitization

Providers are untrusted app code; a host MUST sanitize every returned hit:

- A hit missing a non-empty string `id`, `title`, or `kind` is **dropped**.
- A non-finite/non-number `score` is coerced to `0`; a non-number `updatedAt`
  is removed.
- Strings are clamped to the caps above; an oversized or unserializable
  `preview` is discarded while the rest of the hit is kept.
- An `openRef` without a non-empty `objectId` is discarded.
- `openRef.action` MUST name a **declared, `mutates: false` action of the same
  app**, or the host silently strips `action` + `params` from the ref (the rest
  survives). Because `mutates` defaults to `true`, an action that does not
  explicitly declare `mutates: false` can never be invoked from a search hit —
  fail-closed.
- The host stamps the owning app id on every hit; a provider never supplies it.

### Local ecosystem hosting & discovery

When the desktop app starts it writes a discovery record next to the auth
discovery file so local clients can reach the loopback ecosystem hosting.

| OS | Path |
| --- | --- |
| macOS, Linux | `~/.woluai/ecosystem.json` |
| Windows | `%APPDATA%\WoluAI\ecosystem.json` |

(`~/.woluai-<env>` for a `WOLUAI_ENV` build, as for `desktop.json`.)

```json
{ "url": "http://127.0.0.1:0", "token": "string", "pid": 0, "started_at": 0 }
```

- `url` is the loopback base (ephemeral port). `token` is a per-launch,
  per-app-mintable local token the caller sends as `Authorization: Bearer
  <token>` (or `X-Ecosystem-Token`). The desktop SHOULD remove the file on clean
  shutdown; clients MUST tolerate a stale file (the probe fails and they fall
  through).
- **Resolution order (SDK):** on first ecosystem call, an SDK MUST (0) if the shell
  injected `UNIFIEDAI_ECOSYSTEM_URL` + `UNIFIEDAI_ECOSYSTEM_TOKEN` (a bundled/class-3
  child launched by the desktop), use them directly — no probe (the shell set them for
  this exact process); (1) else read `ecosystem.json` and probe `GET <url>/health` with
  a short fail-fast deadline (~500 ms) — if it answers, use the local hosting; a
  standalone (class-4) app holding an OAuth token MAY then upgrade the powerless anonymous
  discovery token to a scoped one via `POST <url>/enroll` (`Authorization: Bearer
  <oauth>` → `{ token }`), falling back to the anonymous token when enroll fails;
  (2) otherwise use the cloud hosting (`UNIFIEDAI_API_URL`) with the normal bearer
  credential. This mirrors the keychain → handoff → PKCE bootstrap order: local presence
  is preferred, and its absence degrades to cloud (or, offline, to a
  `handoff_unreachable`-style local-only failure) rather than erroring.

The local hosting runs the SAME policy sequence as the cloud hosting
(authenticate → scope → grant/policy → execute → audit); it is the shell's
broker logic re-fronted as HTTP, not a second policy implementation.

## Sync

A **per-workspace, live-first** materialized-view protocol: a client hydrates a
workspace's records (bootstrap), polls changes (delta), and writes optimistic
updates (apply). The wire counter is a monotonic per-workspace **`syncId`**;
ordering, paging, and dedupe are all keyed off it. All three routes are scoped
by a `workspaceId` path segment. Every `/sync` and `/storage` path in this document
is under `/api/v1`: the copies at the root are gone.

```json
// SyncRecord — on read (bootstrap + delta)
{
  "ns": "string",
  "collection": "string",
  "id": "string",
  "metadata": {},          // JSON-ish bag; {} on a tombstone
  "version": 0,             // bumps on every write
  "deleted": false,         // true = tombstone (delta only)
  "syncId": 0,              // SERVER monotonic per-workspace change counter
  "createdAt": 0,
  "updatedAt": 0,
  "hasBlob": false,
  "blobEncoding": "string"  // optional
}
```

```
GET  /sync/workspaces                              → { workspaces: [{ id, name, kind, role }] }
GET  /sync/:workspaceId/bootstrap?cursor=&limit=&ns=&thin=   → { records: SyncRecord[], cursor, complete }
GET  /sync/:workspaceId/head                        → { cursor }
GET  /sync/:workspaceId/delta?cursor=&limit=&ns=&collections=&thin=&inline=
                                                    → { records: SyncRecord[], cursor, hasMore, inline? }
POST /sync/:workspaceId/apply                       Body: { ops: SyncOp[] }   // 1..200
                                                    → { results: [{ ns, collection, id, syncId, version }] }
```

- **workspaces** lists the memberships of the authenticated caller — `id`,
  `name`, `kind` (`personal` | `team`), `role` (`owner` | `member`). It lets an
  app discover its personal workspace id without a round-trip to base-api.
  A program is told only of those where it may read something.
  (SDK: `sdk.sync.listWorkspaces()`.)
- **What a program gets.** `bootstrap` and `delta` hold only the namespaces it may read
  (see *What a program may reach*), without an error; `head` is 403
  `storage_not_granted` when there are none; an `apply` with an op on any other
  namespace is refused whole, 403 `storage_not_granted`.
- `limit` is 1 to 999, 500 when absent.
- **bootstrap** pages the LIVE rows (no tombstones). `ns` narrows to up to 16
  comma-separated namespaces; send the same list with every page. Follow `cursor` while
  `complete` is false; when `complete` is true the returned `cursor` **becomes a
  delta cursor** (resume point for the change stream).
- **delta** returns every change after `cursor` — including **tombstones**
  (`deleted: true`, empty `metadata`). Follow `cursor` while `hasMore` is true.
  `ns` narrows to one namespace. `thin=1` drops the payload: each row has only
  its identity fields and `metadata.conversationId` when it has one, so a follower
  can read ids cheaply and fetch only the rows it shows. Tombstones never have a
  `conversationId`. `collections` narrows to 1 to 16 comma-separated names.
  `inline=1` (it wins over `thin`) sends rows of up to 32 KB whole, up to 1 MB a page,
  and the others thin with `omitted: true`; the answer then says `inline: true`.
  (SDK: `sdk.sync.delta(workspaceId, { cursor, ns, thin, limit })`.)
- **How often to ask.** An SDK that polls SHOULD ask every 5 seconds while things
  change, double the wait up to 60 seconds while answers bring nothing, and go back to 5
  after a change or a local write. It SHOULD NOT ask while the page is hidden, and ask
  at once when it is shown again.
- **head** returns a delta cursor at the newest committed write. Reading it before
  a first full read means nothing written after that read is missed, with no
  bootstrap. A 409 from delta means reading head again and reloading.
  (SDK: `sdk.sync.head(workspaceId)`.)
- **The cursor is OPAQUE** — clients MUST NOT parse it; they only echo it back.
- **apply** ops carry exactly one intent: `patch` (shallow-merge over `metadata`;
  a JSON `null` value REMOVES that key), `replace` (swap `metadata` wholesale, and
  the blob with it), or `delete` (tombstone: sets `deleted`, clears `metadata`).
  A `null` field is not stored at any depth, objects in lists included; a `null` list
  item is. Blob fields (`blob_hash`, `blob_encoding`, and `bytes`, the size as an integer)
  are content-addressed and rejected in shared workspaces. An op that changes nothing
  writes nothing: its result has the row's own `syncId` and `version`, unless another op
  of the batch is on the same row.
- **Epoch reset (409 `cursor_epoch_mismatch`):** the workspace's change log was
  rewound/reset, so an older cursor is no longer valid. From either bootstrap or
  delta, the client MUST **discard ALL local state for that workspace** (and any
  local snapshot) and re-run bootstrap from scratch.
- **Offline is read-only** (platform decision). A failed `apply` is rolled back
  locally and rethrown; the client does **NOT** queue a local write log for
  later replay. Reads continue to serve the last-known view (optionally from a
  host-provided snapshot) while offline. The rollback MUST NOT undo a newer row the
  server sent in the meantime, nor leave another failed edit in place. A snapshot MUST NOT
  hold edits the server has not accepted.
- **An accepted edit is not the whole row.** `delta` sends a row once, at its newest
  `syncId`, which after an `apply` is that edit's. Another device's change from just before
  comes with it, so a client MUST take that row and not skip it as its own echo.
- **A refused edit is handed back.** On a 4xx the server will not take the edit as it
  is. An SDK MUST give its ops back to the app with the error, never drop them in
  silence. (SDK: `apply()` rejects, and `workspace.onRefused(({ ops, error }) => …)`
  is told of every one.)

### Sync documents

A **document log** per record: a durable, gapless, ordered list of opaque
updates plus an optional snapshot. The server never reads the bytes — the app
picks its merge (a CRDT such as Yjs, or a strict op log with `expectSeq`).
Bytes are base64 on the wire. `seq` is per document, starts at 1, has no gaps,
and is assigned in commit order. Tombstoning the record drops its log.

Every log has a random `logId`. A record deleted and made again has a new log with a
new id, and after a database restore every log gets a new id before the API opens.
A document never written has no log: `logId` is null and `seq` 0, until the first append.

```
GET  /sync/:workspaceId/docs/:ns/:collection/:id?after=N
     → { logId, seq, snapshotSeq?, snapshot?: base64, updates: [{ seq, op, data }], more }
POST /sync/:workspaceId/docs/:ns/:collection/:id/updates
     Body: { op: uuid, data: base64, logId?: string, expectSeq?: number, snapshot?: base64 }
     → { logId, seq }
POST /sync/:workspaceId/docs/:ns/:collection/:id/snapshot
     Body: { data: base64, seq: number, logId: string }              → { logId, snapshotSeq, stored }
GET  /sync/:workspaceId/docs/:ns/:collection/:id/live                → WebSocket upgrade
POST /sync/:workspaceId/docs/:ns/:collection/:id/live
     Body: { clientId, after: number }                               → { live, …the read's body }
```

- **read** returns updates after `max(after, snapshotSeq)`. A reader behind the
  snapshot (`after < snapshotSeq`) also gets `snapshot`, the state through
  `snapshotSeq`. Pages are about 4 MiB. With `more: true`, read again with
  `after` = the last `seq` on the page (or `snapshotSeq` if it has no updates);
  a later page may carry a newer snapshot, which replaces the pages before it.
  `seq` is the head, on every page. `op` is null on rows older than op ids.
- **updates** appends one update (at most 256 KiB). `op` names the edit and is
  stored once: the same `op` with the same `data` and `snapshot` answers with the
  first `seq`, even if `expectSeq` no longer matches; with other bytes, or from
  someone else, it is 409 `doc_op_reused`. `expectSeq` makes the append
  conditional on the log still being at that seq; `0` = only into an empty log.
  A mismatch is 409 `doc_seq_conflict`. A tombstoned record is 409 `doc_deleted`:
  it can be made again, so a client that holds edits tries again now and then.
- **`logId` in a write** says which log it is for. If the document has another log now,
  or none, nothing is stored: 409 `doc_log_replaced` with the current `logId` and `seq`.
  It is checked after `doc_deleted` and before `op` and `expectSeq`, and is not part of
  what makes two uses of an `op` the same. It is optional in an append, but whatever
  replaces history must have it: **snapshot**, and an append with `snapshot` and an
  `expectSeq` above 0. Those are 400 without it.
- **updates with `snapshot`** (at most 8 MiB, needs `expectSeq`) stores the update
  and the whole state including it in one step, for a log that is full or was
  replaced. The update is then only a marker: a reader that gets it over the socket
  reads from just before its `seq` and gets the snapshot.
  The writer reads the log to its head, builds the state from it plus its own
  change, and sends the head as `expectSeq`. On `doc_seq_conflict` someone else
  wrote first: it reads and builds again, with a new `op`. Never post a state built
  from a log that lacks an update it is said to cover: the server drops that update.
- **snapshot** stores a state covering every update through `seq` (at most
  8 MiB) and drops those updates. An older snapshot answers `stored: false`; a
  `seq` past the head is 400 `doc_seq_ahead`.
- ns, collection and id together have at most 1,024 bytes; more is 400 `bad_ops`.
- A log whose updates since the last snapshot reach about 16 MiB is 413
  `doc_log_full`; an append with `snapshot` is still taken.
- Writes need Pro (403 `plan_required`); reads stay open to members.

**How a client saves.** One append in flight per document, in order, each try
given up after 15 s (longer the more it carries) and retried with the **same
`op` and bytes** after 1–15 s with jitter, or at once when the socket or the
browser comes back online. An edit leaves the queue when its `op` is seen in the
answer, a broadcast or a read of the same log, whichever is first. Network errors,
401, 408, 429 and 5xx keep it, and so does `doc_log_replaced` (below); any other 4xx is
final and hands the bytes back to the caller. Leaving a document doesn't stop its queue.
Before a retry the client reads, so a save whose answer was lost is usually found rather than
sent again. It is then sent once more all the same: the server may have died after storing
it and before telling the others, and a repeat makes it tell them. If that read fails, the retry is sent all the same: `op` and `logId` keep
it from being stored twice or in another log.

**How often.** What is typed is merged and saved at most every 250 ms. The first edit
after a pause goes at once. There is no pace once more than
45 KB wait in all documents of the page together, which is about what can still leave with it
(below), nor while the page is hidden, as a hidden page may end without a word. So something
that goes on writing there is saved as often as one save after the other allows.

**When the page is hidden** it may never run again. All that is unsaved then goes at once, also
what is under way, with the same `op`, in requests that the browser finishes without the page
(`keepalive`), on `visibilitychange` and on `pagehide`. Browsers allow a page 64 KiB of those at a
time, all documents together. An edit that doesn't fit has only the ordinary request, and nothing
after it is sent before it is stored, as it may build on it. It counts as unsaved until the server
has it, so an app that asks before it is closed while `unsaved.count` is above 0 covers that case.

**What a host has to do.** The last quarter of a second of typing may be unsaved, and two things end an app
without the above. So the host has the app `flush()` first, and waits for it:

- Before it removes an iframe with an app in it. The iframe's page is told, but a request that it
  makes then no longer leaves, as it has to get the access token first.
- Before it signs the user out. The server takes nothing after that: the edits stay in the page,
  with `sign_in_again`, and are lost with it unless the same user signs in there again.

**An edit over 256 KiB** (a pasted image). As a whole state it would need a moment in which
nobody else writes, which on a slow line may never come. So the Yjs binding stores it in
parts: ordinary updates with an `op` of their own, in between which others may write.

```
part = 00 00 | id: 8 random bytes, the same in every part | index: 1 byte | count: 1 byte | bytes
```

- The parts of an update are stored in order of `index`, from 0. A reader joins their bytes and
  applies them as one update where the last part is. A part that doesn't follow the one before it
  counts for nothing. To Yjs itself each part is an empty update, so a reader that knows nothing
  of parts goes on working, but **must not store a snapshot**: it would drop what it missed.
- A **marker** is the update `00 00` alone. It ends every update before it in the log that still lacks
  a part: parts of those that come later count for nothing. A reader goes by the order of
  the log, for its own markers too, so that all agree. A marker stored with a `snapshot` (above)
  does the same, as that state lacks those updates.
- A **snapshot** may hold more than it covers. It covers the log only through the `seq` before
  the first part of an update that still lacks one, so it can be stored while a paste is under way.
- Once the parts at the front have had no successor for 60 s, their author has probably left. Whoever
  finds a snapshot overdue then stores a marker, and the next snapshot can go past them.
- After the last part the author makes sure that the update counts. It does if no one stored
  anything in between and `snapshotSeq` is below the first part's `seq`. Else the author reads the
  log from just before the first part. If the update is not in it, all is sent again, as a
  new update with a new id and new `op`s.
- An update or a state over 8 MiB is not sent in parts: nobody could store a snapshot of it any more.
- An update that Yjs can't decode is skipped, by those who open the document as by those who have it open.

**When a snapshot is made.** By the client whose own append got a `seq` that 100 divides, once
it has every update up to there, whole. One that finds more than 200 updates since the last snapshot
it knows of waits a random time up to 2 s, reads, and makes it if that is still so. A state over
8 MiB is not sent. After a snapshot that failed, the same client makes none for another 100 updates.

**A refusal that waiting may end.** An edit refused with `doc_deleted` or
`doc_snapshot_too_large` is tried again every 20 s, and not with each edit typed meanwhile.

**A replaced log.** `seq` counts within one log, and a log can be replaced: a
database is restored, a record is deleted and made again, or a wrong server answers
for a while. The numbers can't show that; `logId` does. The rules for a client:

- It remembers the `logId` of the log it has read and names it in every append and
  snapshot. An answer or broadcast with another `logId` is never applied, and no
  proof that an edit was stored: it makes the client read.
- When a read answers with another `logId`, that log is read from its start
  (`after=0`) and takes the place of the old one, also when it is empty. What the
  client had, and its unsent edits, are kept.
- After reading null, the first `logId` it meets is the log it knows; nothing was replaced.

What becomes of the edits depends on who can merge them:

- **A CRDT** compares the new log with its own state. If they share edits, it is the
  same document at another point: merge, and append what the log lacks, both unsent
  edits and ones the old log had acknowledged. If the log is empty, this may be the
  only copy: append the whole state with `expectSeq: 0`, and compare again on
  `doc_seq_conflict`. If the log has content and shares nothing, it is another
  document, or a new seed of this one, which merged would double the text: don't
  merge, don't write, keep the edits and tell the user, until the server's log does
  share something.
- **A strict op log** can't be merged by the SDK. `onUpdate` gives the new log from its
  start with `replay: true`; the first call has zero bytes at `seq` 0 and means "drop
  what you had". Each edit belongs to the log that was shown when it was made. Those made
  for the old log are held: they are sent if their own log comes back, and reject with
  `doc_log_replaced` on `close()`. Those made after the replay are sent to the new log.
  One made while there was no log goes into the first there is, as if someone else had
  written first; `expectSeq: 0` prevents that.
- **A snapshot** replaces history, so the state, its `seq` and the `logId` must be of the
  same log. `SyncDoc` names the log it has when `snapshot()`, or `append()` with
  `snapshot`, is called: build the state and call it in one step, and throw away a state
  made before a replay. Otherwise the old document's state replaces the new one's updates.

While edits are held, or the new log is not read yet, `unsaved.reason` is
`doc_log_replaced`. When the Yjs binding finds a different document, it also calls
`onError` with that code. `reason` is also set, with `count` 0, while the server refuses to let
the client read (its code, e.g. `not_a_member`, or `sign_in_again`): nothing arrives any more.
Show "saved" only when `count` is 0 and `reason` null.

### Sync live socket

`WS /v1/sync/:workspaceId/docs/:ns/:collection/:id/live` (also `/api/v1/sync/...`),
one per open document, authenticated like the relay: `Sec-WebSocket-Protocol:
unified-bearer.<token>` (echoed) or `Authorization: Bearer`. Connect to
unified-api directly — dev proxies drop the upgrade. Frames are JSON. The socket
only delivers; edits are saved over HTTP, so nothing depends on it.

```
client → server
  { type: "presence", state }                 // any JSON, ≤ 4,096 characters; null clears
server → client
  { type: "hello",    clientId }
  { type: "update",   logId, seq, op, data }  // to everyone, the author included
  { type: "presence", clientId, userId, state }   // userId is server-stamped; null = left
  { type: "live" }                            // its access was renewed, and this socket works
```

- An update is **stored before** it is broadcast, and a broadcast can be lost or
  arrive out of `seq` order. Clients drop a `seq` they have, hold back gaps and
  fill them with a read. One with another `logId` is not applied; it makes them read.
- **Renewal.** A socket receives for 45 s after its access was last checked. While
  the page is visible the client sends `POST …/live` every 16 to 20 s, at random, with its
  `clientId` and `seq`: that renews access and returns whatever it missed.
  `live: false` means the live layer doesn't know the socket: open a new one. If the
  person may not read the document any more, it is refused and the socket closed with 4403.
- **A dead socket** may never say that it closed. If nothing at all comes on it within 10 s after
  a renewal that answered `live: true`, the client drops it and opens a new one.
- After `hello` the client reads once, for updates stored while it was
  connecting. While the socket is down it reads every 2.25 to 3.75 s instead, at random. A hidden page
  does neither, unless it holds edits for a replaced log, and reads as soon as it is
  visible.
- Presence is per socket and disappears when it closes. A new socket is sent the
  presence already there.
- Close codes: 4403 access ended, 1008 a frame other than `presence` or too many
  of them, 1009 too large, 1000 normal. Clients reconnect after 3 s,
  growing to 20 s, with jitter, starting over at 3 s only once a renewal has worked on the
  connection; after 4403 not until a read succeeds. Unknown frame types are ignored.

## Storage

Records in `(ns, collection, id)`, in the person's own workspace. All routes are
`POST /api/v1/storage/<verb>` with a JSON body, and a program reaches only the
namespaces under *What a program may reach*. Reads need no plan; writes do.

| Verb | Body beside `ns`, `collection` | Answer |
| --- | --- | --- |
| `put-v2` | `id, metadata, versioned, expectVersion?, blobText? \| blobB64?, blobEncoding?`; MAY be gzipped (`content-encoding: gzip`) | `{ id, version, updatedAt }` |
| `patch` | `id, patch` (a `null` removes the field) | the same; 404 `record_not_found` |
| `get` | `id, includeBlob?, ifVersionNot?` | `{ record, blobText? \| blobB64? }`, or `{ record: null, unchanged: true, version }` |
| `query-v2` | `query?, held?` | `{ records, nextCursor? }`, or as below |
| `count-v2` | `query?` without `limit` and `after` | `{ count }` |
| `delete` | `id` | `{ deleted }` |
| `read-blob`, `list-versions`, `get-version`, `read-version-blob`, `revert` | `id`, and `version` for the last three | |

`expectVersion` saves only if the record is still at that version (0: there is
none), else 409 `version_conflict`. The chats' own records are not here: `chat` with
`conversations`, `messages`, `messagePieces` or `media` is 409 `chat_rows_moved`.

`query` is `{ where?: [{ field, op, value?, type? }], orderBy?: { field, type?, dir? },
limit?, after?, select? }`. A page has 100 rows unless `limit` asks for up to 999.

### A query that is repeated

A list that is read again and again is mostly unchanged, so a client MAY say which
rows it still has from its last answer to the **same** query, and gets only the rest:

```
1. { ns, collection, query, held: { syncIds: [] } }
   → { epoch, syncIds: [12, 9, 15], records: [ …each with its syncId… ], nextCursor? }
2. { ns, collection, query, held: { epoch, syncIds: [12, 9, 15] } }
   → { epoch, same: true, nextCursor? }                             // nothing changed
   → { epoch, syncIds: [12, 16], records: [ …16… ], nextCursor? }   // 9 and 15 are gone, 16 is new
```

- A `syncId` is one row as it was at one write. `syncIds` is the whole page as it is now, in
  order; `records` only those rows that were not named. An id that is missing has left the
  page: changed, deleted, or no longer matching. Keep to the list; never compare the highest id.
- `nextCursor` is always the one in this answer. The same query means the same `ns`,
  `collection` and every field of `query`, `after` and `select` included.
- **`epoch` is opaque text**, at most 64 characters, to be sent back as it came. It names the
  workspace, and changes when that is restored. Every workspace counts its `syncId`s from 1, so
  they mean something only together with it: `held` with another `epoch`, or without one, counts
  as nothing held, and the answer has every row. A client that gets an `epoch` other than the
  one it holds MUST drop the rows it holds under the old one: they are of another account, or
  of before a restore.
- An answer is about the rows that its own question named. A client that asked twice at once MUST
  NOT complete one answer with what the other left behind.
- More than 1,000 ids count as none.
- Without `held` the answer is `{ records, nextCursor? }`. An answer to `held` without an
  `epoch` comes from a server that does not know it, or from something in between, such as the
  desktop's proxy, which puts rows kept on the computer into the page. If the question named
  rows, some may be missing: ask once more without `held`.

`sdk.storage` does all of this by itself, in memory, for pages of 64 KB and more, at most about
8 MB of text together. It goes for every credential. A device that keeps a list between starts can
send `held` itself through `sdk.request`; it MUST delete that copy at sign-out.

## Namespace sharing

A generic, domain-agnostic grant layer so **any** marketplace app can expose a
namespaced `sdk.storage` / `sdk.sync` resource to (a) other apps and
(b) authenticated agents. No app-specific types (Issue, Milestone, …) belong
in the SDK — the producing app owns the collection schema; consumers see
opaque JSON records.

Planner (and any future app) stores under its own namespace (e.g. `ns:
"planner"`) and publishes grants. Grok Bot and other UnifiedApp apps consume
those grants through the same SDK methods.

### Isolation & identity

- **Isolation by default.** `sdk.storage.namespace()` and sync records whose
  `ns` equals the caller's `appId` are always readable/writable by that app.
- **Identity comes from the credential.** The SDK sends `x-unified-app: <appId>` on
  every request, and `x-unified-caller: agent` from a client constructed with
  `callerKind: "agent"`. unified-api gives access by neither: see *What a program
  may reach*, which also says what the person's keys reach. Only an in-process host
  goes by `appId` and `callerKind`.

### Grants in the cloud

unified-api has **no** `/storage/grants` or `/sync/grants`: against it,
`sdk.storage.grants` and `sdk.sync.grants` fail with 404. There the person decides,
not the owning app (`POST /capabilities`, see *What a program may reach*), and the
grant covers storage, files and sync alike. What follows is the in-process table of a
host or a test.

### Grant shape

```json
{
  "id": "string",
  "ns": "string",
  "grantee": { "type": "app", "appId": "string" } | { "type": "agent" },
  "mode": "read | readwrite",
  "createdAt": 0,
  "updatedAt": 0
}
```

- `{ "type": "app", "appId" }` — another marketplace app (the same id the host
  stamps on its SDK).
- `{ "type": "agent" }` — any authenticated agent credential (Grok Bot,
  `mcp-external`, or `callerKind: "agent"`). Agent grants are not app-scoped.
- `mode: "readwrite"` implies `read`. Cross-app writes are allowed but uncommon;
  consumers still have to open the namespace with `{ mode: "readwrite" }`.
- Only the **owning app** (`ns === caller.appId`) may list/create/revoke grants
  for that namespace. Re-granting the same grantee upserts `mode`.

`ns` defaults to the caller's `appId`. These grants are **namespace-scoped**, not
workspace-scoped: a sync grant on `"planner"` applies to that `ns` in every
workspace the caller can access. The host filters `bootstrap`/`delta` to granted
namespaces and refuses `apply` ops against an ungranted `ns` with
`403 sync_not_granted`, storage calls with `403 storage_not_granted`. unified-api
answers `storage_not_granted` for both.

### Agent access

In-process agents (`sdk.agent.run`) are the calling app: bind
`storageTools(sdk.storage.namespace())` / `syncTools(ws, ns)` (optionally with
a collection allowlist and `write: true`). External/authenticated agents need
a grant (in the cloud the person's, for that one agent; in process
`{ type: "agent" }`), then use the same tools or the same
`namespace("other-app")` / `workspace().collection(ns, name)` reads.

### Local-dev wiring (no production API)

The host constructs one grant table and injects it into every per-app SDK:

```ts
import { MemoryGrantStore } from "@unifiedai/sdk";
import { MemoryBackend } from "@unifiedai/sdk";
import { createLocalSharingRuntime } from "@unifiedai/sdk/testing";

// One-liner for local UnifiedApp / tests:
const host = createLocalSharingRuntime(); // optional { cloudPlanId: 0 } to model Free
const planner = host.client({ appId: "planner" });
const docs = host.client({ appId: "docs" });
const grok = host.client({ appId: "grok-bot", callerKind: "agent" });
```

Equivalent wiring by hand:

- One `MemoryGrantStore` passed as `UnifiedAI({ grantStore })`,
  `new MemoryBackend({ grants })`, and `new FakeSyncServer({ grants })`.
- `FakeSyncServer.fetch` as the client's `fetch` + `apiUrl: server.baseUrl`.
- Injected `MemoryBackend` so `sdk.storage` never opens `CloudStorageBackend`.
- `callerKind: "agent"` on the Grok Bot client.

Grant CRUD then stays in-process (`sdk.storage.grants` / `sdk.sync.grants`
send no HTTP). `FakeSyncServer`
filters bootstrap/delta/apply against the same table. Set
`cloudPlanId: 0` to exercise `plan_required` locally — do not call
production billing.

Injected local backends (`MemoryBackend`, a host snapshot store) are **not**
Pro-gated. Only the fake/cloud sync HTTP paths (`bootstrap`/`delta`/`apply`)
honor `cloudPlanId`.

### Cloud persistence is Pro-gated

**Writes** to the cloud (`/storage/*`, `/fs/*`, `/sync/:workspaceId/apply`, a
document's updates and snapshots) require that the **owner of the workspace** is on a
paid plan: a Pro member of a Free person's team can't write there. Reads need no plan,
so that nobody is locked out of what they saved. **Free is `plans.id = 0`** (the same numbering as
`users.me().account_type`). Pro is a higher id in the `plans` table; this
client treats `plan.id > 0` as entitled and does **not** hard-code a Pro id.
The server is authoritative.

A refused write MUST receive HTTP **403** with body:

```json
{
  "code": "plan_required",
  "required_plan": "Pro",
  "current_plan_id": 0,
  "message": "Cloud sync is a Pro feature"
}
```

SDKs MUST key off `code: "plan_required"` (not the 403 status alone) and
surface a typed upgrade error (`PlanRequiredError` in the TS SDK) — never a
500, never a silent no-op. Injected local backends (MemoryBackend, a host
SQLite/snapshot store) are **not** gated: offline/local behavior that already
works keeps working.

Entitlement source of truth is unified-db (`plans` joined from
`account_type`). This repo is the client: it maps the wire error and exposes
`isCloudPlan(plan)` / `PLAN_FREE_ID` for UX preflight via `sdk.usage.get()`.

## Limits of one request

| What | At most |
| --- | --- |
| Any body, also what a compressed one unpacks to | 20 MB (413 `body_too_large`) |
| A file sent whole, `POST /api/v1/files` | 10 MB; larger ones in pieces, `POST /api/v1/files/uploads` |
| A picture to edit, `POST /api/v1/images/uploads` | 20 MB |
| Texts in one `POST /api/v1/embeddings` | 2,048 |

## Decisions

Batched decision evaluation against Jev (TypeSafe). `state` is a text-only
snapshot of context — no images — and every question in one call is evaluated
in parallel, so callers batch a round of questions rather than looping calls.

```json
// Question — request
{
  "type": "choice | score | noul",
  "instructions": "string",
  "criteria": {} // choice: Record<string,string> options; score: string[]; noul: omitted
}
```

```json
// Answer — response
{
  "type": "choice | score | noul",
  "choice": "string",             // choice only
  "score": 0,                     // score only
  "noul": 0,                      // noul only
  "probabilities": {},            // optional
  "legend": {},                   // optional
  "confidence": 0                 // 0..1; derived as |noul − 0.5| × 2 when Jev omits it (noul)
}
```

```
POST /api/v1/decisions   Body: { state, questions: { [key]: Question }, model? }
                         → { model, answers: { [key]: Answer }, usage: { input_tokens, output_tokens } }
```

One call takes 1 to 128 questions, a `choice` at most 255 criteria, and `state` and
questions together at most 150,000 characters.

## Error codes

SDKs surface these as typed errors. Names normative; messages free-form.

- `not_bootstrapped` — `identity()` called before `bootstrap()`, or `client_id`
  not resolvable.
- `app_not_installed` — the authoritative env-injected desktop handoff 404'd
  the `client_id`. A discovery-file 404 is treated as stale and falls through,
  so it does not surface this code.
- `handoff_unreachable` — desktop handoff probe failed (used internally for
  fall-through; only surfaced if there is no fallback path).
- `auth_user_cancelled` — browser OAuth flow returned `error=access_denied` or
  equivalent.
- `auth_state_mismatch` — loopback callback's `state` did not match.
- `auth_timeout` — browser sign-in redirect did not arrive before the SDK's
  deadline; the flow was abandoned and the loopback listener closed.
- `auth_token_exchange_failed` — token endpoint rejected or returned malformed
  body.
- `auth_refresh_failed` — the refresh-token grant failed or a successful
  refresh was invalidated by a concurrent local session clear.
- `auth_retry_still_unauthorized` — the request still returned 401 after one
  successful credential refresh; SDKs MUST stop rather than loop.
- `browser_open_failed` — the system browser could not be launched for the
  PKCE step (missing/failed opener binary). The TS SDK identifies the failed
  opener and preserves the underlying process error.
- `keychain_unavailable` — OS keychain inaccessible (no native module, locked,
  etc.). SDKs MAY treat persist failures as non-fatal for the current session.
- `aborted` — the caller ended an operation. For auth, this includes
  `signOut()` winning a race with an in-flight `bootstrap()`; the pending
  bootstrap MUST NOT restore local state or emit a later signed-in event.
- `model_deprecated` — a call-time request named a model that has been retired.
  unified-api returns HTTP `410` with body `{code: "model_deprecated", message}`
  from any model endpoint (chat, messages, embeddings, images, responses, …);
  the model is also absent from `models.list()`. SDKs MUST key off the body
  `code`, not the `410` status alone — `410` is also returned for expired upload
  sessions. Retrying does not help; switch to a current model.

Sync API (HTTP status in parentheses):

- `invalid_cursor` (400) — a `bootstrap`/`delta` cursor was malformed.
- `cursor_epoch_mismatch` (409) — the cursor's epoch is stale; the client MUST
  discard ALL local state for the workspace and re-bootstrap (see §Sync). SDKs
  key off the body `code` (409 alone is not specific enough).
- `not_a_member` (403) — the caller is not a member of the workspace.
- `workspace_not_found` (404) — no workspace for the id.
- `blobs_not_supported_in_shared_workspaces` (400) — an `apply` op carried a blob
  field against a shared workspace.
- `record_not_found` (404), `version_conflict` (409) — a `patch` of no record; a save
  with `expectVersion` that came too late.
- `chat_rows_moved` (409) — chats, messages and their files are not generic records.
- `too_many_namespaces`, `invalid_collections` (400) — see `ns` and `collections` above.
- `plan_required` (403) — a cloud write into a workspace whose owner is on Free
  (`/storage/*`, `/fs/*`, `/sync/:id/apply`). Body includes
  `required_plan: "Pro"` and `current_plan_id`. SDKs MUST key off the body
  `code` (403 alone is `forbidden` / grant-denial). Upgrade-shaped, not a 500.
- `storage_not_granted` (403) — a program asked for something the person did not let
  it reach. unified-api's one code for this on every route: storage, fs, sync, files,
  projects, references and actions.
- `sync_not_granted`, `fs_not_granted` (403) — the same from an in-process host only.
- `device_removed` (403) — the device this sign-in is on was removed from the account.
- `agent_key_not_allowed` (403) — a `uagt_` key outside `/storage/*` and `/sync/*`.
- `storage_quota_exceeded`, `body_too_large` (413) — the save does not fit; nothing was
  kept.
- `use_app_actions` (403) — see *What a program may reach*.
- `write_rate_limited` (429) — one record saved more than 120 times in a minute.
- `server_busy` (429) — on any route: the server has no room for the request just now. Send it again
  after `Retry-After`.
- `database_unavailable`, `db_unavailable`, `auth_unavailable`, `plan_unavailable`,
  `membership_unavailable`, `storage_busy`, `query_timeout` (503) — the server could not find
  out. Not a refusal: ask again, and keep what was to be saved.

Projects and actions (HTTP status in parentheses):

- `oauth_client_taken` (403) — the `appId` is an OAuth client's id, or the body named an
  `oauthClientId`. Only an operator links an app to an OAuth client.
- `project_forbidden` (403), `project_not_found` (404) — see *Project policy*.
- `id_conflict` (409) — the `id` a client chose is taken.

Ecosystem API, local hosting only (HTTP status in parentheses):

- `ecosystem_unreachable` — the local ecosystem hosting probe failed and no cloud
  fallback is configured or reachable (internal fall-through analogue of
  `handoff_unreachable`; only surfaced when offline with no cloud base).
- `scope_denied` (403) — the credential's OAuth scopes do not admit the route
  (checked before grants).
- `policy_denied` (403) — scopes admit the route but the per-project policy or a
  per-app grant does not (e.g. `appContrib` excludes a standalone caller, or
  `mcpRead` is false for an `mcp-external` reader).
- `artifact_not_found` (404) — no artifact/version for the id (`artifact://`
  resolution failures use this).
- `app_not_registered` (403) — an `actions:register`/OAuth caller whose
  `oauth_clients.id` has no linked `registered_apps` row, so app identity cannot
  be attributed.
- `route_not_found` (404) — no ecosystem route matches the method+path (distinct
  from `artifact_not_found`, which means the route matched but the resource is
  absent).
- `bad_request` (400) — a required parameter is missing or malformed (e.g. a
  `list_artifacts` with no `projectId`, or a `search_memory` with no `query`).
- `timeout` (504) — the local hosting forwarded the request to the webview but no
  reply arrived within the per-request deadline.
- `internal` (500) — an unclassified handler error; the message is diagnostic
  only and MUST NOT be branched on.

Decisions API (HTTP status in parentheses):

- `decision_unavailable` (503) — the server has no credential for the model gateway.
- `decision_invalid_request` (400) — question count outside `1..128`, a `choice`
  question with more than 255 criteria keys, or Jev rejected the request body.
- `decision_model_unsupported` (400) — `model` names one the server does not offer here.
- `decision_payload_too_large` (413) — `state` and questions are over the shared budget.
- `decision_rate_limited` (429) — Jev rate-limited the upstream call.
- `decision_timeout` (504) — the upstream call did not complete within the
  server's deadline.
- `decision_upstream_error` (502) — any other Jev failure, including a
  rejected API key (401/403) — a rejected key is server misconfiguration,
  never the caller's fault.
