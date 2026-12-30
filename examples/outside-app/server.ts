// The app's own endpoint. Against the real Wolu, put it behind public https and
// register that URL; `try.ts` runs it against a local stand-in.
import { createActionHandler } from "@unifiedai/sdk/server";
import { APP_ID, actions } from "./app";

const baseUrl = process.env.WOLU_API_URL;

export const server = Bun.serve({
  port: Number(process.env.PORT ?? 8787),
  fetch: createActionHandler({ app: APP_ID, actions, ...(baseUrl ? { baseUrl } : {}) }),
});

console.log(`${APP_ID} answering on ${server.url}`);
