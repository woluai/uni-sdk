---
"@unifiedai/sdk": minor
---

Real-time sync primitives on `sdk.sync`:

- `workspace.doc({ ns, collection, id })` returns a `SyncDoc`: a durable,
  gapless document log of opaque updates with snapshots, `expectSeq`
  conditional appends, and presence (`setPresence` / `onPresence`).
- A live socket per open document delivers its updates and presence in under a second.
  Without one, the document is read over HTTP every few seconds.
- New entry `@unifiedai/sdk/yjs` with `bindYDoc(doc, ydoc)`; `yjs` is an
  optional peer dependency.
- `FakeSyncServer` models the document routes and sockets
  (`server.WebSocket`, `dropSockets()`, `refuseSockets()`).
