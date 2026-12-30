---
"@unifiedai/sdk": minor
---

A Pro-gated cloud persistence contract:

- Cloud storage/fs/sync paths refuse Free (`plans.id = 0`) with
  `PlanRequiredError` (`code: "plan_required"`). Local/injected backends are
  unchanged; model the gate with `FakeSyncServer`.
- Agent packs `storageTools(ns)` and `syncTools(ws, ns)`.
