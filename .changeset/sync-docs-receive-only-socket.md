---
"@unifiedai/sdk": minor
---

`sdk.sync` documents save over HTTP only, and the live socket only receives.
Needs the matching unified-api: the document routes and frames changed.

- Every edit carries an `op` id the server stores once. A lost answer, a stalled
  request (aborted after 15 s), an outage, a rate limit or a refused sign-in no
  longer loses or duplicates an edit; it is retried until the server has it.
- `SyncDoc.close()` leaves the document but keeps sending what is unsaved.
  `SyncDoc.unsaved` is `{ count, reason }`.
- `append(data, { expectSeq, snapshot })` stores a snapshot in the same step.
- A server with an empty or older log, or one that refuses the sign-in, never
  clears unsent edits; they are sent once after it recovers. Until then
  `unsaved.reason` is `doc_behind`, also with `count` 0: show "saved" only when
  `count` is 0 and `reason` is null.
- `onUpdate` gets `replay: true` with updates delivered again from the log's start.
- **Removed:** the workspace socket, the `live` option of `sync.workspace()` and
  its "poke". Each open document has its own socket; records are still polled.
- `setPresence()` throws on a state over 4,096 characters.
- `FakeSyncServer`: `loseNextAnswer()`, `loseNextBroadcast()`, `stallNextAppend()`
  and `dropSockets(code)`. `dropAfterNextStore()` is gone: nothing is stored over
  the socket.

`bindYDoc` (`@unifiedai/sdk/yjs`) no longer loses edits:

- An update over 256 KiB, or one the full log refuses, is stored in one step with
  the whole state, and redone when someone else wrote in between
  (`append(data, { orState })`).
- It compacts only when the Y.Doc holds everything the snapshot is said to cover.
- After a restore it stores again what the Y.Doc has and the log lost.
- `flush(timeoutMs = 15000)` rejects when the server refuses an edit, or when the
  time is up. A refused edit is kept and sent with the next one.
- `unbind()` hands over what is unsent, so `unbind()` then `close()` loses nothing.
- `binding.unsaved` is `{ count, reason }`, refused edits included.
- `load()` and `bindYDoc()` reject when the document is closed before they are done.
