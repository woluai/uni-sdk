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
- `scope` (optional) — extra access asked at first use, space separated (§Access)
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
| `/auth/qr` | `{ "client": "app", "client_id", "device_name"?, "scope"? }` | `{ id, secret, expires_at }`; 400 when the client isn't registered |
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

200 → {} (always, per RFC 7009 §2.2 — even for unknown tokens)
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
| `UNIFIEDAI_API_URL` | Override the base URL for `/api/v1/*` and `/v1/messages` requests. Defaults to `https://wolu.ai`. |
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

## Apps and plugins

One contract connects every app and plugin, Wolu's own included. An app says
what its **items** are and what **actions** it answers; chat, projects, memory,
people and other apps then reach it the same way. The walkthrough is
[APP_GUIDE.md](APP_GUIDE.md#build-an-app); a whole small app is
[`examples/outside-app`](examples/outside-app/README.md).

- **app id**: the namespace (`ns`) of the app's records, `^[a-z0-9][a-z0-9-]{1,62}$`.
  A desktop plugin's is `plugins/<id>`.
- **item**: one record in a collection that an item type names. It is created by
  writing the record (`sdk.storage`, `sdk.sync`, an action's `writes`).

### Item references

```ts
interface ItemRef {
  app: string;
  type: string;          // the item type's name, not the collection
  id: string;
  workspaceId: string;   // where the record is: the owner's
  fragment?: Record<string, unknown>; // the app's own locator; absent or {} = the whole item
}
```

Text form: `wolu://item/<workspaceId>/<app>/<type>/<id>`, each part
percent-encoded, the fragment as `?f=<encoded JSON>`. `formatItemRef` writes it;
`parseItemRef` returns null for anything else. `itemRefToArtifactRef` /
`artifactRefToItemRef` convert to the `openArtifact` shape (`kind` = type).

### Registering an app

```
POST /registry/apps     { appId, display?, declaredScopes?, itemTypes?, endpointUrl?, openUrl?, actions? }  → RegisteredApp
GET  /registry/apps     → { apps: RegisteredApp[] }      // the developer's own
GET  /registry/whoami   → { appId, scopes }              // the signed-in app (class-4 enroll)
```

SDK: `sdk.actions.registerApp(input)` / `listApps()`, with the developer's own
session or `uapi_` key; an app's token is refused (403 `forbidden`). What is left
out stays as it was; `actions` given replaces them all. Another developer's id,
or one of Wolu's, is 409 `app_id_taken`; a registration that does not check out
is 400 `invalid_registration`. `endpointUrl` and `openUrl` are https with a
public host. At most 20 item types and 50 actions. Until Wolu approves an app it
works for its developer only.

```ts
interface ItemType {
  type: string;          // ^[a-z][a-z0-9-]{0,39}$
  label: string;
  collection: string;    // ^[a-z][A-Za-z0-9_-]{0,63}$
  titleField: string;    // the record field holding the title
  previewField?: string; // a short text shown on the card
  thumbField?: string;
  mime?: string;
  live?: { format: "yjs"; html?: string; titleMap?: [map: string, key: string] };
}
```

A `live` type keeps its body in a document log (§Sync documents). `html` names
the `Y.Text` holding it, which is what makes the item editable from outside.

### Access

| Scope | Lets the app | Asked |
| --- | --- | --- |
| `items` | keep its own items (implied) | — |
| `share` | change who may use its items | at sign-in |
| `agent` | have agents use it (§Actions) | at sign-in |
| `chat` | have its items attached to messages | at sign-in |
| `projects` | have its items added to projects | at sign-in |
| `models` | call models on the person's plan | at sign-in |
| `memory.read` | search memories | at first use |
| `memory.suggest` | suggest memories | at first use |
| `app.read:<app>` / `app.write:<app>` | another app's items and records | at first use |

A registered app can only be given what its `declaredScopes` name, first-use
ones included; `app.read:` / `app.write:` need no declaring.

A call without the scope is **403** `{ "code": "access_needed", "scope": "…" }`,
in the TS SDK `AccessNeededError` (a `ForbiddenError`) with `.scope`.

To ask, the app signs in again with the extra `scope` (space separated on
`/oauth/authorize`, the same string as `scope` in the `/auth/qr` body), then
repeats the call:

```ts
try {
  return await sdk.memories.search("coffee");
} catch (e) {
  if (!(e instanceof AccessNeededError)) throw e;
  await sdk.requestAccess([e.scope as AccessScope]); // node entry; browsers pass `scope` to their sign-in
  return sdk.memories.search("coffee");
}
```

A person who declines leaves the app signed in as it was.

For Wolu's own clients only (the person's sign-in, never an app's), SDK
`sdk.appAccess`:

```
GET    /app-access         → AppApproval[]   // { app, name, scopes, itemTypes, approvedAt }
PUT    /app-access/:app    { scopes, itemTypes? } → AppApproval   // :app percent-encoded; itemTypes: plugins only
DELETE /app-access/:app    → 204             // turns the app off: sign-ins ended, sockets closed
```

### Items

`sdk.items`. An app reaches its own items, and another app's with `app.read:` /
`app.write:`. Paths are `/items/<workspaceId>/<app>/<type>/<id>`.

```
GET    /items?q&app&type&scope=mine|shared|all&before&limit   → { items: Item[], next: number | null }  // limit ≤ 100
GET    /items/…                    → Item
GET    /items/…/text               → { text, html?, seq?, truncated? }   // ≤ 200,000 characters
GET    /items/…/thumb              → image bytes
PATCH  /items/…                    { title }
DELETE /items/…                    // owner or workspace member
POST   /items/…/edits              { edits: ItemEdit[], expectSeq? }     // types with live.html
GET    /items/…/access             → { people: [{ id, name, email, role }] }  // owner first
PUT    /items/…/access/:userId     { role: "viewer" | "editor" }         // owner; needs `share`
DELETE /items/…/access/:userId     // owner; a guest may remove themselves
POST   /items/…/pictures           raw png/jpeg/webp/gif, ≤ 5 MB → { picture }
GET    /items/…/pictures/:picture  → image bytes

Item     = { ref: ItemRef, title, preview, hasThumb, updatedAt, role: "owner"|"editor"|"viewer",
             othersCanEdit, owner: { id, name } | null, typeLabel, appName, openUrl }
ItemEdit = { op: "append", text } | { op: "replace", find, text }
```

Edits take plain text; the server escapes it and makes paragraphs of blank
lines. `replace` needs exactly one match in the visible text, else 409
`find_missing` / `find_not_unique`. `text` of a live item is read from its
document log, never the cached record.

HTML in a shared item is unsafe input: whoever puts it on screen cleans it, on
first load and on every remote change.

### Items in projects

`sdk.projects.addLink(projectId, { item, label?, role? })`, for the project's
owner; an app needs `projects` and must be able to read the item. No collection
is sent or returned: the server finds it from the item's type.

```
POST /projects/:id/links   { item: { app, type, id, workspaceId }, label?, role? } → ProjectLink
```

- An item the person can't read: 404 `item_not_found`. One already in the
  project: its link, unchanged.
- Every link comes back with `item: ItemRef | null` (null for a file or an
  undeclared type), so open any of them through `sdk.items`.
- An item in the person's own workspace is also read by the project's members
  through `sdk.references`. An item anywhere else is not the project's to share:
  `resolve` answers its title and time only to someone who has it now, and
  `found: false` otherwise, deleted or unshared alike. The link and its label
  stay.

The other body (`targetApp`, `targetKind`, …) stays, for files and portions; the
two are not mixed.

### Memory

`sdk.memories`. Needs the scope; the person's own chats do not.

```
POST /memories/search   { query, limit? ≤ 20 }  → { memories: [{ id, text, type, updatedAt }] }
POST /memories/suggest  { text, type?, ref?: ItemRef } → { id }
```

`type` is `user | feedback | project | reference`. Search never returns private
or on-device memories. A suggestion is kept as proposed, marked with the app, and
unused until the person accepts it; `ref` must be one of the app's own items.
`query` and `text` are at most 1000 characters.

### Actions

Chat runs what an app can do. `sdk.actions.accountApps()` lists it for this
person and `runAccount()` runs one:

```
GET  /apps/actions                    → { apps: AccountApp[] }
POST /apps/:app/actions/:action       { args? } | { approvalId }
     → { status: "done", result } | { status: "needs_approval", approval } | { status: "changed" }
```

Every item type has `find`, `read`, `rename`, `delete` and (with `live.html`)
`edit` with no code at all; an app cannot declare those ids. A declared action is
`{ id, description, effect: "read" | "edit" | "major", params, external? }`:
`id` matches `^[A-Za-z][A-Za-z0-9_]{0,63}$`; `params` is a JSON Schema of type
`object` using only `type`, `properties`, `required`, `additionalProperties`,
`items`, `enum`, `const`, `anyOf`, `uniqueItems`, `description`, `title`,
`default` and the numeric and length limits. `external: true` (it changes data
outside Wolu) asks the person before the request is even sent.

#### The signed request

Wolu `POST`s to the app's `endpointUrl`:

```
Wolu-Signature: <ES256 JWT>   header { alg: "ES256", kid, typ: "wolu-action+jwt" }
                              claims { iss: "wolu", aud: "app:<app id>", jti, exp (60 s), sha256 }
{ "id", "app", "action", "args", "user": { "id" }, "api": { "baseUrl", "token" }, "sentAt" }
```

`sha256` is the hex SHA-256 of the exact body; keys are at
`<api origin>/.well-known/jwks.json`; `user.id` is this person for this app only;
`api.token` reads this app's own data as them, for 2 minutes. The app answers
within 15 s, at most 1 MB:

```
{ result?, writes?: Write[], docEdits?: [{ type, id, edits: ItemEdit[], expectSeq }], summary? }
Write = { collection, id, patch, expectVersion? } | { collection, id, replace, expectVersion? }
```

The app never writes. Wolu applies `writes` to the app's own namespace (at most
200) and `docEdits` to its live items, both the person's own, after working out
from the records what changes; a delete or a loss of content waits for the
person. `patch` removes a field with `null`; a delete is
`patch: { deletedAt: <ISO time> }`. `summary` is shown as the app's own words.
`expectVersion` is the record's `version` as the app read it (0: there was none):
if it has moved since, nothing is written. `createActionHandler` fills it in for
every record read through `data`. Any status but 2xx fails the call, and only the status is passed on.

#### `createActionHandler`

`@unifiedai/sdk/server` (Web Crypto and fetch only) is the whole endpoint:

```ts
import { createActionHandler } from "@unifiedai/sdk/server";

export default { fetch: createActionHandler({ app: "todo", actions }) };
```

In order, it refuses: a method other than POST (405); a signature, audience or
expiry that does not check out, before the body is read, or a body that does not
match it (401 `bad_signature`); a repeated `id` (409 `repeated_request`); an
unknown action (404); arguments outside `params` (400 `invalid_args`). Keys that
cannot be fetched are 503. `ActionError` is answered 200 with
`result: { refused, code }` so that its words arrive; any other throw is 500
`action_failed` and is only logged.

**Replay protection** by default is one process's memory: it does not cover a
second instance, another Worker isolate or a restart, so a captured request could
run once more on each within its 60 s. Where a repeat must never run twice, pass
`replayStore: { add(id, expiresAt) }`, atomic and shared (a unique key, `SET NX`,
a Durable Object), returning false for an id it has. Capturing a request takes
breaking TLS or reading the app's own logs.

## Ecosystem API

The **Ecosystem API** is the server-side surface that gives standalone apps (and
external agents over MCP) the same interconnection services embedded apps get
from the desktop shell, projects above all (items, memory and actions are §Apps
and plugins). It is a **contract, not a place** — it has two hostings that MUST expose identical
routes, shapes, and policy order:

- **Cloud hosting** — unified-api under `UNIFIEDAI_API_URL` at `/api/v1/*`,
  authenticated by any credential unified-api accepts (`uapi_` key, internal
  ES256 JWT, or OAuth access token). The caller's app identity is the resolved
  `oauth_clients.id` for OAuth callers; first-party callers have none.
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

### Project policy

Every project carries a server-enforced policy that gates who may contribute
memory/artifacts to it and whether external agents may read it. It is part of
the `Project` object and patchable like other project fields.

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
GET    /projects                       → { projects }   // list; each project.policy included
GET    /projects/:id                   → { project }    // project.policy included
PATCH  /projects/:id                   Body: { policy?, name?, metadata?, archived? }
GET    /projects/:id/members           → { members: [{ userId, role }] }   // owner or member may read
POST   /projects/:id/members           Body: { userId, role? }   // owner-only
DELETE /projects/:id/members/:userId   → { removed }              // owner-only
```

Omitting `policy` on PATCH leaves it unchanged; policy fields are merged
shallowly (a partial `policy` patches only the named keys). Member **mutations**
are owner-only; a member gets read-only access to the project's shared reads.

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

Each `actions[]` entry is an embedded app's `ActionSpec`, run inside the shell.
(Actions an app's own server answers are §Actions.)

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
as below. An app that can surface an artifact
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
by a `workspaceId` path segment.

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
GET  /sync/:workspaceId/bootstrap?cursor=&limit=   → { records: SyncRecord[], cursor, complete }
GET  /sync/:workspaceId/head                        → { cursor }
GET  /sync/:workspaceId/delta?cursor=&limit=&ns=&thin= → { records: SyncRecord[], cursor, hasMore }
POST /sync/:workspaceId/apply                       Body: { ops: SyncOp[] }   // 1..200
                                                    → { results: [{ ns, collection, id, syncId, version }] }
```

- **workspaces** lists the memberships of the authenticated caller — `id`,
  `name`, `kind` (`personal` | `team`), `role` (`owner` | `member`). It lets an
  app discover its personal workspace id without a round-trip to base-api.
  (SDK: `sdk.sync.listWorkspaces()`.)
- **bootstrap** pages the LIVE rows (no tombstones). Follow `cursor` while
  `complete` is false; when `complete` is true the returned `cursor` **becomes a
  delta cursor** (resume point for the change stream).
- **delta** returns every change after `cursor` — including **tombstones**
  (`deleted: true`, empty `metadata`). Follow `cursor` while `hasMore` is true.
  `ns` narrows to one namespace. `thin=1` drops the payload: each row has only
  its identity fields and `metadata.conversationId` when it has one, so a follower
  can read ids cheaply and fetch only the rows it shows. Tombstones never have a
  `conversationId`. (SDK: `sdk.sync.delta(workspaceId, { cursor, ns, thin, limit })`.)
- **head** returns a delta cursor at the newest committed write. Reading it before
  a first full read means nothing written after that read is missed, with no
  bootstrap. A 409 from delta means reading head again and reloading.
  (SDK: `sdk.sync.head(workspaceId)`.)
- **The cursor is OPAQUE** — clients MUST NOT parse it; they only echo it back.
- **apply** ops carry exactly one intent: `patch` (shallow-merge over `metadata`;
  a JSON `null` value REMOVES that key), `replace` (swap `metadata` wholesale),
  or `delete` (tombstone: sets `deleted`, clears `metadata`). Blob fields
  (`blob_hash`, `blob_encoding`, `bytes`) are content-addressed and rejected in
  shared workspaces.
- **Epoch reset (409 `cursor_epoch_mismatch`):** the workspace's change log was
  rewound/reset, so an older cursor is no longer valid. From either bootstrap or
  delta, the client MUST **discard ALL local state for that workspace** (and any
  local snapshot) and re-run bootstrap from scratch.
- **Offline is read-only** (platform decision). A failed `apply` is rolled back
  locally and rethrown; the client does **NOT** queue a local write log for
  later replay. Reads continue to serve the last-known view (optionally from a
  host-provided snapshot) while offline.

### Sync documents

A **document log** per record: a durable, gapless, ordered list of opaque
updates plus an optional snapshot. The server never reads the bytes — the app
picks its merge (a CRDT such as Yjs, or a strict op log with `expectSeq`).
Bytes are base64 on the wire. `seq` is per document, starts at 1, has no gaps,
and is assigned in commit order. Tombstoning the record drops its log.

```
GET  /sync/:workspaceId/docs/:ns/:collection/:id?after=N
     → { seq, snapshotSeq, snapshot: base64 | null, updates: [{ seq, data }] }
POST /sync/:workspaceId/docs/:ns/:collection/:id/updates
     Body: { data: base64, expectSeq?: number, origin?: clientId }   → { seq }
POST /sync/:workspaceId/docs/:ns/:collection/:id/snapshot
     Body: { data: base64, seq: number }                             → { snapshotSeq }
```

- **read** returns updates after `max(after, snapshotSeq)`. A reader behind the
  snapshot (`after < snapshotSeq`) also gets `snapshot`, the state through
  `snapshotSeq`. Both come from one statement, so a compaction can't split them.
- **updates** appends one update (at most 256 KiB). `expectSeq` makes it
  conditional on the log still being at that seq; `0` = only into an empty log.
  A mismatch is 409 `doc_seq_conflict`. A tombstoned record is 410
  `doc_deleted`. `origin` (the live socket's `clientId`) keeps the sender from
  getting its own update back on the socket.
- **snapshot** stores a state covering every update through `seq` (at most
  8 MiB) and drops those updates. An older snapshot is a no-op; a `seq` past
  the head is 400 `doc_seq_ahead`.
- Writes need Pro (403 `plan_required`); reads stay open to members.

### Sync live socket

`WS /v1/sync/:workspaceId/live` (also `/api/v1/sync/...`), authenticated like
the relay: `Sec-WebSocket-Protocol: unified-bearer.<token>` (echoed) or
`Authorization: Bearer`. Connect to unified-api directly — dev proxies drop the
upgrade. Frames are JSON; `doc` is `{ ns, collection, id }`.

```
client → server
  { type: "join",     doc }
  { type: "leave",    doc }
  { type: "update",   doc, ref, data, expectSeq? }
  { type: "presence", doc, state }            // state: any JSON ≤ 4 KiB, null clears
server → client
  { type: "hello",    clientId }
  { type: "ack",      doc, ref, seq }          // the sender's update is stored
  { type: "nack",     doc, ref, code, message }
  { type: "update",   doc, seq, data, origin } // to everyone else in the room
  { type: "presence", doc, clientId, userId, user, state }   // userId and user: { id, name } are server-stamped
  { type: "poke",     syncId, ns: string[] }   // records changed: fetch a delta
  { type: "error",    message }
```

- An update is **stored before** it is acked or broadcast. One socket's updates
  get seqs in the order sent; broadcasts from different senders may arrive out
  of seq order, so clients hold back gaps and fill them from `GET …/docs`.
- `poke` goes to every socket on the workspace after any `apply`.
- Presence is per socket and disappears when it leaves or disconnects. On
  `join`, the server sends the presence already in the room.
- Sockets drop on deploys and at the 3600 s request timeout. Clients reconnect,
  re-`join`, resend unacked updates (at-least-once) and catch up over HTTP.
  The hub is in memory on one instance.

**Guests.** Someone an item is shared with is not a member of its workspace.
Their socket is `…/live?item=<app>/<type>/<id>` (each part encoded): that one
document, no pokes, and the document HTTP routes by the same rule. A viewer's
`update` is nacked `read_only`. When access ends the socket closes with **4403**
and clients MUST NOT reconnect. SDK: `sdk.sync.openItem(ref, itemType)` picks
the right socket, gives the person's `role`, is read-only for a viewer, and
`onAccess` reports a new role or `"ended"`.

## Namespace access

An app reads and writes the records of its own namespace (`ns` = its app id).
Another app's takes the `app.read:<app>` / `app.write:<app>` scope (§Access);
the server refuses, clients only hide. A person's own credentials (session,
`uapi_` key) are not limited.

- **Identity is host-stamped.** The SDK sends `x-unified-app: <appId>` on every
  request, and `x-unified-caller: agent` for `callerKind: "agent"`. The server
  MUST derive the caller from the credential and ignore a spoofed header.

### Local test doubles

`MemoryBackend` (storage and fs) and `FakeSyncServer` refuse cross-app access
the way the server does, from a `MemoryGrantStore` that a test fills in:

```ts
import { MemoryBackend, MemoryGrantStore } from "@unifiedai/sdk";

const grants = new MemoryGrantStore();
grants.upsert("planner", { type: "app", appId: "docs" }, "read");
const backend = new MemoryBackend({ grants });
```

Pass it as `new UnifiedAI({ appId: "docs", storage: backend })` and the same
`grants` to `new FakeSyncServer({ grants })`. Refusals are `storage_not_granted`
and `sync_not_granted`. Set `cloudPlanId: 0` on the fake server to exercise
`plan_required`. Injected local backends are **not** Pro-gated; only the
fake/cloud sync HTTP paths (`bootstrap`/`delta`/`apply`) honor `cloudPlanId`.

### Cloud persistence is Pro-gated

Cloud paths — `POST /storage/*`, `POST /fs/*`, and `GET|POST /sync/:workspaceId/{bootstrap,delta,apply}` — require
a paid plan. **Free is `plans.id = 0`** (the same numbering as
`users.me().account_type`). Pro is a higher id in the `plans` table; this
client treats `plan.id > 0` as entitled and does **not** hard-code a Pro id.
The server is authoritative.

A Free caller hitting a gated cloud path MUST receive HTTP **403** with body:

```json
{
  "code": "plan_required",
  "required_plan": "Pro",
  "current_plan_id": 0,
  "message": "Cloud sync and persistence require a Pro plan."
}
```

SDKs MUST key off `code: "plan_required"` (not the 403 status alone) and
surface a typed upgrade error (`PlanRequiredError` in the TS SDK) — never a
500, never a silent no-op. Injected local backends (MemoryBackend, a host
SQLite/snapshot store) are **not** gated: offline/local behavior that already
works keeps working. `GET /sync/workspaces` is not gated (discovery).

Entitlement source of truth is unified-db + base-api (`plans` joined from
`account_type`). This repo is the client: it maps the wire error and exposes
`isCloudPlan(plan)` / `PLAN_FREE_ID` for UX preflight via `sdk.usage.get()`.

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
- `plan_required` (403) — Free caller hit a Pro-gated cloud persistence path
  (`/storage/*`, `/fs/*`, `/sync/:id/{bootstrap,delta,apply}`). Body includes
  `required_plan: "Pro"` and `current_plan_id`. SDKs MUST key off the body
  `code` (403 alone is `forbidden` / grant-denial). Upgrade-shaped, not a 500.
- `access_needed` (403) — an app without the scope; the body names it (§Access).
- `read_only` (403, or a `nack`) — a viewer wrote to a document.
- `access_ended` — SDK only: a write to a document no longer shared with the person.
- `storage_not_granted` (403) — cross-app `sdk.storage` access without a grant.
- `sync_not_granted` (403) — `apply` (or a filtered read that the client still
  attempted as a write) against a namespace the caller has no grant for.
- `fs_not_granted` (403) — reserved; same shape for `sdk.fs` if/when fs grants
  ship.
Ecosystem API (returned by both hostings; HTTP status in parentheses):

- `ecosystem_unreachable` — the local ecosystem hosting probe failed and no cloud
  fallback is configured or reachable (internal fall-through analogue of
  `handoff_unreachable`; only surfaced when offline with no cloud base).
- `scope_denied` (403) — the credential's OAuth scopes do not admit the route
  (checked before grants).
- `policy_denied` (403) — scopes admit the route but the per-project policy or a
  per-app grant does not (e.g. `appContrib` excludes a standalone caller, or
  `mcpRead` is false for an `mcp-external` reader).
- `app_not_registered` (403) — an `actions:register`/OAuth caller whose
  `oauth_clients.id` has no linked `registered_apps` row, so app identity cannot
  be attributed.
- `route_not_found` (404) — no ecosystem route matches the method+path.
- `bad_request` (400) — a required parameter is missing or malformed.
- `timeout` (504) — the local hosting forwarded the request to the webview but no
  reply arrived within the per-request deadline.
- `internal` (500) — an unclassified handler error; the message is diagnostic
  only and MUST NOT be branched on.

Decisions API (HTTP status in parentheses):

- `decision_unavailable` (503) — `TYPESAFE_API_KEY` is not configured server-side.
- `decision_invalid_request` (400) — question count outside `1..64`, a `choice`
  question with more than 255 criteria keys, or Jev rejected the request body.
- `decision_rate_limited` (429) — Jev rate-limited the upstream call.
- `decision_timeout` (504) — the upstream call did not complete within the
  server's deadline.
- `decision_upstream_error` (502) — any other Jev failure, including a
  rejected API key (401/403) — a rejected key is server misconfiguration,
  never the caller's fault.
