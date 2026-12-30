// `@unifiedai/sdk/server` — an app's own endpoint for the actions it declares
// (PROTOCOL.md §Actions). Web Crypto and fetch only: Cloudflare Workers, Bun,
// Node and Deno.
//
//   export default {
//     fetch: createActionHandler({ app: "todo", actions }),
//   };
import { UnifiedError } from "../core/errors";
import type { ActionDeclaration } from "../resources/declare";
import type { ItemEdit } from "../resources/items";
import { type ActionData, actionData } from "./data";
import { schemaError, valueError } from "./schema";
import { type Claims, KeysUnavailableError, keySet, verifySignature } from "./verify";

export type { ActionData, DataRecord, RecordQuery } from "./data";
export type { AccountActionEffect } from "../resources/actions";
export type { AccessScope, ActionDeclaration, ItemType } from "../resources/declare";
export { formatItemRef, parseItemRef, type ItemRef } from "../resources/itemRef";
export type { Item, ItemEdit, ItemPage, ItemRole, ItemText } from "../resources/items";

const DEFAULT_API_URL = "https://wolu.ai";

/** One record to write, in the app's own namespace. */
export type Write = {
  collection: string;
  id: string;
  /**
   * Written only while the record is still at this version (0: there is none).
   * Filled in for a record the action read through `data`.
   */
  expectVersion?: number;
} & ({ patch: Record<string, unknown> } | { replace: Record<string, unknown> });

export const write = {
  /** Create the record, or replace it whole. */
  replace: (collection: string, id: string, record: Record<string, unknown>): Write => ({
    collection,
    id,
    replace: record,
  }),
  /** Change the fields named; `null` removes one. */
  patch: (collection: string, id: string, fields: Record<string, unknown>): Write => ({
    collection,
    id,
    patch: fields,
  }),
  /** Delete. The person is always asked first. */
  remove: (collection: string, id: string): Write => ({
    collection,
    id,
    patch: { deletedAt: new Date().toISOString() },
  }),
};

/** Edits to the body of a live item, made to it as it was at `expectSeq`. */
export interface DocEdit {
  type: string;
  id: string;
  edits: ItemEdit[];
  expectSeq: number;
}

/** `expectSeq` is the `seq` that `data.text(ref)` returned. */
export function docEdit(type: string, id: string, edits: ItemEdit[], expectSeq: number): DocEdit {
  return { type, id, edits, expectSeq };
}

/**
 * What an action answers. It never writes: it says what to write, and Wolu makes
 * the change, holding a big one until the person allows it. At most 1 MB.
 */
export interface ActionAnswer {
  /** What the chat is told. */
  result?: unknown;
  writes?: Write[];
  docEdits?: DocEdit[];
  /** Shown to the person as the app's own words. */
  summary?: string;
}

export interface ActionContext {
  /** Read-only: this app's own data, as this person. */
  data: ActionData;
  /** The person's id for this app: always the same, and meaningless to other apps. */
  userId: string;
  requestId: string;
}

export interface Action extends ActionDeclaration {
  /** `args` fit `params`. Answer within 15 seconds. */
  // biome-ignore lint/suspicious/noExplicitAny: their shape is the action's own `params`
  run(args: Record<string, any>, context: ActionContext): ActionAnswer | Promise<ActionAnswer>;
}

/**
 * Throw it to refuse with words meant for the person: the chat gets
 * `{ refused: message, code }` as the result and nothing is written. It is a 200,
 * since of a failed request Wolu only passes on the status.
 */
export class ActionError extends Error {
  constructor(
    message: string,
    readonly code = "action_refused",
  ) {
    super(message);
    this.name = "ActionError";
  }
}

export interface ReplayStore {
  /**
   * Remember `id` until `expiresAt` (epoch ms). False when it is already there.
   * Must be atomic: a unique key, `SET NX`, or a Durable Object.
   */
  add(id: string, expiresAt: number): boolean | Promise<boolean>;
}

/**
 * ponytail: one process's memory — not shared between instances or Worker
 * isolates and empty after a restart. Pass `replayStore` when a repeat must
 * never run twice.
 */
function memoryStore(): ReplayStore {
  const seen = new Map<string, number>();
  return {
    add(id, expiresAt) {
      const now = Date.now();
      // Insertion order is near expiry order: stop at the first one still good.
      for (const [old, until] of seen) {
        if (until > now) break;
        seen.delete(old);
      }
      if (seen.has(id)) return false;
      seen.set(id, expiresAt);
      return true;
    },
  };
}

export interface ActionHandlerOptions {
  /** Your app id: a request signed for another app is refused. */
  app: string;
  /** By action id. The same declarations you give `sdk.actions.registerApp`. */
  actions: Record<string, Action>;
  /** Wolu's API, where its keys are fetched. Default `https://wolu.ai`. */
  baseUrl?: string;
  /** Default: memory of this process only. */
  replayStore?: ReplayStore;
}

interface SignedRequest {
  id: string;
  app: string;
  action: string;
  args?: unknown;
  user: { id: string };
  api: { baseUrl: string; token: string };
}

const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const refuse = (status: number, code: string, message = code) => reply(status, { code, message });

async function sha256Hex(data: ArrayBuffer): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The endpoint Wolu calls. It checks the signature, audience, expiry, body hash
 * and that the request is new, then the arguments, and only then runs the action.
 */
export function createActionHandler(
  options: ActionHandlerOptions,
): (request: Request) => Promise<Response> {
  const { app, actions, replayStore = memoryStore() } = options;
  for (const [id, action] of Object.entries(actions)) {
    const why = schemaError(action.params);
    if (why) throw new UnifiedError("invalid_input", `action "${id}": ${why}`);
  }
  const base = (options.baseUrl ?? DEFAULT_API_URL).replace(/\/+$/, "");
  const key = keySet(`${base}/.well-known/jwks.json`);

  /** The request's content once it is proven Wolu's and new; else the refusal. */
  async function receive(request: Request): Promise<SignedRequest | Response> {
    // Before the body is read: nobody unsigned gets to send one.
    let claims: Claims | null;
    try {
      claims = await verifySignature(request.headers.get("wolu-signature") ?? "", app, key);
    } catch (err) {
      if (!(err instanceof KeysUnavailableError)) throw err;
      return refuse(503, "keys_unavailable");
    }
    if (!claims) return refuse(401, "bad_signature");
    const bytes = await request.arrayBuffer();
    if ((await sha256Hex(bytes)) !== claims.sha256) return refuse(401, "bad_signature");
    const body = JSON.parse(new TextDecoder().decode(bytes)) as SignedRequest;
    if (body.id !== claims.jti || body.app !== app) return refuse(401, "bad_signature");
    if (!(await replayStore.add(claims.jti, claims.exp * 1000))) {
      return refuse(409, "repeated_request");
    }
    return body;
  }

  async function run(body: SignedRequest): Promise<Response> {
    const action = Object.hasOwn(actions, body.action) ? actions[body.action] : undefined;
    if (!action) return refuse(404, "unknown_action");
    const args = body.args ?? {};
    const why = valueError(action.params, args);
    if (why) return refuse(400, "invalid_args", why);
    const { data, seen } = actionData(app, body.api);
    const { result, writes, docEdits, summary } = await action.run(
      args as Record<string, unknown>,
      { data, userId: body.user.id, requestId: body.id },
    );
    const checked = writes?.map((w) => ({
      expectVersion: seen.get(`${w.collection}/${w.id}`),
      ...w,
    }));
    return reply(200, { result, writes: checked, docEdits, summary });
  }

  return async (request) => {
    if (request.method !== "POST") return refuse(405, "method_not_allowed");
    try {
      const body = await receive(request);
      return body instanceof Response ? body : await run(body);
    } catch (err) {
      if (err instanceof ActionError) {
        return reply(200, { result: { refused: err.message, code: err.code } });
      }
      console.error(`action of ${app} failed:`, err);
      return refuse(500, "action_failed");
    }
  };
}
