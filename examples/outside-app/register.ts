// Tell the real Wolu about the app, once, with your own `uapi_` key, and make a
// first list. ENDPOINT_URL is where `server.ts` is reachable (public https).
import { UnifiedAI } from "@unifiedai/sdk";
import { APP_ID, actions, itemTypes } from "./app";

const { UNIFIEDAI_API_KEY: token, ENDPOINT_URL: endpointUrl } = process.env;
if (!token || !endpointUrl) throw new Error("Set UNIFIEDAI_API_KEY and ENDPOINT_URL");

const sdk = new UnifiedAI({ token });

await sdk.actions.registerApp({
  appId: APP_ID,
  display: { name: "To-do" },
  itemTypes,
  endpointUrl,
  // JSON leaves `run` out: what is sent is each action's declaration.
  actions: Object.entries(actions).map(([id, action]) => ({ id, ...action })),
});

// An item is just a record in a collection that an item type names.
await sdk.storage
  .namespace(APP_ID, { mode: "readwrite" })
  .collection("lists", { key: "id" })
  .put({ id: "groceries", title: "Groceries", preview: "", tasks: [] });

console.log(`registered ${APP_ID}`);
