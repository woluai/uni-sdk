---
"@unifiedai/sdk": patch
---

A live document no longer loses an edit when its connection comes back while an
earlier one is still being saved over HTTP. The edit left the queue unsent, and
its save never finished.
