// `bun examples/outside-app/try.ts` — the app's server against a stand-in for
// Wolu on this machine: it publishes a key, keeps one list, signs requests the
// way PROTOCOL.md §Actions describes and applies the writes that come back.
// Nothing here is needed to ship an app.
export {};

const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
  "sign",
  "verify",
]);
const publicKey = { ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: "local" };

const list: Record<string, unknown> = {
  id: "groceries",
  title: "Groceries",
  preview: "Milk",
  tasks: [{ text: "Milk", done: false }],
};
const stored = () => ({ id: list.id, metadata: list });

const wolu = Bun.serve({
  port: 0,
  fetch(request) {
    switch (new URL(request.url).pathname) {
      case "/.well-known/jwks.json":
        return Response.json({ keys: [publicKey] });
      case "/api/v1/storage/query-v2":
        return Response.json({ records: [stored()] });
      case "/api/v1/storage/get":
        return Response.json({ record: stored() });
      default:
        return new Response("not found", { status: 404 });
    }
  },
});

process.env.WOLU_API_URL = wolu.url.origin;
process.env.PORT = "0";
const { server } = await import("./server");
const { APP_ID } = await import("./app");

const b64url = (data: string | ArrayBuffer) =>
  Buffer.from(data as ArrayBuffer).toString("base64url");

async function signed(action: string, args: Record<string, unknown>): Promise<Request> {
  const id = crypto.randomUUID();
  const body = JSON.stringify({
    id,
    app: APP_ID,
    action,
    args,
    user: { id: "person-1" },
    api: { baseUrl: wolu.url.origin, token: "local-read-token" },
    sentAt: Date.now(),
  });
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  const input = [
    { alg: "ES256", typ: "wolu-action+jwt", kid: "local" },
    {
      iss: "wolu",
      aud: `app:${APP_ID}`,
      jti: id,
      exp: Math.floor(Date.now() / 1000) + 60,
      sha256: Buffer.from(hash).toString("hex"),
    },
  ]
    .map((part) => b64url(new TextEncoder().encode(JSON.stringify(part)).buffer as ArrayBuffer))
    .join(".");
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    keys.privateKey,
    new TextEncoder().encode(input),
  );
  return new Request(server.url, {
    method: "POST",
    headers: { "wolu-signature": `${input}.${b64url(signature)}` },
    body,
  });
}

async function call(action: string, args: Record<string, unknown> = {}) {
  const res = await fetch(await signed(action, args));
  const answer = (await res.json()) as { writes?: { patch?: object }[] };
  console.log(`${action} → ${res.status}`, JSON.stringify(answer));
  for (const w of answer.writes ?? []) Object.assign(list, w.patch);
}

await call("open_tasks");
await call("add_task", { listId: "groceries", text: "Eggs" });
await call("open_tasks");

const forged = await fetch(server.url, { method: "POST", body: "{}" });
console.log(`unsigned request → ${forged.status}`, await forged.text());

server.stop();
wolu.stop();
