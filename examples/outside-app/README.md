# outside-app

A to-do list that is not part of Wolu: one item type, one read action, one edit
action, and its own server. It imports only the public `@unifiedai/sdk`, and
nothing in Wolu changes for it. The walkthrough is
[APP_GUIDE.md](../../APP_GUIDE.md#build-an-app).

| File | What it is |
| --- | --- |
| `app.ts` | The item type and the two actions. |
| `server.ts` | The endpoint Wolu calls (`createActionHandler`). |
| `register.ts` | Registers the app and makes a first list. |
| `try.ts` | A local stand-in for Wolu that calls the server. |

In a project of your own, add `@unifiedai/sdk` as a dependency and copy these
files.

## Run it here

```sh
bun install && bun run build            # once, at the repo root
bun examples/outside-app/try.ts
```

`try.ts` publishes its own key, signs both actions as Wolu does, applies the
write that comes back, and shows an unsigned request refused.

## Run it against Wolu

Wolu calls public https only, so deploy `server.ts` (or tunnel to it), then:

```sh
UNIFIEDAI_API_KEY=uapi_... ENDPOINT_URL=https://todo.example.com bun examples/outside-app/register.ts
bun examples/outside-app/server.ts
```

A newly registered app works for its developer only, until Wolu approves it.
