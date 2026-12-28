---
"@unifiedai/sdk": minor
---

`sdk.sync` documents save less often, and lose nothing when the page is closed.

- `bindYDoc` saves at most every 250 ms. The first edit after a pause, `flush()` and `unbind()` don't
  wait, nor does anything while the page is hidden or once more than 45 KB wait on it.
- When the page is hidden or closed, what is unsaved goes at once in requests that outlive the page,
  up to the 64 KiB that browsers allow. What is larger stays in `unsaved`: ask before closing while
  `unsaved.count` is above 0. `beforeRemote` is called then too, to put pending edits into the Y.Doc.
  A host has to let an app `flush()` before it removes its iframe or signs the user out.
- The live socket is renewed every 16 to 20 s, reconnects after 3 s growing to 20 s, and is replaced
  when nothing comes on it after a renewal. Without it, reads come every 2.25 to 3.75 s.
- `FakeSyncServer`: `silenceSockets()`.
