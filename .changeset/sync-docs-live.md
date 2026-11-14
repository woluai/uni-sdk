---
"@unifiedai/sdk": minor
---

Real-time sync primitives on `sdk.sync`:

- `workspace.doc({ ns, collection, id })` returns a `SyncDoc`: a durable,
  gapless document log of opaque updates with snapshots, `expectSeq`
  conditional appends, and presence (`setPresence` / `onPresence`).
- A live socket per workspace (`WS /v1/sync/:workspaceId/live`) delivers
  document updates and presence in under a second. `{ live: true }` makes
  `WorkspaceSync` fetch changes on a poke instead of waiting for the next poll.
  Falls back to HTTP polling where there is no socket.
- New entry `@unifiedai/sdk/yjs` with `bindYDoc(doc, ydoc)`; `yjs` is an
  optional peer dependency.
- `FakeSyncServer` models the document routes and the socket
  (`server.WebSocket`, `dropSockets()`, `refuseSockets()`).
