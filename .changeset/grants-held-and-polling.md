---
"@unifiedai/sdk": minor
---

- `actions.registerApp` no longer takes `oauthClientId`: unified-api answers 403
  `oauth_client_taken`.
- An app needs the person's grant on the namespace `projects` for `sdk.projects` and
  `sdk.references`; without it the server answers 403 `storage_not_granted`. The screen
  that gives an app access has to offer it.
- `sdk.sync` polls every 5 to 60 seconds, and not while the page is hidden. An edit the
  server refuses is handed back through `workspace.onRefused()`, and a failed one never
  covers a newer row. A row changed here and on another device gets both changes, and
  several failed edits of one row all leave the view.
- A snapshot of `sdk.sync` holds no edit the server has not accepted, and none is written
  after `stop()`.
- `Project` has `policy`, which `projects.update()` takes; an account action waiting for
  approval may have a `view`.
