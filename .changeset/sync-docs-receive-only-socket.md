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
- Every log has a `logId`, and every write names the one it is for. When the server
  has another log (a restored database, a record deleted and made again, a wrong
  server), nothing is written into it by mistake. `onUpdate` gets the new log from its
  start with `replay: true`; the first call has zero bytes at `seq` 0: drop what you
  had. Unsent edits are held and sent if their own log comes back; `close()` rejects
  them with `doc_log_replaced`. Edits made after the replay are saved in the new log.
- `unsaved.reason` is `doc_log_replaced` until then. Show "saved" only when `count` is 0
  and `reason` is null.
- Build the state for `snapshot()` and call it in one step: a state made before a replay
  would replace the new log's updates.
- **Removed:** the workspace socket, the `live` option of `sync.workspace()` and
  its "poke". Each open document has its own socket; records are still polled.
- `setPresence()` throws on a state over 4,096 characters.
- After an edit was stored as a whole state, our own `onUpdate` gets zero bytes at its `seq`.
- `FakeSyncServer`: `loseNextAnswer()`, `loseNextBroadcast()`, `stallNextAppend()`
  and `dropSockets(code)`. `dropAfterNextStore()` is gone: nothing is stored over
  the socket.

`bindYDoc` (`@unifiedai/sdk/yjs`) no longer loses edits:

- An update over 256 KiB is stored in parts, with whatever others write in between, and
  which every reader joins again (`append([…], { orState })`; PROTOCOL.md "An edit over
  256 KiB"). All editors of a document need this version: an older one doesn't see it.
- An update that the full log refuses is stored in one step with the whole state, and redone
  when someone else wrote in between (`append(data, { orState })`).
- It compacts only up to what the Y.Doc holds whole. One editor makes each snapshot.
- A document over 8 MiB is refused here, with `doc_snapshot_too_large`, without an upload.
- `onError` is called once per reason, not with each try.
- After a restore it merges, and stores again what the Y.Doc has and the log lost. If
  the server now has a different document under the same id, nothing is merged or sent:
  the edits stay in the Y.Doc, and `onError` and `unsaved.reason` say `doc_log_replaced`.
- `flush(timeoutMs = 15000)` rejects when the server refuses an edit, or when the
  time is up. A refused edit is kept and sent with the next one. After a replaced log it
  also waits until the new one is read and has what it lacked.
- `unbind()` hands over what is unsent, so `unbind()` then `close()` loses nothing.
- `binding.unsaved` is `{ count, reason }`, refused edits included.
- `load()` and `bindYDoc()` reject when the document is closed before they are done.
