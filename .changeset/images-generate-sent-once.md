---
"@unifiedai/sdk": patch
---

`images.generate` is no longer repeated by itself after a network error or a 5xx: the first
try may already have made, and charged for, the picture.
