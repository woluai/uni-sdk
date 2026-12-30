// src/core/_internal/retry.ts
var DEFAULT_RETRY = Object.freeze({
  maxRetries: 3,
  maxElapsedMs: 60000,
  initialDelayMs: 500,
  maxDelayMs: 1e4
});
var IDEMPOTENT_METHODS = new Set(["GET", "HEAD", "PUT", "DELETE", "OPTIONS"]);
function parseRetryAfterValue(v) {
  if (!v)
    return;
  const trimmed = v.trim();
  if (trimmed === "")
    return;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds))
    return Math.max(0, seconds * 1000);
  const t = Date.parse(trimmed);
  if (!Number.isNaN(t))
    return Math.max(0, t - Date.now());
  return;
}

// src/core/errors.ts
class UnifiedError extends Error {
  isUnifiedSdkError = true;
  code;
  status;
  constructor(code, message, status, cause) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "UnifiedError";
    this.code = code;
    this.status = status;
  }
}
class UnifiedAIError extends UnifiedError {
  body;
  headers;
  requestId;
  constructor(code, message, status, body, headers, cause) {
    super(code, message, status, cause);
    this.name = "UnifiedAIError";
    this.body = body;
    this.headers = headers;
    this.requestId = headers?.["x-request-id"] ?? headers?.["request-id"];
  }
}

class BadRequestError extends UnifiedAIError {
  constructor(message, status, body, headers) {
    super("bad_request", message, status, body, headers);
    this.name = "BadRequestError";
  }
}

class AuthenticationError extends UnifiedAIError {
  constructor(message, status, body, headers, code = "unauthorized", cause) {
    super(code, message, status, body, headers, cause);
    this.name = "AuthenticationError";
  }
}
class ForbiddenError extends UnifiedAIError {
  constructor(message, status, body, headers, code = "forbidden") {
    super(code, message, status, body, headers);
    this.name = "ForbiddenError";
  }
}

class AccessNeededError extends ForbiddenError {
  scope;
  constructor(message, status, body, headers) {
    super(message, status, body, headers, "access_needed");
    this.name = "AccessNeededError";
    this.scope = fields(body).scope;
  }
}

class NotFoundError extends UnifiedAIError {
  constructor(message, status, body, headers) {
    super("not_found", message, status, body, headers);
    this.name = "NotFoundError";
  }
}

class DeprecatedModelError extends UnifiedAIError {
  isDeprecated = true;
  constructor(message, status, body, headers) {
    super("model_deprecated", message, status, body, headers);
    this.name = "DeprecatedModelError";
  }
}
function fields(body) {
  return body && typeof body === "object" ? body : {};
}

class RateLimitError extends UnifiedAIError {
  retryAfter;
  constructor(message, status, body, headers) {
    super("rate_limited", message, status, body, headers);
    this.name = "RateLimitError";
    const ms = parseRetryAfterValue(headers?.["retry-after"]);
    this.retryAfter = ms === undefined ? undefined : Math.ceil(ms / 1000);
  }
}

class UsageLimitError extends UnifiedAIError {
  periodCost;
  limit;
  resetAt;
  isUsageLimit = true;
  constructor(message, status, body, headers) {
    super("usage_limit_exceeded", message, status, body, headers);
    this.name = "UsageLimitError";
    const parsed = parseUsageFields(body);
    this.periodCost = parsed.periodCost;
    this.limit = parsed.limit;
    this.resetAt = parsed.resetAt;
  }
}

class PlanRequiredError extends UnifiedAIError {
  isPlanRequired = true;
  requiredPlan;
  currentPlanId;
  constructor(message, status, body, headers) {
    super("plan_required", message, status, body, headers);
    this.name = "PlanRequiredError";
    const { required_plan: plan, current_plan_id: planId } = fields(body);
    this.requiredPlan = typeof plan === "string" && plan ? plan : "Pro";
    this.currentPlanId = typeof planId === "number" && Number.isFinite(planId) ? planId : undefined;
  }
}

class ServerError extends UnifiedAIError {
  constructor(message, status, body, headers) {
    super("server_error", message, status, body, headers);
    this.name = "ServerError";
  }
}
function isPlanRequiredBody(body) {
  return fields(body).code === "plan_required";
}
var NOT_GRANTED_CODES = new Set(["storage_not_granted", "sync_not_granted", "fs_not_granted"]);
function parseUsageFields(body) {
  const obj = fields(body);
  let periodCost = typeof obj.period_cost === "number" ? obj.period_cost : undefined;
  let limit = typeof obj.limit === "number" ? obj.limit : undefined;
  const resetAt = typeof obj.reset_at === "string" ? obj.reset_at : undefined;
  const m = typeof obj.message === "string" ? obj.message.match(/Window\s+cost:\s*\$([0-9]+(?:\.[0-9]+)?)\s*\/\s*\$([0-9]+(?:\.[0-9]+)?)/i) : null;
  if (m) {
    periodCost ??= Number(m[1]);
    limit ??= Number(m[2]);
  }
  return { periodCost, limit, resetAt };
}
function isUsageLimitBody(body) {
  const obj = fields(body);
  if (obj.code === "usage_limit_exceeded")
    return true;
  if (typeof obj.period_cost === "number" && typeof obj.limit === "number")
    return true;
  if (typeof obj.message === "string" && /^\s*usage limit exceeded\b/i.test(obj.message)) {
    return true;
  }
  return false;
}
function httpErrorCodeFromStatus(status) {
  if (status === 400)
    return "bad_request";
  if (status === 401)
    return "unauthorized";
  if (status === 403)
    return "forbidden";
  if (status === 404)
    return "not_found";
  if (status === 429)
    return "rate_limited";
  if (status >= 500)
    return "server_error";
  return "request_failed";
}
function buildHttpError(message, status, body, headers) {
  const { code } = fields(body);
  if (code === "model_deprecated") {
    return new DeprecatedModelError(message, status, body, headers);
  }
  if (isPlanRequiredBody(body)) {
    return new PlanRequiredError(message, status, body, headers);
  }
  if (status === 403 && code === "access_needed" && typeof fields(body).scope === "string") {
    return new AccessNeededError(message, status, body, headers);
  }
  if (typeof code === "string" && NOT_GRANTED_CODES.has(code)) {
    return new ForbiddenError(message, status, body, headers, code);
  }
  if (status === 400)
    return new BadRequestError(message, status, body, headers);
  if (status === 401)
    return new AuthenticationError(message, status, body, headers);
  if (status === 403)
    return new ForbiddenError(message, status, body, headers);
  if (status === 404)
    return new NotFoundError(message, status, body, headers);
  if (status === 429) {
    return isUsageLimitBody(body) ? new UsageLimitError(message, status, body, headers) : new RateLimitError(message, status, body, headers);
  }
  if (status >= 500)
    return new ServerError(message, status, body, headers);
  return new UnifiedAIError(httpErrorCodeFromStatus(status), message, status, body, headers);
}
function headersToRecord(h) {
  const out = {};
  h.forEach((v, k) => {
    out[k.toLowerCase()] = v;
  });
  return Object.freeze(out);
}

// src/core/_internal/http-errors.ts
var MAX_ERROR_BODY_CHARS = 400;
function clip(s) {
  return s.slice(0, MAX_ERROR_BODY_CHARS);
}
function joinedMessages(list, key) {
  if (!Array.isArray(list))
    return;
  const msgs = list.map((item) => item && typeof item === "object" ? item[key] : undefined).filter((m) => typeof m === "string" && m.length > 0);
  return msgs.length > 0 ? clip(msgs.join("; ")) : undefined;
}
function extractServerMessage(body) {
  if (typeof body === "string") {
    const trimmed = body.trim();
    return trimmed ? clip(trimmed) : undefined;
  }
  if (!body || typeof body !== "object")
    return;
  const obj = body;
  if (typeof obj.message === "string" && obj.message)
    return clip(obj.message);
  const err = obj.error;
  if (typeof err === "string" && err)
    return clip(err);
  if (err && typeof err === "object") {
    const m = err.message;
    if (typeof m === "string" && m)
      return clip(m);
  }
  const detail = obj.detail;
  if (typeof detail === "string" && detail)
    return clip(detail);
  return joinedMessages(detail, "msg") ?? joinedMessages(obj.errors, "message");
}
function httpErrorMessage(verb, path, status, body) {
  const base = `${verb} to ${path} returned ${status}`;
  const server = extractServerMessage(body);
  return server ? `${base}: ${server}` : base;
}
async function readErrorBody(res) {
  let text;
  try {
    text = await res.text();
  } catch {
    return;
  }
  if (!text)
    return;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// src/server/data.ts
function actionData(app, api) {
  const base = api.baseUrl.replace(/\/+$/, "");
  const seen = new Map;
  const saw = (collection, id, version) => {
    const key = `${collection}/${id}`;
    if (version !== undefined && !seen.has(key))
      seen.set(key, version);
  };
  async function call(path, body) {
    const res = await fetch(base + path, {
      headers: {
        authorization: `Bearer ${api.token}`,
        ...body === undefined ? {} : { "content-type": "application/json" }
      },
      ...body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }
    });
    if (!res.ok) {
      const error = await readErrorBody(res);
      const message = httpErrorMessage("request", path, res.status, error);
      throw buildHttpError(message, res.status, error, headersToRecord(res.headers));
    }
    return await res.json();
  }
  const record = (r) => ({ ...r.metadata, id: r.id });
  const data = {
    async get(collection, id) {
      const res = await call("/api/v1/storage/get", {
        ns: app,
        collection,
        id
      });
      saw(collection, id, res.record ? res.record.version : 0);
      return res.record && !res.record.metadata.deletedAt ? record(res.record) : null;
    },
    async list(collection, query = {}) {
      const where = [...query.where ?? [], { field: "deletedAt", op: "exists", value: false }];
      const res = await call("/api/v1/storage/query-v2", { ns: app, collection, query: { ...query, where } });
      for (const r of res.records)
        saw(collection, r.id, r.version);
      return {
        records: res.records.map(record),
        ...res.nextCursor ? { next: res.nextCursor } : {}
      };
    },
    items(params = {}) {
      const query = new URLSearchParams({ app });
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined)
          query.set(key, String(value));
      }
      return call(`/api/v1/items?${query}`);
    },
    text(ref) {
      const path = [ref.workspaceId, ref.app, ref.type, ref.id].map(encodeURIComponent).join("/");
      return call(`/api/v1/items/${path}/text`);
    }
  };
  return { data, seen };
}

// src/server/schema.ts
var MAX_CHARS = 16000;
var MAX_NODES = 200;
var MAX_DEPTH = 6;
var TYPES = ["object", "array", "string", "number", "integer", "boolean", "null"];
var NUMBERS = [
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "minProperties",
  "maxProperties"
];
var KEYS = [
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "const",
  "anyOf",
  "uniqueItems",
  "description",
  "title",
  "default",
  ...NUMBERS
];
var isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
var isScalar = (v) => v === null || ["string", "number", "boolean"].includes(typeof v);
function schemaError(schema) {
  if (!isObject(schema) || schema.type !== "object") {
    return 'params must be a schema of type "object"';
  }
  if (JSON.stringify(schema).length > MAX_CHARS)
    return "params is too large";
  let nodes = 0;
  const walk = (s, depth) => {
    if (++nodes > MAX_NODES || depth > MAX_DEPTH)
      return "params is too large or too deep";
    if (!isObject(s))
      return "every schema must be an object";
    const unknown = Object.keys(s).find((k) => !KEYS.includes(k));
    if (unknown)
      return `"${unknown}" isn't supported`;
    if (s.type !== undefined && !TYPES.includes(s.type)) {
      return `unknown type ${JSON.stringify(s.type)}`;
    }
    if (NUMBERS.some((k) => s[k] !== undefined && !Number.isFinite(s[k]))) {
      return "limits must be numbers";
    }
    if (s.multipleOf !== undefined && !(s.multipleOf > 0)) {
      return "multipleOf must be above 0";
    }
    const list = s.enum;
    if (list !== undefined && !(Array.isArray(list) && list.length > 0 && list.length <= 100 && list.every(isScalar))) {
      return "enum must list 1 to 100 plain values";
    }
    if (s.const !== undefined && !isScalar(s.const))
      return "const must be a plain value";
    const required = s.required;
    if (required !== undefined && !(Array.isArray(required) && required.every((r) => typeof r === "string"))) {
      return "required must list names";
    }
    const inner = [];
    if (s.properties !== undefined) {
      if (!isObject(s.properties))
        return "properties must be an object";
      inner.push(...Object.values(s.properties));
    }
    if (s.additionalProperties !== undefined && typeof s.additionalProperties !== "boolean") {
      inner.push(s.additionalProperties);
    }
    if (s.items !== undefined)
      inner.push(s.items);
    if (s.anyOf !== undefined) {
      if (!Array.isArray(s.anyOf) || !s.anyOf.length || s.anyOf.length > 8) {
        return "anyOf takes 1 to 8 schemas";
      }
      inner.push(...s.anyOf);
    }
    for (const next of inner) {
      const why = walk(next, depth + 1);
      if (why)
        return why;
    }
    return null;
  };
  return walk(schema, 1);
}
var typeOf = (v) => v === null ? "null" : Array.isArray(v) ? "array" : typeof v;
function numberError(s, n, path) {
  const { minimum, maximum, exclusiveMinimum, exclusiveMaximum, multipleOf } = s;
  if (minimum !== undefined && n < minimum)
    return `${path} is below ${minimum}`;
  if (maximum !== undefined && n > maximum)
    return `${path} is above ${maximum}`;
  if (exclusiveMinimum !== undefined && n <= exclusiveMinimum) {
    return `${path} must be above ${exclusiveMinimum}`;
  }
  if (exclusiveMaximum !== undefined && n >= exclusiveMaximum) {
    return `${path} must be below ${exclusiveMaximum}`;
  }
  if (multipleOf !== undefined && !Number.isInteger(n / multipleOf)) {
    return `${path} must be a multiple of ${multipleOf}`;
  }
  return null;
}
function sizeError(n, min, max, what, path) {
  if (typeof min === "number" && n < min)
    return `${path} needs at least ${min} ${what}`;
  if (typeof max === "number" && n > max)
    return `${path} takes at most ${max} ${what}`;
  return null;
}
function arrayError(s, list, path) {
  const size = sizeError(list.length, s.minItems, s.maxItems, "items", path);
  if (size)
    return size;
  if (s.uniqueItems && new Set(list.map((v) => JSON.stringify(v))).size !== list.length) {
    return `${path} repeats an item`;
  }
  for (let i = 0;s.items && i < list.length; i++) {
    const why = valueError(s.items, list[i], `${path}/${i}`);
    if (why)
      return why;
  }
  return null;
}
function objectError(s, object, path) {
  const keys = Object.keys(object);
  const size = sizeError(keys.length, s.minProperties, s.maxProperties, "properties", path);
  if (size)
    return size;
  const required = s.required;
  const missing = required?.find((k) => !Object.hasOwn(object, k));
  if (missing)
    return `${path}/${missing} is required`;
  const properties = s.properties;
  for (const key of keys) {
    const own = properties && Object.hasOwn(properties, key) ? properties[key] : s.additionalProperties;
    if (own === false)
      return `${path}/${key} isn't a known argument`;
    if (own && own !== true) {
      const why = valueError(own, object[key], `${path}/${key}`);
      if (why)
        return why;
    }
  }
  return null;
}
function valueError(s, value, path = "args") {
  const type = typeOf(value);
  if (s.type && !(s.type === type || s.type === "integer" && Number.isInteger(value))) {
    return `${path} must be ${s.type}`;
  }
  const list = s.enum;
  if (list && !list.includes(value))
    return `${path} must be one of: ${list.join(", ")}`;
  if (s.const !== undefined && value !== s.const) {
    return `${path} must be ${JSON.stringify(s.const)}`;
  }
  const choices = s.anyOf;
  if (choices?.every((o) => valueError(o, value, path)))
    return `${path} fits none of the choices`;
  if (type === "number")
    return numberError(s, value, path);
  if (type === "string") {
    const length = [...value].length;
    return sizeError(length, s.minLength, s.maxLength, "characters", path);
  }
  if (type === "array")
    return arrayError(s, value, path);
  if (type === "object")
    return objectError(s, value, path);
  return null;
}

// src/core/_internal/base64.ts
function nodeBuffer() {
  return globalThis.Buffer;
}
function base64ToBytes(b64) {
  const cleaned = b64.replace(/\s+/g, "");
  const B = nodeBuffer();
  if (B !== undefined)
    return new Uint8Array(B.from(cleaned, "base64"));
  if (typeof atob === "function") {
    const bin = atob(cleaned);
    const out = new Uint8Array(bin.length);
    for (let i = 0;i < bin.length; i++)
      out[i] = bin.charCodeAt(i);
    return out;
  }
  throw new Error("no base64 decoder available (neither Buffer nor atob)");
}

// src/server/verify.ts
var SKEW_S = 30;
var LIFETIME_S = 60;
var KEYS_TTL_MS = 5 * 60000;
var REFETCH_GAP_MS = 30000;
var KEYS_STALE_MS = 60 * 60000;
var FETCH_TIMEOUT_MS = 5000;

class KeysUnavailableError extends Error {
}
var ES256 = { name: "ECDSA", namedCurve: "P-256" };
function keySet(url) {
  let keys = new Map;
  let fetchedAt = Number.NEGATIVE_INFINITY;
  let triedAt = Number.NEGATIVE_INFINITY;
  async function load() {
    const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok)
      throw new KeysUnavailableError(`${url} answered ${res.status}`);
    const jwks = await res.json();
    const next = new Map;
    for (const { kid, kty, crv, x, y } of jwks.keys) {
      if (!kid || kty !== "EC" || crv !== "P-256" || !x || !y)
        continue;
      const jwk = { kty, crv, x, y };
      next.set(kid, await crypto.subtle.importKey("jwk", jwk, ES256, false, ["verify"]));
    }
    keys = next;
    fetchedAt = Date.now();
  }
  return async (kid) => {
    const now = Date.now();
    const loaded = fetchedAt > Number.NEGATIVE_INFINITY;
    const wanted = !loaded || now - fetchedAt > KEYS_TTL_MS || !keys.has(kid);
    if (wanted && (!loaded || now - triedAt >= REFETCH_GAP_MS)) {
      triedAt = now;
      await load().catch((err) => console.error("wolu keys:", err));
    }
    if (Date.now() - fetchedAt > KEYS_STALE_MS) {
      throw new KeysUnavailableError("Wolu's keys can't be fetched");
    }
    return keys.get(kid) ?? null;
  };
}
var bytes = (b64url) => base64ToBytes(b64url.replace(/-/g, "+").replace(/_/g, "/"));
var json = (part) => JSON.parse(new TextDecoder().decode(bytes(part)));
async function verifySignature(token, app, key) {
  const [head, body, signature, extra] = token.split(".");
  if (!head || !body || !signature || extra !== undefined)
    return null;
  try {
    const header = json(head);
    if (header.alg !== "ES256" || header.typ !== "wolu-action+jwt")
      return null;
    if (typeof header.kid !== "string")
      return null;
    const publicKey = await key(header.kid);
    if (!publicKey)
      return null;
    const signed = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey, bytes(signature), new TextEncoder().encode(`${head}.${body}`));
    if (!signed)
      return null;
    const { iss, aud, exp, jti, sha256 } = json(body);
    const now = Date.now() / 1000;
    if (iss !== "wolu" || aud !== `app:${app}`)
      return null;
    if (typeof exp !== "number" || exp + SKEW_S <= now || exp > now + LIFETIME_S + SKEW_S) {
      return null;
    }
    if (typeof jti !== "string" || !jti || typeof sha256 !== "string")
      return null;
    return { jti, exp: exp + SKEW_S, sha256 };
  } catch (err) {
    if (err instanceof KeysUnavailableError)
      throw err;
    return null;
  }
}

// src/resources/itemRef.ts
var PREFIX = "wolu://item/";
var ENCODED = /^(?:[A-Za-z0-9\-_.!~*'()]|%[0-9A-Fa-f]{2})+$/;
function isPart(v) {
  if (typeof v !== "string" || v === "" || v === "." || v === "..")
    return false;
  for (let i = 0;i < v.length; i++) {
    const c = v.charCodeAt(i);
    if (c < 32 || c === 127)
      return false;
  }
  return true;
}
var isObject2 = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
function decode(part) {
  if (!ENCODED.test(part))
    return null;
  try {
    return decodeURIComponent(part);
  } catch {
    return null;
  }
}
function formatItemRef(ref) {
  const parts = [ref.workspaceId, ref.app, ref.type, ref.id];
  if (!parts.every(isPart)) {
    throw new UnifiedError("invalid_input", "an ItemRef needs workspaceId, app, type and id");
  }
  const fragment = ref.fragment && Object.keys(ref.fragment).length ? ref.fragment : null;
  return `${PREFIX}${parts.map(encodeURIComponent).join("/")}${fragment ? `?f=${encodeURIComponent(JSON.stringify(fragment))}` : ""}`;
}
function parseItemRef(text) {
  if (typeof text !== "string" || !text.startsWith(PREFIX))
    return null;
  const [path = "", query, extra] = text.slice(PREFIX.length).split("?");
  if (extra !== undefined)
    return null;
  const parts = path.split("/").map(decode);
  if (parts.length !== 4 || !parts.every(isPart))
    return null;
  const [workspaceId, app, type, id] = parts;
  const ref = { app, type, id, workspaceId };
  if (query === undefined)
    return ref;
  const json2 = query.startsWith("f=") ? decode(query.slice(2)) : null;
  if (json2 === null)
    return null;
  let fragment;
  try {
    fragment = JSON.parse(json2);
  } catch {
    return null;
  }
  if (!isObject2(fragment))
    return null;
  if (Object.keys(fragment).length)
    ref.fragment = fragment;
  return ref;
}

// src/server/index.ts
var DEFAULT_API_URL = "https://wolu.ai";
var write = {
  replace: (collection, id, record) => ({
    collection,
    id,
    replace: record
  }),
  patch: (collection, id, fields2) => ({
    collection,
    id,
    patch: fields2
  }),
  remove: (collection, id) => ({
    collection,
    id,
    patch: { deletedAt: new Date().toISOString() }
  })
};
function docEdit(type, id, edits, expectSeq) {
  return { type, id, edits, expectSeq };
}

class ActionError extends Error {
  code;
  constructor(message, code = "action_refused") {
    super(message);
    this.code = code;
    this.name = "ActionError";
  }
}
function memoryStore() {
  const seen = new Map;
  return {
    add(id, expiresAt) {
      const now = Date.now();
      for (const [old, until] of seen) {
        if (until > now)
          break;
        seen.delete(old);
      }
      if (seen.has(id))
        return false;
      seen.set(id, expiresAt);
      return true;
    }
  };
}
var reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
var refuse = (status, code, message = code) => reply(status, { code, message });
async function sha256Hex(data) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("");
}
function createActionHandler(options) {
  const { app, actions, replayStore = memoryStore() } = options;
  for (const [id, action] of Object.entries(actions)) {
    const why = schemaError(action.params);
    if (why)
      throw new UnifiedError("invalid_input", `action "${id}": ${why}`);
  }
  const base = (options.baseUrl ?? DEFAULT_API_URL).replace(/\/+$/, "");
  const key = keySet(`${base}/.well-known/jwks.json`);
  async function receive(request) {
    let claims;
    try {
      claims = await verifySignature(request.headers.get("wolu-signature") ?? "", app, key);
    } catch (err) {
      if (!(err instanceof KeysUnavailableError))
        throw err;
      return refuse(503, "keys_unavailable");
    }
    if (!claims)
      return refuse(401, "bad_signature");
    const bytes2 = await request.arrayBuffer();
    if (await sha256Hex(bytes2) !== claims.sha256)
      return refuse(401, "bad_signature");
    const body = JSON.parse(new TextDecoder().decode(bytes2));
    if (body.id !== claims.jti || body.app !== app)
      return refuse(401, "bad_signature");
    if (!await replayStore.add(claims.jti, claims.exp * 1000)) {
      return refuse(409, "repeated_request");
    }
    return body;
  }
  async function run(body) {
    const action = Object.hasOwn(actions, body.action) ? actions[body.action] : undefined;
    if (!action)
      return refuse(404, "unknown_action");
    const args = body.args ?? {};
    const why = valueError(action.params, args);
    if (why)
      return refuse(400, "invalid_args", why);
    const { data, seen } = actionData(app, body.api);
    const { result, writes, docEdits, summary } = await action.run(args, { data, userId: body.user.id, requestId: body.id });
    const checked = writes?.map((w) => ({
      expectVersion: seen.get(`${w.collection}/${w.id}`),
      ...w
    }));
    return reply(200, { result, writes: checked, docEdits, summary });
  }
  return async (request) => {
    if (request.method !== "POST")
      return refuse(405, "method_not_allowed");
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
export {
  ActionError,
  createActionHandler,
  docEdit,
  formatItemRef,
  parseItemRef,
  write
};

//# debugId=F9459D52210B736A64756E2164756E21
//# sourceMappingURL=index.js.map
