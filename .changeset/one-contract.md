---
"@unifiedai/sdk": minor
---

One contract for apps and plugins (PROTOCOL.md §Apps and plugins).

Added: `ItemRef` with `formatItemRef` / `parseItemRef`, `sdk.items`,
`sdk.memories`, `sdk.appAccess`, `AccessNeededError`, sign-in `scope` and
`requestAccess`, `sdk.sync.openItem` for shared live documents, and the
`@unifiedai/sdk/server` entry with `createActionHandler`. `registerApp` now takes
item types, the endpoint and the actions.

Removed (their server routes are gone): `sdk.memory`, `sdk.artifacts`,
`sdk.storage.grants`, `sdk.sync.grants`, the `grantStore` option,
`createLocalSharingRuntime`, and `sdk.actions` `register`, `list`, `invoke`,
`result`, `awaitResult`, `setWebhook`, `pull`, `respond`, `serve`.

Fixed: `sdk.storage`, `sdk.sync` and `sdk.fs` were typed `any` in the published
declarations.
