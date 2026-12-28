---
"@unifiedai/sdk": patch
---

Local agents on another computer: a long run no longer keeps new work from starting there. The
relay takes nothing new on a connection six hours old, so `connectRelayHost` opens a new one for
new work from 5.5 hours on. The object you hold stays the same. The runs under way, their tool
results and `stopRun` keep the old connection, which closes when the last of them has ended.
