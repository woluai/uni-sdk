import { createRequire } from "node:module";
var __require = /* @__PURE__ */ createRequire(import.meta.url);

// src/core/_internal/retry.ts
var DEFAULT_RETRY = Object.freeze({
  maxRetries: 3,
  maxElapsedMs: 60000,
  initialDelayMs: 500,
  maxDelayMs: 1e4
});
function resolveRetryConfig(override) {
  if (override === false)
    return;
  if (!override)
    return DEFAULT_RETRY;
  return {
    maxRetries: override.maxRetries ?? DEFAULT_RETRY.maxRetries,
    maxElapsedMs: override.maxElapsedMs ?? DEFAULT_RETRY.maxElapsedMs,
    initialDelayMs: override.initialDelayMs ?? DEFAULT_RETRY.initialDelayMs,
    maxDelayMs: override.maxDelayMs ?? DEFAULT_RETRY.maxDelayMs
  };
}
var IDEMPOTENT_METHODS = new Set(["GET", "HEAD", "PUT", "DELETE", "OPTIONS"]);
function isIdempotent(method, explicit) {
  if (explicit !== undefined)
    return explicit;
  return IDEMPOTENT_METHODS.has(method.toUpperCase());
}
function isRetryableStatus(status) {
  return status === 408 || status === 429 || status >= 500 && status < 600;
}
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
function parseRetryAfterHeader(res) {
  return parseRetryAfterValue(res.headers.get("retry-after"));
}
function computeBackoff(attempt, cfg, rng = Math.random) {
  const expo = cfg.initialDelayMs * 2 ** attempt;
  const cap = Math.min(cfg.maxDelayMs, expo);
  return Math.floor(rng() * cap);
}
function nextDelay(attempt, cfg, reason, rng = Math.random) {
  if (reason instanceof Response) {
    const retryAfter = parseRetryAfterHeader(reason);
    if (retryAfter !== undefined) {
      return Math.min(retryAfter, cfg.maxDelayMs);
    }
  }
  return computeBackoff(attempt, cfg, rng);
}
function delay(ms, signal) {
  if (ms <= 0)
    return Promise.resolve();
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const t = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}
function isNetworkErrorRetryable(err) {
  if (!(err instanceof Error))
    return false;
  if (err.name === "AbortError")
    return false;
  if (err.isUnifiedSdkError === true)
    return false;
  return true;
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
function subsystemError(code, message) {
  return new UnifiedError(code, message);
}

class StreamInterruptedError extends UnifiedError {
  constructor(cause, message) {
    super("stream_interrupted", message ?? "The model stream ended unexpectedly before completing — the connection dropped mid-response. The model may be slow or the upstream may have timed out; retry, or switch to a different model.", undefined, cause);
    this.name = "StreamInterruptedError";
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

class UnifiedAIAuthError extends AuthenticationError {
  constructor(code, message, status, body, headers, cause) {
    super(message, status ?? 401, body, headers, code, cause);
    this.name = "UnifiedAIAuthError";
  }
}

class ForbiddenError extends UnifiedAIError {
  constructor(message, status, body, headers, code = "forbidden") {
    super(code, message, status, body, headers);
    this.name = "ForbiddenError";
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
function planRequiredError(currentPlanId = 0, requiredPlan = "Pro") {
  const body = {
    code: "plan_required",
    required_plan: requiredPlan,
    current_plan_id: currentPlanId,
    message: `Cloud sync and persistence require a ${requiredPlan} plan.`
  };
  return new PlanRequiredError(body.message, 403, body);
}
function buildHttpError(message, status, body, headers) {
  const { code } = fields(body);
  if (code === "model_deprecated") {
    return new DeprecatedModelError(message, status, body, headers);
  }
  if (isPlanRequiredBody(body)) {
    return new PlanRequiredError(message, status, body, headers);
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

// src/core/core.ts
class Core {
  options;
  constructor(options = {}) {
    this.options = Object.freeze({
      token: options.token,
      apiUrl: options.apiUrl ?? "",
      workspaceId: options.workspaceId ?? "",
      appId: options.appId ?? "",
      fetch: options.fetch ?? globalThis.fetch.bind(globalThis),
      retry: options.retry,
      cache: options.cache,
      onRetry: options.onRetry,
      compression: options.compression,
      storage: options.storage,
      fs: options.fs,
      sync: options.sync,
      callerKind: options.callerKind ?? "app",
      grantStore: options.grantStore
    });
  }
  get defaultCompression() {
    return this.options.compression;
  }
  get apiUrl() {
    return this.options.apiUrl;
  }
  get appId() {
    return this.options.appId;
  }
  get storageBackend() {
    return this.options.storage;
  }
  get fsBackend() {
    return this.options.fs;
  }
  get snapshotBackend() {
    return this.options.sync;
  }
  get callerKind() {
    return this.options.callerKind;
  }
  get grantStore() {
    return this.options.grantStore;
  }
  get serverCapable() {
    return this.options.token !== undefined;
  }
  async request(_path, _options = {}) {
    throw new UnifiedError("not_implemented", "Core.request is not wired up yet");
  }
  async requestBinary(_path, _options = {}) {
    throw new UnifiedError("not_implemented", "Core.requestBinary is not wired up yet");
  }
  async stream(_path, _options = {}) {
    throw new UnifiedError("not_implemented", "Core.stream is not wired up yet");
  }
}
// src/core/session.ts
class Session {
  listeners = new Set;
  _status;
  _expiresAt;
  _identity;
  constructor(initialStatus = "signed_out") {
    this._status = initialStatus;
  }
  get status() {
    return this._status;
  }
  get expiresAt() {
    return this._expiresAt;
  }
  get identity() {
    return this._identity;
  }
  isAuthenticated() {
    if (this._status !== "active")
      return false;
    if (this._expiresAt !== undefined && this._expiresAt <= Date.now())
      return false;
    return true;
  }
  snapshot() {
    return { status: this._status, expiresAt: this._expiresAt, identity: this._identity };
  }
  onChange(listener) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  markSignedIn(opts = {}) {
    this._status = "active";
    this._expiresAt = opts.expiresAt;
    this._identity = opts.identity;
    this.emit("signedIn");
  }
  markRefreshed(opts = {}) {
    if (this._status === "signed_out")
      return;
    this._status = "active";
    this._expiresAt = opts.expiresAt;
    if (opts.identity)
      this._identity = opts.identity;
    this.emit("refreshed");
  }
  markSignedOut() {
    this._status = "signed_out";
    this._expiresAt = undefined;
    this._identity = undefined;
    this.emit("signedOut");
  }
  markExpired() {
    if (this._status !== "active")
      return;
    this._status = "expired";
    this._expiresAt = undefined;
    this._identity = undefined;
    this.emit("expired");
  }
  emitError(error) {
    if (this._status === "signed_out")
      return;
    this.emit("error", error);
  }
  emit(type, error) {
    const event = {
      type,
      session: this.snapshot(),
      ...type === "error" ? { error } : {}
    };
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {}
    }
  }
}
// src/core/_internal/stream.ts
class UnifiedStream {
  source;
  controller;
  extractor;
  aborted = false;
  startedAt = Date.now();
  usage = null;
  constructor(source, controller, extractor) {
    this.source = source;
    this.controller = controller;
    this.extractor = extractor;
  }
  abort() {
    if (this.aborted)
      return;
    this.aborted = true;
    this.controller.abort();
    this.source.return().catch(() => {});
  }
  async* [Symbol.asyncIterator]() {
    try {
      for await (const ev of this.source) {
        if (this.extractor && !this.usage) {
          const raw = this.extractor(ev);
          if (raw) {
            const elapsed = Date.now() - this.startedAt;
            this.usage = {
              input_tokens: raw.input_tokens,
              output_tokens: raw.output_tokens,
              total_tokens: raw.total_tokens,
              elapsed_ms: elapsed,
              tokens_per_second: elapsed > 0 ? Math.round(raw.output_tokens * 1000 / elapsed) : 0
            };
          }
        }
        yield ev;
      }
    } finally {
      if (!this.aborted) {
        this.aborted = true;
        this.controller.abort();
      }
    }
  }
}
// src/core/_internal/sse.ts
async function* parseSSE(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        buffer += decoder.decode();
        const tail = parseFrame(buffer);
        if (tail)
          yield tail;
        return;
      }
      buffer += decoder.decode(value, { stream: true });
      for (let sep = findFrameBoundary(buffer);sep !== -1; sep = findFrameBoundary(buffer)) {
        const frame = buffer.slice(0, sep);
        buffer = buffer.slice(sep + (buffer[sep] === "\r" ? 4 : 2));
        const msg = parseFrame(frame);
        if (msg)
          yield msg;
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
}
function findFrameBoundary(buf) {
  const a = buf.indexOf(`

`);
  const b = buf.indexOf(`\r
\r
`);
  if (a === -1)
    return b;
  if (b === -1)
    return a;
  return Math.min(a, b);
}
function parseFrame(raw) {
  const lines = raw.split(/\r?\n/);
  let event;
  let id;
  const dataLines = [];
  for (const line of lines) {
    if (!line || line.startsWith(":"))
      continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" "))
      value = value.slice(1);
    if (field === "event")
      event = value;
    else if (field === "data")
      dataLines.push(value);
    else if (field === "id")
      id = value;
  }
  if (dataLines.length === 0)
    return null;
  const msg = { data: dataLines.join(`
`) };
  if (event !== undefined)
    msg.event = event;
  if (id !== undefined)
    msg.id = id;
  return msg;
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
function formatBody(body) {
  if (body === undefined || body === null)
    return "<empty body>";
  if (typeof body === "string")
    return clip(body);
  try {
    return clip(JSON.stringify(body));
  } catch {
    return "<unserializable body>";
  }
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
async function drainResponse(res) {
  try {
    await res.text();
  } catch {}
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
// src/core/_internal/sse-stream.ts
function createSSEStream(config) {
  const { client, path, params, doneSentinel, interpret } = config;
  const controller = new AbortController;
  if (config.signal) {
    if (config.signal.aborted)
      controller.abort();
    else
      config.signal.addEventListener("abort", () => controller.abort(), { once: true });
  }
  const iter = async function* () {
    const body = await client.stream(path, {
      method: "POST",
      body: { ...params, compression: params.compression ?? client.defaultCompression },
      signal: controller.signal,
      ...config.headers && { headers: config.headers }
    });
    try {
      for await (const msg of parseSSE(body)) {
        if (doneSentinel !== undefined && msg.data === doneSentinel)
          return;
        let parsed;
        try {
          parsed = JSON.parse(msg.data);
        } catch {
          continue;
        }
        const frame = interpret(parsed, msg.event);
        if (!frame)
          continue;
        yield frame.event;
        if (frame.terminal)
          return;
      }
    } catch (err) {
      if (controller.signal.aborted)
        throw err;
      if (err instanceof UnifiedError)
        throw err;
      throw new StreamInterruptedError(err);
    }
  }();
  const StreamClass = config.streamClass ?? UnifiedStream;
  return new StreamClass(iter, controller, config.usage);
}

// src/resources/_internal/generation.ts
function generationPost(core, params) {
  return {
    method: "POST",
    body: { ...params, compression: params.compression ?? core.defaultCompression }
  };
}
function frameType(parsed, eventName) {
  return eventName ?? (typeof parsed.type === "string" ? parsed.type : undefined);
}
function streamUsage(input, output, total) {
  const input_tokens = input ?? 0;
  const output_tokens = output ?? 0;
  return { input_tokens, output_tokens, total_tokens: total ?? input_tokens + output_tokens };
}

// src/resources/_internal/request.ts
function withSignal(req, signal) {
  return signal ? { ...req, signal } : req;
}
function appendDefined(form, params, keys) {
  for (const key of keys) {
    if (params[key] !== undefined)
      form.append(key, String(params[key]));
  }
}

// src/resources/chat.ts
class ChatCompletions {
  client;
  constructor(client) {
    this.client = client;
  }
  create(params, options = {}) {
    if (params.stream) {
      return this.createStream(params, options);
    }
    const req = withSignal(generationPost(this.client, params), options.signal);
    if (options.headers)
      req.headers = options.headers;
    return this.client.request("/api/v1/chat/completions", req);
  }
  createStream(params, options) {
    return createSSEStream({
      client: this.client,
      path: "/api/v1/chat/completions",
      params,
      signal: options.signal,
      headers: options.headers,
      doneSentinel: "[DONE]",
      interpret: (parsed) => {
        const obj = parsed;
        if (obj.error) {
          throw new UnifiedAIError("request_failed", `chat.completions stream error: ${obj.error.message ?? "unknown"}`, 0, obj.error);
        }
        return { event: parsed };
      },
      usage: (chunk) => {
        const u = chunk.usage;
        if (!u)
          return null;
        return streamUsage(u.prompt_tokens, u.completion_tokens, u.total_tokens);
      }
    });
  }
}

class Chat {
  completions;
  constructor(client) {
    this.completions = new ChatCompletions(client);
  }
}

// src/resources/agent/_internal/tool.ts
function errText(e) {
  return e instanceof Error ? e.message : String(e);
}
function failed(e) {
  return { content: errText(e), isError: true };
}
function tool(name, description, parameters, execute) {
  return { definition: { type: "function", function: { name, description, parameters } }, execute };
}
function attempt(run) {
  return (input, signal) => {
    try {
      const out = run(input, signal);
      return out instanceof Promise ? out.catch(failed) : out;
    } catch (e) {
      return failed(e);
    }
  };
}
function objectArg(value) {
  return value && typeof value === "object" ? value : undefined;
}
function allowlist(collections) {
  const allowed = collections ? new Set(collections) : null;
  return (name) => {
    const collection = String(name ?? "");
    if (allowed && !allowed.has(collection)) {
      throw new Error(`collection "${collection}" is not in the tool allowlist`);
    }
    return collection;
  };
}

// src/resources/agent/tool-arguments.ts
var QUOTE = 34;
var BACKSLASH = 92;
var OPEN_BRACKET = 91;
var CLOSE_BRACKET = 93;
var OPEN_BRACE = 123;
var CLOSE_BRACE = 125;
function isJsonSpace(code) {
  return code === 32 || code === 10 || code === 13 || code === 9;
}
function dropTrailingCommas(text) {
  return text.replace(/,\s*([}\]])/g, "$1");
}
function parses(text) {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}
var MIN_PREFIX = 10;

class JsonScan {
  kind = "blank";
  depth = 0;
  inString = false;
  escaped = false;
  closed = false;
  closedLength = 0;
  onlySpaceAfter = true;
  wordParses = false;
  get readable() {
    if (this.kind === "word")
      return this.wordParses;
    if (!this.closed)
      return false;
    if (this.onlySpaceAfter)
      return true;
    return this.kind === "container" && this.closedLength >= MIN_PREFIX;
  }
  append(text, from, added) {
    let i = 0;
    if (this.kind === "blank") {
      while (i < added.length && isJsonSpace(added.charCodeAt(i)))
        i++;
      if (i === added.length)
        return;
      this.start(added.charCodeAt(i));
    }
    if (this.kind === "unreadable")
      return;
    if (this.kind === "word") {
      if (/[^\w+\-.\s]/.test(added))
        this.kind = "unreadable";
      else
        this.wordParses = parses(text);
      return;
    }
    for (;i < added.length; i++) {
      const code = added.charCodeAt(i);
      if (this.closed) {
        if (isJsonSpace(code))
          continue;
        this.onlySpaceAfter = false;
        return;
      }
      if (this.inString) {
        if (this.escaped)
          this.escaped = false;
        else if (code === BACKSLASH)
          this.escaped = true;
        else if (code === QUOTE) {
          this.inString = false;
          if (this.kind === "string" && !this.close(text, from + i + 1))
            return;
        }
      } else if (code === QUOTE)
        this.inString = true;
      else if (code === OPEN_BRACE || code === OPEN_BRACKET)
        this.depth++;
      else if (code === CLOSE_BRACE || code === CLOSE_BRACKET) {
        this.depth--;
        if (this.depth === 0 && !this.close(text, from + i + 1))
          return;
      }
    }
  }
  start(code) {
    if (code === OPEN_BRACE || code === OPEN_BRACKET)
      this.kind = "container";
    else if (code === QUOTE)
      this.kind = "string";
    else if (/[-\dtfn]/.test(String.fromCharCode(code)))
      this.kind = "word";
    else
      this.kind = "unreadable";
  }
  close(text, end) {
    const value = dropTrailingCommas(text.slice(0, end));
    this.closed = parses(value);
    this.closedLength = value.length;
    if (!this.closed)
      this.kind = "unreadable";
    return this.closed;
  }
}
function scanJson(text) {
  const scan = new JsonScan;
  scan.append(text, 0, text);
  return scan;
}

class ToolArgumentsStream {
  text = "";
  scan = new JsonScan;
  merge(incoming) {
    if (incoming == null)
      return;
    if (typeof incoming === "object") {
      const json = JSON.stringify(incoming);
      if (json === "{}" || json === "[]") {
        if (!this.text)
          this.replace(json);
      } else if (!this.text || this.text === "{}" || !this.scan.readable || json.length >= this.text.length) {
        this.replace(json);
      }
      return;
    }
    if (typeof incoming !== "string" || incoming === "")
      return;
    if (!this.text) {
      this.replace(incoming);
      return;
    }
    if (this.text === "{}") {
      const trimmed = incoming.trimStart();
      if (trimmed.startsWith("{") || trimmed.startsWith("["))
        this.replace(incoming);
      else
        this.append(incoming);
      return;
    }
    const incomingScan = scanJson(incoming);
    if (incomingScan.readable) {
      if (!this.scan.readable || incoming.length >= this.text.length) {
        this.replace(incoming, incomingScan);
      }
      return;
    }
    if (!this.scan.readable)
      this.append(incoming);
  }
  replace(text, scan = scanJson(text)) {
    this.text = text;
    this.scan = scan;
  }
  append(added) {
    const from = this.text.length;
    this.text += added;
    this.scan.append(this.text, from, added);
  }
}
function parseToolArguments(raw) {
  if (!raw?.trim())
    return {};
  let value = unwrapToolArgText(raw);
  for (let i = 0;i < 3 && typeof value === "string"; i++) {
    const next = parseJsonLenient(value);
    if (next === undefined)
      break;
    value = next;
  }
  if (Array.isArray(value))
    return value;
  if (value && typeof value === "object") {
    const rec = value;
    if (Object.keys(rec).length === 0) {
      return richestJsonObject(unwrapToolArgText(raw)) ?? rec;
    }
    return rec;
  }
  return richestJsonObject(unwrapToolArgText(raw)) ?? {};
}
function unwrapToolArgText(raw) {
  let text = raw.trim();
  const fenced = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced?.[1])
    text = fenced[1].trim();
  return text;
}
function parseJsonLenient(raw) {
  try {
    return JSON.parse(raw);
  } catch {}
  const noTrailing = dropTrailingCommas(raw);
  try {
    return JSON.parse(noTrailing);
  } catch {}
  const end = firstValueEnd(noTrailing);
  if (end < MIN_PREFIX)
    return;
  try {
    return JSON.parse(noTrailing.slice(0, end));
  } catch {
    return;
  }
}
function firstValueEnd(text) {
  let depth = 0;
  let inString = false;
  for (let i = 0;i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (inString) {
      if (code === BACKSLASH)
        i++;
      else if (code === QUOTE)
        inString = false;
    } else if (code === OPEN_BRACE || code === OPEN_BRACKET)
      depth++;
    else if (code === CLOSE_BRACE || code === CLOSE_BRACKET) {
      if (--depth <= 0)
        return i + 1;
    } else if (code === QUOTE)
      inString = true;
    if (depth === 0 && !isJsonSpace(code))
      return -1;
  }
  return -1;
}
function richestJsonObject(text) {
  let best;
  let bestLen = 0;
  let depth = 0;
  let start = -1;
  for (let i = 0;i < text.length; i++) {
    const ch = text[i];
    if (ch === "{") {
      if (depth === 0)
        start = i;
      depth++;
    } else if (ch === "}" && depth > 0) {
      depth--;
      if (depth === 0 && start >= 0) {
        const slice = text.slice(start, i + 1);
        try {
          const parsed = JSON.parse(slice);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && slice.length > bestLen) {
            best = parsed;
            bestLen = slice.length;
          }
        } catch {}
        start = -1;
      }
    }
  }
  return best;
}

// src/resources/agent/agent.ts
function errorDetail(err) {
  const out = {};
  if (err instanceof UnifiedError) {
    out.errorCode = err.code;
    if (err.status !== undefined)
      out.errorStatus = err.status;
  }
  if (err instanceof RateLimitError && err.retryAfter !== undefined) {
    out.errorRetryAfter = err.retryAfter;
  }
  return out;
}
async function consumeChatStream(stream, emit, onText) {
  let assistantText = "";
  let finishReason = null;
  let usage = null;
  let model = null;
  const toolAcc = new Map;
  for await (const chunk of stream) {
    if (!model && chunk.model && chunk.model !== "auto") {
      model = chunk.model;
      emit({ type: "model", model });
    }
    const choice = chunk.choices?.[0];
    const delta = choice?.delta;
    if (delta) {
      if (typeof delta.content === "string" && delta.content) {
        assistantText += delta.content;
        onText();
        emit({ type: "text_delta", delta: delta.content });
      }
      if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
        emit({ type: "thinking_delta", delta: delta.reasoning_content });
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const index = typeof tc.index === "number" ? tc.index : 0;
          const acc = toolAcc.get(index) ?? { arguments: new ToolArgumentsStream };
          if (tc.id)
            acc.id = tc.id;
          if (tc.function?.name)
            acc.name = tc.function.name;
          const fnArgs = tc.function?.arguments;
          acc.arguments.merge(fnArgs);
          if (typeof tc.thought_signature === "string")
            acc.thoughtSignature = tc.thought_signature;
          toolAcc.set(index, acc);
        }
        const live = [...toolAcc.values()].findLast((acc) => acc.name);
        if (live?.name) {
          const { text } = live.arguments;
          emit({ type: "tool_partial", name: live.name, chars: text.length, args: text });
        }
      }
    }
    if (choice?.finish_reason)
      finishReason = choice.finish_reason;
    if (chunk.usage)
      usage = chunk.usage;
  }
  const toolCalls = [...toolAcc.entries()].sort((a, b) => a[0] - b[0]).map(([index, acc]) => ({
    id: acc.id || `call_${index}`,
    name: acc.name || "",
    arguments: acc.arguments.text,
    ...acc.thoughtSignature ? { thoughtSignature: acc.thoughtSignature } : {}
  })).filter((tc) => tc.name);
  return { assistantText, toolCalls, finishReason, usage, model };
}

class Agent {
  completions;
  constructor(client) {
    this.completions = new ChatCompletions(client);
  }
  async run(options) {
    const model = options.model?.trim() ? options.model : "auto";
    const maxSteps = options.maxSteps ?? 40;
    const signal = options.signal ?? new AbortController().signal;
    const emit = options.onEvent ?? (() => {});
    const tools = options.tools ?? [];
    const messages = options.messages ? [...options.messages] : [
      ...options.system ? [{ role: "system", content: options.system }] : [],
      { role: "user", content: options.prompt ?? "" }
    ];
    let producedOutput = false;
    let resolvedModel;
    let lastFinishReason = null;
    let usageTotal;
    const finish = (outcome) => ({
      ...outcome,
      ...resolvedModel ? { model: resolvedModel } : {},
      ...usageTotal ? { usage: usageTotal } : {},
      producedOutput,
      messages
    });
    const canceled = () => finish({ ok: false, canceled: true });
    for (let step = 0;step < maxSteps; step++) {
      if (signal.aborted)
        return canceled();
      const steered = options.steer?.();
      if (steered?.length)
        messages.push(...steered);
      const toolMap = new Map(tools.map((t) => [t.definition.function.name, t]));
      let turn;
      try {
        const stream = this.completions.create({
          model,
          messages,
          ...tools.length > 0 ? { tools: tools.map((t) => t.definition), tool_choice: "auto" } : {},
          ...options.maxTokens ? { max_tokens: options.maxTokens } : {},
          ...options.reasoningEffort !== undefined ? { reasoning_effort: options.reasoningEffort } : {},
          stream: true,
          stream_options: { include_usage: true }
        }, { signal, ...options.headers && { headers: options.headers } });
        turn = await consumeChatStream(stream, emit, () => {
          producedOutput = true;
        });
      } catch (err) {
        if (signal.aborted)
          return canceled();
        return finish({ ok: false, error: errText(err), ...errorDetail(err) });
      }
      if (turn.model)
        resolvedModel = turn.model;
      lastFinishReason = turn.finishReason;
      if (turn.usage) {
        const usage = {};
        if (turn.usage.prompt_tokens !== undefined)
          usage.inputTokens = turn.usage.prompt_tokens;
        if (turn.usage.completion_tokens !== undefined) {
          usage.outputTokens = turn.usage.completion_tokens;
        }
        emit({ type: "usage", usage });
        usageTotal ??= { inputTokens: 0, outputTokens: 0 };
        usageTotal.inputTokens += turn.usage.prompt_tokens ?? 0;
        usageTotal.outputTokens += turn.usage.completion_tokens ?? 0;
        if (turn.usage.prompt_tokens !== undefined) {
          usageTotal.lastTurnInputTokens = turn.usage.prompt_tokens;
        }
      }
      const assistantMessage = {
        role: "assistant",
        content: turn.assistantText || null,
        ...turn.toolCalls.length > 0 ? {
          tool_calls: turn.toolCalls.map((tc) => ({
            id: tc.id,
            type: "function",
            function: {
              name: tc.name,
              arguments: JSON.stringify(parseToolArguments(tc.arguments))
            },
            ...tc.thoughtSignature ? { thought_signature: tc.thoughtSignature } : {}
          }))
        } : {}
      };
      messages.push(assistantMessage);
      if (turn.toolCalls.length === 0 || turn.finishReason !== "tool_calls") {
        if (turn.finishReason === "length" && !turn.assistantText.trim()) {
          return finish({
            ok: false,
            error: "The model's reply was cut off at the output-token limit before it produced any result — it likely spent the budget on internal reasoning. Retry, or switch to a different (non-reasoning) model.",
            errorCode: "response_truncated"
          });
        }
        return finish({
          ok: true,
          ...lastFinishReason ? { finishReason: lastFinishReason } : {}
        });
      }
      for (const tc of turn.toolCalls) {
        if (signal.aborted)
          return canceled();
        const input = parseToolArguments(tc.arguments);
        producedOutput = true;
        emit({ type: "tool_use", id: tc.id, name: tc.name, input, raw: tc.arguments });
        const spec = toolMap.get(tc.name);
        let result;
        if (!spec) {
          result = { content: `Unknown tool: ${tc.name}`, isError: true };
        } else {
          try {
            const r = await spec.execute(input, signal);
            result = { content: r.content, isError: r.isError === true };
          } catch (err) {
            result = { content: errText(err), isError: true };
          }
        }
        emit({
          type: "tool_result",
          toolUseId: tc.id,
          content: result.content,
          isError: result.isError
        });
        messages.push({ role: "tool", tool_call_id: tc.id, content: result.content });
      }
    }
    if (producedOutput) {
      return finish({
        ok: true,
        ...lastFinishReason ? { finishReason: lastFinishReason } : {}
      });
    }
    return finish({ ok: false, error: "Reached the tool-call limit without output." });
  }
}
// src/resources/agent/fs-tools.ts
function fsTools(ns) {
  return [
    tool("write_file", "Create or overwrite a file in the project directory.", {
      type: "object",
      properties: {
        path: { type: "string", description: "Project-relative file path." },
        content: { type: "string", description: "Full file contents." }
      },
      required: ["path", "content"]
    }, attempt(async (input) => {
      const path = String(input.path ?? "");
      await ns.write(path, String(input.content ?? ""));
      return { content: `Wrote ${path}` };
    })),
    tool("read_file", "Read a file from the project directory.", {
      type: "object",
      properties: { path: { type: "string", description: "Project-relative file path." } },
      required: ["path"]
    }, attempt(async (input) => ({ content: await ns.read(String(input.path ?? "")) }))),
    tool("edit_file", "Replace one exact, unique occurrence of a string in a file.", {
      type: "object",
      properties: {
        path: { type: "string" },
        old_string: { type: "string" },
        new_string: { type: "string" }
      },
      required: ["path", "old_string", "new_string"]
    }, attempt(async (input) => {
      const path = String(input.path ?? "");
      await ns.edit(path, String(input.old_string ?? ""), String(input.new_string ?? ""));
      return { content: `Edited ${path}` };
    })),
    tool("list_files", "List files in the project directory.", { type: "object", properties: {} }, attempt(async () => {
      const entries = await ns.list();
      return { content: entries.length ? entries.map((e) => e.path).join(`
`) : "(empty)" };
    }))
  ];
}
// src/resources/agent/_internal/ddg-search.ts
var DDG_HTML = "https://html.duckduckgo.com/html/";
function decodeBasicEntities(s) {
  return s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&#39;/g, "'").replace(/&nbsp;/g, " ");
}
function stripTags(s) {
  return decodeBasicEntities(s.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
}
function parseDdgHtml(html, maxResults) {
  const hits = [];
  const linkRe = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  for (const match of html.matchAll(linkRe)) {
    if (hits.length >= maxResults)
      break;
    let href = decodeBasicEntities(match[1] ?? "");
    const title = stripTags(match[2] ?? "");
    try {
      const u = new URL(href, "https://html.duckduckgo.com");
      const uddg = u.searchParams.get("uddg");
      if (uddg)
        href = decodeURIComponent(uddg);
      else
        href = u.href;
    } catch {}
    if (!href || !title)
      continue;
    const window = html.slice(match.index, match.index + 2500);
    const snipMatch = /class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|td|div)/i.exec(window);
    const snippet = snipMatch ? stripTags(snipMatch[1] ?? "") : "";
    hits.push({ title, url: href, snippet });
  }
  return hits;
}
function duckDuckGoSearchBackend(fetchImpl = globalThis.fetch.bind(globalThis)) {
  return {
    async search(query, options) {
      const maxResults = options.maxResults ?? 5;
      const body = new URLSearchParams({ q: query });
      const init = {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "user-agent": "UnifiedAI-SDK/0.2 (agent web_search)"
        },
        body,
        redirect: "follow"
      };
      if (options.signal)
        init.signal = options.signal;
      const res = await fetchImpl(DDG_HTML, init);
      if (!res.ok) {
        throw new Error(`DuckDuckGo search failed: HTTP ${res.status}`);
      }
      const html = await res.text();
      return parseDdgHtml(html, maxResults);
    }
  };
}

// src/resources/agent/_internal/html-to-text.ts
var ENTITY_MAP = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " "
};
function decodeEntities(s) {
  return s.replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
    const code = Number.parseInt(hex, 16);
    return Number.isFinite(code) ? String.fromCodePoint(code) : "";
  }).replace(/&#(\d+);/g, (_, dec) => {
    const code = Number.parseInt(dec, 10);
    return Number.isFinite(code) ? String.fromCodePoint(code) : "";
  }).replace(/&([a-zA-Z]+);/g, (match, name) => ENTITY_MAP[name.toLowerCase()] ?? match);
}
function htmlToText(html, maxChars = 64000) {
  let s = html;
  s = s.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ");
  s = s.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");
  s = s.replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ");
  s = s.replace(/<!--[\s\S]*?-->/g, " ");
  s = s.replace(/<\/(p|div|h[1-6]|li|tr|br|hr|blockquote|pre|section|article|header|footer)>/gi, `
`);
  s = s.replace(/<(br|hr)\b[^>]*\/?>/gi, `
`);
  s = s.replace(/<[^>]+>/g, " ");
  s = decodeEntities(s);
  s = s.replace(/[ \t\f\v]+/g, " ");
  s = s.replace(/\n[ \t]+/g, `
`);
  s = s.replace(/[ \t]+\n/g, `
`);
  s = s.replace(/\n{3,}/g, `

`);
  return truncateText(s.trim(), maxChars);
}
function truncateText(s, maxChars) {
  return s.length > maxChars ? `${s.slice(0, maxChars)}

[truncated at ${maxChars} characters]` : s;
}

// src/resources/agent/_internal/html-meta.ts
var HEAD_CHARS = 120000;
function attr(tag, name) {
  const re = new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
  const m = re.exec(tag);
  const raw = m?.[1] ?? m?.[2] ?? m?.[3];
  if (raw == null || raw === "")
    return;
  return decodeEntities(raw.trim());
}
function resolveUrl(href, baseUrl) {
  if (!href || href.startsWith("data:"))
    return;
  try {
    const u = new URL(href, baseUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:")
      return;
    return u.href;
  } catch {
    return;
  }
}
function collapseTitle(s) {
  return decodeEntities(s).replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
}
function iconRank(rel, type) {
  const t = (type ?? "").toLowerCase();
  if (rel.includes("apple-touch-icon") || rel.includes("apple-touch-icon-precomposed"))
    return 100;
  if (rel.includes("icon") || rel.includes("shortcut")) {
    if (t.includes("svg"))
      return 80;
    if (t.includes("png") || t.includes("webp"))
      return 70;
    return 40;
  }
  return 0;
}
function extractHtmlMeta(html, baseUrl) {
  const headMatch = /<head\b[^>]*>([\s\S]*?)<\/head>/i.exec(html);
  const head = headMatch?.[1] ?? html.slice(0, HEAD_CHARS);
  let title;
  const titleTag = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(head);
  if (titleTag?.[1])
    title = collapseTitle(titleTag[1]);
  let ogTitle;
  let ogLogo;
  let bestIcon;
  for (const [tag] of head.matchAll(/<meta\b[^>]*>/gi)) {
    const prop = (attr(tag, "property") ?? attr(tag, "name") ?? "").toLowerCase();
    const content = attr(tag, "content");
    if (content) {
      if (prop === "og:title" || prop === "twitter:title")
        ogTitle = collapseTitle(content);
      if (prop === "og:logo")
        ogLogo = content;
    }
  }
  for (const [tag] of head.matchAll(/<link\b[^>]*>/gi)) {
    const rel = (attr(tag, "rel") ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    const href = attr(tag, "href");
    const rank = iconRank(rel, attr(tag, "type"));
    if (href && rank > 0 && (!bestIcon || rank > bestIcon.rank)) {
      bestIcon = { href, rank };
    }
  }
  const iconHref = bestIcon?.href ?? ogLogo;
  const icon = iconHref ? resolveUrl(iconHref, baseUrl) : undefined;
  const resolvedTitle = (ogTitle || title || "").trim() || undefined;
  return { ...resolvedTitle ? { title: resolvedTitle } : {}, ...icon ? { icon } : {} };
}
function formatFetchMeta(url, meta) {
  const lines = [`URL: ${url}`];
  if (meta.title)
    lines.push(`Title: ${meta.title}`);
  if (meta.icon)
    lines.push(`Icon: ${meta.icon}`);
  return lines.join(`
`);
}

// src/resources/agent/_internal/ssrf.ts
function isIpv4Literal(host) {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);
}
function parseIpv4(host) {
  if (!isIpv4Literal(host))
    return null;
  const parts = host.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return parts;
}
function parseIpv6(host) {
  let canonical;
  try {
    canonical = new URL(`http://[${host}]/`).hostname.slice(1, -1);
  } catch {
    return null;
  }
  const [head = [], tail = []] = canonical.split("::").map((s) => s ? s.split(":") : []);
  const zeros = Array(8 - head.length - tail.length).fill("0");
  return [...head, ...zeros, ...tail].map((g) => Number.parseInt(g, 16));
}
function embeddedIpv4(g) {
  const prefix = g.slice(0, 6).map((n) => n.toString(16)).join(":");
  let at;
  if (prefix === "0:0:0:0:0:ffff" || prefix === "0:0:0:0:ffff:0" || prefix === "0:0:0:0:0:0" || prefix === "64:ff9b:0:0:0:0") {
    at = 6;
  } else if (g[0] === 8194) {
    at = 1;
  } else {
    return null;
  }
  const [hi = 0, lo = 0] = g.slice(at, at + 2);
  return [hi >> 8, hi & 255, lo >> 8, lo & 255];
}
function isPrivateOrMetadataHost(host) {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (h === "localhost" || h.endsWith(".localhost"))
    return true;
  let ip;
  if (h.includes(":")) {
    const groups = parseIpv6(h);
    if (!groups)
      return true;
    const [first = 0] = groups;
    if ((first & 65472) === 65152)
      return true;
    if ((first & 65024) === 64512)
      return true;
    ip = embeddedIpv4(groups);
  } else {
    ip = parseIpv4(h);
  }
  if (!ip)
    return false;
  const [a, b] = ip;
  if (a === 127)
    return true;
  if (a === 10)
    return true;
  if (a === 172 && b >= 16 && b <= 31)
    return true;
  if (a === 192 && b === 168)
    return true;
  if (a === 169 && b === 254)
    return true;
  if (a === 100 && b >= 64 && b <= 127)
    return true;
  if (a === 0)
    return true;
  if (a === 255 && b === 255 && ip[2] === 255 && ip[3] === 255)
    return true;
  return false;
}
function assertSafeFetchUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, error: `Invalid URL: ${raw}` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, error: `Blocked scheme: ${url.protocol} (only http/https allowed)` };
  }
  if (isPrivateOrMetadataHost(url.hostname)) {
    return {
      ok: false,
      error: `Blocked host: ${url.hostname} (private / metadata addresses are not allowed)`
    };
  }
  return { ok: true, url };
}

// src/resources/agent/web-tools.ts
var DEFAULT_TIMEOUT_MS = 1e4;
var DEFAULT_MAX_RESULTS = 5;
var DEFAULT_MAX_FETCH_CHARS = 64000;
var DEFAULT_MAX_FETCH_BYTES = 512000;
function formatHits(hits) {
  if (hits.length === 0)
    return "No results.";
  return hits.map((h, i) => {
    const snip = h.snippet ? `
   ${h.snippet}` : "";
    return `${i + 1}. ${h.title}
   ${h.url}${snip}`;
  }).join(`

`);
}
async function withTimeout(signal, timeoutMs, work) {
  const ctrl = new AbortController;
  const onAbort = () => ctrl.abort(signal?.reason);
  let timer;
  if (signal?.aborted)
    onAbort();
  else {
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => ctrl.abort(new Error(`Timed out after ${timeoutMs}ms`)), timeoutMs);
  }
  try {
    return await work(ctrl.signal);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}
function webTools(options = {}) {
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const search = options.search ?? duckDuckGoSearchBackend(fetchImpl);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxFetchChars = options.maxFetchChars ?? DEFAULT_MAX_FETCH_CHARS;
  return [
    tool("web_search", "Search the public web (DuckDuckGo). Returns numbered titles, URLs, and snippets. Use web_fetch on a promising URL to read the full page.", {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query." },
        maxResults: {
          type: "number",
          description: `Max results to return (default ${DEFAULT_MAX_RESULTS}, max 10).`
        }
      },
      required: ["query"]
    }, attempt(async (input, signal) => {
      const query = String(input.query ?? "").trim();
      if (!query)
        return { content: "query is required", isError: true };
      let maxResults = DEFAULT_MAX_RESULTS;
      if (typeof input.maxResults === "number" && Number.isFinite(input.maxResults)) {
        maxResults = Math.min(10, Math.max(1, Math.floor(input.maxResults)));
      }
      return withTimeout(signal, timeoutMs, async (timed) => ({
        content: formatHits(await search.search(query, { maxResults, signal: timed }))
      }));
    })),
    tool("web_fetch", "Fetch a public http(s) URL and return readable text (HTML stripped, truncated). Private/metadata hosts are blocked. Prefer URLs from web_search.", {
      type: "object",
      properties: {
        url: { type: "string", description: "Absolute http(s) URL to fetch." }
      },
      required: ["url"]
    }, attempt(async (input, signal) => {
      const raw = String(input.url ?? "").trim();
      const checked = assertSafeFetchUrl(raw);
      if (!checked.ok)
        return { content: checked.error, isError: true };
      return withTimeout(signal, timeoutMs, async (timed) => {
        let current = checked.url;
        let res = null;
        for (let hop = 0;hop < 5; hop++) {
          res = await fetchImpl(current.href, {
            method: "GET",
            redirect: "manual",
            signal: timed,
            headers: {
              "user-agent": "UnifiedAI-SDK/0.2 (agent web_fetch)",
              accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8"
            }
          });
          if (res.status >= 300 && res.status < 400) {
            const loc = res.headers.get("location");
            if (!loc) {
              return { content: `Redirect without Location (HTTP ${res.status})`, isError: true };
            }
            let next;
            try {
              next = new URL(loc, current);
            } catch {
              return { content: `Invalid redirect Location: ${loc}`, isError: true };
            }
            const recheck = assertSafeFetchUrl(next.href);
            if (!recheck.ok)
              return { content: recheck.error, isError: true };
            if (isPrivateOrMetadataHost(recheck.url.hostname)) {
              return {
                content: `Blocked redirect host: ${recheck.url.hostname}`,
                isError: true
              };
            }
            current = recheck.url;
            continue;
          }
          break;
        }
        if (!res)
          return { content: "Fetch failed", isError: true };
        if (!res.ok) {
          return { content: `HTTP ${res.status} fetching ${current.href}`, isError: true };
        }
        const finalCheck = assertSafeFetchUrl(current.href);
        if (!finalCheck.ok)
          return { content: finalCheck.error, isError: true };
        const buf = await readBodyCapped(res, DEFAULT_MAX_FETCH_BYTES, timed);
        const ctype = (res.headers.get("content-type") ?? "").toLowerCase();
        const isHtml = ctype.includes("html") || /^\s*</.test(buf);
        const meta = isHtml ? extractHtmlMeta(buf, current.href) : {};
        const text = isHtml ? htmlToText(buf, maxFetchChars) : truncateText(buf, maxFetchChars);
        const header = formatFetchMeta(current.href, meta);
        if (!text.trim()) {
          return { content: meta.title || meta.icon ? header : "(empty page)" };
        }
        return { content: `${header}

${text}` };
      });
    }))
  ];
}
async function readBodyCapped(res, maxBytes, signal) {
  if (!res.body || typeof res.body.getReader !== "function") {
    return (await res.text()).slice(0, maxBytes);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder;
  let out = "";
  let bytes = 0;
  try {
    while (true) {
      if (signal.aborted)
        throw new Error("aborted");
      const { done, value } = await reader.read();
      if (done)
        break;
      if (!value)
        continue;
      bytes += value.byteLength;
      out += decoder.decode(value, { stream: true });
      if (bytes >= maxBytes) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
    return (out + decoder.decode()).slice(0, maxBytes);
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
}
// src/resources/agent/storage-tools.ts
function storageTools(ns, opts = {}) {
  const allowed = allowlist(opts.collections);
  const collection = (name) => ns.collection(allowed(name), { key: "id" });
  const tools = [
    tool("storage_get", "Get one record by collection and id from the bound namespace.", {
      type: "object",
      properties: {
        collection: { type: "string" },
        id: { type: "string" }
      },
      required: ["collection", "id"]
    }, attempt(async (input) => {
      const rec = await collection(input.collection).get(String(input.id ?? ""));
      return { content: rec ? JSON.stringify(rec) : "null" };
    })),
    tool("storage_query", "List records in a collection. Optional equality `where` object.", {
      type: "object",
      properties: {
        collection: { type: "string" },
        where: { type: "object", additionalProperties: true },
        limit: { type: "number" }
      },
      required: ["collection"]
    }, attempt(async (input) => {
      const where = objectArg(input.where);
      const limit = typeof input.limit === "number" ? input.limit : undefined;
      const rows = await collection(input.collection).query({
        ...where ? { where } : {},
        ...limit !== undefined ? { limit } : {}
      });
      return { content: JSON.stringify(rows) };
    }))
  ];
  if (opts.write === true) {
    tools.push(tool("storage_put", "Insert or replace a record. `record` must include an `id` string key.", {
      type: "object",
      properties: {
        collection: { type: "string" },
        record: { type: "object", additionalProperties: true }
      },
      required: ["collection", "record"]
    }, attempt(async (input) => {
      const record = objectArg(input.record);
      if (!record || Array.isArray(record) || !record.id) {
        return { content: "record.id is required", isError: true };
      }
      const ref = await collection(input.collection).put(record);
      return { content: JSON.stringify(ref) };
    })), tool("storage_delete", "Delete a record by collection and id.", {
      type: "object",
      properties: {
        collection: { type: "string" },
        id: { type: "string" }
      },
      required: ["collection", "id"]
    }, attempt(async (input) => {
      const deleted = await collection(input.collection).delete(String(input.id ?? ""));
      return { content: deleted ? "deleted" : "not found" };
    })));
  }
  return tools;
}
// src/resources/agent/sync-tools.ts
function syncTools(ws, ns, opts = {}) {
  const allowed = allowlist(opts.collections);
  const tools = [
    tool("sync_get", "Get one live sync record by collection and id.", {
      type: "object",
      properties: {
        collection: { type: "string" },
        id: { type: "string" }
      },
      required: ["collection", "id"]
    }, attempt((input) => {
      const collection = allowed(input.collection);
      const rec = ws.collection(ns, collection).get(String(input.id ?? ""));
      return { content: rec ? JSON.stringify(rec.metadata) : "null" };
    })),
    tool("sync_list", "List live records in a collection. Optional equality `where` object.", {
      type: "object",
      properties: {
        collection: { type: "string" },
        where: { type: "object", additionalProperties: true }
      },
      required: ["collection"]
    }, attempt((input) => {
      const collection = allowed(input.collection);
      const where = objectArg(input.where);
      const rows = ws.collection(ns, collection).list(where ? { where } : undefined).map((r) => ({ id: r.id, ...r.metadata }));
      return { content: JSON.stringify(rows) };
    }))
  ];
  if (opts.write === true) {
    tools.push(tool("sync_apply", "Apply one mutation: pass exactly one of patch, replace (object), or delete (true).", {
      type: "object",
      properties: {
        collection: { type: "string" },
        id: { type: "string" },
        patch: { type: "object", additionalProperties: true },
        replace: { type: "object", additionalProperties: true },
        delete: { type: "boolean" }
      },
      required: ["collection", "id"]
    }, attempt(async (input) => {
      const collection = allowed(input.collection);
      const op = { ns, collection, id: String(input.id ?? "") };
      const replace = objectArg(input.replace);
      const patch = objectArg(input.patch);
      if (input.delete === true)
        op.delete = true;
      else if (replace)
        op.replace = replace;
      else if (patch)
        op.patch = patch;
      else {
        return {
          content: "exactly one of patch, replace, or delete is required",
          isError: true
        };
      }
      const results = await ws.apply([op]);
      return { content: JSON.stringify(results[0] ?? null) };
    })));
  }
  return tools;
}
// src/resources/audio.ts
var ACCEPTED_AUDIO_TYPES = ["audio/", "application/octet-stream"];

class Audio {
  client;
  constructor(client) {
    this.client = client;
  }
  speech(params, options = {}) {
    const req = {
      method: "POST",
      body: params,
      acceptedContentTypes: ACCEPTED_AUDIO_TYPES
    };
    return this.client.requestBinary("/api/v1/audio/speech", withSignal(req, options.signal)).then((r) => ({
      audio: r.bytes,
      contentType: r.contentType
    }));
  }
}
// src/resources/_internal/poll.ts
function defaultAbortError() {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}
function sleep(ms, signal, abortError) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject((abortError ?? defaultAbortError)());
      return;
    }
    if (ms <= 0)
      return resolve();
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject((abortError ?? defaultAbortError)());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
async function pollUntil(opts) {
  const deadline = Date.now() + opts.timeoutMs;
  let last;
  for (;; ) {
    if (opts.signal?.aborted)
      throw (opts.abortError ?? defaultAbortError)();
    if (opts.eagerDeadline && Date.now() >= deadline)
      return opts.onTimeout(last);
    last = await opts.poll();
    if (opts.isDone(last))
      return last;
    const remaining = deadline - Date.now();
    if (opts.eagerDeadline ? remaining <= 0 : remaining < 0)
      return opts.onTimeout(last);
    await sleep(opts.eagerDeadline ? Math.min(opts.intervalMs, remaining) : opts.intervalMs, opts.signal, opts.abortError);
  }
}

// src/resources/actions.ts
class Actions {
  client;
  constructor(client) {
    this.client = client;
  }
  async accountApps() {
    const res = await this.client.request("/api/v1/apps/actions", {
      method: "GET",
      retry: false
    });
    return res.apps;
  }
  runAccount(appId, actionId, args = {}, options = {}) {
    const { approvalId, signal } = options;
    return this.client.request(`/api/v1/apps/${encodeURIComponent(appId)}/actions/${encodeURIComponent(actionId)}`, {
      method: "POST",
      body: approvalId ? { approvalId } : { args },
      ...signal ? { signal } : {}
    });
  }
  registerApp(input) {
    return this.client.request("/api/v1/registry/apps", {
      method: "POST",
      body: input
    });
  }
  async listApps() {
    const res = await this.client.request("/api/v1/registry/apps", {
      method: "GET"
    });
    return res.apps;
  }
  async register(actions) {
    const res = await this.client.request("/api/v1/registry/actions", {
      method: "POST",
      body: { actions }
    });
    return res.actions;
  }
  async list(appId) {
    const res = await this.client.request("/api/v1/registry/actions", appId ? { method: "GET", query: { appId } } : { method: "GET" });
    return res.actions;
  }
  invoke(appId, actionId, args) {
    const body = { appId, actionId };
    if (args !== undefined)
      body.args = args;
    return this.client.request("/api/v1/registry/invocations", {
      method: "POST",
      body
    });
  }
  result(id) {
    return this.client.request(`/api/v1/registry/invocations/${encodeURIComponent(id)}`, { method: "GET" });
  }
  async awaitResult(id, options = {}) {
    return pollUntil({
      timeoutMs: options.timeoutMs ?? 30000,
      intervalMs: options.intervalMs ?? 400,
      poll: () => this.result(id),
      isDone: (r) => r.status === "done",
      onTimeout: (last) => last
    });
  }
  setWebhook(url) {
    return this.client.request("/api/v1/registry/webhook", {
      method: "POST",
      body: { url }
    });
  }
  async pull() {
    const res = await this.client.request("/api/v1/registry/invocations/pending", { method: "GET" });
    return res.invocations;
  }
  respond(id, payload) {
    return this.client.request(`/api/v1/registry/invocations/${encodeURIComponent(id)}/respond`, { method: "POST", body: payload });
  }
  serve(handlers, options = {}) {
    const intervalMs = options.intervalMs ?? 500;
    let stopped = false;
    const runJob = async (job) => {
      try {
        const handler = handlers[job.actionId];
        if (!handler) {
          await this.respond(job.id, { error: { code: "unknown_action", message: job.actionId } });
          return;
        }
        try {
          const result = await handler(job.args);
          await this.respond(job.id, { result });
        } catch (err) {
          await this.respond(job.id, {
            error: {
              code: "handler_error",
              message: err instanceof Error ? err.message : "handler failed"
            }
          });
        }
      } catch {}
    };
    const loop = async () => {
      let backoff = intervalMs;
      while (!stopped) {
        try {
          const jobs = await this.pull();
          for (const job of jobs) {
            if (stopped)
              return;
            await runJob(job);
          }
          backoff = intervalMs;
        } catch {
          backoff = Math.min(backoff * 2, 30000);
        }
        await new Promise((res) => setTimeout(res, backoff));
      }
    };
    loop();
    return () => {
      stopped = true;
    };
  }
}
// src/core/_internal/base64.ts
function nodeBuffer() {
  return globalThis.Buffer;
}
function bytesToBase64(bytes) {
  const B = nodeBuffer();
  if (B !== undefined)
    return B.from(bytes).toString("base64");
  if (typeof btoa === "function") {
    let bin = "";
    const CHUNK = 4096;
    for (let i = 0;i < bytes.length; i += CHUNK) {
      const slice = bytes.subarray(i, i + CHUNK);
      bin += String.fromCharCode(...slice);
    }
    return btoa(bin);
  }
  throw new Error("no base64 encoder available (neither Buffer nor btoa)");
}
function bytesToBase64Url(bytes) {
  return bytesToBase64(bytes).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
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

// src/resources/_internal/encode.ts
function encodeContent(content) {
  if (typeof content === "string") {
    return { b64: bytesToBase64(new TextEncoder().encode(content)), encoding: "utf8" };
  }
  if (content instanceof Uint8Array)
    return { b64: bytesToBase64(content), encoding: "binary" };
  return { b64: bytesToBase64(new Uint8Array(content)), encoding: "arraybuffer" };
}
function encodeSnapshot(snapshot) {
  const { b64, encoding } = encodeContent(snapshot.content);
  return {
    snapshotB64: b64,
    snapshotEncoding: encoding,
    ...snapshot.preview !== undefined ? { snapshotPreview: snapshot.preview } : {}
  };
}

// src/resources/artifacts.ts
function encodePreview(p) {
  return {
    previewB64: encodeContent(p.content).b64,
    ...p.mime !== undefined ? { previewMime: p.mime } : {}
  };
}
async function nullIfNotFound(work) {
  try {
    return await work();
  } catch (err) {
    if (err instanceof NotFoundError)
      return null;
    throw err;
  }
}

class Artifacts {
  client;
  constructor(client) {
    this.client = client;
  }
  create(input) {
    const body = {
      kind: input.kind,
      title: input.title,
      content: input.content,
      text: input.text
    };
    if (input.projectId !== undefined)
      body.projectId = input.projectId;
    if (input.preview)
      Object.assign(body, encodePreview(input.preview));
    return this.client.request("/api/v1/artifacts", { method: "POST", body });
  }
  async list(options = {}) {
    const req = { method: "GET" };
    const query = {};
    if (options.projectId)
      query.projectId = options.projectId;
    if (options.kind)
      query.kind = options.kind;
    if (Object.keys(query).length)
      req.query = query;
    const { artifacts } = await this.client.request("/api/v1/artifacts", withSignal(req, options.signal));
    return artifacts;
  }
  get(id) {
    return this.client.request(`/api/v1/artifacts/${encodeURIComponent(id)}`, { method: "GET" });
  }
  addVersion(id, input) {
    const body = { content: input.content, text: input.text };
    if (input.preview)
      Object.assign(body, encodePreview(input.preview));
    return this.client.request(`/api/v1/artifacts/${encodeURIComponent(id)}/versions`, { method: "POST", body });
  }
  async getVersion(id, version) {
    return nullIfNotFound(async () => {
      const res = await this.client.request(`/api/v1/artifacts/${encodeURIComponent(id)}/versions/${version}`, { method: "GET" });
      return res.version;
    });
  }
  async previewUrl(id, version) {
    return nullIfNotFound(() => {
      const req = { method: "GET" };
      if (version !== undefined)
        req.query = { v: String(version) };
      return this.client.request(`/api/v1/artifacts/${encodeURIComponent(id)}/preview`, req);
    });
  }
  async resolveRef(ref) {
    const m = /^artifact:\/\/([^@/]+)(?:@(\d+))?$/.exec(ref.trim());
    if (!m || !m[1])
      return null;
    let id;
    try {
      id = decodeURIComponent(m[1]);
    } catch {
      return null;
    }
    return nullIfNotFound(async () => {
      if (m[2]) {
        const version = await this.getVersion(id, Number(m[2]));
        if (!version)
          return null;
        const { artifact: artifact2 } = await this.get(id);
        return { artifact: artifact2, version };
      }
      const { artifact, latest } = await this.get(id);
      return latest ? { artifact, version: latest } : null;
    });
  }
}
// src/resources/memory.ts
class Memory {
  client;
  constructor(client) {
    this.client = client;
  }
  async append(events, projectId) {
    const body = { events };
    if (projectId !== undefined)
      body.projectId = projectId;
    const res = await this.client.request("/api/v1/memory/events", {
      method: "POST",
      body
    });
    return res.events;
  }
  sync(options = {}) {
    const req = { method: "GET" };
    const query = {};
    if (options.since !== undefined)
      query.since = String(options.since);
    if (options.projectId)
      query.projectId = options.projectId;
    if (Object.keys(query).length)
      req.query = query;
    return this.client.request("/api/v1/memory/events", withSignal(req, options.signal));
  }
  async query(query, options = {}) {
    const body = { query };
    if (options.k !== undefined)
      body.k = options.k;
    if (options.projectId)
      body.projectId = options.projectId;
    if (options.hybrid)
      body.hybrid = true;
    const res = await this.client.request("/api/v1/memory/query", {
      method: "POST",
      body
    });
    return res.results;
  }
}
// src/resources/embeddings.ts
var DEFAULT_BATCH_SIZE = 96;

class Embeddings {
  client;
  constructor(client) {
    this.client = client;
  }
  create(params, options = {}) {
    const req = { method: "POST", body: params, idempotent: true };
    if (options.signal)
      req.signal = options.signal;
    if (options.cache)
      req.cache = true;
    return this.client.request("/api/v1/embeddings", req);
  }
  async createBatch(params, options = {}) {
    const inputs = params.input;
    if (inputs.length === 0) {
      throw new Error("embeddings.createBatch requires a non-empty input array");
    }
    const batchSize = Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE);
    const data = [];
    const usage = { prompt_tokens: 0, total_tokens: 0 };
    let model;
    for (let start = 0;start < inputs.length; start += batchSize) {
      const chunk = inputs.slice(start, start + batchSize);
      const res = await this.create({ ...params, input: chunk }, options);
      if (model === undefined)
        model = res.model;
      usage.prompt_tokens += res.usage.prompt_tokens;
      usage.total_tokens += res.usage.total_tokens;
      for (const item of res.data) {
        data.push({ ...item, index: start + item.index });
      }
    }
    return {
      object: "list",
      data,
      model: model ?? params.model,
      usage
    };
  }
}
// src/resources/decisions.ts
class Decisions {
  client;
  constructor(client) {
    this.client = client;
  }
  async decide(state, questions, options = {}) {
    const req = {
      method: "POST",
      idempotent: true,
      body: { state, questions, ...options.model ? { model: options.model } : {} }
    };
    if (options.signal)
      req.signal = options.signal;
    const res = await this.client.request("/api/v1/decisions", req);
    for (const a of Object.values(res.answers ?? {})) {
      if (typeof a.confidence !== "number") {
        a.confidence = typeof a.noul === "number" ? Math.abs(a.noul - 0.5) * 2 : 0;
      }
    }
    return res;
  }
}
function confident(answer, threshold = 0.8) {
  return !!answer && answer.confidence >= threshold;
}
// src/core/_internal/progress.ts
function safeEmit(listener, loaded, total) {
  if (!listener)
    return;
  try {
    listener({
      loaded,
      total,
      percent: total > 0 ? Math.floor(loaded / total * 100) : 0
    });
  } catch {}
}

// src/resources/_internal/chunkedUpload.ts
var CHUNKED_UPLOAD_THRESHOLD = 5 * 1024 * 1024;
var PER_CHUNK_RETRIES = 6;
var RETRY_BASE_MS = 250;
var RETRY_CAP_MS = 5000;
function isRetryable(err) {
  if (!(err instanceof UnifiedAIError))
    return true;
  const status = err.status;
  if (status === undefined || status === 408 || status === 429)
    return true;
  return status >= 500 && status < 600;
}
async function putChunkWithRetry(client, uploadId, index, bytes, signal) {
  for (let attempt2 = 0;; attempt2++) {
    if (signal?.aborted) {
      throw new UnifiedError("aborted", "files.create aborted between chunk attempts");
    }
    try {
      return await client.request(`${sessionPath(uploadId)}/chunks/${index}`, {
        method: "PUT",
        body: bytes,
        contentType: "application/octet-stream",
        retry: false,
        ...signal && { signal }
      });
    } catch (err) {
      if (!isRetryable(err) || attempt2 === PER_CHUNK_RETRIES)
        throw err;
      await sleep(Math.min(RETRY_BASE_MS * 2 ** attempt2, RETRY_CAP_MS), signal, () => new UnifiedError("aborted", "files.create aborted during chunk retry backoff"));
    }
  }
}
function sessionPath(uploadId) {
  return `/api/v1/files/uploads/${encodeURIComponent(uploadId)}`;
}
function chunkCount(totalBytes, chunkSize) {
  return totalBytes === 0 ? 0 : Math.ceil(totalBytes / chunkSize);
}
async function persist(opts, uploadId) {
  if (!opts.onPersistUploadId)
    return false;
  try {
    await opts.onPersistUploadId(uploadId);
    return true;
  } catch {
    return false;
  }
}
async function performChunkedUpload(client, opts) {
  if (opts.signal?.aborted) {
    throw new UnifiedError("aborted", "files.create aborted before chunked upload began");
  }
  const totalBytes = opts.blob.size;
  const once = { retry: false, ...opts.signal && { signal: opts.signal } };
  let uploadId;
  let chunkSize;
  let receivedChunks = new Set;
  let needsClearOnAbort = false;
  try {
    if (opts.resumeFrom) {
      needsClearOnAbort = true;
      const state = await client.request(sessionPath(opts.resumeFrom), { method: "GET", ...once });
      if (state.total_bytes !== totalBytes) {
        throw new UnifiedError("invalid_input", `resume session expected ${state.total_bytes} bytes; current payload is ${totalBytes}`);
      }
      if (state.mime_type !== opts.mimeType) {
        throw new UnifiedError("invalid_input", `resume session has mime_type ${state.mime_type}; current payload is ${opts.mimeType} (different file?)`);
      }
      if (state.filename !== opts.filename) {
        throw new UnifiedError("invalid_input", `resume session has filename ${state.filename}; current payload is ${opts.filename} (different file?)`);
      }
      uploadId = state.upload_id;
      chunkSize = state.chunk_size;
      const expectedTotalChunks = chunkCount(totalBytes, chunkSize);
      if (totalBytes > 0) {
        for (const idx of state.received_chunks) {
          if (!Number.isInteger(idx) || idx < 0 || idx >= expectedTotalChunks) {
            throw new UnifiedError("invalid_input", `resume session has chunk index ${idx} out of range [0, ${expectedTotalChunks}) — server may have changed chunk_size between init and resume`);
          }
        }
      }
      receivedChunks = new Set(state.received_chunks);
    } else {
      const init = await client.request("/api/v1/files/uploads", {
        method: "POST",
        body: {
          filename: opts.filename,
          mime_type: opts.mimeType,
          total_bytes: totalBytes,
          ...opts.purpose ? { purpose: opts.purpose } : {}
        },
        ...once
      });
      uploadId = init.upload_id;
      chunkSize = init.chunk_size;
      needsClearOnAbort = await persist(opts, uploadId);
    }
    const totalChunks = chunkCount(totalBytes, chunkSize);
    safeEmit(opts.onProgress, 0, totalBytes);
    let loaded = 0;
    for (const idx of receivedChunks) {
      const isLast = idx === totalChunks - 1;
      loaded += isLast ? totalBytes - chunkSize * idx : chunkSize;
    }
    if (loaded > 0)
      safeEmit(opts.onProgress, loaded, totalBytes);
    for (let i = 0;i < totalChunks; i++) {
      if (receivedChunks.has(i))
        continue;
      if (opts.signal?.aborted) {
        throw new UnifiedError("aborted", "files.create aborted between chunks");
      }
      const start = i * chunkSize;
      const end = Math.min(start + chunkSize, totalBytes);
      const chunkBytes = new Uint8Array(await opts.blob.slice(start, end).arrayBuffer());
      await putChunkWithRetry(client, uploadId, i, chunkBytes, opts.signal);
      loaded += chunkBytes.byteLength;
      safeEmit(opts.onProgress, loaded, totalBytes);
    }
    const file = await client.request(`${sessionPath(uploadId)}/complete`, {
      method: "POST",
      ...once
    });
    await persist(opts, null);
    return file;
  } catch (err) {
    const isAborted = err instanceof UnifiedError && err.code === "aborted" || err instanceof Error && err.name === "AbortError" || opts.signal?.aborted === true;
    if (isAborted && needsClearOnAbort)
      await persist(opts, null);
    throw err;
  }
}

// src/resources/_internal/contentDisposition.ts
function parseContentDispositionFilename(header) {
  if (!header)
    return;
  const extended = /filename\*\s*=\s*([^']+)'([^']*)'([^;]+)/i.exec(header);
  if (extended) {
    const value = extended[3]?.trim();
    if (value) {
      try {
        return decodeURIComponent(value);
      } catch {}
    }
  }
  const legacy = /(?:^|;)\s*filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;\s]+))/i.exec(header);
  if (legacy) {
    const raw = legacy[1] ?? legacy[2];
    if (raw)
      return raw.replace(/\\(.)/g, "$1");
  }
  return;
}

// src/resources/_internal/mime.ts
var MAGIC = [
  { mime: "image/png", bytes: [137, 80, 78, 71, 13, 10, 26, 10] },
  { mime: "image/jpeg", bytes: [255, 216, 255] },
  { mime: "image/gif", bytes: [71, 73, 70, 56] },
  { mime: "application/pdf", bytes: [37, 80, 68, 70] },
  { mime: "audio/mpeg", bytes: [73, 68, 51] },
  { mime: "audio/mpeg", bytes: [255, 251] },
  { mime: "audio/mpeg", bytes: [255, 243] },
  { mime: "audio/mpeg", bytes: [255, 242] },
  { mime: "video/webm", bytes: [26, 69, 223, 163] }
];
var RIFF = [82, 73, 70, 70];
var WEBP_FORM = [87, 69, 66, 80];
var WAVE_FORM = [87, 65, 86, 69];
var FTYP = [102, 116, 121, 112];
var MP4_BRANDS = new Set(["mp41", "mp42", "isom", "iso2", "avc1", "dash"]);
var M4A_BRANDS = new Set(["M4A ", "M4B "]);
var MOV_BRANDS = new Set(["qt  "]);
var EXT_MIME = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  pdf: "application/pdf",
  wav: "audio/wav",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm"
};
function sniffMime(bytes) {
  for (const m of MAGIC) {
    if (matchMagic(bytes, m.bytes, m.offset ?? 0))
      return m.mime;
  }
  if (matchMagic(bytes, RIFF, 0)) {
    if (matchMagic(bytes, WEBP_FORM, 8))
      return "image/webp";
    if (matchMagic(bytes, WAVE_FORM, 8))
      return "audio/wav";
  }
  if (matchMagic(bytes, FTYP, 4) && bytes.length >= 12) {
    const brand = String.fromCharCode(bytes[8] ?? 0, bytes[9] ?? 0, bytes[10] ?? 0, bytes[11] ?? 0);
    if (M4A_BRANDS.has(brand))
      return "audio/mp4";
    if (MOV_BRANDS.has(brand))
      return "video/quicktime";
    if (MP4_BRANDS.has(brand))
      return "video/mp4";
    return "video/mp4";
  }
  return null;
}
function detectMime(source, bytes) {
  if (typeof Blob !== "undefined" && source instanceof Blob && source.type)
    return source.type;
  if (typeof source === "object" && source !== null && typeof source.arrayBuffer === "function") {
    const t = source.type;
    if (typeof t === "string" && t.length > 0)
      return t;
  }
  const fname = filenameOf(source);
  if (fname) {
    const ext = fname.split(".").pop()?.toLowerCase();
    if (ext && EXT_MIME[ext])
      return EXT_MIME[ext];
  }
  return sniffMime(bytes);
}
function isBlobLike(source) {
  return typeof source === "object" && source !== null && typeof source.arrayBuffer === "function" && typeof source.size === "number";
}
function matchMagic(bytes, sig, offset) {
  if (bytes.length < offset + sig.length)
    return false;
  for (let i = 0;i < sig.length; i++)
    if (bytes[offset + i] !== sig[i])
      return false;
  return true;
}
function filenameOf(source) {
  if (source === null || source === undefined)
    return;
  if (typeof source !== "object")
    return;
  const n = source.name;
  return typeof n === "string" ? n : undefined;
}

// src/resources/files.ts
function inputError(message) {
  return new UnifiedError("invalid_input", message);
}
var DEFAULT_CT = "application/octet-stream";
var EXT_FOR_MIME = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif"
};
function defaultFilenameFor(mime) {
  const ext = mime ? EXT_FOR_MIME[mime] : undefined;
  return ext ? `upload${ext}` : "upload";
}
var UNSUPPORTED_SOURCE = "unsupported file source; expected Blob/File/Buffer/Uint8Array/ArrayBuffer or a base64 data URL";
var HELPER_SHAPES = {
  fileId: "files.upload does not accept `{ fileId }` — a fileId is the OUTPUT of upload. Pass it directly to images.edit / responses.create / chat.completions.create instead.",
  url: "files.upload does not accept `{ url }` — hosted URLs cannot be re-uploaded. Fetch the bytes yourself (`await (await fetch(url)).blob()`) and pass the Blob.",
  data: "files.upload does not accept `{ data, mimeType }` — pass a base64 data URL string (`data:<mime>;base64,<payload>`) or decode the bytes yourself."
};
function rejectHelperShape(source) {
  const s = source;
  const hits = ["fileId", "url", "data"].filter((key) => typeof s[key] === "string");
  if (hits.length > 1) {
    throw inputError(`files.upload source has overlapping transports (${hits.join(", ")}); pass a single Blob/Buffer/Uint8Array/ArrayBuffer or base64 data URL`);
  }
  const [hit] = hits;
  if (hit)
    throw inputError(HELPER_SHAPES[hit]);
}
function named(blob, mime, opts, sourceName) {
  return { blob, filename: opts.filename || sourceName || defaultFilenameFor(mime) };
}
async function normalise(source, opts) {
  if (typeof source === "string") {
    if (!source.startsWith("data:")) {
      throw inputError("string source must be a base64 data URL. Hosted URLs and raw base64 cannot be uploaded directly; " + "fetch the bytes yourself and pass a Blob/Uint8Array.");
    }
    const comma = source.indexOf(",");
    if (comma < 0)
      throw inputError("malformed data URL (missing comma)");
    const meta = source.slice(5, comma);
    if (!/;base64(?:;|$)/i.test(meta)) {
      throw inputError("data URL must be base64-encoded (data:<mime>;base64,<payload>)");
    }
    const bytes = base64ToBytes(source.slice(comma + 1));
    const mime = opts.contentType || meta.split(";")[0] || sniffMime(bytes) || DEFAULT_CT;
    return named(new Blob([bytes], { type: mime }), mime, opts);
  }
  if (typeof Response !== "undefined" && source instanceof Response) {
    throw inputError("fetch Response is not a supported file source. Convert it first via `await res.blob()`.");
  }
  if (typeof Request !== "undefined" && source instanceof Request) {
    throw inputError("fetch Request is not a supported file source. Pass the underlying body bytes or a Blob.");
  }
  if (source instanceof Uint8Array || source instanceof ArrayBuffer) {
    const view = source instanceof Uint8Array ? source : new Uint8Array(source);
    const mime = opts.contentType || sniffMime(view) || DEFAULT_CT;
    return named(new Blob([source], { type: mime }), mime, opts);
  }
  if (typeof Blob !== "undefined" && source instanceof Blob) {
    const sourceType = source.type || "";
    let mime = opts.contentType || sourceType;
    let blob = source;
    if (!mime) {
      const bytes = new Uint8Array(await source.arrayBuffer());
      mime = sniffMime(bytes) || DEFAULT_CT;
      blob = new Blob([bytes], { type: mime });
    } else if (mime !== sourceType) {
      blob = new Blob([source], { type: mime });
    }
    return named(blob, mime, opts, filenameOf(source));
  }
  if (typeof source === "object" && source !== null) {
    rejectHelperShape(source);
    if (isBlobLike(source)) {
      const s = source;
      const buf = await source.arrayBuffer();
      const sourceType = typeof s.type === "string" ? s.type : "";
      const mime = opts.contentType || sourceType || sniffMime(new Uint8Array(buf)) || DEFAULT_CT;
      return named(new Blob([buf], { type: mime }), mime, opts, filenameOf(source));
    }
  }
  throw inputError(UNSUPPORTED_SOURCE);
}
function throwIfAborted(signal, method) {
  if (signal?.aborted) {
    throw new UnifiedError("aborted", `files.${method} aborted before request was sent`);
  }
}
function filePath(method, id) {
  if (!id)
    throw new UnifiedError("invalid_input", `files.${method} requires a non-empty id`);
  return `/api/v1/files/${encodeURIComponent(id)}`;
}
function postForm(core, path, form, options) {
  const req = withSignal({ method: "POST", body: form }, options.signal);
  if (options.onProgress)
    req.onUploadProgress = options.onProgress;
  return core.request(path, req);
}

class Files {
  client;
  constructor(client) {
    this.client = client;
  }
  async upload(source, options = {}) {
    throwIfAborted(options.signal, "upload");
    const { blob, filename } = await normalise(source, options);
    throwIfAborted(options.signal, "upload");
    const form = new FormData;
    form.append("file", blob, filename);
    return postForm(this.client, "/api/v1/images/uploads", form, options);
  }
  async create(source, options = {}) {
    throwIfAborted(options.signal, "create");
    const { blob, filename } = await normalise(source, options);
    throwIfAborted(options.signal, "create");
    const threshold = options.chunkedUploadThreshold ?? CHUNKED_UPLOAD_THRESHOLD;
    if (options.resumeFrom || blob.size > threshold) {
      return performChunkedUpload(this.client, {
        blob,
        filename,
        mimeType: blob.type || DEFAULT_CT,
        purpose: options.purpose,
        resumeFrom: options.resumeFrom,
        onProgress: options.onProgress,
        onPersistUploadId: options.onPersistUploadId,
        signal: options.signal
      });
    }
    const form = new FormData;
    form.append("file", blob, filename);
    if (options.purpose)
      form.append("purpose", options.purpose);
    return postForm(this.client, "/api/v1/files", form, options);
  }
  async list(options = {}) {
    return this.client.request("/api/v1/files", withSignal({ method: "GET" }, options.signal));
  }
  async retrieve(id, options = {}) {
    return this.client.request(filePath("retrieve", id), withSignal({ method: "GET" }, options.signal));
  }
  async del(id, options = {}) {
    return this.client.request(filePath("del", id), withSignal({ method: "DELETE" }, options.signal));
  }
  async content(id, options = {}) {
    const { bytes, contentType, headers } = await this.client.requestBinary(`${filePath("content", id)}/content`, withSignal({ method: "GET" }, options.signal));
    const filename = parseContentDispositionFilename(headers["content-disposition"]);
    return filename ? { bytes, contentType, filename } : { bytes, contentType };
  }
}
// src/resources/_kv/namespace.ts
class BackendResolver {
  injected;
  serverCapable;
  createCloud;
  cloud = null;
  constructor(injected, serverCapable, createCloud) {
    this.injected = injected;
    this.serverCapable = serverCapable;
    this.createCloud = createCloud;
  }
  resolve() {
    const inj = this.injected();
    if (inj)
      return inj;
    if (this.serverCapable()) {
      this.cloud ??= this.createCloud();
      return this.cloud;
    }
    return null;
  }
  available() {
    const b = this.resolve();
    return !!b && b.available();
  }
}
function deriveNamespace(clientAppId, targetAppId, requestedMode) {
  const own = (clientAppId || "").trim() || "default";
  const id = targetAppId?.trim() || own;
  const crossApp = id !== own;
  return { id, mode: requestedMode ?? (crossApp ? "read" : "readwrite") };
}
function requireAvailableBackend(backend, subsystem) {
  if (!backend || !backend.available()) {
    throw subsystemError(`${subsystem}_unavailable`, `no ${subsystem} backend is available in this runtime`);
  }
  return backend;
}
function assertWritableNamespace(mode, ns, subsystem) {
  if (mode === "read") {
    throw subsystemError(`${subsystem}_read_only`, `namespace "${ns}" is read-only`);
  }
}

// src/resources/fs/cloud.ts
class CloudFsBackend {
  client;
  name = "cloud-fs";
  constructor(client) {
    this.client = client;
  }
  post(path, body) {
    return this.client.request(`/api/v1/fs${path}`, { method: "POST", body });
  }
  available() {
    return true;
  }
  async read(ns, path) {
    const { blobB64 } = await this.post("/read", { ns, path });
    return blobB64 ? base64ToBytes(blobB64) : null;
  }
  async write(req) {
    await this.post("/write", {
      ns: req.ns,
      path: req.path,
      blobB64: bytesToBase64(req.bytes)
    });
  }
  async list(ns, prefix) {
    const { entries } = await this.post("/list", {
      ns,
      prefix: prefix ?? null
    });
    return entries;
  }
  async stat(ns, path) {
    const { stat } = await this.post("/stat", { ns, path });
    return stat;
  }
  async delete(ns, path) {
    const { deleted } = await this.post("/delete", { ns, path });
    return deleted;
  }
}

// src/resources/fs/errors.ts
var fsError = subsystemError;

// src/resources/fs/path.ts
function normalizeRelPath(input) {
  if (typeof input !== "string" || input.trim() === "") {
    throw fsError("invalid_path", "path must be a non-empty string");
  }
  const raw = input.replace(/\\/g, "/");
  if (raw.startsWith("/")) {
    throw fsError("invalid_path", `path must be relative, got "${input}"`);
  }
  if (/^[a-zA-Z]:/.test(raw)) {
    throw fsError("invalid_path", `path must not be absolute, got "${input}"`);
  }
  const out = [];
  for (const seg of raw.split("/")) {
    if (seg === "" || seg === ".")
      continue;
    if (seg === "..") {
      if (out.length === 0) {
        throw fsError("invalid_path", `path escapes the namespace root: "${input}"`);
      }
      out.pop();
      continue;
    }
    out.push(seg);
  }
  if (out.length === 0) {
    throw fsError("invalid_path", `path resolves to the namespace root: "${input}"`);
  }
  return out.join("/");
}
function normalizePrefix(input) {
  if (input === undefined || input === "" || input === "/" || input === ".")
    return "";
  return normalizeRelPath(input);
}
function normalizeNs(input) {
  const ns = (input ?? "").trim();
  if (ns === "")
    return "default";
  if (ns === "." || ns === ".." || !/^[A-Za-z0-9._-]+$/.test(ns)) {
    throw fsError("invalid_input", `invalid namespace: ${JSON.stringify(input)}`);
  }
  return ns.toLowerCase();
}

// src/resources/fs/fs.ts
var utf8Encoder = new TextEncoder;
var utf8Decoder = new TextDecoder;

class FsNamespaceImpl {
  backend;
  id;
  mode;
  constructor(backend, id, mode) {
    this.backend = backend;
    this.id = id;
    this.mode = mode;
  }
  requireBackend() {
    return requireAvailableBackend(this.backend, "fs");
  }
  assertWritable() {
    assertWritableNamespace(this.mode, this.id, "fs");
  }
  async read(path) {
    return utf8Decoder.decode(await this.readBytes(path));
  }
  async readBytes(path) {
    const backend = this.requireBackend();
    const rel = normalizeRelPath(path);
    const bytes = await backend.read(this.id, rel);
    if (bytes === null)
      throw fsError("not_found", `no such file: "${rel}"`);
    return bytes;
  }
  async write(path, content) {
    this.assertWritable();
    const backend = this.requireBackend();
    const rel = normalizeRelPath(path);
    const bytes = typeof content === "string" ? utf8Encoder.encode(content) : content;
    await backend.write({ ns: this.id, path: rel, bytes });
  }
  async edit(path, oldString, newString) {
    this.assertWritable();
    const backend = this.requireBackend();
    const rel = normalizeRelPath(path);
    const existing = await backend.read(this.id, rel);
    if (existing === null)
      throw fsError("edit_not_found", `no such file: "${rel}"`);
    const text = utf8Decoder.decode(existing);
    const first = text.indexOf(oldString);
    if (first === -1) {
      throw fsError("edit_not_found", `old_string not found in "${rel}"`);
    }
    if (oldString && text.indexOf(oldString, first + oldString.length) !== -1) {
      throw fsError("edit_not_unique", `old_string is not unique in "${rel}"; include more surrounding context`);
    }
    const next = text.slice(0, first) + newString + text.slice(first + oldString.length);
    await backend.write({ ns: this.id, path: rel, bytes: utf8Encoder.encode(next) });
  }
  async list(opts = {}) {
    const backend = this.requireBackend();
    const prefix = normalizePrefix(opts.prefix);
    const entries = await backend.list(this.id, prefix || undefined);
    entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    return entries;
  }
  async exists(path) {
    return await this.stat(path) !== null;
  }
  async stat(path) {
    const backend = this.requireBackend();
    const rel = normalizeRelPath(path);
    return backend.stat(this.id, rel);
  }
  async delete(path) {
    this.assertWritable();
    const backend = this.requireBackend();
    const rel = normalizeRelPath(path);
    return backend.delete(this.id, rel);
  }
}

class Fs {
  client;
  resolver;
  constructor(client) {
    this.client = client;
    this.resolver = new BackendResolver(() => client.fsBackend, () => client.serverCapable, () => new CloudFsBackend(client));
  }
  available() {
    return this.resolver.available();
  }
  namespace(appId, opts = {}) {
    const { id, mode } = deriveNamespace(this.client.appId, appId, opts.mode);
    return new FsNamespaceImpl(this.resolver.resolve(), id, mode);
  }
}
// src/resources/helpers.ts
function inputError2(message) {
  return new UnifiedError("invalid_input", message);
}
async function normaliseSource(source, opts) {
  const reference = (key, value, mimeType) => ({
    [key]: value,
    mimeType: opts.mimeType ?? mimeType,
    filename: opts.filename
  });
  if (typeof source === "string") {
    if (isDataUrl(source)) {
      if (!isBase64DataUrl(source)) {
        throw inputError2("data URL must be base64-encoded (data:<mime>;base64,<payload>). " + "URL-encoded data URLs are not supported.");
      }
      return reference("url", source, mimeFromDataUrl(source));
    }
    if (/^(?:https?|gs):\/\//.test(source))
      return reference("url", source, undefined);
    throw inputError2("string source must be an http(s) URL, data URL, or gs:// URL. " + "Pass raw base64 as `{ data, mimeType }` instead.");
  }
  if (typeof Response !== "undefined" && source instanceof Response) {
    throw inputError2("fetch Response is not a supported multimodal source. Convert it first " + "via `await res.blob()` or `new Uint8Array(await res.arrayBuffer())`.");
  }
  if (typeof Request !== "undefined" && source instanceof Request) {
    throw inputError2("fetch Request is not a supported multimodal source. Pass the underlying " + "URL string or body bytes instead.");
  }
  if (typeof source === "object" && source !== null && !isBinaryLike(source)) {
    const s = source;
    const hits = ["fileId", "url", "data"].filter((key) => typeof s[key] === "string");
    if (hits.length > 1) {
      throw inputError2(`multimodal source has overlapping transports (${hits.join(", ")}); set exactly one of fileId / url / data`);
    }
    const [hit] = hits;
    if (!hit) {
      throw inputError2("multimodal object source must set one of `fileId`, `url`, or `data` (with `mimeType`)");
    }
    if (hit !== "data")
      return reference(hit, s[hit], s.mimeType);
    if (typeof s.mimeType !== "string") {
      throw inputError2("raw base64 source requires `mimeType` (got `{ data }` without `mimeType`)");
    }
    return reference("base64", s.data, s.mimeType);
  }
  const bytes = await toBytes(source);
  const mime = opts.mimeType ?? detectMime(source, bytes) ?? undefined;
  return {
    base64: bytesToBase64(bytes),
    mimeType: mime,
    filename: opts.filename ?? filenameOf(source)
  };
}
function isBinaryLike(s) {
  return s instanceof Uint8Array || s instanceof ArrayBuffer || isBlobLike(s);
}
async function toBytes(source) {
  if (source instanceof Uint8Array)
    return source;
  if (source instanceof ArrayBuffer)
    return new Uint8Array(source);
  if (isBlobLike(source))
    return new Uint8Array(await source.arrayBuffer());
  throw inputError2("unsupported multimodal source; expected Blob/File/Buffer/Uint8Array/ArrayBuffer");
}
function isDataUrl(s) {
  return s.startsWith("data:");
}
function isBase64DataUrl(s) {
  if (!isDataUrl(s))
    return false;
  const i = s.indexOf(",");
  if (i < 0)
    return false;
  return /;base64(?:;|$)/i.test(s.slice(5, i));
}
function mimeFromDataUrl(s) {
  return s.match(/^data:([^;,]+)[;,]/)?.[1];
}
function hostedUrl(n) {
  return n.url && !isDataUrl(n.url) ? n.url : undefined;
}
var DEFAULT_MIME = {
  image: "application/octet-stream",
  audio: "audio/mpeg",
  video: "video/mp4",
  file: "application/octet-stream"
};
function dataUrlFor(n, kind) {
  if (n.url)
    return n.url;
  if (n.base64 === undefined) {
    throw inputError2(`cannot build ${kind} part: source had no bytes or URL`);
  }
  return `data:${n.mimeType ?? DEFAULT_MIME[kind]};base64,${n.base64}`;
}
async function toChatImagePart(source, opts = {}) {
  const n = await normaliseSource(source, opts);
  if (n.fileId) {
    throw inputError2("chat.completions image_url does not accept file_id. Use sdk.helpers.toResponsesImagePart " + "or sdk.helpers.toChatFilePart instead.");
  }
  const part = { type: "image_url", image_url: { url: dataUrlFor(n, "image") } };
  if (opts.detail)
    part.image_url.detail = opts.detail;
  return part;
}
async function toChatAudioPart(source, opts = {}) {
  const n = await normaliseSource(source, opts);
  if (n.fileId || n.url) {
    throw inputError2("chat.completions input_audio requires inline base64. Use a Blob/Buffer/Uint8Array, " + "or for hosted audio use sdk.helpers.toChatFilePart.");
  }
  if (n.base64 === undefined) {
    throw inputError2("audio part requires bytes");
  }
  const format = opts.format ?? formatFromMime(n.mimeType);
  if (!format) {
    throw inputError2("audio format could not be inferred; pass `{ format: 'wav' | 'mp3' }`");
  }
  return { type: "input_audio", input_audio: { data: n.base64, format } };
}
async function toChatVideoPart(source, opts = {}) {
  const n = await normaliseSource(source, opts);
  if (n.fileId) {
    throw inputError2("chat.completions video_url does not accept file_id. Use sdk.helpers.toChatFilePart instead.");
  }
  return { type: "video_url", video_url: { url: dataUrlFor(n, "video") } };
}
async function toChatFilePart(source, opts = {}) {
  const n = await normaliseSource(source, opts);
  const file = {};
  const url = hostedUrl(n);
  if (n.fileId)
    file.file_id = n.fileId;
  else if (url)
    file.file_url = url;
  else
    file.file_data = dataUrlFor(n, "file");
  if (n.filename)
    file.filename = n.filename;
  return { type: "file", file };
}
async function toResponsesImagePart(source, opts = {}) {
  const n = await normaliseSource(source, opts);
  const part = { type: "input_image" };
  if (n.fileId)
    part.file_id = n.fileId;
  else
    part.image_url = dataUrlFor(n, "image");
  if (opts.detail)
    part.detail = opts.detail;
  return part;
}
async function toResponsesAudioPart(source, opts = {}) {
  const { input_audio } = await toChatAudioPart(source, opts);
  return { type: "input_audio", input_audio };
}
async function toResponsesVideoPart(source, opts = {}) {
  const n = await normaliseSource(source, opts);
  const part = { type: "input_video" };
  const url = hostedUrl(n);
  if (n.fileId)
    part.file_id = n.fileId;
  else if (url)
    part.video_url = url;
  else
    part.file_data = dataUrlFor(n, "video");
  return part;
}
async function toResponsesFilePart(source, opts = {}) {
  const n = await normaliseSource(source, opts);
  const part = { type: "input_file" };
  const url = hostedUrl(n);
  if (n.fileId)
    part.file_id = n.fileId;
  else if (url)
    part.file_url = url;
  else
    part.file_data = dataUrlFor(n, "file");
  if (n.filename)
    part.filename = n.filename;
  return part;
}
var ANTHROPIC_IMAGE_MIME = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp"
]);
async function toMessagesImagePart(source, opts = {}) {
  const n = await normaliseSource(source, opts);
  if (n.fileId)
    return { type: "image", source: { type: "file", file_id: n.fileId } };
  const url = hostedUrl(n);
  if (url)
    return { type: "image", source: { type: "url", url } };
  const data = n.base64 ?? base64FromDataUrl(n.url);
  const mime = n.mimeType ?? mimeFromDataUrl(n.url ?? "");
  if (!mime || !ANTHROPIC_IMAGE_MIME.has(mime)) {
    throw inputError2(`messages image requires media_type in ${[...ANTHROPIC_IMAGE_MIME].join(", ")}; got ${mime ?? "<unknown>"}`);
  }
  if (!data) {
    throw inputError2("messages image requires base64 data");
  }
  return { type: "image", source: { type: "base64", media_type: mime, data } };
}
async function toMessagesDocumentPart(source, opts = {}) {
  const n = await normaliseSource(source, opts);
  if (n.fileId)
    return { type: "document", source: { type: "file", file_id: n.fileId } };
  const url = hostedUrl(n);
  if (url)
    return { type: "document", source: { type: "url", url } };
  const data = n.base64 ?? base64FromDataUrl(n.url);
  const mime = n.mimeType ?? mimeFromDataUrl(n.url ?? "");
  if (mime !== "application/pdf") {
    throw inputError2(`messages document requires application/pdf; got ${mime ?? "<unknown>"}`);
  }
  if (!data) {
    throw inputError2("messages document requires base64 data");
  }
  return { type: "document", source: { type: "base64", media_type: "application/pdf", data } };
}
function base64FromDataUrl(url) {
  if (!url || !isBase64DataUrl(url))
    return;
  const i = url.indexOf(",");
  return url.slice(i + 1);
}
function formatFromMime(mime) {
  if (!mime)
    return;
  if (mime === "audio/wav" || mime === "audio/x-wav")
    return "wav";
  if (mime === "audio/mpeg" || mime === "audio/mp3")
    return "mp3";
  return;
}

class Helpers {
  toImagePart(source, opts) {
    return toChatImagePart(source, opts);
  }
  toAudioPart(source, opts) {
    return toChatAudioPart(source, opts);
  }
  toVideoPart(source, opts) {
    return toChatVideoPart(source, opts);
  }
  toFilePart(source, opts) {
    return toChatFilePart(source, opts);
  }
  toChatImagePart(source, opts) {
    return toChatImagePart(source, opts);
  }
  toChatAudioPart(source, opts) {
    return toChatAudioPart(source, opts);
  }
  toChatVideoPart(source, opts) {
    return toChatVideoPart(source, opts);
  }
  toChatFilePart(source, opts) {
    return toChatFilePart(source, opts);
  }
  toResponsesImagePart(source, opts) {
    return toResponsesImagePart(source, opts);
  }
  toResponsesAudioPart(source, opts) {
    return toResponsesAudioPart(source, opts);
  }
  toResponsesVideoPart(source, opts) {
    return toResponsesVideoPart(source, opts);
  }
  toResponsesFilePart(source, opts) {
    return toResponsesFilePart(source, opts);
  }
  toMessagesImagePart(source, opts) {
    return toMessagesImagePart(source, opts);
  }
  toMessagesDocumentPart(source, opts) {
    return toMessagesDocumentPart(source, opts);
  }
}
// src/resources/images.ts
class Images {
  client;
  constructor(client) {
    this.client = client;
  }
  generate(params, options = {}) {
    const req = withSignal({ method: "POST", body: params }, options.signal);
    if (options.cache)
      req.cache = true;
    return this.client.request("/api/v1/images/generations", req);
  }
  edit(params, options = {}) {
    return this.client.request("/api/v1/images/edits", withSignal({ method: "POST", body: params }, options.signal));
  }
  upload(params, options = {}) {
    const form = new FormData;
    form.append("file", params.file, params.filename || "image.png");
    return this.client.request("/api/v1/images/uploads", withSignal({ method: "POST", body: form }, options.signal));
  }
  createVariation(params, options = {}) {
    const form = new FormData;
    form.append("image", params.image, params.filename ?? "image.png");
    appendDefined(form, params, ["n", "size", "response_format", "user", "conversation_id"]);
    return this.client.request("/api/v1/images/variations", withSignal({ method: "POST", body: form }, options.signal));
  }
}
// src/resources/messages.ts
class MessageStream extends UnifiedStream {
  finalPromise = null;
  finalMessage() {
    this.finalPromise ??= aggregateFinalMessage(this);
    return this.finalPromise;
  }
}
async function aggregateFinalMessage(stream) {
  let message = null;
  const partialJson = {};
  for await (const ev of stream) {
    if (ev.type === "message_start") {
      const m = ev.message;
      message = {
        id: m.id,
        type: "message",
        role: m.role,
        model: m.model,
        content: [],
        stop_reason: m.stop_reason ?? null,
        stop_sequence: m.stop_sequence ?? null,
        usage: {
          input_tokens: m.usage?.input_tokens ?? 0,
          output_tokens: m.usage?.output_tokens ?? 0
        }
      };
      continue;
    }
    if (!message)
      continue;
    switch (ev.type) {
      case "content_block_start": {
        const block = JSON.parse(JSON.stringify(ev.content_block));
        if (block.type === "tool_use") {
          block.input = block.input ?? {};
          partialJson[ev.index] = "";
        }
        message.content[ev.index] = block;
        break;
      }
      case "content_block_delta": {
        const block = message.content[ev.index];
        if (!block)
          break;
        const d = ev.delta;
        if (d.type === "text_delta" && block.type === "text") {
          block.text += d.text;
        } else if (d.type === "input_json_delta" && block.type === "tool_use") {
          partialJson[ev.index] = (partialJson[ev.index] ?? "") + d.partial_json;
        } else if (d.type === "thinking_delta" && block.type === "thinking") {
          block.thinking += d.thinking;
        } else if (d.type === "signature_delta" && block.type === "thinking") {
          block.signature = d.signature;
        }
        break;
      }
      case "content_block_stop": {
        const block = message.content[ev.index];
        if (block?.type === "tool_use") {
          const raw = partialJson[ev.index];
          if (raw) {
            try {
              block.input = JSON.parse(raw);
            } catch {}
          }
          delete partialJson[ev.index];
        }
        break;
      }
      case "message_delta": {
        if (ev.delta.stop_reason !== undefined)
          message.stop_reason = ev.delta.stop_reason;
        if (ev.delta.stop_sequence !== undefined)
          message.stop_sequence = ev.delta.stop_sequence;
        if (ev.usage?.output_tokens !== undefined) {
          message.usage.output_tokens = ev.usage.output_tokens;
        }
        break;
      }
    }
  }
  if (!message) {
    throw new UnifiedAIError("request_failed", "messages stream ended before message_start", 0, null);
  }
  return message;
}

class Messages {
  client;
  constructor(client) {
    this.client = client;
  }
  create(params, options = {}) {
    if (params.stream) {
      return this.createStream(params, options);
    }
    return this.client.request("/v1/messages", withSignal(generationPost(this.client, params), options.signal));
  }
  createStream(params, options) {
    let inputTokens = 0;
    return createSSEStream({
      client: this.client,
      path: "/v1/messages",
      params,
      signal: options.signal,
      streamClass: MessageStream,
      interpret: (parsed, eventName) => {
        const type = frameType(parsed, eventName);
        if (!type)
          return null;
        if (type === "error") {
          const err = parsed.error ?? parsed;
          throw new UnifiedAIError("request_failed", `messages stream error: ${err.message ?? "unknown"}`, 0, parsed);
        }
        return {
          event: { ...parsed, type },
          terminal: type === "message_stop"
        };
      },
      usage: (ev) => {
        if (ev.type === "message_start") {
          const u = ev.message?.usage;
          if (u)
            inputTokens = u.input_tokens ?? 0;
          return null;
        }
        if (ev.type === "message_delta") {
          const out = ev.usage?.output_tokens ?? 0;
          return streamUsage(inputTokens, out);
        }
        return null;
      }
    });
  }
}
// src/resources/models.ts
class Models {
  client;
  constructor(client) {
    this.client = client;
  }
  list(options = {}) {
    const path = options.include?.length ? `/api/v1/models?include=${encodeURIComponent(options.include.join(","))}` : "/api/v1/models";
    return this.client.request(path, withSignal({ method: "GET" }, options.signal));
  }
}
// src/resources/autoModel.ts
var LONG_TEXT = 1200;
var DEEP_WORDS = /\b(plan|architect|architecture|design the|refactor|debug|diagnose|root cause|trade[- ]?offs?|why does|why is|prove|derive|migrate|strategy)\b/i;
var DESIGN_WORDS = /\b(design|mockup|wireframe|ui|ux|layout|typography|palette|brand|logo|poster|landing page)\b/i;
function firstByHint(models, hints) {
  for (const hint of hints) {
    const match = models.find((m) => `${m.id} ${m.name}`.toLowerCase().includes(hint));
    if (match)
      return match;
  }
  return;
}
function roleFor(req) {
  if (req.needsVision)
    return "vision";
  if (DESIGN_WORDS.test(req.text) && !req.codeWork)
    return "design";
  if (req.effort === "high")
    return "deep";
  if (req.effort === "low")
    return "fast";
  if (req.codeWork)
    return "deep";
  if (DEEP_WORDS.test(req.text))
    return "deep";
  if (req.text.length >= LONG_TEXT)
    return "deep";
  return "fast";
}
// src/resources/autoRouter.ts
function firstJsonObject(raw) {
  const start = raw.indexOf("{");
  if (start < 0)
    return null;
  let depth = 0;
  for (let i = start;i < raw.length; i++) {
    if (raw[i] === "{")
      depth++;
    else if (raw[i] === "}") {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(raw.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}
function usableText(models) {
  return models.filter((m) => m.type === "text");
}
function defaultConfig(models) {
  const text = usableText(models);
  const everyday = firstByHint(text, ["haiku", "flash", "mini", "composer", "lite", "small", "fast", "turbo"]) ?? text[0];
  const everydayId = everyday?.id ?? null;
  const pick = (hints) => firstByHint(text, hints)?.id ?? everydayId;
  const vision = models.find((m) => m.type === "text" && m.image_inp);
  const profiles = [
    {
      id: "everyday",
      name: "Everyday",
      modelId: everydayId,
      useWhen: "Short questions, low effort, and anything nothing else claims."
    },
    {
      id: "planner",
      name: "Planner",
      modelId: pick(["fable", "opus", "ultra", "pro", "thinking", "reasoner", "sonnet"]),
      useWhen: "Hard changes that need a plan first: the steps, and an acceptance criterion for each, before anyone touches a file.",
      costsMore: true
    },
    {
      id: "executor",
      name: "Executor",
      modelId: pick(["grok", "sonnet", "cursor-agent", "agent", "pro"]),
      useWhen: "Carries out a step of a plan against real files, then reports what changed."
    },
    {
      id: "fast-worker",
      name: "Fast worker",
      modelId: pick(["composer", "haiku", "flash", "mini"]),
      useWhen: "Mechanical steps with a precise spec — renames, boilerplate, formatting, a test that mirrors an existing one."
    },
    {
      id: "tester",
      name: "Tester",
      modelId: pick(["opus", "fable", "sonnet", "pro"]),
      useWhen: "Checks a change against its acceptance criteria — runs what matters, returns pass or fail with the evidence.",
      costsMore: true
    },
    {
      id: "design",
      name: "Design",
      modelId: pick(["kimi", "gemini", "gpt", "sonnet"]),
      useWhen: "Layout, type, palette, brand — when no workspace is attached."
    },
    {
      id: "vision",
      name: "Reading an image",
      modelId: vision?.id ?? null,
      useWhen: "A picture or a PDF on the turn. A requirement, not a tier — never held back."
    }
  ];
  const sequences = [
    {
      id: "build",
      name: "Build",
      useWhen: "Changes across several files, or anything that says implement, migrate or refactor.",
      stages: [
        { kind: "plan", profileIds: ["planner"] },
        { kind: "work", profileIds: ["executor", "fast-worker"] },
        { kind: "test", profileIds: ["tester"] }
      ],
      retries: 2
    },
    {
      id: "small-change",
      name: "Small change",
      useWhen: "A fix you can describe in one sentence.",
      stages: [
        { kind: "work", profileIds: ["fast-worker"] },
        { kind: "test", profileIds: ["tester"] }
      ],
      retries: 1
    }
  ];
  return {
    dispatcherModelId: everydayId,
    everydayId: "everyday",
    profiles,
    sequences,
    stepUp: "stay",
    hintsFallback: true
  };
}
function profileById(config, id) {
  return config.profiles.find((p) => p.id === id);
}
function sequenceById(config, id) {
  return config.sequences.find((s) => s.id === id);
}
function stageLabel(config, stage) {
  const names = stage.profileIds.map((id) => profileById(config, id)?.name ?? id);
  return names[0] ?? stage.kind;
}
function dispatchPrompt(config, text, ctx) {
  const lines = [];
  for (const profile of config.profiles) {
    if (profile.modelId === null)
      continue;
    lines.push(`- ${profile.id} — ${profile.name}: ${profile.useWhen}`);
  }
  for (const seq of config.sequences) {
    const stageNames = seq.stages.map((s) => stageLabel(config, s)).join(" → ");
    lines.push(`- ${seq.id} — ${seq.name} (${stageNames}): ${seq.useWhen}`);
  }
  const notes = [
    "Pick exactly one id.",
    "Prefer a single profile unless the request needs a plan across several steps."
  ];
  if (ctx?.codeWork)
    notes.push("A code workspace is attached.");
  else if (ctx?.codeWork === false)
    notes.push("No workspace is attached: nothing can be written to disk or run, so prefer a single profile unless the request only needs a plan.");
  if (ctx?.needsVision)
    notes.push("The turn carries an image; pick a profile that can read one.");
  return [
    "Choose which of these should handle this request:",
    ...lines,
    ...notes,
    "",
    "Request:",
    "```",
    text,
    "```",
    `Reply with JSON only: {"pick":"<id>","why":"<one short line>"}`
  ].join(`
`);
}
function parseDispatch(raw, config) {
  const parsed = firstJsonObject(raw);
  if (!parsed || typeof parsed.pick !== "string")
    return null;
  const pick = parsed.pick;
  const why = typeof parsed.why === "string" ? parsed.why : "";
  if (profileById(config, pick))
    return { kind: "profile", id: pick, why };
  if (sequenceById(config, pick))
    return { kind: "sequence", id: pick, why };
  return null;
}
function fallbackDispatch(config, req) {
  const role = roleFor(req);
  const everyday = { kind: "profile", id: config.everydayId, why: "built-in hint" };
  if (role === "vision") {
    const vision = profileById(config, "vision");
    return vision?.modelId ? { kind: "profile", id: "vision", why: "built-in hint" } : everyday;
  }
  if (role === "design") {
    const design = profileById(config, "design");
    return design?.modelId ? { kind: "profile", id: "design", why: "built-in hint" } : everyday;
  }
  if (role === "deep") {
    const seq = config.sequences.find((s) => s.stages.some((st) => st.kind === "plan"));
    return seq ? { kind: "sequence", id: seq.id, why: "built-in hint" } : everyday;
  }
  return everyday;
}
function costsMore(pick, config) {
  if (pick.kind === "profile")
    return profileById(config, pick.id)?.costsMore ?? false;
  const seq = sequenceById(config, pick.id);
  if (!seq)
    return false;
  return seq.stages.some((stage) => stage.profileIds.some((id) => profileById(config, id)?.costsMore));
}
function gate(pick, config, opts) {
  if (!costsMore(pick, config))
    return { action: "run" };
  if (config.stepUp === "auto" || opts?.sessionAllowed)
    return { action: "run" };
  if (config.stepUp === "ask")
    return { action: "ask" };
  return { action: "hold", declined: pick };
}
function pickWorker(step, stage) {
  return step.mechanical && stage.profileIds[1] ? stage.profileIds[1] : stage.profileIds[0];
}
function planPrompt(request) {
  return [
    `Plan how to do this: ${request}`,
    "Do not edit any file. Produce 2–7 steps in order.",
    "Each step has a short title, one acceptance criterion the tester can check, and mechanical=true when the step is a precise spec a cheaper model can carry out (renames, boilerplate, formatting).",
    `Reply with JSON only: {"steps":[{"title":"…","criterion":"…","mechanical":false}]}`
  ].join(`
`);
}
function parsePlan(raw) {
  const parsed = firstJsonObject(raw);
  if (!parsed || !Array.isArray(parsed.steps))
    return null;
  if (parsed.steps.length < 1 || parsed.steps.length > 12)
    return null;
  const steps = [];
  for (const raw2 of parsed.steps) {
    const s = raw2;
    if (typeof s.title !== "string" || !s.title || typeof s.criterion !== "string" || !s.criterion) {
      return null;
    }
    steps.push({ title: s.title, criterion: s.criterion, mechanical: Boolean(s.mechanical) });
  }
  return steps;
}
function stepPrompt(request, step, ctx) {
  const lines = [
    `Step ${ctx.index + 1} of ${ctx.total} of a plan for: ${request}.`,
    `Do this step: ${step.title}.`,
    `It is done when: ${step.criterion}.`
  ];
  if (ctx.priorNotes.length) {
    lines.push("Notes from earlier steps:");
    for (const note of ctx.priorNotes)
      lines.push(`- ${note}`);
  }
  if (ctx.failure)
    lines.push(`The tester failed this step: ${ctx.failure}. Fix that.`);
  lines.push("End with one short paragraph of what changed.");
  return lines.join(`
`);
}
function testPrompt(request, steps, workNotes) {
  const lines = [`Check this work against its plan for: ${request}.`, "Criteria:"];
  steps.forEach((step, i) => lines.push(`${i + 1}. ${step.criterion}`));
  if (workNotes.length) {
    lines.push("What was done:");
    for (const note of workNotes)
      lines.push(`- ${note}`);
  }
  lines.push("Check every criterion. Run what you need to. Do not fix anything.");
  lines.push(`Reply with JSON only: {"results":[{"criterion":"…","pass":true,"evidence":"…"}]}`);
  return lines.join(`
`);
}
function parseTestReport(raw, steps) {
  const parsed = firstJsonObject(raw);
  if (!parsed || !Array.isArray(parsed.results))
    return null;
  const results = parsed.results;
  return steps.map((step, i) => {
    const r = results[i];
    return {
      criterion: step.criterion,
      pass: r ? Boolean(r.pass) : false,
      evidence: r && typeof r.evidence === "string" ? r.evidence : r ? "" : "not reported"
    };
  });
}
// src/resources/projects.ts
function projectPath(id) {
  return `/api/v1/projects/${encodeURIComponent(id)}`;
}

class Projects {
  client;
  constructor(client) {
    this.client = client;
  }
  create(input) {
    return this.client.request("/api/v1/projects", {
      method: "POST",
      body: { name: input.name, ...input.metadata ? { metadata: input.metadata } : {} }
    });
  }
  async list(options = {}) {
    const req = { method: "GET" };
    if (options.archived)
      req.query = { archived: "1" };
    const { projects } = await this.client.request("/api/v1/projects", withSignal(req, options.signal));
    return projects;
  }
  async get(id) {
    const { project } = await this.client.request(projectPath(id), {
      method: "GET"
    });
    return project;
  }
  update(id, patch) {
    return this.client.request(projectPath(id), {
      method: "PATCH",
      body: patch
    });
  }
  archive(id) {
    return this.update(id, { archived: true });
  }
  unarchive(id) {
    return this.update(id, { archived: false });
  }
  async delete(id) {
    const { deleted } = await this.client.request(projectPath(id), {
      method: "DELETE"
    });
    return deleted;
  }
  async links(projectId) {
    const { links } = await this.client.request(`${projectPath(projectId)}/links`, { method: "GET" });
    return links;
  }
  addLink(projectId, input) {
    const body = {
      targetApp: input.targetApp,
      targetKind: input.targetKind,
      artifactType: input.artifactType
    };
    for (const key of [
      "targetAppId",
      "collection",
      "id",
      "path",
      "fragment",
      "label",
      "role",
      "addedByApp"
    ]) {
      if (input[key] !== undefined)
        body[key] = input[key];
    }
    if (input.snapshot)
      Object.assign(body, encodeSnapshot(input.snapshot));
    return this.client.request(`${projectPath(projectId)}/links`, {
      method: "POST",
      body
    });
  }
  async removeLink(projectId, linkId) {
    const { deleted } = await this.client.request(`${projectPath(projectId)}/links/${encodeURIComponent(linkId)}`, { method: "DELETE" });
    return deleted;
  }
  async members(projectId) {
    const { members } = await this.client.request(`${projectPath(projectId)}/members`, { method: "GET" });
    return members;
  }
  addMember(projectId, userId, role) {
    return this.client.request(`${projectPath(projectId)}/members`, {
      method: "POST",
      body: { userId, role }
    });
  }
  async removeMember(projectId, userId) {
    const { removed } = await this.client.request(`${projectPath(projectId)}/members/${encodeURIComponent(userId)}`, { method: "DELETE" });
    return removed;
  }
}
// src/resources/references.ts
var SCHEME = "uniref://";
var utf8Decoder2 = new TextDecoder;
function decode(w) {
  let text = null;
  let bytes = null;
  if (w.blobB64 != null) {
    const raw = base64ToBytes(w.blobB64);
    if (w.blobEncoding === "utf8")
      text = utf8Decoder2.decode(raw);
    else
      bytes = raw;
  }
  return {
    linkId: w.linkId,
    projectId: w.projectId,
    targetApp: w.targetApp,
    targetKind: w.targetKind,
    fragment: w.fragment ?? {},
    artifactType: w.artifactType,
    label: w.label,
    kind: w.kind,
    found: w.found,
    stale: w.stale,
    updatedAt: w.updatedAt,
    metadata: w.metadata,
    encoding: w.blobEncoding,
    text,
    bytes
  };
}
function linkIdOf(ref) {
  if (typeof ref !== "string")
    return ref.linkId;
  return ref.startsWith(SCHEME) ? References.parse(ref).linkId : ref;
}
async function linkRequest(core, linkId, action, req) {
  const { reference } = await core.request(`/api/v1/references/${encodeURIComponent(linkId)}/${action}`, req);
  return decode(reference);
}

class References {
  client;
  constructor(client) {
    this.client = client;
  }
  static format(projectId, linkId) {
    return `${SCHEME}${projectId}/${linkId}`;
  }
  format(projectId, linkId) {
    return References.format(projectId, linkId);
  }
  static parse(uri) {
    if (!uri.startsWith(SCHEME)) {
      throw new Error(`not a reference URI: ${uri}`);
    }
    const [projectId, linkId] = uri.slice(SCHEME.length).split("/");
    if (!projectId || !linkId)
      throw new Error(`malformed reference URI: ${uri}`);
    return { projectId, linkId };
  }
  parse(uri) {
    return References.parse(uri);
  }
  async resolve(ref, options = {}) {
    const linkId = linkIdOf(ref);
    return linkRequest(this.client, linkId, "resolve", withSignal({ method: "GET" }, options.signal));
  }
  async resync(ref, snapshot) {
    const linkId = linkIdOf(ref);
    return linkRequest(this.client, linkId, "resync", {
      method: "POST",
      body: encodeSnapshot(snapshot)
    });
  }
}
// src/resources/responses.ts
class Responses {
  client;
  constructor(client) {
    this.client = client;
  }
  create(params, options = {}) {
    if (params.stream) {
      return this.createStream(params, options);
    }
    return this.client.request("/api/v1/responses", withSignal(generationPost(this.client, params), options.signal));
  }
  createStream(params, options) {
    return createSSEStream({
      client: this.client,
      path: "/api/v1/responses",
      params,
      signal: options.signal,
      interpret: (parsed, eventName) => {
        const type = frameType(parsed, eventName);
        if (!type)
          return null;
        if (type === "error") {
          const err = parsed.error ?? parsed;
          const m = typeof err.message === "string" ? err.message : "unknown";
          throw new UnifiedAIError("request_failed", `responses stream error: ${m}`, 0, parsed);
        }
        return {
          event: { ...parsed, type },
          terminal: type === "response.completed"
        };
      },
      usage: (ev) => {
        if (ev.type !== "response.completed")
          return null;
        const u = ev.response?.usage;
        if (!u)
          return null;
        return streamUsage(u.input_tokens, u.output_tokens, u.total_tokens);
      }
    });
  }
}
// src/resources/openArtifact.ts
var OPEN_ARTIFACT_ACTION = "openArtifact";
var OPEN_ARTIFACT_PARAMS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    objectId: {
      type: "string",
      description: "App-local id of the artifact to open."
    },
    path: {
      type: "string",
      description: "Storage path, for file-backed artifacts that have no object id."
    },
    collection: {
      type: "string",
      description: "App-local collection the object lives in, when the caller knows it."
    },
    kind: {
      type: "string",
      description: "The app's own artifact kind, for apps that route differently per kind."
    },
    fragment: {
      type: "object",
      additionalProperties: true,
      description: "App-interpreted portion locator (the ProjectLink/reference `fragment`). Absent or {} means the whole artifact."
    }
  }
};
var OPEN_ARTIFACT_SPEC = {
  id: OPEN_ARTIFACT_ACTION,
  title: "Open an artifact",
  description: "Bring one of this app's artifacts on screen. Invoked by the shell when the user follows a cross-app pointer — a search result, an @-mention, a project link, a reference. Not intended for agent use; the app's own open actions are the model-facing ones.",
  params: OPEN_ARTIFACT_PARAMS_SCHEMA,
  tier: "safe",
  mutates: false,
  exposeToMcp: false
};
function cleanFragment(fragment) {
  if (!fragment || typeof fragment !== "object")
    return;
  return Object.keys(fragment).length > 0 ? fragment : undefined;
}
function toOpenArtifactParams(ref) {
  const out = {};
  if (ref.objectId)
    out.objectId = ref.objectId;
  if (ref.path)
    out.path = ref.path;
  if (ref.collection)
    out.collection = ref.collection;
  if (ref.kind)
    out.kind = ref.kind;
  const fragment = cleanFragment(ref.fragment);
  if (fragment)
    out.fragment = fragment;
  return out;
}
function isResolvableArtifactRef(ref) {
  return Boolean(ref.app && (ref.objectId || ref.path));
}
function artifactRefFromLink(link) {
  const fragment = cleanFragment(link.fragment);
  return {
    app: link.targetApp,
    objectId: link.objectId,
    path: link.path,
    collection: link.collection,
    projectId: link.projectId,
    kind: link.artifactType,
    label: link.label,
    ...fragment ? { fragment } : {}
  };
}
function artifactRefFromHit(app, hit) {
  const openRef = hit.openRef;
  return {
    app,
    objectId: openRef?.objectId ?? hit.id,
    collection: openRef?.collection ?? null,
    projectId: openRef?.projectId ?? hit.projectId ?? null,
    kind: hit.kind,
    label: hit.title,
    ...openRef?.action ? { action: openRef.action, params: openRef.params } : {}
  };
}
// src/resources/_kv/sharing.ts
var grantSeq = 0;
function nextGrantId() {
  grantSeq += 1;
  return `ngr_${grantSeq.toString(36)}`;
}
function granteeKey(g) {
  return g.type === "agent" ? "agent" : `app:${g.appId}`;
}
function validateGrantee(g) {
  if (g.type === "agent")
    return { type: "agent" };
  if (g.type === "app") {
    const appId = g.appId.trim();
    if (!appId) {
      throw subsystemError("invalid_input", "grantee.appId must be a non-empty string");
    }
    return { type: "app", appId };
  }
  throw subsystemError("invalid_input", 'grantee.type must be "app" or "agent"');
}
function copyOf(g) {
  return { ...g, grantee: { ...g.grantee } };
}

class MemoryGrantStore {
  byId = new Map;
  byNsGrantee = new Map;
  list(ns) {
    const out = [];
    for (const g of this.byId.values()) {
      if (g.ns === ns)
        out.push(copyOf(g));
    }
    out.sort((a, b) => a.createdAt - b.createdAt);
    return out;
  }
  get(id) {
    const g = this.byId.get(id);
    return g && copyOf(g);
  }
  upsert(ns, grantee, mode) {
    const g = validateGrantee(grantee);
    const key = `${ns}\x00${granteeKey(g)}`;
    const now = Date.now();
    const existingId = this.byNsGrantee.get(key);
    const prev = existingId ? this.byId.get(existingId) : undefined;
    const grant = prev ? { ...prev, mode, updatedAt: now, grantee: g } : { id: nextGrantId(), ns, grantee: g, mode, createdAt: now, updatedAt: now };
    this.byId.set(grant.id, grant);
    this.byNsGrantee.set(key, grant.id);
    return copyOf(grant);
  }
  delete(id) {
    const g = this.byId.get(id);
    if (!g)
      return false;
    this.byId.delete(id);
    this.byNsGrantee.delete(`${g.ns}\x00${granteeKey(g.grantee)}`);
    return true;
  }
  allows(caller, ns, mode) {
    return namespaceAccess(this, caller, ns, mode);
  }
}
function namespaceAccess(store, caller, ns, mode) {
  const own = (caller.appId || "").trim();
  if (own && ns === own)
    return true;
  return store.list(ns).some((g) => granteeMatches(g.grantee, caller) && (mode === "read" || g.mode === "readwrite"));
}
function granteeMatches(grantee, caller) {
  if (grantee.type === "agent")
    return caller.kind === "agent";
  return caller.kind === "app" && grantee.appId === caller.appId;
}
function notGrantedError(subsystem, ns) {
  return subsystemError(`${subsystem}_not_granted`, `no grant to access namespace "${ns}"`);
}

// src/resources/_kv/grants.ts
class NamespaceSharing {
  opts;
  constructor(opts) {
    this.opts = opts;
  }
  caller() {
    return { appId: this.opts.ownNs(), kind: this.opts.client.callerKind };
  }
  own() {
    const ns = this.opts.ownNs().trim();
    if (!ns) {
      throw new UnifiedError("invalid_input", `cannot manage ${this.opts.resource} grants without an appId`);
    }
    return ns;
  }
  resolveNs(ns) {
    const trimmed = ns?.trim();
    return trimmed || this.own();
  }
  async list(opts = {}) {
    const ns = this.resolveNs(opts.ns);
    this.assertOwner(ns);
    if (this.opts.local)
      return this.opts.local.list(ns);
    const res = await this.opts.client.request(this.collectionPath(), {
      method: "GET",
      query: { ns }
    });
    return res.grants;
  }
  async grant(input) {
    const ns = this.resolveNs(input.ns);
    this.assertOwner(ns);
    const mode = input.mode ?? "read";
    if (this.opts.local)
      return this.opts.local.upsert(ns, input.grantee, mode);
    return this.opts.client.request(this.collectionPath(), {
      method: "POST",
      body: { ns, grantee: input.grantee, mode }
    });
  }
  async revoke(id) {
    if (!id.trim())
      throw new UnifiedError("invalid_input", "grant id is required");
    if (this.opts.local) {
      const g = this.opts.local.get(id);
      if (g)
        this.assertOwner(g.ns);
      return this.opts.local.delete(id);
    }
    const res = await this.opts.client.request(this.itemPath(id), {
      method: "DELETE"
    });
    return res.revoked;
  }
  assertLocalAccess(targetNs, mode) {
    const local = this.opts.local;
    if (!local)
      return;
    if (namespaceAccess(local, this.caller(), targetNs, mode))
      return;
    throw notGrantedError(this.opts.resource, targetNs);
  }
  assertOwner(ns) {
    if (ns !== this.own()) {
      throw new UnifiedError("invalid_input", `only the owning app can manage grants for namespace "${ns}"`);
    }
  }
  collectionPath() {
    return `/api/v1/${this.opts.resource}/grants`;
  }
  itemPath(id) {
    return `${this.collectionPath()}/${encodeURIComponent(id)}`;
  }
}

// src/resources/storage/errors.ts
var storageError = subsystemError;
function storageAbortError(what, reason) {
  return new UnifiedError("aborted", `${what} was aborted`, undefined, reason);
}
function throwIfAborted2(signal, what, cause) {
  if (!signal?.aborted)
    return;
  throw storageAbortError(what, signal.reason ?? cause);
}

// src/resources/storage/heldPages.ts
var MIN_CHARS = 64 * 1024;
var MAX_CHARS = 8 * 1024 * 1024;

class HeldPages {
  maxChars;
  pages = new Map;
  chars = 0;
  constructor(maxChars = MAX_CHARS) {
    this.maxChars = maxChars;
  }
  ask(key) {
    const page = this.pages.get(key);
    if (!page)
      return { syncIds: [] };
    this.pages.delete(key);
    this.pages.set(key, page);
    return { epoch: page.epoch, syncIds: page.syncIds };
  }
  take(key, held, answer) {
    if (answer.epoch === undefined) {
      this.drop(key);
      return held.syncIds.length ? null : answer;
    }
    const { epoch, nextCursor } = answer;
    for (const [k, page2] of this.pages)
      if (page2.epoch !== epoch)
        this.drop(k);
    const page = this.pages.get(key);
    const mine = page?.syncIds === held.syncIds ? page : undefined;
    let records = mine ? JSON.parse(mine.json) : [];
    if ("same" in answer) {
      if (!mine)
        return null;
    } else {
      const rows = new Map([...records, ...answer.records].map((r) => [r.syncId, r]));
      records = answer.syncIds.flatMap((id) => rows.get(id) ?? []);
      if (records.length !== answer.syncIds.length)
        return null;
      this.hold(key, { epoch, syncIds: answer.syncIds, json: JSON.stringify(records) });
    }
    return { records, ...nextCursor === undefined ? {} : { nextCursor } };
  }
  hold(key, page) {
    this.drop(key);
    if (page.json.length < MIN_CHARS || page.json.length > this.maxChars / 2)
      return;
    this.pages.set(key, page);
    this.chars += page.json.length;
    for (const oldest of this.pages.keys()) {
      if (this.chars <= this.maxChars)
        break;
      this.drop(oldest);
    }
  }
  drop(key) {
    this.chars -= this.pages.get(key)?.json.length ?? 0;
    this.pages.delete(key);
  }
}

// src/resources/storage/cloud.ts
var SAVE_GAP_MS = 1000;
var GZIP_MIN_CHARS = 8 * 1024;
var GZIP_MAX_CHARS = 16 * 1024 * 1024;
var utf8Encoder2 = new TextEncoder;
var utf8Decoder3 = new TextDecoder("utf-8", { ignoreBOM: true });
async function gzip(text) {
  const packed = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(packed).arrayBuffer());
}
function answered(err, status, code) {
  if (!(err instanceof UnifiedError) || err.status !== status)
    return false;
  return !code || err.body?.code === code;
}
function serialisePut({ blob, blobEncoding, ...record }) {
  return JSON.stringify({
    ...record,
    ...blob === undefined ? {} : blobEncoding === "utf8" ? { blobText: utf8Decoder3.decode(blob), blobEncoding } : { blobB64: bytesToBase64(blob), blobEncoding }
  });
}

class CloudStorageBackend {
  client;
  name = "cloud";
  lanes = new Map;
  held = new HeldPages;
  constructor(client) {
    this.client = client;
  }
  lane(ns, collection, id) {
    const key = `${ns}\x00${collection}\x00${id}`;
    let lane = this.lanes.get(key);
    if (!lane) {
      if (this.lanes.size >= 500) {
        for (const [k, l] of this.lanes)
          if (!l.busy)
            this.lanes.delete(k);
      }
      lane = { sentAt: 0, busy: false, queue: [] };
      this.lanes.set(key, lane);
    }
    return lane;
  }
  async drain(lane) {
    if (lane.busy)
      return;
    lane.busy = true;
    for (let next = lane.queue[0];next; next = lane.queue[0]) {
      if (typeof next === "function") {
        lane.queue.shift();
        await next();
        continue;
      }
      const wait = lane.sentAt + SAVE_GAP_MS - Date.now();
      if (wait > 0)
        await new Promise((r) => setTimeout(r, wait));
      lane.queue.shift();
      const { json, settle } = next;
      lane.sentAt = Date.now();
      try {
        const ref = await this.send(json);
        for (const s of settle)
          s.resolve(ref);
      } catch (err) {
        for (const s of settle)
          s.reject(err);
      }
    }
    lane.busy = false;
  }
  inTurn(ns, collection, id, send) {
    const lane = this.lane(ns, collection, id);
    return new Promise((resolve, reject) => {
      lane.queue.push(async () => {
        try {
          resolve(await send());
        } catch (err) {
          reject(err);
        }
      });
      this.drain(lane);
    });
  }
  post(path, body, opts, read = false) {
    const req = { method: "POST", body };
    if (read) {
      req.idempotent = true;
      req.retry = { maxRetries: 1 };
    }
    if (opts?.signal)
      req.signal = opts.signal;
    return this.client.request(`/api/v1/storage${path}`, req);
  }
  available() {
    return true;
  }
  ensureCollection() {
    return Promise.resolve();
  }
  async put(req) {
    const json = serialisePut(req);
    if (req.versioned || req.expectVersion !== undefined) {
      return this.inTurn(req.ns, req.collection, req.id, () => this.send(json)).catch((err) => {
        if (answered(err, 409, "version_conflict"))
          throw storageError("conflict", err.message);
        throw err;
      });
    }
    const lane = this.lane(req.ns, req.collection, req.id);
    return new Promise((resolve, reject) => {
      const last = lane.queue.at(-1);
      if (last && typeof last !== "function") {
        last.json = json;
        last.settle.push({ resolve, reject });
      } else {
        lane.queue.push({ json, settle: [{ resolve, reject }] });
      }
      this.drain(lane);
    });
  }
  putV2 = true;
  async send(json) {
    if (this.putV2) {
      try {
        if (json.length < GZIP_MIN_CHARS || json.length > GZIP_MAX_CHARS || typeof CompressionStream !== "function") {
          return await this.post("/put-v2", JSON.parse(json));
        }
        return await this.client.request("/api/v1/storage/put-v2", {
          method: "POST",
          body: await gzip(json),
          contentType: "application/json",
          headers: { "content-encoding": "gzip" }
        });
      } catch (err) {
        if (!answered(err, 404))
          throw err;
        this.putV2 = false;
      }
    }
    const { blobText, blobB64, blobEncoding, ...record } = JSON.parse(json);
    return this.post("/put", {
      ...record,
      blobB64: blobText === undefined ? blobB64 ?? null : bytesToBase64(utf8Encoder2.encode(blobText)),
      blobEncoding: blobEncoding ?? null
    });
  }
  async patch(ns, collection, id, fields2) {
    const body = JSON.parse(JSON.stringify({ ns, collection, id, patch: fields2 }));
    return this.inTurn(ns, collection, id, () => this.post("/patch", body)).catch((err) => {
      if (answered(err, 404, "record_not_found"))
        return null;
      throw err;
    });
  }
  async get(ns, collection, id, opts) {
    const { record, blobText, blobB64 } = await this.post("/get", { ns, collection, id, ...opts?.withBlob ? { includeBlob: true } : {} }, opts, true);
    if (!record)
      return null;
    if (blobText !== undefined)
      return { ...record, blob: utf8Encoder2.encode(blobText) };
    if (blobB64 !== undefined)
      return { ...record, blob: base64ToBytes(blobB64) };
    return record;
  }
  async query(ns, collection, query, opts) {
    const body = { ns, collection, query };
    const key = JSON.stringify(body);
    const held = this.held.ask(key);
    const answer = await this.post("/query-v2", { ...body, held }, opts, true);
    return this.held.take(key, held, answer) ?? this.post("/query-v2", body, opts, true);
  }
  async count(ns, collection, query, opts) {
    throwIfAborted2(opts?.signal, `count on "${collection}"`);
    const { limit: _limit, after: _after, select: _select, ...rest } = query;
    const { count } = await this.post("/count-v2", { ns, collection, query: rest }, opts, true);
    return count;
  }
  async delete(ns, collection, id) {
    const { deleted } = await this.inTurn(ns, collection, id, () => this.post("/delete", { ns, collection, id }));
    return deleted;
  }
  async readBlob(ns, collection, id, opts) {
    const { blobB64 } = await this.post("/read-blob", { ns, collection, id }, opts, true);
    return blobB64 ? base64ToBytes(blobB64) : null;
  }
  async listVersions(ns, collection, id) {
    const { versions } = await this.post("/list-versions", {
      ns,
      collection,
      id
    });
    return versions;
  }
  async getVersion(ns, collection, id, version) {
    const { record } = await this.post("/get-version", {
      ns,
      collection,
      id,
      version
    });
    return record;
  }
  async readVersionBlob(ns, collection, id, version) {
    const { blobB64 } = await this.post("/read-version-blob", {
      ns,
      collection,
      id,
      version
    });
    return blobB64 ? base64ToBytes(blobB64) : null;
  }
  revert(ns, collection, id, version) {
    return this.inTurn(ns, collection, id, () => this.post("/revert", { ns, collection, id, version }));
  }
}

// src/resources/_kv/keys.ts
function pkOf(ns, collection, id) {
  return JSON.stringify([ns, collection, id]);
}
function refOf(pk) {
  return JSON.parse(pk);
}
function cpkOf(ns, collection) {
  return JSON.stringify([ns, collection]);
}

// src/resources/sync/merge.ts
function stripNulls(value) {
  if (Array.isArray(value))
    return value.map(stripNulls);
  if (!value || typeof value !== "object" || value.constructor !== Object)
    return value;
  const out = {};
  for (const [key, v] of Object.entries(value)) {
    if (v !== null && v !== undefined)
      out[key] = stripNulls(v);
  }
  return out;
}
function nextMetadata(current, replace, patch) {
  return stripNulls(replace ?? { ...current, ...patch });
}

// src/resources/storage/predicate.ts
var SEARCH_TEXT_FIELD = "searchText";
var MAX_IN = 50;
var MAX_PAGE = 1000;
var DEFAULT_PAGE = 100;
var OPS = new Set(["eq", "neq", "in", "gt", "gte", "lt", "lte", "exists", "match"]);
var RANGE_OPS = new Map([
  ["gt", (order) => order > 0],
  ["gte", (order) => order >= 0],
  ["lt", (order) => order < 0],
  ["lte", (order) => order <= 0]
]);
function isScalar(v) {
  return typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}
function needs(field, op, what) {
  return storageError("invalid_input", `where.${field}.${op} needs ${what}`);
}
function assertScalar(v, field, op) {
  if (isScalar(v))
    return v;
  throw needs(field, op, `a string, number, or boolean (got ${describe(v)})`);
}
function describe(v) {
  if (v === null)
    return "null";
  if (Array.isArray(v))
    return "an array";
  return typeof v;
}
function isOperatorObject(v, field) {
  if (typeof v !== "object" || v === null)
    return false;
  if (Array.isArray(v) || v instanceof Uint8Array || v instanceof ArrayBuffer)
    return false;
  if (v instanceof Date)
    return false;
  const keys = Object.keys(v);
  const unknown = keys.filter((k) => !OPS.has(k));
  if (unknown.length === 0)
    return keys.length > 0;
  if (unknown.length < keys.length) {
    throw storageError("invalid_input", `where.${field} has unknown operator(s): ${unknown.join(", ")} — ` + `valid operators are ${[...OPS].join(", ")}`);
  }
  return false;
}
function compileOp(field, op, raw) {
  if (op === "exists") {
    if (typeof raw !== "boolean")
      throw needs(field, op, "a boolean");
    return { field, op, value: raw };
  }
  if (op === "in") {
    if (!Array.isArray(raw))
      throw needs(field, op, "an array");
    if (raw.length > MAX_IN) {
      throw storageError("invalid_input", `where.${field}.in has ${raw.length} items (max ${MAX_IN}) — split the query`);
    }
    return { field, op, value: raw.map((v) => assertScalar(v, field, op)) };
  }
  if (op === "match") {
    if (field !== SEARCH_TEXT_FIELD) {
      throw storageError("invalid_input", `where.${field}.match is not supported — full-text \`match\` only works on ` + `"${SEARCH_TEXT_FIELD}", the one field with a full-text index. Put the ` + `searchable text in a "${SEARCH_TEXT_FIELD}" field.`);
    }
    if (typeof raw !== "string" || raw.length === 0)
      throw needs(field, op, "a non-empty string");
    return { field, op, value: raw };
  }
  const value = assertScalar(raw, field, op);
  if (RANGE_OPS.has(op)) {
    const type = typeof value === "number" ? "number" : "text";
    return { field, op, value, type };
  }
  return { field, op, value };
}
function compileWhere(where) {
  if (!where)
    return [];
  return Object.keys(where).flatMap((field) => {
    const raw = where[field];
    if (raw === undefined || raw === null)
      return [{ field, op: "exists", value: false }];
    if (!isOperatorObject(raw, field))
      return [compileOp(field, "eq", raw)];
    return Object.keys(raw).map((op) => compileOp(field, op, raw[op]));
  });
}
function jsonbRank(v) {
  if (v === null || v === undefined)
    return 0;
  if (typeof v === "string")
    return 1;
  if (typeof v === "number")
    return 2;
  if (typeof v === "boolean")
    return 3;
  if (Array.isArray(v))
    return 4;
  return 5;
}
function compareValues(a, b, type) {
  const an = a === null || a === undefined;
  const bn = b === null || b === undefined;
  if (an || bn)
    return an && bn ? 0 : an ? 1 : -1;
  if (type === "number") {
    const ra = jsonbRank(a);
    const rb = jsonbRank(b);
    if (ra !== rb)
      return ra < rb ? -1 : 1;
    if (typeof a === "number" && typeof b === "number")
      return a === b ? 0 : a < b ? -1 : 1;
    if (typeof a === "boolean" && typeof b === "boolean")
      return a === b ? 0 : a ? 1 : -1;
  }
  const sa = String(a);
  const sb = String(b);
  return sa === sb ? 0 : sa.localeCompare(sb);
}
function tokens(s) {
  return s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}
function websearchMatch(haystack, query) {
  const hay = tokens(haystack);
  const joined = ` ${hay.join(" ")} `;
  const phrases = [...query.matchAll(/"([^"]*)"/g)].map((m) => tokens(m[1] ?? "")).filter((p) => p.length > 0);
  const rest = query.replace(/"[^"]*"/g, " ");
  if (!phrases.every((p) => joined.includes(` ${p.join(" ")} `)))
    return false;
  const terms = rest.split(/\s+/).filter(Boolean);
  let sawPositive = phrases.length > 0;
  for (const term of terms) {
    if (term.toLowerCase() === "or")
      continue;
    const negated = term.startsWith("-");
    const body = tokens(negated ? term.slice(1) : term);
    if (body.length === 0)
      continue;
    const present = body.every((t) => hay.includes(t));
    if (negated) {
      if (present)
        return false;
    } else {
      sawPositive = true;
      if (!present)
        return false;
    }
  }
  return sawPositive || terms.length === 0;
}
function matchesClause(metadata, w) {
  const actual = Object.hasOwn(metadata, w.field) ? metadata[w.field] : undefined;
  const present = actual !== undefined && actual !== null;
  if (w.op === "exists")
    return present === (w.value === true);
  if (!present)
    return false;
  const range = RANGE_OPS.get(w.op);
  if (range)
    return range(compareValues(actual, w.value, w.type));
  switch (w.op) {
    case "eq":
      return String(actual) === String(w.value);
    case "neq":
      return String(actual) !== String(w.value);
    case "in":
      return Array.isArray(w.value) && w.value.map((v) => String(v)).includes(String(actual));
    case "match":
      return typeof actual === "string" && websearchMatch(actual, String(w.value));
    default:
      return false;
  }
}
function matchesWhere(metadata, clauses) {
  return !clauses || clauses.every((w) => matchesClause(metadata, w));
}
var utf8Encoder3 = new TextEncoder;
var utf8Decoder4 = new TextDecoder;
function encodeCursor(cursor) {
  return bytesToBase64Url(utf8Encoder3.encode(JSON.stringify(cursor)));
}
function decodeCursor(token) {
  let parsed;
  try {
    const padded = token.replace(/-/g, "+").replace(/_/g, "/");
    parsed = JSON.parse(utf8Decoder4.decode(base64ToBytes(padded)));
  } catch {
    throw storageError("invalid_input", "invalid pagination cursor");
  }
  const c = parsed;
  if (!c || typeof c !== "object" || c.v !== 1 || typeof c.i !== "string" || c.o !== undefined && typeof c.o !== "string" && typeof c.o !== "number") {
    throw storageError("invalid_input", "invalid pagination cursor");
  }
  return c;
}
function cursorForRow(orderValue, id) {
  const ordered = typeof orderValue === "string" || typeof orderValue === "number";
  return encodeCursor({ v: 1, ...ordered ? { o: orderValue } : {}, i: id });
}
function clampPage(raw) {
  if (raw === undefined)
    return DEFAULT_PAGE;
  if (!Number.isFinite(raw) || raw <= 0)
    return DEFAULT_PAGE;
  return Math.min(MAX_PAGE, Math.trunc(raw));
}

// src/resources/storage/memory.ts
var MAX_SELECT = 32;

class MemoryBackend {
  name = "memory";
  grants;
  objects = new Map;
  versions = new Map;
  constructor(opts = {}) {
    this.grants = opts.grants ?? new MemoryGrantStore;
  }
  available() {
    return true;
  }
  ensureCollection() {
    return Promise.resolve();
  }
  put(req) {
    const now = Date.now();
    const metadata = stripNulls(req.metadata);
    const pk = pkOf(req.ns, req.collection, req.id);
    const head = this.objects.get(pk)?.record;
    const current = head?.version ?? 0;
    if (req.expectVersion !== undefined && current !== req.expectVersion) {
      return Promise.reject(storageError("conflict", `"${req.id}" is at version ${current}, not ${req.expectVersion}`));
    }
    const record = {
      id: req.id,
      metadata,
      version: current + 1,
      createdAt: head?.createdAt ?? now,
      updatedAt: now,
      hasBlob: req.blob !== undefined,
      ...req.blobEncoding ? { blobEncoding: req.blobEncoding } : {}
    };
    const bytes = req.blob?.slice();
    this.objects.set(pk, { cpk: cpkOf(req.ns, req.collection), record, bytes });
    if (req.versioned) {
      const history = this.versions.get(pk) ?? new Map;
      history.set(record.version, { record: { ...record, createdAt: now }, bytes });
      this.versions.set(pk, history);
    }
    return Promise.resolve({ id: req.id, version: record.version, updatedAt: now });
  }
  patch(ns, collection, id, fields2) {
    const pk = pkOf(ns, collection, id);
    const row = this.objects.get(pk);
    if (!row)
      return Promise.resolve(null);
    const set = Object.entries(fields2).filter(([, v]) => v !== undefined);
    const metadata = stripNulls({ ...row.record.metadata, ...Object.fromEntries(set) });
    const version = row.record.version + 1;
    const record = { ...row.record, metadata, version, updatedAt: Date.now() };
    this.objects.set(pk, { ...row, record });
    return Promise.resolve({ id, version, updatedAt: record.updatedAt });
  }
  get(ns, collection, id, opts) {
    throwIfAborted2(opts?.signal, `get on "${collection}"`);
    const row = this.objects.get(pkOf(ns, collection, id));
    return Promise.resolve(row ? { ...row.record } : null);
  }
  matching(ns, collection, q) {
    const cpk = cpkOf(ns, collection);
    return [...this.objects.values()].filter((row) => row.cpk === cpk && matchesWhere(row.record.metadata, q.where)).map((row) => row.record);
  }
  query(ns, collection, q, opts) {
    throwIfAborted2(opts?.signal, `query on "${collection}"`);
    const field = q.orderBy?.field;
    const type = q.orderBy?.type;
    const dir = q.orderBy?.dir === "desc" ? -1 : 1;
    const sortValue = (r) => field ? r.metadata[field] : undefined;
    const compare = (a, b) => compareValues(a, b, type) * dir;
    const rows = this.matching(ns, collection, q);
    rows.sort((a, b) => compare(sortValue(a), sortValue(b)) || (a.id === b.id ? 0 : a.id < b.id ? -1 : 1));
    let page = rows;
    if (q.after) {
      const cursor = decodeCursor(q.after);
      page = rows.filter((r) => {
        const c = field ? compare(r.metadata[field], cursor.o) : 0;
        return c > 0 || c === 0 && r.id > cursor.i;
      });
    }
    const select = q.select;
    if (select && (select.length === 0 || select.length > MAX_SELECT)) {
      return Promise.reject(storageError("invalid_input", `select takes 1 to ${MAX_SELECT} fields`));
    }
    const pick = (record) => {
      if (!select)
        return { ...record };
      const metadata = Object.fromEntries(select.filter((f) => record.metadata[f] !== undefined).map((f) => [f, record.metadata[f]]));
      return { ...record, metadata };
    };
    const limit = clampPage(q.limit);
    const slice = page.slice(0, limit);
    const last = slice.at(-1);
    return Promise.resolve({
      records: slice.map(pick),
      ...page.length > limit && last ? { nextCursor: cursorForRow(sortValue(last), last.id) } : {}
    });
  }
  count(ns, collection, q, opts) {
    throwIfAborted2(opts?.signal, `count on "${collection}"`);
    return Promise.resolve(this.matching(ns, collection, q).length);
  }
  delete(ns, collection, id) {
    const pk = pkOf(ns, collection, id);
    this.versions.delete(pk);
    return Promise.resolve(this.objects.delete(pk));
  }
  readBlob(ns, collection, id, opts) {
    throwIfAborted2(opts?.signal, `readBlob on "${collection}"`);
    const bytes = this.objects.get(pkOf(ns, collection, id))?.bytes;
    return Promise.resolve(bytes?.slice() ?? null);
  }
  listVersions(ns, collection, id) {
    const history = this.versions.get(pkOf(ns, collection, id))?.values() ?? [];
    const out = Array.from(history, ({ record: { version, createdAt, hasBlob } }) => ({
      version,
      createdAt,
      hasBlob
    }));
    return Promise.resolve(out.sort((a, b) => b.version - a.version));
  }
  getVersion(ns, collection, id, version) {
    const v = this.versions.get(pkOf(ns, collection, id))?.get(version);
    return Promise.resolve(v ? { ...v.record } : null);
  }
  readVersionBlob(ns, collection, id, version) {
    const v = this.versions.get(pkOf(ns, collection, id))?.get(version);
    return Promise.resolve(v?.bytes?.slice() ?? null);
  }
  async revert(ns, collection, id, version) {
    const v = this.versions.get(pkOf(ns, collection, id))?.get(version);
    if (!v)
      throw storageError("not_found", `version ${version} not found for "${id}"`);
    const { metadata, blobEncoding } = v.record;
    return this.put({
      ns,
      collection,
      id,
      metadata,
      versioned: true,
      ...v.bytes !== undefined ? { blob: v.bytes.slice() } : {},
      ...blobEncoding ? { blobEncoding } : {}
    });
  }
}

// src/resources/storage/storage.ts
var utf8Encoder4 = new TextEncoder;
var utf8Decoder5 = new TextDecoder;
var MAX_SCAN_PAGES = 100;
function encodeBlob(raw) {
  if (typeof raw === "string")
    return { blob: utf8Encoder4.encode(raw), blobEncoding: "utf8" };
  if (raw instanceof Uint8Array)
    return { blob: raw, blobEncoding: "binary" };
  if (raw instanceof ArrayBuffer)
    return { blob: new Uint8Array(raw), blobEncoding: "arraybuffer" };
  throw storageError("invalid_input", "blob field must be a string, Uint8Array, or ArrayBuffer");
}
function decodeBlob(bytes, encoding) {
  if (encoding === "utf8")
    return utf8Decoder5.decode(bytes);
  if (encoding === "arraybuffer")
    return bytes.slice().buffer;
  return bytes;
}

class CollectionImpl {
  backend;
  ns;
  name;
  schema;
  mode;
  sharing;
  blobField;
  versioned;
  ensurePromise = null;
  constructor(backend, ns, name, schema, mode, sharing) {
    this.backend = backend;
    this.ns = ns;
    this.name = name;
    this.schema = schema;
    this.mode = mode;
    this.sharing = sharing;
    this.blobField = schema.blob;
    this.versioned = schema.versioned === true;
  }
  requireBackend() {
    return requireAvailableBackend(this.backend, "storage");
  }
  assertReadable() {
    this.sharing.assertLocalAccess(this.ns, "read");
  }
  assertWritable() {
    assertWritableNamespace(this.mode, this.ns, "storage");
    this.sharing.assertLocalAccess(this.ns, "readwrite");
  }
  ensure(backend) {
    if (!this.ensurePromise) {
      this.ensurePromise = backend.ensureCollection(this.ns, this.name, {
        key: this.schema.key,
        indexes: Array.from(this.schema.indexes ?? []),
        ...this.blobField ? { blobField: this.blobField } : {},
        versioned: this.versioned
      });
    }
    return this.ensurePromise;
  }
  idOf(value) {
    const keyVal = value[this.schema.key];
    const id = keyVal === undefined || keyVal === null ? "" : String(keyVal);
    if (!id) {
      throw storageError("invalid_input", `record is missing required key "${this.schema.key}"`);
    }
    return id;
  }
  hydrate(rec, blob) {
    const out = { ...rec.metadata };
    if (this.blobField && blob) {
      out[this.blobField] = decodeBlob(blob, rec.blobEncoding);
    }
    return out;
  }
  toBackendQuery(q) {
    const order = typeof q.orderBy === "string" ? { field: q.orderBy } : q.orderBy;
    if (this.blobField) {
      if (q.where && this.blobField in q.where) {
        throw storageError("invalid_input", `cannot filter on blob field "${this.blobField}"`);
      }
      if (order?.field === this.blobField) {
        throw storageError("invalid_input", `cannot order by blob field "${this.blobField}"`);
      }
      if (q.select?.includes(this.blobField)) {
        throw storageError("invalid_input", `cannot select blob field "${this.blobField}"`);
      }
    }
    const out = {};
    const where = compileWhere(q.where);
    if (where.length > 0)
      out.where = where;
    if (order?.field) {
      out.orderBy = {
        field: order.field,
        type: order.type ?? this.schema.fieldTypes?.[order.field] ?? "text",
        dir: order.dir ?? q.order ?? "asc"
      };
    }
    if (q.limit !== undefined)
      out.limit = q.limit;
    if (q.after !== undefined)
      out.after = q.after;
    if (q.select)
      out.select = [...q.select];
    return out;
  }
  startRead(op, signal) {
    this.assertReadable();
    const what = `${op} on "${this.name}"`;
    const backend = this.requireBackend();
    throwIfAborted2(signal, what);
    const guard = async (run) => {
      throwIfAborted2(signal, what);
      try {
        return await run();
      } catch (err) {
        throwIfAborted2(signal, what, err);
        throw err;
      }
    };
    return { backend, call: signal ? { signal } : undefined, guard };
  }
  async put(value, opts = {}) {
    this.assertWritable();
    const { expectVersion } = opts;
    if (expectVersion !== undefined && !(Number.isSafeInteger(expectVersion) && expectVersion >= 0)) {
      throw storageError("invalid_input", `expectVersion must be a whole number of 0 or more, not ${expectVersion}`);
    }
    const backend = this.requireBackend();
    const id = this.idOf(value);
    const metadata = { ...value };
    let content;
    if (this.blobField) {
      const raw = metadata[this.blobField];
      delete metadata[this.blobField];
      if (raw !== undefined && raw !== null)
        content = encodeBlob(raw);
    }
    const req = {
      ns: this.ns,
      collection: this.name,
      id,
      metadata,
      versioned: this.versioned,
      ...expectVersion === undefined ? {} : { expectVersion },
      ...content
    };
    await this.ensure(backend);
    return backend.put(req);
  }
  async patch(id, fields2) {
    this.assertWritable();
    for (const fixed of [this.schema.key, this.blobField]) {
      if (fixed && fixed in fields2) {
        throw storageError("invalid_input", `cannot patch "${fixed}": use put()`);
      }
    }
    const backend = this.requireBackend();
    const sent = { ...fields2 };
    await this.ensure(backend);
    return backend.patch(this.ns, this.name, id, sent);
  }
  async get(id, opts = {}) {
    const { backend, call, guard } = this.startRead("get", opts.signal);
    await this.ensure(backend);
    const withBlob = this.blobField ? { ...call, withBlob: true } : call;
    const rec = await guard(() => backend.get(this.ns, this.name, id, withBlob));
    if (!rec)
      return null;
    const blob = this.blobField && rec.hasBlob && !rec.blob ? await guard(() => backend.readBlob(this.ns, this.name, id, call)) : rec.blob ?? null;
    return this.hydrate(rec, blob);
  }
  async query(q = {}) {
    const { backend, call, guard } = this.startRead("query", q.signal);
    await this.ensure(backend);
    const bq = this.toBackendQuery(q);
    const want = q.limit;
    const rows = [];
    let after = bq.after;
    let seen;
    for (let pages = 0;; pages++) {
      const remaining = want === undefined ? MAX_PAGE : want - rows.length;
      if (remaining <= 0)
        break;
      const page = await guard(() => backend.query(this.ns, this.name, {
        ...bq,
        limit: Math.min(MAX_PAGE, remaining),
        ...after === undefined ? {} : { after }
      }, call));
      rows.push(...page.records);
      if (!page.nextCursor)
        break;
      if (want !== undefined && rows.length >= want)
        break;
      if (page.nextCursor === seen)
        break;
      seen = page.nextCursor;
      after = page.nextCursor;
      if (pages + 1 >= MAX_SCAN_PAGES) {
        throw storageError("invalid_input", `query on "${this.name}" exceeded ${MAX_SCAN_PAGES * MAX_PAGE} rows — pass a limit, narrow the where, or page with page()/after`);
      }
    }
    const out = want === undefined ? rows : rows.slice(0, want);
    return out.map((r) => ({ ...r.metadata }));
  }
  async page(q = {}) {
    const { backend, call, guard } = this.startRead("page", q.signal);
    await this.ensure(backend);
    const { records, nextCursor } = await guard(() => backend.query(this.ns, this.name, this.toBackendQuery(q), call));
    return {
      items: records.map((r) => ({ ...r.metadata })),
      ...nextCursor ? { nextCursor } : {}
    };
  }
  async count(q = {}) {
    const { backend, call, guard } = this.startRead("count", q.signal);
    await this.ensure(backend);
    const { where } = this.toBackendQuery(q);
    return guard(() => backend.count(this.ns, this.name, where ? { where } : {}, call));
  }
  async delete(id) {
    this.assertWritable();
    const backend = this.requireBackend();
    await this.ensure(backend);
    return backend.delete(this.ns, this.name, id);
  }
  del(id) {
    return this.delete(id);
  }
  async blob(id) {
    this.assertReadable();
    const backend = this.requireBackend();
    await this.ensure(backend);
    return backend.readBlob(this.ns, this.name, id);
  }
  async versions(id) {
    this.assertReadable();
    const backend = this.requireBackend();
    await this.ensure(backend);
    const list = await backend.listVersions(this.ns, this.name, id);
    return list.map((v) => ({ version: v.version, createdAt: v.createdAt }));
  }
  async getVersion(id, version) {
    this.assertReadable();
    const backend = this.requireBackend();
    await this.ensure(backend);
    const rec = await backend.getVersion(this.ns, this.name, id, version);
    if (!rec)
      return null;
    const blob = this.blobField && rec.hasBlob ? await backend.readVersionBlob(this.ns, this.name, id, version) : null;
    return this.hydrate(rec, blob);
  }
  async revert(id, version) {
    this.assertWritable();
    const backend = this.requireBackend();
    await this.ensure(backend);
    return backend.revert(this.ns, this.name, id, version);
  }
}

class NamespaceImpl {
  backend;
  id;
  mode;
  sharing;
  constructor(backend, id, mode, sharing) {
    this.backend = backend;
    this.id = id;
    this.mode = mode;
    this.sharing = sharing;
  }
  collection(name, schema) {
    return new CollectionImpl(this.backend, this.id, name, schema, this.mode, this.sharing);
  }
}

class Storage {
  client;
  resolver;
  #sharing;
  constructor(client) {
    this.client = client;
    this.resolver = new BackendResolver(() => client.storageBackend, () => client.serverCapable, () => new CloudStorageBackend(client));
  }
  available() {
    return this.resolver.available();
  }
  get grants() {
    this.#sharing ??= new NamespaceSharing({
      resource: "storage",
      client: this.client,
      local: this.localGrantStore(),
      ownNs: () => this.client.appId
    });
    return this.#sharing;
  }
  namespace(appId, opts = {}) {
    const { id, mode } = deriveNamespace(this.client.appId, appId, opts.mode);
    const sharing = this.grants;
    sharing.assertLocalAccess(id, mode);
    return new NamespaceImpl(this.resolver.resolve(), id, mode, sharing);
  }
  localGrantStore() {
    if (this.client.grantStore)
      return this.client.grantStore;
    const backend = this.client.storageBackend;
    return backend instanceof MemoryBackend ? backend.grants : null;
  }
}
// src/core/_internal/cache.ts
var DEFAULT_CACHE = Object.freeze({
  maxEntries: 256,
  ttlMs: 5 * 60000
});
function resolveCacheConfig(override) {
  if (override === false || override === undefined)
    return;
  return {
    maxEntries: override.maxEntries ?? DEFAULT_CACHE.maxEntries,
    ttlMs: override.ttlMs ?? DEFAULT_CACHE.ttlMs
  };
}
function clone(value) {
  if (typeof structuredClone === "function") {
    return structuredClone(value);
  }
  return JSON.parse(JSON.stringify(value));
}

class LruCache {
  cfg;
  store = new Map;
  constructor(cfg) {
    this.cfg = cfg;
  }
  get(key) {
    const entry = this.store.get(key);
    if (!entry)
      return;
    if (entry.expiresAt <= Date.now()) {
      this.store.delete(key);
      return;
    }
    this.store.delete(key);
    this.store.set(key, entry);
    return clone(entry.value);
  }
  set(key, value) {
    this.store.delete(key);
    this.store.set(key, { value: clone(value), expiresAt: Date.now() + this.cfg.ttlMs });
    while (this.store.size > this.cfg.maxEntries) {
      const oldest = this.store.keys().next().value;
      if (oldest === undefined)
        break;
      this.store.delete(oldest);
    }
  }
  clear() {
    this.store.clear();
  }
  get size() {
    return this.store.size;
  }
}
function stableStringify(value) {
  const seen = new WeakSet;
  const walk = (v) => {
    if (v === null || typeof v !== "object")
      return v;
    if (seen.has(v))
      return "[circular]";
    seen.add(v);
    if (Array.isArray(v))
      return v.map(walk);
    const obj = v;
    const out = {};
    for (const k of Object.keys(obj).sort()) {
      out[k] = walk(obj[k]);
    }
    return out;
  };
  try {
    return JSON.stringify(walk(value));
  } catch {
    return String(value);
  }
}
function fnv1a(input) {
  let hash = 2166136261;
  for (let i = 0;i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}
function cacheKey(method, path, body, query) {
  const canonical = `${method.toUpperCase()}|${path}|${stableStringify(query ?? null)}|${stableStringify(body ?? null)}`;
  return `${fnv1a(canonical)}|${canonical.length}`;
}

// src/core/_internal/observable.ts
class Observable {
  listeners = new Set;
  value;
  constructor(initial) {
    this.value = initial;
  }
  get() {
    return this.value;
  }
  set(value) {
    this.value = value;
    for (const listener of this.listeners) {
      try {
        listener(value);
      } catch {}
    }
  }
  subscribe(listener) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

// src/resources/sync/emit.ts
function emit(listeners, ...args) {
  for (const listener of listeners) {
    try {
      listener(...args);
    } catch {}
  }
}

// src/resources/sync/errors.ts
var syncError = subsystemError;
function isEpochMismatch(err) {
  if (!err || typeof err !== "object")
    return false;
  const e = err;
  if (e.status !== 409)
    return false;
  const body = e.body;
  return !!body && typeof body === "object" && body.code === "cursor_epoch_mismatch";
}

// src/localAgents/config.ts
var config = {};
function configureLocalAgents(next) {
  config = { ...config, ...next };
}
function localAgentsConfig() {
  return config;
}
async function unifiedToken() {
  return signedInToken().catch(() => null);
}
async function signedInToken() {
  const client = config.client;
  if (!client)
    return null;
  try {
    return await client.accessToken() || null;
  } catch (err) {
    if (client.session?.status === "signed_out")
      return null;
    throw err;
  }
}
function unifiedApiUrl() {
  return config.client?.apiUrl ?? "";
}

// src/resources/sync/live.ts
var [RETRY_MIN_MS, RETRY_MAX_MS] = [3000, 20000];
var SIGN_WAIT_MS = 1e4;
var ACCESS_ENDED = 4403;
function retryDelay(tries, maxMs, minMs = 1000) {
  return minMs + Math.random() * (Math.min(maxMs, minMs * 2 ** tries) - minMs);
}
function pageHidden() {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}
function withApiPrefix(base) {
  const trimmed = base.replace(/\/+$/, "");
  return /\/v\d+$/.test(trimmed) ? trimmed : `${trimmed}/api/v1`;
}
function liveSocketUrl(client, path, explicit) {
  const api = client.apiUrl.trim();
  const configured = localAgentsConfig().wsBaseUrl?.trim();
  const base = explicit?.trim() && withApiPrefix(explicit.trim()) || configured && withApiPrefix(configured) || /^https?:\/\//i.test(api) && withApiPrefix(api) || `${typeof location !== "undefined" ? location.origin : "http://localhost"}/api/v1`;
  const url = new URL(`${base}${path}`);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

class LiveSocket {
  client;
  path;
  opts;
  onFrame;
  onConnection;
  clientId = null;
  heard = 0;
  ws = null;
  opened = false;
  barred = false;
  awaited = false;
  tries = 0;
  retryTimer = null;
  WS;
  constructor(client, path, opts, onFrame, onConnection) {
    this.client = client;
    this.path = path;
    this.opts = opts;
    this.onFrame = onFrame;
    this.onConnection = onConnection;
    this.WS = opts.webSocket ?? globalThis.WebSocket;
  }
  get connected() {
    return this.clientId !== null;
  }
  open() {
    this.opened = true;
    this.connect();
  }
  close() {
    this.opened = false;
    this.disconnect();
  }
  wake() {
    this.awaited = this.barred;
    if (!this.barred)
      this.connect();
  }
  allow() {
    if (!this.barred)
      return;
    this.barred = false;
    if (this.awaited)
      this.connect();
    else
      this.scheduleRetry();
    this.awaited = false;
  }
  renewed(clientId, before) {
    this.tries = 0;
    if (this.heard > before)
      return;
    setTimeout(() => this.heard > before || this.drop(clientId), SIGN_WAIT_MS);
  }
  drop(clientId) {
    if (this.clientId !== clientId)
      return;
    this.disconnect();
    this.scheduleRetry();
  }
  send(frame) {
    if (!this.connected)
      return;
    try {
      this.ws?.send(JSON.stringify(frame));
    } catch {}
  }
  async connect() {
    if (!this.WS || this.ws || !this.opened || pageHidden())
      return;
    if (this.retryTimer)
      clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const token = await this.client.accessToken?.().catch(() => "");
    if (this.ws || !this.opened)
      return;
    const url = liveSocketUrl(this.client, this.path, this.opts.wsBaseUrl);
    let ws;
    try {
      ws = token ? new this.WS(url, [`unified-bearer.${token}`]) : new this.WS(url);
    } catch {
      return this.scheduleRetry();
    }
    this.ws = ws;
    ws.onmessage = (e) => {
      if (this.ws !== ws)
        return;
      this.heard++;
      let frame;
      try {
        frame = JSON.parse(String(e.data));
      } catch {
        return;
      }
      if (frame.type === "hello") {
        this.clientId = String(frame.clientId);
        emit([this.onConnection], true);
        return;
      }
      emit([this.onFrame], frame);
    };
    ws.onclose = (e) => {
      if (this.ws !== ws)
        return;
      this.barred = e.code === ACCESS_ENDED;
      this.disconnect();
      this.scheduleRetry();
    };
  }
  scheduleRetry() {
    if (!this.opened || this.barred || pageHidden() || this.retryTimer)
      return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, retryDelay(++this.tries, RETRY_MAX_MS, RETRY_MIN_MS));
  }
  disconnect() {
    if (this.retryTimer)
      clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const ws = this.ws;
    this.ws = null;
    const was = this.connected;
    this.clientId = null;
    try {
      ws?.close(1000);
    } catch {}
    if (was)
      emit([this.onConnection], false);
  }
}

// src/resources/sync/types.ts
var MAX_UPDATE_BYTES = 256 * 1024;

// src/resources/sync/doc.ts
var [POLL_MIN_MS, POLL_MAX_MS] = [2250, 3750];
var [RENEW_MIN_MS, RENEW_MAX_MS] = [16000, 20000];
var [REFUSED_MIN_MS, REFUSED_MAX_MS] = [4 * 60000, 6 * 60000];
var GAP_WAIT_MS = 400;
var TIMEOUT_MS = 15000;
var LONG_READ_TIMEOUT_MS = 60000;
var RETRY_MAX_MS2 = 15000;
var MAX_PRESENCE_CHARS = 4096;
var MAX_OUTLIVING_CHARS = 64 * 1024;
var outlivingChars = 0;
var sizeOf = ({ body }) => body.data.length + (body.snapshot?.length ?? 0) + 300;
function outliving(client) {
  const { options } = client;
  const send = (url, init) => options.fetch(url, { ...init, keepalive: true });
  const own = { ...options, fetch: send };
  return new Proxy(client, { get: (c, key) => key === "options" ? own : Reflect.get(c, key) });
}
function codeOf(e) {
  const code = typeof e.body?.code === "string" ? e.body.code : e.code;
  return typeof code === "string" ? code : "network_error";
}
var STORED = new Error("already stored");
var LOG_REPLACED = "doc_log_replaced";
var logReplaced = () => Object.assign(new Error("the document's log was replaced"), { code: LOG_REPLACED });
function isRefusal({ status }) {
  return status !== undefined && status >= 400 && status < 500 && ![401, 408, 429].includes(status);
}
function decodeRead(res) {
  return {
    snapshot: res.snapshot ? base64ToBytes(res.snapshot) : null,
    updates: res.updates.map((u) => base64ToBytes(u.data)),
    seq: res.seq
  };
}

class SyncDoc {
  client;
  ref;
  onClose;
  seq = 0;
  snapshotSeq = 0;
  closed = false;
  loaded = false;
  logId = null;
  stale = false;
  ahead = new Map;
  pending = [];
  reason = null;
  noAccess = null;
  pumping = false;
  wake = null;
  slow = false;
  msPerChar = 1 / 50;
  updateListeners = new Set;
  presenceListeners = new Set;
  peers = new Map;
  myPresence = null;
  gapTimer = null;
  readTimer;
  catchingUp = null;
  readWanted = false;
  renewWanted = false;
  socket;
  route;
  onVisibility = (e) => {
    if (pageHidden())
      return this.sendAll();
    if (e.type === "pagehide")
      return;
    this.socket.wake();
    this.refresh();
  };
  constructor(client, workspaceId, ref, socketOpts, onClose) {
    this.client = client;
    this.ref = ref;
    this.onClose = onClose;
    const doc = [ref.ns, ref.collection, ref.id].map(encodeURIComponent).join("/");
    this.route = `/sync/${encodeURIComponent(workspaceId)}/docs/${doc}`;
    this.socket = new LiveSocket(client, `${this.route}/live`, socketOpts, (f) => this.onFrame(f), (c) => this.onConnection(c));
  }
  async load() {
    if (this.closed)
      throw new Error("SyncDoc is closed");
    if (typeof document !== "undefined")
      document.addEventListener("visibilitychange", this.onVisibility);
    globalThis.addEventListener?.("pagehide", this.onVisibility);
    this.socket.open();
    const res = await this.read(0);
    if (this.closed)
      throw new Error("SyncDoc is closed");
    this.seq = Math.max(this.seq, res.seq);
    if (res.logId && res.logId !== this.logId)
      this.ahead.clear();
    this.logId = res.logId ?? this.logId;
    this.loaded = true;
    setTimeout(() => this.arrived(), 0);
    this.scheduleReads();
    if (this.readWanted)
      this.catchUp();
    return decodeRead(res);
  }
  async readFrom(after = 0) {
    const res = await this.read(after);
    if (!this.isOurs(res.logId)) {
      this.catchUp();
      throw logReplaced();
    }
    this.drain();
    return decodeRead(res);
  }
  onUpdate(listener) {
    this.updateListeners.add(listener);
    return () => this.updateListeners.delete(listener);
  }
  append(data, opts = {}) {
    if (this.closed)
      return Promise.reject(new Error("SyncDoc is closed"));
    return new Promise((resolve, reject) => {
      const { orState, marker = false } = opts;
      const several = Array.isArray(data);
      const rebuild = !!orState && !several && data.length > MAX_UPDATE_BYTES;
      const body = {
        op: crypto.randomUUID(),
        data: rebuild || several ? "" : bytesToBase64(data),
        ...opts.expectSeq !== undefined ? { expectSeq: opts.expectSeq } : {},
        ...opts.snapshot ? { snapshot: bytesToBase64(opts.snapshot) } : {}
      };
      const how = { parts: null, orState, marker, madeFor: null, replaced: false, rebuild };
      const p = { body, ...how, resolve, reject, abort: null, outlives: false };
      if (several)
        this.startParts(p, data);
      this.pending.push(p);
      this.pump();
      if (pageHidden())
        this.sendAll();
    });
  }
  get unsaved() {
    const count = this.pending.length;
    if (this.stale || this.held)
      return { count, reason: LOG_REPLACED };
    return { count, reason: (count ? this.reason : null) ?? (this.closed ? null : this.noAccess) };
  }
  get held() {
    return this.pending.some((p) => this.isHeld(p));
  }
  isHeld({ orState, madeFor }) {
    return !orState && madeFor !== null && madeFor !== this.logId;
  }
  async snapshot(state, seq) {
    const { logId } = this;
    const res = await this.post("/snapshot", {
      data: bytesToBase64(state),
      seq
    });
    if (logId === this.logId)
      this.snapshotSeq = Math.max(this.snapshotSeq, res.snapshotSeq);
  }
  setPresence(state) {
    if (state && JSON.stringify(state).length > MAX_PRESENCE_CHARS)
      throw syncError("invalid_input", `presence is over ${MAX_PRESENCE_CHARS} characters`);
    this.myPresence = state ?? null;
    this.socket.send({ type: "presence", state: this.myPresence });
  }
  presence() {
    return [...this.peers.values()];
  }
  onPresence(listener) {
    this.presenceListeners.add(listener);
    return () => this.presenceListeners.delete(listener);
  }
  get live() {
    return this.socket.connected;
  }
  close() {
    if (this.closed)
      return;
    this.closed = true;
    if (!this.pumping)
      this.leavePage();
    this.socket.close();
    if (this.gapTimer)
      clearTimeout(this.gapTimer);
    this.scheduleReads();
    this.updateListeners.clear();
    this.handBack();
    this.onClose();
  }
  leavePage() {
    if (typeof document !== "undefined")
      document.removeEventListener("visibilitychange", this.onVisibility);
    globalThis.removeEventListener?.("pagehide", this.onVisibility);
  }
  onFrame(frame) {
    if (frame.type === "update") {
      if (frame.logId !== this.logId)
        return void this.catchUp();
      const seq = Number(frame.seq);
      this.settle(frame.op, seq);
      if (seq > this.seq && !this.ahead.has(seq))
        this.ahead.set(seq, base64ToBytes(String(frame.data)));
      this.arrived();
    } else if (frame.type === "presence") {
      const clientId = String(frame.clientId);
      if (frame.state === null || frame.state === undefined)
        this.peers.delete(clientId);
      else
        this.peers.set(clientId, { clientId, userId: String(frame.userId), state: frame.state });
      this.emitPresence();
    }
  }
  onConnection(connected) {
    if (this.closed)
      return;
    if (connected) {
      if (this.myPresence !== null)
        this.socket.send({ type: "presence", state: this.myPresence });
      this.catchUp();
      this.wake?.();
    } else if (this.peers.size) {
      this.peers.clear();
      this.emitPresence();
    }
    this.scheduleReads();
  }
  drain() {
    if (!this.loaded)
      return;
    for (const seq of this.ahead.keys())
      if (seq <= this.seq)
        this.ahead.delete(seq);
    for (let next = this.seq + 1;this.ahead.has(next); next++) {
      const data = this.ahead.get(next);
      this.ahead.delete(next);
      this.seq = next;
      if (data)
        this.emitUpdate(data, { seq: next, snapshot: false, replay: false });
    }
  }
  arrived() {
    this.drain();
    if (!this.loaded || this.closed || !this.ahead.size || this.gapTimer)
      return;
    this.gapTimer = setTimeout(() => {
      this.gapTimer = null;
      if (this.ahead.size)
        this.catchUp();
    }, GAP_WAIT_MS);
  }
  catchUp() {
    this.readWanted = true;
    if (!this.loaded)
      return Promise.resolve();
    this.catchingUp ??= this.doCatchUp();
    return this.catchingUp;
  }
  async doCatchUp() {
    try {
      while (this.readWanted) {
        this.readWanted = false;
        const clientId = this.renewWanted ? this.socket.clientId : null;
        this.renewWanted = false;
        const { logId } = this;
        try {
          const res = await this.read(this.seq, clientId);
          this.slow = false;
          const replay = res.logId !== this.logId;
          if (replay && this.logId !== logId) {
            this.readWanted = true;
            continue;
          }
          if (replay)
            this.adopt(res);
          this.stale = false;
          this.deliver(res, replay);
          this.pump();
        } catch (err) {
          const e = err;
          this.slow = !this.slow && codeOf(e) === "timeout";
          if (e.status === 401)
            this.noAccess = "sign_in_again";
          else if (isRefusal(e))
            this.noAccess = codeOf(e);
        }
      }
    } finally {
      this.catchingUp = null;
    }
  }
  isOurs(logId) {
    if (!this.loaded)
      return true;
    this.logId ??= logId;
    return logId === this.logId;
  }
  adopt(res) {
    for (const p of this.pending)
      p.madeFor ??= this.logId;
    this.logId = res.logId;
    this.seq = 0;
    this.snapshotSeq = 0;
    this.ahead.clear();
    for (const u of res.updates)
      if (u.op)
        this.settle(u.op, u.seq, true);
    for (const p of this.pending) {
      p.rebuild = p.replaced = !!p.orState;
      p.abort?.abort(logReplaced());
    }
    this.handBack();
    this.wake?.();
    this.emitUpdate(new Uint8Array, { seq: 0, snapshot: true, replay: true });
  }
  handBack() {
    if (!this.closed || !this.held)
      return;
    for (const p of this.pending.splice(0)) {
      if (this.isHeld(p))
        p.reject(logReplaced());
      else
        this.pending.push(p);
    }
  }
  deliver(res, replay) {
    const from = replay ? 0 : this.seq;
    if (res.snapshot && res.snapshotSeq > from) {
      this.seq = Math.max(this.seq, res.snapshotSeq);
      const info = { seq: res.snapshotSeq, snapshot: true, replay };
      this.emitUpdate(base64ToBytes(res.snapshot), info);
    }
    for (const u of res.updates) {
      if (u.seq <= from)
        continue;
      const own = !replay && this.ahead.get(u.seq) === null;
      this.seq = Math.max(this.seq, u.seq);
      if (!own)
        this.emitUpdate(base64ToBytes(u.data), { seq: u.seq, snapshot: false, replay });
    }
    this.drain();
  }
  scheduleReads() {
    clearTimeout(this.readTimer);
    if (!this.loaded || this.closed)
      return;
    const refused = this.noAccess && this.noAccess !== "sign_in_again";
    const [min, max] = refused ? [REFUSED_MIN_MS, REFUSED_MAX_MS] : this.live ? [RENEW_MIN_MS, RENEW_MAX_MS] : [POLL_MIN_MS, POLL_MAX_MS];
    this.readTimer = setTimeout(() => {
      this.scheduleReads();
      if (!pageHidden() || this.held)
        this.refresh();
    }, min + Math.random() * (max - min));
  }
  refresh() {
    this.renewWanted = true;
    this.catchUp();
  }
  settle(op, seq, byRead = false) {
    const p = this.pending.find((p2) => p2.body.op === op);
    if (!p)
      return;
    const { body, parts } = p;
    if (byRead)
      this.post("/updates", body).catch(() => {});
    if (seq > this.seq)
      this.ahead.set(seq, p.marker ? new Uint8Array : null);
    if (body.snapshot)
      this.snapshotSeq = Math.max(this.snapshotSeq, seq);
    if (parts) {
      if (!parts.at)
        parts.first = seq;
      parts.last = seq;
      p.body = { op: crypto.randomUUID(), data: parts.data[++parts.at] ?? "" };
    } else {
      this.drop(p);
      p.resolve({ seq });
    }
    p.abort?.abort(STORED);
    this.wake?.();
  }
  startParts(p, updates) {
    const data = updates.map(bytesToBase64);
    p.parts = { data, at: 0, first: 0, last: 0 };
    p.body = { op: crypto.randomUUID(), data: data[0] };
  }
  async finish(p, parts) {
    const start = parts.first - 1;
    const inRow = parts.last - start === parts.data.length;
    let log = await this.read(inRow ? parts.last : start);
    const isCovered = this.snapshotSeq > start;
    if (inRow && isCovered)
      log = await this.read(start);
    if (p.rebuild || !this.isOurs(log.logId))
      throw logReplaced();
    const again = !inRow || isCovered ? p.orState?.again?.(decodeRead(log)) : null;
    if (again)
      return this.startParts(p, again);
    this.drop(p);
    p.resolve({ seq: parts.last });
  }
  async pump() {
    if (this.pumping)
      return;
    this.pumping = true;
    let tries = 0;
    let redone = null;
    for (;; ) {
      const p = this.pending.find((p2) => !this.isHeld(p2));
      if (!p)
        break;
      try {
        await this.trySend(p, tries > 0);
        tries = 0;
      } catch (err) {
        const e = err;
        const code = codeOf(e);
        const redo = p.orState && (code === "doc_log_full" || code === "doc_seq_conflict");
        if (redo)
          p.rebuild = true;
        if (err === STORED || !this.pending.includes(p) || this.isHeld(p)) {
          tries = 0;
        } else if (redo && redone !== p) {
          redone = p;
          tries = 1;
          continue;
        } else if (isRefusal(e) && !redo && code !== LOG_REPLACED) {
          this.drop(p);
          p.reject(Object.assign(new Error(e.message), { code, status: e.status, cause: err }));
          continue;
        } else {
          this.reason = e.status === 401 ? "sign_in_again" : code;
          tries = redo ? 1 : tries + 1;
          await this.wait(retryDelay(tries, RETRY_MAX_MS2));
          continue;
        }
      }
      this.reason = null;
      if (this.noAccess)
        this.refresh();
    }
    this.reason = null;
    this.pumping = false;
    if (this.closed)
      this.leavePage();
  }
  fits(p) {
    return outlivingChars + sizeOf(p) <= MAX_OUTLIVING_CHARS;
  }
  sendAll() {
    for (const p of this.pending) {
      if (this.isHeld(p) || p.rebuild)
        return;
      if (!p.outlives && p.body.data) {
        if (!this.fits(p))
          return;
        this.store(p).catch(() => {});
      }
      if (!p.orState && !p.marker)
        return;
    }
  }
  async store(p, abort) {
    const { body } = p;
    const size = pageHidden() && this.fits(p) ? sizeOf(p) : 0;
    outlivingChars += size;
    if (size)
      p.outlives = true;
    let res;
    try {
      res = await this.post("/updates", body, abort, size > 0);
    } finally {
      outlivingChars -= size;
      if (size)
        p.outlives = false;
    }
    if (typeof res?.seq !== "number")
      throw new Error("the server's answer has no seq");
    if (!this.loaded && res.logId !== this.logId) {
      this.ahead.clear();
      this.logId = res.logId;
    }
    if (!this.isOurs(res.logId))
      throw logReplaced();
    this.settle(body.op, res.seq);
    this.arrived();
  }
  drop(p) {
    this.pending.splice(this.pending.indexOf(p), 1);
  }
  async trySend(p, again) {
    if (again) {
      await this.catchUp();
      if (!this.pending.includes(p))
        return;
    }
    if (this.stale || this.isHeld(p))
      throw logReplaced();
    if (p.rebuild && p.orState) {
      const log = await this.read(0);
      if (!this.pending.includes(p))
        return;
      if (!this.isOurs(log.logId))
        throw logReplaced();
      let state;
      try {
        state = p.orState.state(decodeRead(log), p.replaced);
      } catch (err) {
        this.drop(p);
        return p.reject(err);
      }
      p.body = {
        op: crypto.randomUUID(),
        data: bytesToBase64(p.orState.marker),
        expectSeq: log.seq,
        snapshot: bytesToBase64(state)
      };
      p.parts = null;
      p.marker = true;
      p.rebuild = false;
    }
    if (p.parts && p.parts.at === p.parts.data.length)
      return this.finish(p, p.parts);
    p.abort = new AbortController;
    await this.store(p, p.abort);
  }
  wait(ms) {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        globalThis.removeEventListener?.("online", done);
        this.wake = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      globalThis.addEventListener?.("online", done);
      this.wake = done;
    });
  }
  async read(after, clientId = null) {
    const out = { logId: this.logId, seq: 0, snapshotSeq: 0, snapshot: null, updates: [] };
    const long = this.slow || after === 0 || after < Math.max(this.seq, this.snapshotSeq);
    let ms = long ? LONG_READ_TIMEOUT_MS : TIMEOUT_MS;
    let compacted = 0;
    let from = after;
    const { heard } = this.socket;
    for (let renew = clientId;; renew = null) {
      const page = renew ? await this.request("/live", { method: "POST", body: { clientId: renew, after: from } }, ms) : await this.request("", { method: "GET", query: { after: from } }, ms);
      if (renew && page.live === false)
        this.socket.drop(renew);
      else if (renew)
        this.socket.renewed(renew, heard);
      if (page.logId !== out.logId) {
        const restart = out.logId !== null && from > 0;
        Object.assign(out, { logId: page.logId, snapshotSeq: 0, snapshot: null, updates: [] });
        if (restart) {
          from = compacted = 0;
          ms = LONG_READ_TIMEOUT_MS;
          continue;
        }
      }
      const ours = this.isOurs(page.logId);
      if (!ours)
        this.stale = true;
      else
        for (const u of page.updates)
          if (u.op)
            this.settle(u.op, u.seq, true);
      compacted = page.snapshotSeq ?? compacted;
      if (page.snapshot) {
        out.snapshot = page.snapshot;
        out.snapshotSeq = compacted;
        out.updates = [];
      }
      out.updates = out.updates.concat(page.updates);
      out.seq = page.seq;
      if (!page.more)
        break;
      const last = page.updates.at(-1)?.seq ?? compacted;
      if (last <= from)
        throw new Error("the document read made no progress");
      from = last;
    }
    if (this.isOurs(out.logId))
      this.snapshotSeq = Math.max(this.snapshotSeq, compacted);
    if (this.noAccess) {
      this.noAccess = null;
      this.scheduleReads();
    }
    this.socket.allow();
    return out;
  }
  async post(suffix, body, abort, outlives = false) {
    const { snapshot, data } = body;
    const ms = TIMEOUT_MS + (snapshot ?? data).length * this.msPerChar;
    const log = this.loaded && this.logId ? { logId: this.logId } : {};
    try {
      return await this.request(suffix, { method: "POST", body: { ...body, ...log } }, ms, abort, outlives ? outliving(this.client) : this.client);
    } catch (err) {
      if (codeOf(err) === "timeout")
        this.msPerChar = Math.min(this.msPerChar * 2, 0.1);
      if (err.status === 409 && codeOf(err) === LOG_REPLACED) {
        this.stale = true;
        this.catchUp();
      }
      throw err;
    }
  }
  request(suffix, options, ms, abort = new AbortController, client = this.client) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        abort.abort(Object.assign(new Error("the request timed out"), { code: "timeout" }));
      }, ms);
      abort.signal.addEventListener("abort", () => reject(abort.signal.reason), { once: true });
      client.request(`/api/v1${this.route}${suffix}`, {
        ...options,
        retry: false,
        signal: abort.signal
      }).then(resolve, reject).finally(() => clearTimeout(timer));
    });
  }
  emitUpdate(data, info) {
    emit(this.updateListeners, data, info);
  }
  emitPresence() {
    emit(this.presenceListeners, this.presence());
  }
}

// src/resources/sync/snapshot.ts
var encoder = new TextEncoder;
var decoder = new TextDecoder;
function encodeSnapshot2(workspaceId, cursor, records, savedAt) {
  const envelope = { v: 1, workspaceId, cursor, savedAt, records };
  return encoder.encode(JSON.stringify(envelope));
}
function decodeSnapshot(bytes, expectedWorkspaceId) {
  try {
    const parsed = JSON.parse(decoder.decode(bytes));
    if (!parsed || parsed.v !== 1)
      return null;
    if (parsed.workspaceId !== expectedWorkspaceId)
      return null;
    if (!Array.isArray(parsed.records))
      return null;
    return {
      v: 1,
      workspaceId: parsed.workspaceId,
      cursor: parsed.cursor ?? null,
      savedAt: typeof parsed.savedAt === "number" ? parsed.savedAt : 0,
      records: parsed.records
    };
  } catch {
    return null;
  }
}

// src/resources/sync/workspace.ts
var PAGE_LIMIT = 500;
var SNAPSHOT_DEBOUNCE_MS = 2000;
var BACKOFF_CAP_MS = 60000;
var DEFAULT_POLL_MS = 5000;
var MIN_POLL_MS = 1000;
var OFFLINE_AFTER_FAILURES = 2;
var defaultTiming = {
  now: () => Date.now(),
  sleep: (ms, signal) => new Promise((resolve) => {
    if (signal?.aborted)
      return resolve();
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      resolve();
    }, { once: true });
  })
};
function fromWire(rec) {
  return {
    ns: rec.ns,
    collection: rec.collection,
    id: rec.id,
    metadata: { ...rec.metadata ?? {} },
    version: rec.version,
    deleted: false,
    syncId: rec.syncId,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
    hasBlob: rec.hasBlob,
    ...rec.blobEncoding !== undefined ? { blobEncoding: rec.blobEncoding } : {}
  };
}
function withEdit(rec, { op, at }) {
  if (op.delete)
    return;
  const blob = op.replace ? undefined : rec;
  const blobEncoding = op.blobEncoding ?? blob?.blobEncoding;
  return {
    ns: op.ns,
    collection: op.collection,
    id: op.id,
    metadata: nextMetadata(rec?.metadata, op.replace, op.patch),
    version: rec?.version ?? 0,
    deleted: false,
    syncId: rec?.syncId ?? 0,
    createdAt: rec?.createdAt ?? at,
    updatedAt: at,
    hasBlob: op.blobHash !== undefined || (blob?.hasBlob ?? false),
    ...blobEncoding !== undefined ? { blobEncoding } : {}
  };
}
function sameRow(a, b) {
  const [x, y] = [a, b].map((r) => r && stableStringify([r.version, r.hasBlob, r.blobEncoding ?? null, r.metadata]));
  return x === y;
}
function collectionOf(pk) {
  const [ns, collection] = refOf(pk);
  return cpkOf(ns, collection);
}
function cloneRecord(rec) {
  return { ...rec, metadata: stripNulls(rec.metadata) };
}
function toWireOp(op) {
  const { ns, collection, id, replace, bytes } = op;
  return {
    ns,
    collection,
    id,
    ...op.patch !== undefined ? { patch: op.patch } : {},
    ...replace !== undefined ? { replace: true, patch: replace } : {},
    delete: op.delete,
    blob_hash: op.blobHash,
    blob_encoding: op.blobEncoding,
    bytes
  };
}

class WorkspaceSync {
  client;
  workspaceId;
  backend;
  timing;
  status;
  pollIntervalMs;
  store = new Map;
  seenSyncId = new Map;
  edited = new Map;
  guessed = new Set;
  collectionListeners = new Map;
  statusObs = new Observable({ state: "idle" });
  cursor = null;
  bootstrapped = false;
  running = false;
  failures = 0;
  stopped = false;
  startPromise = null;
  syncInflight = null;
  loopPromise = null;
  saveTimer = null;
  nap = new AbortController;
  quietMs;
  stirred = false;
  refusedListeners = new Set;
  socketOpts;
  docs = new Set;
  constructor(client, workspaceId, backend = null, opts = {}, timing = defaultTiming) {
    this.client = client;
    this.workspaceId = workspaceId;
    this.backend = backend;
    this.timing = timing;
    this.pollIntervalMs = Math.max(MIN_POLL_MS, opts.pollIntervalMs ?? DEFAULT_POLL_MS);
    this.quietMs = this.pollIntervalMs;
    this.socketOpts = {
      ...opts.wsBaseUrl !== undefined ? { wsBaseUrl: opts.wsBaseUrl } : {},
      ...opts.webSocket !== undefined ? { webSocket: opts.webSocket } : {}
    };
    this.status = this.statusObs;
  }
  start() {
    this.startPromise ??= this.doStart();
    return this.startPromise;
  }
  async stop() {
    this.running = false;
    this.stopped = true;
    this.nap.abort();
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.onVisibility);
    }
    for (const d of [...this.docs])
      d.close();
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this.backend) {
      try {
        await this.flushSnapshot();
      } catch {}
    }
  }
  sync() {
    this.syncInflight ??= this.runCatchUp().finally(() => {
      this.syncInflight = null;
    });
    return this.syncInflight;
  }
  doc(ref) {
    const d = new SyncDoc(this.client, this.workspaceId, { ...ref }, this.socketOpts, () => this.docs.delete(d));
    this.docs.add(d);
    return d;
  }
  collection(ns, collection) {
    const cpk = cpkOf(ns, collection);
    return {
      get: (id) => {
        const rec = this.store.get(cpk)?.get(id);
        return rec ? cloneRecord(rec) : null;
      },
      list: (filter) => {
        const rows = [...this.store.get(cpk)?.values() ?? []].map(cloneRecord);
        const where = filter?.where;
        return where ? rows.filter((r) => Object.keys(where).every((k) => r.metadata[k] === where[k])) : rows;
      },
      subscribe: (listener) => {
        const set = this.collectionListeners.get(cpk) ?? new Set;
        this.collectionListeners.set(cpk, set);
        set.add(listener);
        return () => {
          set.delete(listener);
        };
      }
    };
  }
  async apply(ops) {
    if (ops.length < 1 || ops.length > 200) {
      throw syncError("invalid_input", "apply() expects between 1 and 200 ops");
    }
    const sent = JSON.parse(JSON.stringify(ops));
    const at = this.timing.now();
    const mine = new Map;
    for (const op of sent) {
      const pk = pkOf(op.ns, op.collection, op.id);
      const current = this.getRecord(pk);
      const row = this.edited.get(pk) ?? { stored: current, edits: [] };
      const edit = { op, at };
      row.edits.push(edit);
      this.edited.set(pk, row);
      this.setRecord(pk, withEdit(current, edit));
      mine.set(edit, pk);
    }
    const pks = new Set(mine.values());
    this.notifyRows(pks);
    try {
      const res = await this.client.request(this.path("/apply"), {
        method: "POST",
        body: { ops: sent.map(toWireOp) },
        retry: false
      });
      const { results } = res;
      for (const [i, edit] of [...mine.keys()].entries()) {
        edit.syncId = results[i]?.syncId ?? 0;
        if (results.length !== sent.length)
          edit.stale = true;
      }
      this.notifyRows([...pks].filter((pk) => this.settle(pk)));
      this.scheduleSnapshotSave();
      if ([...mine.keys()].some((edit) => edit.stale))
        this.pollNow();
      else
        this.stir();
      return results;
    } catch (err) {
      for (const pk of pks) {
        const row = this.edited.get(pk);
        if (row)
          row.edits = row.edits.filter((edit) => !mine.has(edit));
        this.settle(pk);
      }
      this.notifyRows(pks);
      const status = err?.status ?? 0;
      if (status >= 400 && status < 500)
        emit(this.refusedListeners, { ops, error: err });
      else
        this.stir();
      throw err;
    }
  }
  settle(pk) {
    const row = this.edited.get(pk);
    if (!row)
      return false;
    let leftOut = false;
    for (let edit = row.edits[0];edit?.syncId !== undefined; edit = row.edits[0]) {
      row.edits.shift();
      const seen = this.seenSyncId.get(pk) ?? -1;
      if (row.stored?.syncId === edit.syncId)
        continue;
      if (edit.stale || seen >= edit.syncId && !this.guessed.has(pk)) {
        leftOut = true;
        continue;
      }
      const next = withEdit(row.stored, edit);
      row.stored = next && { ...next, version: next.version + 1, syncId: edit.syncId };
      this.guessed.add(pk);
      this.seenSyncId.set(pk, Math.max(seen, edit.syncId - 1));
    }
    this.setStored(pk, row.stored);
    if (!row.edits.length)
      this.edited.delete(pk);
    return leftOut;
  }
  setStored(pk, stored) {
    const row = this.edited.get(pk);
    if (row)
      row.stored = stored;
    this.setRecord(pk, row ? row.edits.reduce(withEdit, stored) : stored);
  }
  onRefused(listener) {
    this.refusedListeners.add(listener);
    return () => {
      this.refusedListeners.delete(listener);
    };
  }
  async doStart() {
    this.running = true;
    if (this.backend) {
      this.setStatus({ state: "hydrating" });
      try {
        const bytes = await this.backend.load(this.workspaceId);
        if (bytes) {
          const snap = decodeSnapshot(bytes, this.workspaceId);
          if (snap)
            this.applySnapshot(snap);
        }
      } catch {}
    }
    if (!this.running)
      return;
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.onVisibility);
    }
    this.loopPromise = this.pollLoop();
  }
  async pollLoop() {
    let backoff = this.pollIntervalMs;
    while (this.running) {
      const wasOffline = this.statusObs.get().state === "offline";
      let ok = false;
      try {
        await this.sync();
        ok = true;
      } catch (err) {
        this.recordFailure(err);
      }
      if (!this.running)
        break;
      if (ok) {
        this.failures = 0;
        this.setStatus({ state: "live", lastSyncAt: this.timing.now() });
        backoff = this.pollIntervalMs;
        await this.rest(wasOffline ? 0 : this.nextQuiet());
      } else {
        const delay2 = backoff;
        backoff = this.doubled(backoff);
        await this.rest(delay2);
      }
    }
  }
  doubled(ms) {
    return Math.min(ms * 2, Math.max(BACKOFF_CAP_MS, this.pollIntervalMs));
  }
  nextQuiet() {
    const ms = this.quietMs;
    this.quietMs = this.doubled(ms);
    return ms;
  }
  async rest(ms) {
    const from = this.timing.now();
    let wait = ms;
    this.stirred = false;
    do {
      if (this.stirred)
        wait = Math.min(wait, this.nextQuiet());
      this.stirred = false;
      const { signal } = this.nap = new AbortController;
      if (pageHidden()) {
        await new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      } else {
        const left = from + wait - this.timing.now();
        await this.timing.sleep(Math.min(wait, Math.max(0, left)), signal);
      }
    } while (this.running && (this.stirred || pageHidden()));
  }
  stir() {
    this.quietMs = this.pollIntervalMs;
    this.stirred = true;
    this.nap.abort();
  }
  onVisibility = () => {
    if (!pageHidden())
      this.pollNow();
  };
  pollNow() {
    this.quietMs = this.pollIntervalMs;
    this.nap.abort();
  }
  recordFailure(err) {
    this.failures += 1;
    if (this.failures >= OFFLINE_AFTER_FAILURES) {
      this.setStatus({ state: "offline", error: err });
    }
  }
  async runCatchUp() {
    const touched = new Set;
    try {
      if (!this.bootstrapped)
        await this.bootstrap(touched);
      await this.deltaDrain(touched);
    } catch (err) {
      if (!isEpochMismatch(err))
        throw err;
      this.clearStore();
      if (this.backend) {
        try {
          await this.backend.clear(this.workspaceId);
        } catch {}
      }
      this.cursor = null;
      this.bootstrapped = false;
      const reset = new Set;
      await this.bootstrap(reset);
      await this.deltaDrain(reset);
      this.notifyAllSubscribers();
      this.scheduleSnapshotSave();
      return;
    }
    this.notifyCollections(touched);
    this.scheduleSnapshotSave();
  }
  async bootstrap(touched) {
    this.setStatus({ state: "bootstrapping" });
    const staleCandidates = new Set([...this.viewKeys(), ...this.edited.keys()]);
    this.seenSyncId.clear();
    for (const pk of staleCandidates)
      this.guessed.add(pk);
    const seenKeys = new Set;
    let res;
    do {
      res = await this.client.request(this.path("/bootstrap"), {
        method: "GET",
        query: { cursor: res?.cursor, limit: PAGE_LIMIT },
        retry: false
      });
      for (const rec of res.records)
        seenKeys.add(pkOf(rec.ns, rec.collection, rec.id));
      this.ingest(res.records, touched);
    } while (!res.complete);
    this.cursor = res.cursor;
    this.bootstrapped = true;
    this.reconcileStale(staleCandidates, seenKeys, touched);
  }
  reconcileStale(candidates, seen, touched) {
    for (const pk of candidates) {
      if (seen.has(pk))
        continue;
      const row = this.edited.get(pk);
      for (const edit of row?.edits ?? [])
        edit.stale = true;
      if (row || this.getRecord(pk))
        touched.add(collectionOf(pk));
      this.setStored(pk, undefined);
      this.seenSyncId.delete(pk);
      this.guessed.delete(pk);
    }
  }
  async deltaDrain(touched) {
    let res;
    do {
      res = await this.client.request(this.path("/delta"), {
        method: "GET",
        query: { cursor: this.cursor ?? undefined, limit: PAGE_LIMIT },
        retry: false
      });
      this.ingest(res.records, touched);
      this.cursor = res.cursor;
    } while (res.hasMore);
  }
  ingest(records, touched) {
    let changed = false;
    for (const rec of records) {
      const pk = pkOf(rec.ns, rec.collection, rec.id);
      const seen = this.seenSyncId.get(pk);
      if (seen !== undefined && seen >= rec.syncId)
        continue;
      this.seenSyncId.set(pk, rec.syncId);
      const stored = rec.deleted ? undefined : fromWire(rec);
      const had = this.getRecord(pk);
      const row = this.edited.get(pk);
      const echo = this.guessed.delete(pk) && sameRow(row ? row.stored : had, stored);
      this.setStored(pk, stored);
      if (echo)
        continue;
      if (stored || had)
        touched.add(collectionOf(pk));
      changed = true;
    }
    if (changed)
      this.stir();
  }
  applySnapshot(snap) {
    this.clearStore();
    for (const rec of snap.records) {
      const pk = pkOf(rec.ns, rec.collection, rec.id);
      this.setStored(pk, { ...rec, deleted: false, metadata: { ...rec.metadata } });
      this.seenSyncId.set(pk, rec.syncId);
    }
    this.cursor = snap.cursor ?? null;
    this.bootstrapped = this.cursor !== null;
  }
  scheduleSnapshotSave() {
    if (!this.backend || this.stopped)
      return;
    if (this.saveTimer)
      clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.flushSnapshot();
    }, SNAPSHOT_DEBOUNCE_MS);
  }
  async flushSnapshot() {
    if (!this.backend)
      return;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    const records = [...new Set([...this.viewKeys(), ...this.edited.keys()])].flatMap((pk) => {
      const row = this.edited.get(pk);
      const rec = row ? row.stored : this.getRecord(pk);
      return rec ? [{ ...rec, syncId: this.seenSyncId.get(pk) ?? rec.syncId }] : [];
    });
    const bytes = encodeSnapshot2(this.workspaceId, this.cursor, records, this.timing.now());
    await this.backend.save(this.workspaceId, bytes);
  }
  setStatus(next) {
    const cur = this.statusObs.get();
    const lastSyncAt = next.lastSyncAt ?? cur.lastSyncAt;
    const status = {
      state: next.state,
      ...lastSyncAt !== undefined ? { lastSyncAt } : {},
      ...next.error !== undefined ? { error: next.error } : {}
    };
    this.statusObs.set(status);
  }
  getRecord(pk) {
    return this.store.get(collectionOf(pk))?.get(refOf(pk)[2]);
  }
  setRecord(pk, rec) {
    const cpk = collectionOf(pk);
    const id = refOf(pk)[2];
    const rows = this.store.get(cpk) ?? new Map;
    this.store.set(cpk, rows);
    if (rec)
      rows.set(id, rec);
    else
      rows.delete(id);
  }
  viewKeys() {
    return [...this.store.values()].flatMap((rows) => [...rows.values()].map((r) => pkOf(r.ns, r.collection, r.id)));
  }
  clearStore() {
    this.store.clear();
    this.seenSyncId.clear();
    this.guessed.clear();
    for (const row of this.edited.values()) {
      row.stored = undefined;
      for (const edit of row.edits)
        edit.stale = true;
    }
  }
  notifyCollections(touched) {
    for (const cpk of touched)
      this.fireCollection(cpk);
  }
  notifyRows(pks) {
    this.notifyCollections(new Set([...pks].map(collectionOf)));
  }
  notifyAllSubscribers() {
    for (const cpk of this.collectionListeners.keys())
      this.fireCollection(cpk);
  }
  fireCollection(cpk) {
    emit(this.collectionListeners.get(cpk) ?? []);
  }
  path(suffix) {
    return `/api/v1/sync/${encodeURIComponent(this.workspaceId)}${suffix}`;
  }
}

// src/resources/sync/sync.ts
class Sync {
  client;
  workspaces = new Map;
  #sharing;
  constructor(client) {
    this.client = client;
  }
  get grants() {
    if (!this.#sharing) {
      this.#sharing = new NamespaceSharing({
        resource: "sync",
        client: this.client,
        local: this.client.grantStore ?? null,
        ownNs: () => this.client.appId
      });
    }
    return this.#sharing;
  }
  async listWorkspaces() {
    const res = await this.client.request("/api/v1/sync/workspaces", {
      method: "GET",
      retry: false
    });
    return res.workspaces;
  }
  async head(workspaceId) {
    const res = await this.client.request(`/api/v1/sync/${encodeURIComponent(workspaceId)}/head`, { method: "GET", retry: false });
    return res.cursor;
  }
  async delta(workspaceId, opts) {
    return this.client.request(`/api/v1/sync/${encodeURIComponent(workspaceId)}/delta`, {
      method: "GET",
      query: {
        cursor: opts.cursor,
        ...opts.ns ? { ns: opts.ns } : {},
        ...opts.thin ? { thin: "1" } : {},
        ...opts.limit ? { limit: opts.limit } : {}
      },
      retry: false
    });
  }
  workspace(workspaceId, opts = {}) {
    let ws = this.workspaces.get(workspaceId);
    if (!ws) {
      ws = new WorkspaceSync(this.client, workspaceId, this.resolveBackend(), opts);
      this.workspaces.set(workspaceId, ws);
    }
    return ws;
  }
  resolveBackend() {
    return this.client.snapshotBackend ?? null;
  }
}
// src/resources/usage.ts
var PLAN_FREE_ID = 0;
function isCloudPlan(plan) {
  return Number.isFinite(plan.id) && plan.id > PLAN_FREE_ID;
}

class Usage {
  client;
  constructor(client) {
    this.client = client;
  }
  get(options = {}) {
    const req = withSignal({ method: "GET" }, options.signal);
    if (options.scope)
      req.query = { scope: options.scope };
    return this.client.request("/api/v1/usage", req);
  }
}
function formatTokenCount(n) {
  if (!Number.isFinite(n) || n < 0)
    return "0";
  if (n >= 1e6)
    return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
  if (n >= 1000)
    return `${(n / 1000).toFixed(n >= 1e4 ? 0 : 1)}k`;
  return String(Math.round(n));
}
function formatUsd(n) {
  return `$${(Number.isFinite(n) ? n : 0).toFixed(2)}`;
}
function formatTimeUntil(target, now = Date.now()) {
  if (target == null)
    return null;
  const t = target instanceof Date ? target.getTime() : new Date(target).getTime();
  if (!Number.isFinite(t))
    return null;
  const ms = t - now;
  if (ms <= 0)
    return null;
  const mins = Math.floor(ms / 60000);
  if (mins < 60)
    return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24)
    return `${hrs}h`;
  return `${Math.floor(hrs / 24)}d`;
}
function summarizeUsage(usage, options = {}) {
  const warnThreshold = options.warnThreshold ?? 0.9;
  const now = options.now ?? Date.now();
  const { plan, period, daily, credits } = usage;
  const dailyMetered = daily.limit > 0;
  const ratio = dailyMetered ? Math.min(1, Math.max(0, daily.used / daily.limit)) : null;
  const totalTokens = period.input_tokens + period.output_tokens;
  return {
    planName: plan.name,
    daily: {
      used: daily.used,
      limit: dailyMetered ? daily.limit : null,
      usedLabel: formatTokenCount(daily.used),
      limitLabel: dailyMetered ? formatTokenCount(daily.limit) : null,
      ratio,
      percent: ratio === null ? null : Math.round(ratio * 100),
      isMetered: dailyMetered,
      isNearLimit: ratio !== null && ratio >= warnThreshold,
      isOverLimit: ratio !== null && ratio >= 1,
      resetsInLabel: formatTimeUntil(daily.resets_at, now)
    },
    period: {
      inputTokens: period.input_tokens,
      outputTokens: period.output_tokens,
      totalTokens,
      requestCount: period.request_count,
      cost: period.cost,
      inputLabel: formatTokenCount(period.input_tokens),
      outputLabel: formatTokenCount(period.output_tokens),
      totalLabel: formatTokenCount(totalTokens),
      requestsLabel: formatTokenCount(period.request_count),
      costLabel: formatUsd(period.cost),
      resetsInLabel: formatTimeUntil(period.resets_at, now),
      daysRemaining: period.days_remaining
    },
    credits: {
      balance: credits.balance,
      balanceLabel: formatUsd(credits.balance),
      hasBalance: credits.balance !== 0
    },
    subscription: {
      expiresAt: plan.plan_expires_at,
      renewsAt: plan.renews_at,
      autoRenew: plan.auto_renew,
      hasTerm: plan.plan_expires_at !== null,
      status: plan.plan_expires_at === null ? null : plan.auto_renew ? "renews" : "expires",
      endsInLabel: formatTimeUntil(plan.plan_expires_at, now)
    }
  };
}
// src/resources/usage-analytics.ts
function isTimestamp(value) {
  return typeof value === "number" && Number.isFinite(new Date(value).getTime());
}
function calculateUsagePace(window, { now = Date.now() } = {}) {
  const { used, limit, startsAt, resetsAt } = window;
  if (used === null || !Number.isFinite(used) || used < 0 || limit === null || !Number.isFinite(limit) || limit <= 0 || !isTimestamp(startsAt) || !isTimestamp(resetsAt) || !isTimestamp(now) || resetsAt <= startsAt || now < startsAt || now >= resetsAt)
    return null;
  const duration = resetsAt - startsAt;
  const elapsed = now - startsAt;
  const elapsedRatio = elapsed / duration;
  const sampled = elapsed >= Math.max(60000, duration * 0.01);
  const projectedUsed = sampled ? used / elapsedRatio : null;
  if (used >= limit) {
    return {
      status: "exhausted",
      elapsedRatio,
      projectedUsed: Number.isFinite(projectedUsed) ? projectedUsed : null,
      exhaustsAt: now
    };
  }
  if (projectedUsed === null || !Number.isFinite(projectedUsed))
    return null;
  const status = projectedUsed <= limit * 0.9 ? "ahead" : projectedUsed <= limit ? "on-track" : "over-pace";
  const exhaustsAt = status === "over-pace" ? now + (limit - used) / used * elapsed : null;
  if (exhaustsAt !== null && !isTimestamp(exhaustsAt))
    return null;
  return { status, elapsedRatio, projectedUsed, exhaustsAt };
}
function aggregateUsageHistory(rows, { now = Date.now(), days = 7 } = {}) {
  if (!isTimestamp(now) || !Number.isInteger(days) || days < 1 || days > 366) {
    throw new RangeError("Expected a valid timestamp and 1–366 calendar days");
  }
  if (rows == null)
    return null;
  const history = { days: [], tokens: 0, byModel: Object.create(null) };
  const buckets = new Map;
  for (let offset = days - 1;offset >= 0; offset--) {
    const date = new Date(now);
    date.setDate(date.getDate() - offset);
    date.setHours(0, 0, 0, 0);
    const startsAt = date.getTime();
    if (!isTimestamp(startsAt))
      throw new RangeError("Calendar day is outside the date range");
    const year = date.getFullYear();
    const yearLabel = year >= 0 && year <= 9999 ? String(year).padStart(4, "0") : `${year < 0 ? "-" : "+"}${String(Math.abs(year)).padStart(6, "0")}`;
    const day = {
      date: `${yearLabel}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`,
      startsAt,
      tokens: 0,
      byModel: Object.create(null)
    };
    history.days.push(day);
    buckets.set(startsAt, day);
  }
  for (const row of rows) {
    if (!row || !isTimestamp(row.timestamp) || !Number.isFinite(row.tokens) || row.tokens < 0 || typeof row.model !== "string" || row.model.length === 0)
      throw new TypeError("Expected a valid timestamp, model name, and nonnegative token count");
    if (row.timestamp > now)
      continue;
    const date = new Date(row.timestamp);
    date.setHours(0, 0, 0, 0);
    const day = buckets.get(date.getTime());
    if (!day)
      continue;
    history.tokens += row.tokens;
    if (!Number.isFinite(history.tokens))
      throw new RangeError("Usage token total overflow");
    day.tokens += row.tokens;
    day.byModel[row.model] = (day.byModel[row.model] ?? 0) + row.tokens;
    history.byModel[row.model] = (history.byModel[row.model] ?? 0) + row.tokens;
  }
  return history;
}
// src/resources/users.ts
var MAX_LIST_IDS = 100;

class Users {
  client;
  constructor(client) {
    this.client = client;
  }
  me(options = {}) {
    return this.client.request("/api/v1/me", withSignal({ method: "GET" }, options.signal));
  }
  get(id, options = {}) {
    return this.client.request(`/api/v1/users/${encodeURIComponent(id)}`, withSignal({ method: "GET" }, options.signal));
  }
  async list(ids, options = {}) {
    const deduped = Array.from(new Set(ids.map((id) => id.trim()).filter((id) => id.length > 0)));
    if (deduped.length === 0)
      return { users: [] };
    if (deduped.length > MAX_LIST_IDS) {
      throw new UnifiedError("invalid_input", `users.list accepts at most ${MAX_LIST_IDS} ids, got ${deduped.length}`);
    }
    return this.client.request("/api/v1/users", withSignal({ method: "GET", query: { ids: deduped.join(",") } }, options.signal));
  }
}
// src/resources/videos.ts
var ACCEPTED_VIDEO_TYPES = ["video/"];
function videoPath(id) {
  return `/api/v1/videos/${encodeURIComponent(id)}`;
}

class Videos {
  client;
  constructor(client) {
    this.client = client;
  }
  create(params, options = {}) {
    const form = new FormData;
    form.append("prompt", params.prompt);
    form.append("model", params.model);
    appendDefined(form, params, ["seconds", "size", "generate_audio"]);
    if (params.input_reference) {
      form.append("input_reference", params.input_reference, params.input_reference_filename || "reference.png");
    }
    return this.client.request("/api/v1/videos", withSignal({ method: "POST", body: form }, options.signal));
  }
  retrieve(videoId, options = {}) {
    return this.client.request(videoPath(videoId), withSignal({ method: "GET" }, options.signal));
  }
  content(videoId, options = {}) {
    const req = { method: "GET", acceptedContentTypes: ACCEPTED_VIDEO_TYPES };
    return this.client.requestBinary(`${videoPath(videoId)}/content`, withSignal(req, options.signal)).then((r) => ({ bytes: r.bytes, mimeType: r.contentType || "video/mp4" }));
  }
  async waitUntilReady(videoId, options = {}) {
    const timeoutMs = options.timeoutMs ?? 600000;
    return pollUntil({
      timeoutMs,
      intervalMs: options.pollIntervalMs ?? 5000,
      ...options.signal && { signal: options.signal },
      poll: () => this.retrieve(videoId, withSignal({}, options.signal)),
      isDone: (v) => v.status === "completed" || v.status === "failed",
      eagerDeadline: true,
      abortError: () => {
        const err = new Error("Video poll aborted");
        err.name = "AbortError";
        return err;
      },
      onTimeout: (last) => {
        throw new Error(last ? `Video ${videoId} did not reach a terminal state within ${timeoutMs}ms (last status: ${last.status})` : `Video ${videoId} did not reach a terminal state within ${timeoutMs}ms`);
      }
    });
  }
}
// src/localAgents/_internal/runEvents.ts
function dispatchRunEvent(name, data, handlers) {
  switch (name) {
    case "line":
      if (typeof data.line === "string")
        handlers.onLine(data.line);
      break;
    case "exit":
      handlers.onExit({
        code: typeof data.code === "number" ? data.code : null,
        canceled: data.canceled === true,
        stderr: typeof data.stderr === "string" ? data.stderr : ""
      });
      break;
    case "mcp-list":
      if (typeof data.id === "string")
        handlers.onMcpList?.(data.id);
      break;
    case "mcp-call":
      if (typeof data.id === "string" && typeof data.name === "string") {
        handlers.onMcpCall?.(data.id, data.name, data.arguments);
      }
      break;
  }
}

// src/localAgents/dirListing.ts
function normalizeDirListing(value) {
  const v = value ?? {};
  const entries = Array.isArray(v.entries) ? v.entries.filter((e) => !!e && typeof e.name === "string" && typeof e.path === "string").map((e) => ({
    name: e.name,
    path: e.path,
    git: e.git === true
  })) : [];
  const suggested = Array.isArray(v.suggested) ? v.suggested.filter((s) => typeof s === "string") : null;
  return {
    path: typeof v.path === "string" ? v.path : null,
    parent: typeof v.parent === "string" ? v.parent : null,
    home: typeof v.home === "string" ? v.home : "",
    sep: typeof v.sep === "string" ? v.sep : "/",
    entries,
    ...typeof v.root === "string" && v.root ? { root: v.root } : {},
    ...suggested ? { suggested } : {},
    ...v.truncated === true ? { truncated: true } : {},
    ...v.restricted === true ? { restricted: true } : {}
  };
}

// src/localAgents/bridgeClient.ts
var BRIDGE_PORTS = [47825, 47826, 47827, 47828, 47829];
var PORT_KEY = "unified.agentBridge.port";
var TOKEN_KEY = "unified.agentBridge.token";
var SERVICE = "unified-agent-bridge";
var PROBE_TIMEOUT_MS = 1200;
var REQUEST_TIMEOUT_MS = 15000;
function readLocal(key) {
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}
function writeLocal(key, value) {
  try {
    if (value === null)
      globalThis.localStorage?.removeItem(key);
    else
      globalThis.localStorage?.setItem(key, value);
  } catch {}
}
function bridgeOrigin(port) {
  return `http://127.0.0.1:${port}`;
}
async function probe(port) {
  try {
    const res = await fetch(`${bridgeOrigin(port)}/health`, {
      method: "GET",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
    });
    if (!res.ok)
      return false;
    const body = await res.json();
    return body?.service === SERVICE;
  } catch {
    return false;
  }
}
function defaultPairName() {
  const name = localAgentsConfig().clientName?.trim() || "UnifiedAI app";
  if (typeof location === "undefined")
    return `${name} (browser)`;
  return `${name} — ${location.host}`;
}
function createBridgeClient(options) {
  let ownToken = null;
  let cachedPort = null;
  let scanFoundNothing = false;
  function token() {
    return options ? ownToken : readLocal(TOKEN_KEY);
  }
  function setToken(value) {
    if (options)
      ownToken = value;
    else
      writeLocal(TOKEN_KEY, value);
  }
  async function discover(force = false) {
    if (!force && cachedPort !== null)
      return cachedPort;
    if (options) {
      try {
        cachedPort = typeof options.port === "function" ? await options.port(force) : options.port;
      } catch {
        cachedPort = null;
      }
      return cachedPort;
    }
    if (!force && scanFoundNothing)
      return null;
    const remembered = Number(readLocal(PORT_KEY));
    const order = BRIDGE_PORTS.includes(remembered) ? [remembered, ...BRIDGE_PORTS.filter((p) => p !== remembered)] : [...BRIDGE_PORTS];
    for (const port of order) {
      if (await probe(port)) {
        cachedPort = port;
        writeLocal(PORT_KEY, String(port));
        return port;
      }
    }
    cachedPort = null;
    scanFoundNothing = true;
    writeLocal(PORT_KEY, null);
    return null;
  }
  function invalidatePort() {
    cachedPort = null;
    scanFoundNothing = false;
  }
  async function health() {
    const port = await discover(true);
    if (options)
      return { ok: port !== null && await probe(port), port };
    return { ok: port !== null, port };
  }
  async function requirePort(force = false) {
    const port = await discover(force);
    if (port === null)
      throw new Error("The desktop app isn't running on this machine.");
    return port;
  }
  async function pair(name = defaultPairName(), silent = false) {
    const origin = bridgeOrigin(await requirePort(true));
    const minted = options?.pair ? await options.pair(origin) : await pairByAccount(origin, name, silent);
    if (typeof minted !== "string" || !minted)
      throw new Error("Pairing returned no token.");
    setToken(minted);
    return minted;
  }
  async function pairByAccount(origin, name, silent) {
    const account = await unifiedToken();
    const res = await fetch(`${origin}/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name,
        ...silent ? { silent: true } : {},
        ...account ? { token: account } : {}
      })
    });
    if (res.status === 403)
      throw new Error("The desktop app declined this connection.");
    if (!res.ok)
      throw new Error(`Pairing failed (HTTP ${res.status}).`);
    return (await res.json())?.token;
  }
  let reauthorizing = null;
  function ensureToken() {
    if (!reauthorizing) {
      reauthorizing = pair(defaultPairName(), true).finally(() => {
        reauthorizing = null;
      });
    }
    return reauthorizing;
  }
  async function send(path, opts, bearer) {
    const port = await requirePort();
    return await fetch(`${bridgeOrigin(port)}${path}`, {
      method: opts.method ?? "GET",
      headers: {
        Authorization: `Bearer ${bearer}`,
        ...opts.body !== undefined ? { "Content-Type": "application/json" } : {}
      },
      ...opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {},
      ...opts.noTimeout ? {} : { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }
    });
  }
  async function withRetry(attempt2) {
    const bearer = token() ?? (options?.pair ? await ensureToken() : null);
    if (!bearer)
      throw new Error("Not connected to the desktop app.");
    let res;
    try {
      res = await attempt2(bearer);
    } catch {
      invalidatePort();
      await discover(true);
      res = await attempt2(bearer);
    }
    return res.status === 401 ? await attempt2(await ensureToken()) : res;
  }
  async function authed(path, opts = {}) {
    const res = await withRetry((bearer) => send(path, opts, bearer));
    if (!res.ok)
      throw new Error(`Agent bridge request failed (HTTP ${res.status}).`);
    return res;
  }
  async function request(path, opts = {}) {
    const res = await authed(path, opts);
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }
  async function openRunEvents(runId, handlers) {
    const controller = new AbortController;
    const res = await withRetry(async (bearer) => fetch(`${bridgeOrigin(await requirePort())}/runs/${encodeURIComponent(runId)}/events`, {
      headers: { Authorization: `Bearer ${bearer}`, Accept: "text/event-stream" },
      signal: controller.signal
    }));
    if (!res.ok || !res.body) {
      controller.abort();
      throw new Error(`Could not open the run stream (HTTP ${res.status}).`);
    }
    pump(res.body, handlers, controller.signal);
    return { close: () => controller.abort() };
  }
  return {
    token,
    hasToken: () => !!token(),
    clearToken: () => setToken(null),
    discover,
    invalidatePort,
    health,
    pair,
    ensureToken,
    request,
    detect: () => request("/detect"),
    async cursorModels(json) {
      const body = await request(`/cursor/models?format=${json ? "json" : "text"}`);
      return body?.output ?? "";
    },
    async startRun(body) {
      await authed("/runs", { method: "POST", body });
    },
    async stopRun(runId) {
      await authed(`/runs/${encodeURIComponent(runId)}/stop`, { method: "POST", body: {} });
    },
    async mcpResult(id, result) {
      await authed("/mcp/result", { method: "POST", body: { id, result } });
    },
    async listDir(path) {
      const body = await request("/list-dir", {
        method: "POST",
        body: path !== undefined ? { path } : {}
      });
      return normalizeDirListing(body);
    },
    async pickFolder() {
      const body = await request("/pick-folder", {
        method: "POST",
        body: {},
        noTimeout: true
      });
      return body?.path ?? null;
    },
    openRunEvents
  };
}
var local = createBridgeClient();
var bridgeToken = local.token;
var hasBridgeToken = local.hasToken;
var clearBridgeToken = local.clearToken;
var discoverBridge = local.discover;
var invalidateBridgePort = local.invalidatePort;
var bridgeHealth = local.health;
var pairBridge = local.pair;
var ensureBridgeToken = local.ensureToken;
var bridgeDetect = local.detect;
var bridgeCursorModels = local.cursorModels;
var bridgeStartRun = local.startRun;
var bridgeStopRun = local.stopRun;
var bridgeMcpResult = local.mcpResult;
var bridgeListDir = local.listDir;
var bridgePickFolder = local.pickFolder;
var openRunEvents = local.openRunEvents;
async function pump(body, handlers, signal) {
  const reader = body.getReader();
  const decoder2 = new TextDecoder;
  let buffer = "";
  let sawExit = false;
  const trackingHandlers = {
    ...handlers,
    onExit: (exit) => {
      sawExit = true;
      handlers.onExit(exit);
    }
  };
  try {
    for (;; ) {
      const { done, value } = await reader.read();
      if (done)
        break;
      buffer += decoder2.decode(value, { stream: true });
      let split;
      while ((split = indexOfFrameEnd(buffer)) !== -1) {
        const frame = buffer.slice(0, split);
        buffer = buffer.slice(split).replace(/^(\r?\n){2}/, "");
        dispatchFrame(frame, trackingHandlers);
      }
    }
    if (!sawExit && !signal.aborted) {
      handlers.onError?.("Agent bridge stream ended before the run finished");
    }
  } catch (err) {
    if (!signal.aborted) {
      handlers.onError?.(err instanceof Error ? err.message : String(err));
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}
function indexOfFrameEnd(buffer) {
  const lf = buffer.indexOf(`

`);
  const crlf = buffer.indexOf(`\r
\r
`);
  if (lf === -1)
    return crlf;
  if (crlf === -1)
    return lf;
  return Math.min(lf, crlf);
}
function dispatchFrame(frame, handlers) {
  let name = "message";
  const dataLines = [];
  for (const rawLine of frame.split(/\r?\n/)) {
    if (rawLine.startsWith(":"))
      continue;
    const colon = rawLine.indexOf(":");
    const field = colon === -1 ? rawLine : rawLine.slice(0, colon);
    const value = colon === -1 ? "" : rawLine.slice(colon + 1).replace(/^ /, "");
    if (field === "event")
      name = value;
    else if (field === "data")
      dataLines.push(value);
  }
  if (!dataLines.length)
    return;
  let data;
  try {
    data = JSON.parse(dataLines.join(`
`));
  } catch {
    return;
  }
  dispatchRunEvent(name, data, handlers);
}
// src/localAgents/relayClient.ts
var REQUEST_TIMEOUT_MS2 = 30000;
var WAKE_TIMEOUT_MS = 1e4;
var WAKE_RETRY_MS = 500;
var PING_INTERVAL_MS = 25000;
var TICKET_REFRESH_MARGIN_MS = 5000;
var BACKOFF_MIN_MS = 500;
var BACKOFF_MAX_MS = 15000;
var RENEW_AFTER_MS = 5.5 * 60 * 60000;
var DECLINED = "That computer declined this device.";
async function listRelayHosts() {
  const token = await signedInToken();
  return token ? relayHostsFor(token) : [];
}
async function relayHostsFor(token) {
  const base = unifiedApiUrl().replace(/\/+$/, "");
  const res = await fetch(`${base}/api/v1/relay/hosts`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!res.ok) {
    throw buildHttpError(`Relay host listing failed (HTTP ${res.status}).`, res.status, await readErrorBody(res), headersToRecord(res.headers));
  }
  const data = await res.json();
  const rows = Array.isArray(data) ? data : data?.hosts ?? [];
  if (!Array.isArray(rows))
    return [];
  return rows.filter(isRelayHost);
}
function isRelayHost(value) {
  const v = value;
  return !!v && typeof v.deviceId === "string" && typeof v.deviceName === "string";
}
async function relayFetch(path, init = {}) {
  const token = await unifiedToken();
  if (!token)
    return null;
  const base = unifiedApiUrl().replace(/\/+$/, "");
  return fetch(`${base}/api/v1/relay${path}`, {
    ...init,
    headers: { ...init.headers, Authorization: `Bearer ${token}` }
  });
}
async function relayJson(path, init) {
  const res = await relayFetch(path, init).catch(() => null);
  return res?.ok ? await res.json() : null;
}
function postJson(body) {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  };
}
async function relayStatus() {
  return relayJson("/status");
}
async function knockRelayHost(deviceId) {
  return relayJson(`/knock/${encodeURIComponent(deviceId)}`, { method: "POST" });
}
async function postRelayPresence(presence) {
  const res = await relayFetch("/presence", postJson(presence));
  if (!res)
    return { status: 0, answer: null };
  return {
    status: res.status,
    answer: res.ok ? await res.json() : null
  };
}

class RelayTicketError extends Error {
  fatal;
  constructor(message, fatal) {
    super(message);
    this.fatal = fatal;
  }
}
function ticketExpiry(ticket) {
  try {
    const b64 = (ticket.split(".")[0] ?? "").replace(/-/g, "+").replace(/_/g, "/");
    const x = JSON.parse(atob(b64)).x;
    return typeof x === "number" ? x : 0;
  } catch {
    return 0;
  }
}
async function fetchRelayTicket(hostDeviceId) {
  const res = await relayFetch("/ticket", postJson({ hostDeviceId, deviceId: clientDeviceId(), deviceName: clientDeviceName() }));
  if (!res)
    throw new RelayTicketError("Not signed in.", true);
  if (res.status === 503) {
    const { code } = await res.json().catch(() => ({}));
    throw new RelayTicketError("The relay hub isn't available right now.", code === "no_hub");
  }
  if (res.status === 401)
    throw new RelayTicketError("Relay sign-in was refused.", true);
  if (!res.ok)
    throw new RelayTicketError(`Relay ticket failed (HTTP ${res.status}).`, false);
  const body = await res.json();
  if (typeof body.url !== "string" || typeof body.ticket !== "string") {
    throw new RelayTicketError("Relay ticket response was malformed.", false);
  }
  return {
    url: body.url.replace(/^http/, "ws"),
    ticket: body.ticket,
    expiresAt: ticketExpiry(body.ticket)
  };
}
async function bearerSubprotocol() {
  const token = await unifiedToken();
  return token ? `unified-bearer.${token}` : null;
}
var CLIENT_ID_KEY = "unified.agentRelay.clientId";
function clientDeviceId() {
  try {
    const existing = globalThis.localStorage?.getItem(CLIENT_ID_KEY);
    if (existing)
      return existing;
    const fresh = crypto.randomUUID();
    globalThis.localStorage?.setItem(CLIENT_ID_KEY, fresh);
    return fresh;
  } catch {
    return "browser";
  }
}
function clientDeviceName() {
  const name = localAgentsConfig().clientName?.trim() || "UnifiedAI app";
  if (typeof location === "undefined")
    return name;
  return `${name} (${location.host})`;
}
var connections = new Map;
function connectRelayHost(deviceId) {
  const existing = connections.get(deviceId);
  if (existing)
    return existing;
  const conn = createConnection(deviceId);
  connections.set(deviceId, conn);
  return conn;
}
function closeRelayHost(deviceId) {
  connections.get(deviceId)?.close();
  connections.delete(deviceId);
}
function closeAllRelayHosts() {
  for (const id of [...connections.keys()])
    closeRelayHost(id);
}
function createConnection(deviceId) {
  const approval = new Observable("unknown");
  const connected = new Observable(false);
  const host = new Observable(null);
  const lastError = new Observable(null);
  const pending = new Map;
  const runs = new Map;
  const calls = new Map;
  const readyWaiters = [];
  let socket = null;
  let age = 0;
  let agedAt = 0;
  let backoff = BACKOFF_MIN_MS;
  let retryTimer = null;
  let closedByUs = false;
  let opening = false;
  let wakeUntil = 0;
  let ticket = null;
  function socketAge() {
    const now = Date.now();
    age += Math.max(0, now - agedAt);
    agedAt = now;
    return age;
  }
  function setAside() {
    const old = socket;
    socket = null;
    wakeUntil = 0;
    closeIfDone(old);
    approval.set("unknown");
    connected.set(false);
  }
  function closeIfDone(ws) {
    const busy = [...runs.values(), ...pending.values()].some((entry) => entry.ws === ws);
    if (ws !== socket && !busy)
      ws?.close();
  }
  function settleReady() {
    if (approval.get() !== "approved" || !connected.get())
      return;
    while (readyWaiters.length)
      readyWaiters.shift()?.resolve();
  }
  function failReady(message) {
    while (readyWaiters.length)
      readyWaiters.shift()?.reject(new Error(message));
  }
  function refuse(message) {
    lastError.set(message);
    failReady(message);
  }
  function notReadyReason() {
    if (!connected.get())
      return lastError.get() ?? "Couldn't reach that computer.";
    if (approval.get() === "denied")
      return DECLINED;
    return "That computer didn't answer in time.";
  }
  function send(frame, ws = socket) {
    if (ws?.readyState !== 1) {
      throw new Error("Not connected to that computer.");
    }
    ws.send(JSON.stringify(frame));
  }
  function trySend(frame, ws) {
    try {
      send(frame, ws);
    } catch {}
  }
  function request(frame, timeoutMs = REQUEST_TIMEOUT_MS2) {
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, ws: socket };
      if (timeoutMs !== null) {
        entry.timer = setTimeout(() => {
          takePending(id);
          reject(new Error("The other computer didn't answer in time."));
        }, timeoutMs);
      }
      pending.set(id, entry);
      try {
        send({ ...frame, id });
      } catch (err) {
        takePending(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }
  function take(from, id) {
    const entry = from.get(id);
    from.delete(id);
    if (entry)
      closeIfDone(entry.ws);
    return entry;
  }
  function takePending(id) {
    const entry = take(pending, id);
    clearTimeout(entry?.timer);
    return entry;
  }
  function handleFrame(frame, ws) {
    if (ws !== socket && (frame.type === "attached" || frame.type === "approval"))
      return;
    switch (frame.type) {
      case "attached": {
        const h = frame.host;
        if (h && typeof h.deviceId === "string")
          host.set(h);
        trySend({ type: "approve?" });
        break;
      }
      case "approval": {
        const state = frame.state;
        approval.set(state === "approved" || state === "pending" || state === "denied" ? state : "unknown");
        if (approval.get() === "approved")
          settleReady();
        if (approval.get() === "denied")
          refuse(DECLINED);
        break;
      }
      case "host-closed":
        if (runs.size)
          lastError.set("That computer went offline.");
        endAllRuns("the host went offline", ws);
        break;
      case "detect-result":
      case "cursor-models-result":
      case "pick-folder-result":
      case "list-dir-result":
      case "repo-root-result":
        if (typeof frame.id === "string")
          takePending(frame.id)?.resolve(frame);
        break;
      case "exit": {
        const runId = typeof frame.runId === "string" ? frame.runId : "";
        const run = take(runs, runId);
        if (run)
          dispatchRunEvent("exit", frame, run.handlers);
        break;
      }
      case "line":
      case "mcp-list":
      case "mcp-call": {
        const run = typeof frame.runId === "string" ? runs.get(frame.runId) : undefined;
        if (!run)
          break;
        if (frame.type !== "line" && typeof frame.id === "string")
          calls.set(frame.id, ws);
        dispatchRunEvent(frame.type, frame, run.handlers);
        break;
      }
      case "error": {
        const message = typeof frame.message === "string" ? frame.message : "Relay error";
        lastError.set(message);
        if (typeof frame.id === "string")
          takePending(frame.id)?.reject(new Error(message));
        if (typeof frame.runId === "string") {
          const run = take(runs, frame.runId);
          run?.handlers.onExit({ code: null, canceled: false, stderr: message });
        }
        break;
      }
    }
  }
  function endAllRuns(reason, ws) {
    for (const [runId, run] of [...runs]) {
      if (ws && run.ws !== ws)
        continue;
      take(runs, runId);
      run.handlers.onExit({
        code: null,
        canceled: false,
        stderr: `Relay connection lost: ${reason}`
      });
    }
    for (const [id, entry] of [...pending]) {
      if (ws && entry.ws !== ws)
        continue;
      takePending(id)?.reject(new Error(`Relay connection lost: ${reason}`));
    }
  }
  function reportOffline() {
    wakeUntil = 0;
    refuse("That computer is offline.");
  }
  async function open() {
    if (closedByUs || opening || socket)
      return;
    opening = true;
    try {
      await connect();
    } finally {
      opening = false;
    }
  }
  async function connect() {
    if (!wakeUntil)
      wakeUntil = Date.now() + WAKE_TIMEOUT_MS;
    const knock = await knockRelayHost(deviceId);
    if (closedByUs)
      return;
    if (knock && !knock.online)
      return reportOffline();
    if (!ticket || ticket.expiresAt - Date.now() < TICKET_REFRESH_MARGIN_MS) {
      try {
        ticket = await fetchRelayTicket(deviceId);
      } catch (err) {
        if (closedByUs)
          return;
        const message = err instanceof Error ? err.message : String(err);
        if (err instanceof RelayTicketError && err.fatal)
          return refuse(message);
        lastError.set(message);
        scheduleRetry();
        return;
      }
      if (closedByUs)
        return;
    }
    let ws;
    try {
      ws = new WebSocket(`${ticket.url}?ticket=${encodeURIComponent(ticket.ticket)}`);
    } catch (err) {
      lastError.set(err instanceof Error ? err.message : String(err));
      scheduleRetry();
      return;
    }
    let opened = false;
    let ping;
    socket = ws;
    age = 0;
    agedAt = Date.now();
    ws.onopen = () => {
      opened = true;
      ping = setInterval(() => {
        if (ws.readyState !== 1)
          return clearInterval(ping);
        socketAge();
        ws.send("ping");
      }, PING_INTERVAL_MS);
      connected.set(true);
      backoff = BACKOFF_MIN_MS;
      lastError.set(null);
    };
    ws.onmessage = (event) => {
      if (typeof event.data !== "string" || event.data === "pong")
        return;
      let frame;
      try {
        frame = JSON.parse(event.data);
      } catch {
        return;
      }
      handleFrame(frame, ws);
    };
    ws.onclose = (event) => {
      clearInterval(ping);
      if (socket !== ws)
        return endAllRuns("socket closed", ws);
      connected.set(false);
      if (!opened && event.code < 4000)
        ticket = null;
      socket = null;
      endAllRuns("socket closed", ws);
      if (event.code === 4403) {
        wakeUntil = 0;
        approval.set("denied");
        return refuse("That computer isn't yours to use.");
      }
      if (event.code === 4404) {
        if (Date.now() >= wakeUntil)
          return reportOffline();
        return scheduleRetry(WAKE_RETRY_MS);
      }
      wakeUntil = 0;
      if (readyWaiters.length)
        scheduleRetry();
    };
    ws.onerror = () => {
      if (socket === ws)
        lastError.set("Relay connection error.");
    };
  }
  function scheduleRetry(fixedMs) {
    if (closedByUs || retryTimer)
      return;
    const delay2 = fixedMs ?? backoff;
    if (fixedMs === undefined)
      backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      open();
    }, delay2);
  }
  open();
  async function ask(frame, timeoutMs) {
    await conn.ready();
    return request(frame, timeoutMs);
  }
  const conn = {
    deviceId,
    approval,
    connected,
    host,
    lastError,
    ready(timeoutMs = REQUEST_TIMEOUT_MS2) {
      if (socket && approval.get() === "approved" && socketAge() >= RENEW_AFTER_MS)
        setAside();
      if (connected.get() && approval.get() === "approved")
        return Promise.resolve();
      if (approval.get() === "denied") {
        return Promise.reject(new Error(DECLINED));
      }
      if (!retryTimer)
        open();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(notReadyReason())), timeoutMs);
        readyWaiters.push({
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          }
        });
        settleReady();
      });
    },
    async detect() {
      const frame = await ask({ type: "detect" });
      return {
        claudeCode: normalizeDetect(frame.claudeCode),
        cursor: normalizeDetect(frame.cursor)
      };
    },
    async cursorModels(json) {
      const frame = await ask({ type: "cursor-models", format: json ? "json" : "text" });
      return typeof frame.output === "string" ? frame.output : "";
    },
    async pickFolder() {
      const frame = await ask({ type: "pick-folder" }, null);
      return typeof frame.path === "string" ? frame.path : null;
    },
    async listDir(path) {
      const frame = await ask({ type: "list-dir", ...path !== undefined ? { path } : {} });
      return normalizeDirListing(frame);
    },
    async repoRoots(paths) {
      if (!paths.length)
        return [];
      const frame = await ask({ type: "repo-root", paths });
      const roots = Array.isArray(frame.roots) ? frame.roots : [];
      return paths.map((_, i) => {
        const r = roots[i];
        return typeof r === "string" && r ? r : null;
      });
    },
    async startRun(args, handlers) {
      await conn.ready();
      runs.set(args.runId, { handlers, ws: socket });
      try {
        send({ type: "start", ...args });
      } catch (err) {
        take(runs, args.runId);
        throw err;
      }
    },
    stopRun(runId) {
      trySend({ type: "stop", runId }, runs.get(runId)?.ws);
    },
    mcpResult(id, result) {
      trySend({ type: "mcp-result", id, result }, calls.get(id));
      calls.delete(id);
    },
    close() {
      closedByUs = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      endAllRuns("disconnected");
      socket?.close();
      socket = null;
      connected.set(false);
    }
  };
  return conn;
}
function normalizeDetect(value) {
  const v = value;
  return {
    found: v?.found === true,
    path: typeof v?.path === "string" ? v.path : null
  };
}
// src/localAgents/_internal/toolServer.ts
function errorResult(message) {
  return { content: [{ type: "text", text: message }], isError: true };
}
function stableStringify2(value) {
  if (value === null || typeof value !== "object")
    return JSON.stringify(value);
  if (Array.isArray(value))
    return `[${value.map(stableStringify2).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify2(value[k])}`).join(",")}}`;
}
function inflightKey(name, args) {
  return `${name} ${stableStringify2(args)}`;
}
function toMcpToolDef(spec) {
  const fn = spec.definition.function;
  return {
    name: fn.name,
    description: fn.description ?? "",
    inputSchema: fn.parameters ?? {
      type: "object",
      properties: {}
    }
  };
}
function createToolServer(tools, signal) {
  const inflight = new Map;
  async function execute(name, args) {
    const spec = tools?.find((t) => t.definition.function.name === name);
    if (!spec)
      return errorResult(`tool "${name}" is not available`);
    const input = args && typeof args === "object" ? args : {};
    try {
      const result = await spec.execute(input, signal);
      return { content: [{ type: "text", text: result.content }], isError: !!result.isError };
    } catch (err) {
      return errorResult(err instanceof Error ? err.message : String(err));
    }
  }
  return {
    list() {
      return (tools ?? []).map(toMcpToolDef);
    },
    call(name, args) {
      const key = inflightKey(name, args);
      let call = inflight.get(key);
      if (!call) {
        call = execute(name, args).finally(() => {
          if (inflight.get(key) === call)
            inflight.delete(key);
        });
        inflight.set(key, call);
      }
      return call;
    }
  };
}

// src/localAgents/transport.ts
var PREF_KEY = "unified.agentCompute.source";
function initialStatus() {
  return {
    connected: false,
    source: null,
    pref: loadPref(),
    bridgeAvailable: null,
    bridgePaired: hasBridgeToken(),
    bridgeDeviceId: null,
    bridgeDeviceName: null,
    bridgeCapabilities: null,
    relayHosts: [],
    relayHostsUnknown: false,
    resolving: false,
    lastError: null
  };
}
var status = new Observable(initialStatus());
function patch(next) {
  status.set({ ...status.get(), ...next });
}
function getLocalAgentStatus() {
  return status.get();
}
function onLocalAgentStatusChange(listener) {
  return status.subscribe(listener);
}
function isDesktopConnected() {
  return status.get().connected;
}
function loadPref() {
  try {
    const raw = globalThis.localStorage?.getItem(PREF_KEY) ?? null;
    if (!raw)
      return { kind: "auto" };
    const parsed = JSON.parse(raw);
    if (parsed?.kind === "relay" && typeof parsed.deviceId === "string")
      return parsed;
    if (parsed?.kind === "bridge" || parsed?.kind === "auto")
      return { kind: parsed.kind };
  } catch {}
  return { kind: "auto" };
}
function savePref(pref) {
  try {
    if (pref.kind === "auto")
      globalThis.localStorage?.removeItem(PREF_KEY);
    else
      globalThis.localStorage?.setItem(PREF_KEY, JSON.stringify(pref));
  } catch {}
}
var resolvePromise = null;
function resolveLocalAgentSource() {
  if (!resolvePromise) {
    patch({ resolving: true });
    resolvePromise = resolveSourceFor(status.get().pref).then((source) => {
      patch({ source, connected: source !== null, resolving: false });
      return source;
    }, (err) => {
      patch({
        source: null,
        connected: false,
        resolving: false,
        lastError: err instanceof Error ? err.message : String(err)
      });
      return null;
    });
  }
  return resolvePromise;
}
function setLocalAgentSource(pref) {
  patch({ pref });
  savePref(pref);
  if (pref.kind !== "relay")
    closeAllRelayHosts();
  return refreshLocalAgents();
}
function refreshLocalAgents() {
  resolvePromise = null;
  invalidateBridgePort();
  adoptRefused = "no";
  return resolveLocalAgentSource();
}
async function resolveSourceFor(pref) {
  if (pref.kind === "bridge") {
    return await bridgeUsable() ? { kind: "bridge" } : null;
  }
  if (pref.kind === "relay") {
    const hosts2 = await refreshRelayHosts();
    const host = hosts2.find((h) => h.deviceId === pref.deviceId);
    return {
      kind: "relay",
      deviceId: pref.deviceId,
      deviceName: host?.deviceName ?? pref.deviceId
    };
  }
  if (await bridgeUsable())
    return { kind: "bridge" };
  const hosts = await refreshRelayHosts();
  const first = hosts[0];
  if (first)
    return { kind: "relay", deviceId: first.deviceId, deviceName: first.deviceName };
  return null;
}
async function probeBridge() {
  const port = await discoverBridge();
  patch({ bridgeAvailable: port !== null });
  if (port === null)
    return false;
  if (hasBridgeToken())
    await refreshBridgeIdentity();
  return true;
}
async function bridgeUsable() {
  if (!await probeBridge())
    return false;
  if (!hasBridgeToken()) {
    await adoptApprovedOrigin();
    if (hasBridgeToken())
      await refreshBridgeIdentity();
  }
  return hasBridgeToken();
}
var adoptRefused = "no";
async function adoptApprovedOrigin() {
  if (hasBridgeToken())
    return;
  if (adoptRefused === "with-credential")
    return;
  if (adoptRefused === "without-credential" && await unifiedToken() === null)
    return;
  try {
    await ensureBridgeToken();
    patch({ bridgePaired: true, lastError: null });
    adoptRefused = "no";
  } catch {
    adoptRefused = await unifiedToken() === null ? "without-credential" : "with-credential";
  }
}
async function refreshBridgeIdentity() {
  try {
    const detected = await bridgeDetect();
    patch({
      bridgeDeviceId: typeof detected.deviceId === "string" ? detected.deviceId : null,
      bridgeDeviceName: typeof detected.deviceName === "string" ? detected.deviceName : null,
      bridgeCapabilities: capsOf(detected)
    });
  } catch {
    patch({ bridgeDeviceId: null, bridgeDeviceName: null, bridgeCapabilities: null });
  }
}
async function checkDesktopAvailable() {
  invalidateBridgePort();
  return await probeBridge();
}
async function connectDesktop(name) {
  const label = name ?? defaultPairName();
  try {
    await pairBridge(label, hasBridgeToken());
  } catch (err) {
    if (!hasBridgeToken())
      throw err;
    clearBridgeToken();
    await pairBridge(label);
  }
  adoptRefused = "no";
  patch({ bridgePaired: true, bridgeAvailable: true, lastError: null });
  return await setLocalAgentSource({ kind: "bridge" });
}
async function disconnectDesktop() {
  clearBridgeToken();
  adoptRefused = "no";
  patch({ bridgePaired: false });
  if (status.get().pref.kind === "bridge")
    await setLocalAgentSource({ kind: "auto" });
  else
    await refreshLocalAgents();
}
var listedFor = null;
var listing = {};
var watched = null;
function forgetRelayHosts() {
  listedFor = null;
  listing = {};
  const { relayHosts, relayHostsUnknown } = status.get();
  if (relayHosts.length || relayHostsUnknown)
    patch({ relayHosts: [], relayHostsUnknown: false });
}
function accountOf(token) {
  const known = localAgentsConfig().client?.session?.identity?.user_id;
  if (known)
    return known;
  try {
    const claims = (token.split(".")[1] ?? "").replace(/-/g, "+").replace(/_/g, "/");
    const { sub } = JSON.parse(atob(claims));
    if (typeof sub === "string")
      return sub;
  } catch {}
  return token;
}
function forgetAtSignOut() {
  const { client } = localAgentsConfig();
  if (watched?.client === client)
    return;
  watched?.stop();
  const stop = client?.session?.onChange((e) => e.type === "signedOut" && forgetRelayHosts());
  watched = { client, stop: stop ?? (() => {}) };
}
async function refreshRelayHosts() {
  forgetAtSignOut();
  let mine = listing;
  try {
    const token = await signedInToken();
    const account = token && accountOf(token);
    if (mine === listing && account !== listedFor) {
      forgetRelayHosts();
      mine = listing;
      listedFor = account;
    }
    const hosts = token ? await relayHostsFor(token) : [];
    if (mine === listing)
      patch({ relayHosts: hosts, relayHostsUnknown: false });
  } catch {
    if (mine === listing)
      patch({ relayHostsUnknown: true });
  }
  return status.get().relayHosts;
}
function listLocalAgentDevices(snapshot) {
  const s = snapshot ?? getLocalAgentStatus();
  const devices = [];
  const bridged = s.bridgeAvailable === true && s.bridgePaired === true;
  const selfHost = bridged && s.bridgeDeviceId ? s.relayHosts.find((h) => h.deviceId === s.bridgeDeviceId) ?? null : null;
  if (bridged) {
    const merged = mergeCaps(s.bridgeCapabilities, selfHost && capsOf(selfHost.capabilities));
    devices.push({
      id: "bridge",
      kind: "bridge",
      name: "This computer",
      online: true,
      ...s.bridgeDeviceName || selfHost?.deviceName ? { machineName: s.bridgeDeviceName || selfHost?.deviceName } : {},
      ...merged ? { capabilities: merged } : {},
      pref: { kind: "bridge" }
    });
  }
  for (const host of s.relayHosts) {
    if (selfHost && host.deviceId === selfHost.deviceId)
      continue;
    devices.push({
      id: host.deviceId,
      kind: "relay",
      name: host.deviceName || host.deviceId,
      online: true,
      capabilities: capsOf(host.capabilities),
      pref: { kind: "relay", deviceId: host.deviceId }
    });
  }
  return devices;
}
function capsOf(reported) {
  return {
    claudeCode: reported?.claudeCode?.found === true,
    cursor: reported?.cursor?.found === true
  };
}
function mergeCaps(a, b) {
  if (!a)
    return b;
  if (!b)
    return a;
  return { claudeCode: a.claudeCode || b.claudeCode, cursor: a.cursor || b.cursor };
}
async function refreshLocalAgentDevices() {
  invalidateBridgePort();
  adoptRefused = "no";
  patch({ bridgePaired: hasBridgeToken() });
  await Promise.all([bridgeUsable(), refreshRelayHosts()]);
  return listLocalAgentDevices();
}
var NOT_FOUND = {
  claudeCode: { found: false, path: null },
  cursor: { found: false, path: null }
};
function sourceFor(pref) {
  return pref ? resolveSourceFor(pref) : resolveLocalAgentSource();
}
async function detectAgents(pref) {
  const source = await sourceFor(pref);
  if (!source)
    return NOT_FOUND;
  if (source.kind === "bridge") {
    try {
      const { claudeCode: claudeCode2, cursor: cursor2 } = await bridgeDetect();
      return { claudeCode: claudeCode2, cursor: cursor2 };
    } catch {
      return NOT_FOUND;
    }
  }
  const host = status.get().relayHosts.find((h) => h.deviceId === source.deviceId);
  if (!host)
    return NOT_FOUND;
  const { claudeCode, cursor } = capsOf(host.capabilities);
  return {
    claudeCode: { found: claudeCode, path: null },
    cursor: { found: cursor, path: null }
  };
}
var BRIDGE_VERBS = {
  cursorModels: bridgeCursorModels,
  pickFolder: bridgePickFolder,
  listDir: bridgeListDir
};
function verbsFor(source) {
  return source.kind === "bridge" ? BRIDGE_VERBS : connectRelayHost(source.deviceId);
}
async function cursorModelsOutput(json, pref) {
  const source = await sourceFor(pref);
  if (!source)
    return { ok: false, output: "" };
  try {
    const output = await verbsFor(source).cursorModels(json);
    return { ok: !!output.trim(), output };
  } catch {
    return { ok: false, output: "" };
  }
}
async function pickWorkspaceFolder(pref) {
  const source = await sourceFor(pref);
  if (!source)
    return null;
  return await verbsFor(source).pickFolder();
}
async function listLocalAgentDir(path, pref) {
  const source = await sourceFor(pref);
  if (!source)
    return null;
  return await verbsFor(source).listDir(path);
}
async function startAgentRun(lane, args, handlers, pref) {
  const source = await sourceFor(pref);
  if (!source)
    throw new Error("No computer available to run local coding agents.");
  return source.kind === "bridge" ? await startBridgeRun(lane, args, handlers) : await startRelayRun(source.deviceId, lane, args, handlers);
}
function startPayload(lane, args) {
  return {
    runId: args.runId,
    prompt: args.prompt,
    model: args.model,
    ...lane === "claude-code" ? { effort: args.effort ?? null, systemPrompt: args.systemPrompt ?? null } : {},
    resume: args.resume ?? null,
    workspace: args.workspace ?? null,
    trustWorkspace: args.trustWorkspace ?? false,
    extraDirs: args.extraDirs ?? [],
    mcp: args.mcp
  };
}
function mcpRouter(handlers, answer) {
  return {
    onMcpList: (id) => answer(id, { tools: handlers.onMcpList() }),
    onMcpCall: (id, name, args) => {
      handlers.onMcpCall(name, args).then((result) => answer(id, result), (err) => answer(id, errorResult(err instanceof Error ? err.message : String(err))));
    }
  };
}
async function startBridgeRun(lane, args, handlers) {
  const mcp = mcpRouter(handlers, (id, result) => {
    bridgeMcpResult(id, result).catch(() => {});
  });
  let stream = null;
  let done = false;
  const finish = (exit) => {
    if (done)
      return;
    done = true;
    stream?.close();
    handlers.onExit(exit);
  };
  stream = await openRunEvents(args.runId, {
    onLine: handlers.onLine,
    onExit: finish,
    ...mcp,
    onError: (message) => finish({ code: null, canceled: false, stderr: message })
  });
  try {
    await bridgeStartRun({ lane, ...startPayload(lane, args) });
  } catch (err) {
    stream.close();
    throw err;
  }
  return {
    stop() {
      bridgeStopRun(args.runId).catch(() => {});
    }
  };
}
async function startRelayRun(deviceId, lane, args, handlers) {
  const conn = connectRelayHost(deviceId);
  const mcp = mcpRouter(handlers, (id, result) => conn.mcpResult(id, result));
  await conn.startRun({ lane, ...startPayload(lane, args) }, { onLine: handlers.onLine, onExit: handlers.onExit, ...mcp });
  return {
    stop() {
      conn.stopRun(args.runId);
    }
  };
}
function _resetLocalAgentState() {
  resolvePromise = null;
  adoptRefused = "no";
  invalidateBridgePort();
  closeAllRelayHosts();
  forgetRelayHosts();
  status.set(initialStatus());
}
// src/localAgents/_internal/cursorModelList.ts
function variantKey(effortId, modeIds) {
  return [effortId ?? "", ...[...modeIds].sort()].join("+");
}
var EFFORT_LEVEL_LABELS = [
  { id: "none", label: "None" },
  { id: "minimal", label: "Minimal" },
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "Extra High" },
  { id: "max", label: "Max" }
];
function titleCase(id) {
  return id.charAt(0).toUpperCase() + id.slice(1);
}
function effortLabel(id) {
  return EFFORT_LEVEL_LABELS.find((l) => l.id === id)?.label ?? titleCase(id);
}
var MODE_META = {
  fast: { label: "Fast", hint: "Prioritize speed over depth" },
  thinking: { label: "Thinking", hint: "Show extended reasoning" }
};
function modeLabel(id) {
  return MODE_META[id]?.label ?? titleCase(id);
}
function modeHint(id) {
  return MODE_META[id]?.hint;
}
var ID_RE = /^[a-z0-9][a-z0-9._-]*$/;
var ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
var DEFAULT_MARK_RE = /\(\s*(?:(?:default|current|selected)\s*,?\s*)+\)|\*\s*$|^\*\s*/i;
function looksLikeId(token) {
  return ID_RE.test(token) && token.length <= 64;
}
var BARE_IDS = new Set([
  "auto",
  "composer",
  "fusion",
  "grok",
  "codex",
  "sonnet",
  "opus",
  "haiku",
  "gemini"
]);
function plausibleTextId(token) {
  return looksLikeId(token) && (/[\d-]/.test(token) || BARE_IDS.has(token));
}
function prettifyModelId(id) {
  if (id === "auto")
    return "Auto";
  return id.split(/[-_]/).filter(Boolean).map((part) => {
    if (/^(gpt|o\d)$/i.test(part))
      return part.toUpperCase();
    if (/^\d/.test(part))
      return part;
    return part.charAt(0).toUpperCase() + part.slice(1);
  }).join(" ");
}
function fromJsonValue(value) {
  const pick = (obj, keys) => {
    for (const k of keys) {
      const v = obj[k];
      if (typeof v === "string" && v.trim())
        return v.trim();
    }
    return;
  };
  const list = Array.isArray(value) ? value : ["models", "data", "items", "result"].map((k) => value?.[k]).find(Array.isArray);
  if (!list)
    return [];
  const out = [];
  for (const item of list) {
    if (typeof item === "string") {
      if (looksLikeId(item))
        out.push({ id: item, name: prettifyModelId(item) });
      continue;
    }
    if (!item || typeof item !== "object")
      continue;
    const obj = item;
    const id = pick(obj, ["id", "model", "slug", "value", "name"]);
    if (!id || !looksLikeId(id))
      continue;
    const name = pick(obj, ["displayName", "display_name", "label", "title", "name"]);
    const isDefault = obj.default === true || obj.isDefault === true || obj.is_default === true;
    out.push({
      id,
      name: name && name !== id ? name : prettifyModelId(id),
      ...isDefault ? { isDefault: true } : {}
    });
  }
  return out;
}
function fromText(raw) {
  const out = [];
  for (const rawLine of raw.replace(ANSI_RE, "").split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.endsWith(":"))
      continue;
    if (/[`<>]|--/.test(line))
      continue;
    if (/^(usage|options?|commands?|available models|models)\b/i.test(line) && !/[-–:]\s/.test(line)) {
      continue;
    }
    const isDefault = DEFAULT_MARK_RE.test(line);
    line = line.replace(DEFAULT_MARK_RE, "").trim();
    line = line.replace(/^[-*•>]\s+/, "");
    const paren = /^(.*?)\s*\(([a-z0-9][a-z0-9._-]*)\)\s*$/.exec(line);
    let id = paren?.[2];
    let name = paren?.[1];
    if (!id || !plausibleTextId(id)) {
      const m = /^([^\s:—–-]+(?:-[^\s:—–]+)*)\s*(?:[—–:-]\s*|\s{2,}|\s+)?(.*)$/.exec(line);
      id = m?.[1];
      name = m?.[2];
      if (!id || !plausibleTextId(id))
        continue;
    }
    out.push({
      id,
      name: name?.trim() || prettifyModelId(id),
      ...isDefault ? { isDefault: true } : {}
    });
  }
  return out;
}
function parseCursorModelList(raw) {
  const trimmed = raw.replace(ANSI_RE, "").trim();
  if (!trimmed)
    return [];
  let entries = [];
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      entries = fromJsonValue(JSON.parse(trimmed));
    } catch {}
  }
  if (!entries.length)
    entries = fromText(trimmed);
  const seen = new Set;
  return entries.filter((e) => {
    if (seen.has(e.id))
      return false;
    seen.add(e.id);
    return true;
  });
}
var CURSOR_FAMILIES = ["grok", "composer", "kimi"];
var EFFORT_LEVELS = EFFORT_LEVEL_LABELS.map((l) => l.id);
var MODE_FLAGS = ["fast", "thinking"];
var EFFORT_TOKENS = new Set([...MODE_FLAGS, ...EFFORT_LEVELS]);
function splitVariant(id) {
  const toks = tokensOf(id);
  const suffix = [];
  while (toks.length > 1 && EFFORT_TOKENS.has(toks[toks.length - 1]))
    suffix.unshift(toks.pop());
  const level = suffix.find((t) => EFFORT_LEVELS.includes(t)) ?? null;
  const flags = suffix.filter((t) => MODE_FLAGS.includes(t)).sort();
  return { base: toks.join("-"), level, flags };
}
var EFFORT_WORDS_RE = /\b(fast|low|medium|high|extra high|xhigh|max|none|minimal|thinking)\b/gi;
var tokensOf = (id) => id.split(/[-_]/).filter(Boolean);
function familyOf(id, families = CURSOR_FAMILIES) {
  const toks = tokensOf(id);
  return families.find((f) => toks.includes(f)) ?? null;
}
function versionOf(base, family) {
  const toks = tokensOf(base);
  const after = toks.slice(toks.indexOf(family) + 1);
  const vt = after.find((t) => /\d/.test(t));
  if (!vt)
    return [];
  return vt.replace(/^[a-z]+/i, "").split(".").map((n) => Number(n) || 0);
}
function compareVersions(a, b) {
  for (let i = 0;i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d)
      return d;
  }
  return 0;
}
function effortWordCount(name) {
  return (name.match(EFFORT_WORDS_RE) ?? []).length;
}
function pickLatestPerFamily(entries, families = CURSOR_FAMILIES) {
  const out = entries.filter((e) => e.id === "auto").slice(0, 1);
  for (const family of families) {
    const members = entries.filter((e) => e.id !== "auto" && familyOf(e.id, families) === family);
    if (!members.length)
      continue;
    const bestBase = members.map((m) => splitVariant(m.id).base).reduce((best, base) => compareVersions(versionOf(base, family), versionOf(best, family)) > 0 ? base : best);
    const siblings = members.filter((m) => splitVariant(m.id).base === bestBase).sort((a, b) => effortWordCount(a.name) - effortWordCount(b.name) || Number(a.id.endsWith("-fast")) - Number(b.id.endsWith("-fast")) || a.id.length - b.id.length);
    const canonical = siblings[0];
    const canon = splitVariant(canonical.id);
    const rows = siblings.map((v) => ({ v, parts: splitVariant(v.id) })).filter(({ parts }) => canon.flags.every((f) => parts.flags.includes(f)));
    const variants = {};
    const extras = new Set;
    for (const { v, parts } of rows) {
      const extra = parts.flags.filter((f) => !canon.flags.includes(f));
      for (const f of extra)
        extras.add(f);
      variants[variantKey(parts.level, extra)] = v.id;
    }
    const levels = rows.filter(({ parts }) => parts.level && parts.flags.length === canon.flags.length).sort((a, b) => EFFORT_LEVELS.indexOf(a.parts.level) - EFFORT_LEVELS.indexOf(b.parts.level)).map(({ v, parts }) => ({
      id: parts.level,
      cliId: v.id,
      ...v.id === canonical.id ? { default: true } : {}
    }));
    const modes = [...extras].sort((a, b) => MODE_FLAGS.indexOf(a) - MODE_FLAGS.indexOf(b));
    out.push({
      ...canonical,
      ...levels.length >= 2 ? { efforts: levels } : {},
      ...modes.length ? { modes } : {},
      ...levels.length >= 2 || modes.length ? { variants } : {}
    });
  }
  return out;
}

// src/localAgents/catalog.ts
var CLAUDE_CODE_MODEL_PREFIX = "claude-code/";
var CURSOR_MODEL_PREFIX = "cursor/";
function isLocalAgentModel(modelId) {
  if (!modelId)
    return false;
  return modelId.startsWith(CLAUDE_CODE_MODEL_PREFIX) || modelId.startsWith(CURSOR_MODEL_PREFIX);
}
function laneForModel(modelId) {
  if (modelId.startsWith(CLAUDE_CODE_MODEL_PREFIX))
    return "claude-code";
  if (modelId.startsWith(CURSOR_MODEL_PREFIX))
    return "cursor";
  return null;
}
var LEGACY_AUTO_ALIAS = "auto";
function claudeCodeCliModel(modelId) {
  const alias = modelId.slice(CLAUDE_CODE_MODEL_PREFIX.length);
  return alias === LEGACY_AUTO_ALIAS ? null : alias;
}
var DEFAULT_EFFORT_ID = "medium";
var CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"].map((id) => ({
  id,
  label: effortLabel(id),
  ...id === DEFAULT_EFFORT_ID ? { default: true } : {}
}));
var CLAUDE_MODELS = [
  { alias: "opus", name: "Claude Opus", effort: true },
  { alias: "sonnet", name: "Claude Sonnet", effort: true },
  { alias: "haiku", name: "Claude Haiku" },
  { alias: "fable", name: "Claude Fable", effort: true }
];
function claudeCodeModelName(alias) {
  if (alias === LEGACY_AUTO_ALIAS)
    return "Claude Code";
  return CLAUDE_MODELS.find((m) => m.alias === alias)?.name ?? `Claude ${alias}`;
}
var CONTEXT_SIZE = 200000;
function catalogRow(prefix, slug, name, author, ownedBy) {
  return {
    id: `${prefix}${slug}`,
    "model-id": `${prefix}${slug}`,
    name,
    author,
    type: "text",
    owned_by: ownedBy,
    context_size: CONTEXT_SIZE
  };
}
function claudeCodeModels() {
  return CLAUDE_MODELS.map((m) => ({
    ...catalogRow(CLAUDE_CODE_MODEL_PREFIX, m.alias, m.name, "Claude Code", "claude-code"),
    ...m.effort ? { efforts: CLAUDE_EFFORTS } : {}
  }));
}
function cursorCliModel(modelId) {
  const cli = modelId.slice(CURSOR_MODEL_PREFIX.length);
  return cli === "auto" ? null : cli;
}
var FALLBACK_CURSOR_MODELS = [{ id: "auto", name: "Cursor Agent" }];
var FORMAT_KEY = "unified.cursor.modelsFormat";
function preferredFormat() {
  try {
    const raw = globalThis.localStorage?.getItem(FORMAT_KEY) ?? null;
    return raw === "json" ? true : raw === "plain" ? false : null;
  } catch {
    return null;
  }
}
function rememberFormat(json) {
  try {
    globalThis.localStorage?.setItem(FORMAT_KEY, json ? "json" : "plain");
  } catch {}
}
var modelListPromises = new Map;
function prefKey(pref) {
  if (!pref)
    return "auto";
  return pref.kind === "relay" ? `relay:${pref.deviceId}` : pref.kind;
}
function listCursorModels(pref) {
  const key = prefKey(pref);
  let promise = modelListPromises.get(key);
  if (!promise) {
    promise = (async () => {
      const first = preferredFormat() ?? true;
      for (const json of [first, !first]) {
        try {
          const out = await cursorModelsOutput(json, pref);
          if (!out.ok)
            continue;
          const entries = parseCursorModelList(out.output);
          if (entries.length) {
            rememberFormat(json);
            return entries;
          }
        } catch {}
      }
      return FALLBACK_CURSOR_MODELS;
    })();
    modelListPromises.set(key, promise);
  }
  return promise;
}
function invalidateCursorModels() {
  modelListPromises.clear();
}
async function cursorModels(pref) {
  const ordered = pickLatestPerFamily(await listCursorModels(pref));
  return ordered.map((m) => ({
    ...catalogRow(CURSOR_MODEL_PREFIX, m.id, m.id === "auto" ? "Cursor Agent" : m.name, "Cursor", "cursor"),
    ...m.efforts ? {
      efforts: m.efforts.map((e) => ({
        id: e.id,
        label: effortLabel(e.id),
        modelId: `${CURSOR_MODEL_PREFIX}${e.cliId}`,
        ...e.default ? { default: true } : {}
      }))
    } : {},
    ...m.modes ? {
      modes: m.modes.map((id) => {
        const hint = modeHint(id);
        return { id, label: modeLabel(id), ...hint ? { hint } : {} };
      })
    } : {},
    ...m.variants ? {
      variants: Object.fromEntries(Object.entries(m.variants).map(([k, cliId]) => [k, `${CURSOR_MODEL_PREFIX}${cliId}`]))
    } : {}
  }));
}
async function listLocalModels(pref) {
  let detected;
  try {
    detected = await detectAgents(pref);
  } catch {
    return [];
  }
  const out = [];
  if (detected.claudeCode.found)
    out.push(...claudeCodeModels());
  if (detected.cursor.found) {
    try {
      out.push(...await cursorModels(pref));
    } catch {}
  }
  return out;
}
function placeholderLocalModel(modelId) {
  if (modelId.startsWith(CLAUDE_CODE_MODEL_PREFIX)) {
    return {
      id: modelId,
      "model-id": modelId,
      name: claudeCodeModelName(modelId.slice(CLAUDE_CODE_MODEL_PREFIX.length)),
      author: "Claude Code",
      owned_by: "claude-code"
    };
  }
  if (modelId.startsWith(CURSOR_MODEL_PREFIX)) {
    const cli = modelId.slice(CURSOR_MODEL_PREFIX.length);
    return {
      id: modelId,
      "model-id": modelId,
      name: cli === "auto" ? "Cursor Agent" : prettifyModelId(cli.replace(/^cursor-/, "")),
      author: "Cursor",
      owned_by: "cursor"
    };
  }
  return null;
}
// src/localAgents/_internal/prompt.ts
function foldHistoryPrompt(messages, userText, hasSession) {
  if (hasSession)
    return userText;
  const history = messages.filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim());
  if (history.length && history[history.length - 1]?.content === userText)
    history.pop();
  if (!history.length)
    return userText;
  const transcript = history.map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`).join(`

`);
  return `Earlier conversation for context:

${transcript}

---

${userText}`;
}
function systemText(messages) {
  return messages.filter((m) => m.role === "system" && typeof m.content === "string").map((m) => m.content.trim()).filter(Boolean).join(`

`);
}
function withSystemPrompt(system, prompt) {
  if (!system)
    return prompt;
  return `<system-instructions>
${system}
</system-instructions>

${prompt}`;
}
var CLAUDE_CODE_SESSIONS_KEY = "unified.claudeCodeSessions";
var CURSOR_SESSIONS_KEY = "unified.cursorSessions";
var EPHEMERAL_CONVERSATION_PREFIX = "ephemeral:";
function isEphemeralConversation(conversationId) {
  return conversationId.startsWith(EPHEMERAL_CONVERSATION_PREFIX);
}
function sessionScope(conversationId, workspace) {
  return workspace ? `${conversationId} ws:${workspace}` : conversationId;
}
function loadSessions(key) {
  try {
    const raw = globalThis.localStorage?.getItem(key) ?? null;
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}
function sessionFor(key, conversationId) {
  if (isEphemeralConversation(conversationId))
    return null;
  return loadSessions(key)[conversationId] ?? null;
}
function editSessions(key, edit) {
  try {
    const sessions = loadSessions(key);
    edit(sessions);
    globalThis.localStorage?.setItem(key, JSON.stringify(sessions));
  } catch {}
}
function forgetSession(key, conversationId) {
  editSessions(key, (sessions) => {
    delete sessions[conversationId];
  });
}
function rememberSession(key, conversationId, sessionId) {
  if (isEphemeralConversation(conversationId))
    return;
  editSessions(key, (sessions) => {
    sessions[conversationId] = sessionId;
  });
}

// src/localAgents/_internal/translators.ts
var TOOL_RESULT_MAX_CHARS = 4000;
var MCP_TOOL_PREFIX = "mcp__unifiedapp__";
function claudeToolName(name) {
  return name.startsWith(MCP_TOOL_PREFIX) ? name.slice(MCP_TOOL_PREFIX.length) : name;
}
function safeStringify(value) {
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return "[unserializable tool result]";
  }
}
function truncate(text) {
  return text.length > TOOL_RESULT_MAX_CHARS ? `${text.slice(0, TOOL_RESULT_MAX_CHARS)}…` : text;
}
function stringifyToolResult(content) {
  if (typeof content === "string")
    return truncate(content);
  if (!Array.isArray(content))
    return truncate(safeStringify(content ?? ""));
  const texts = content.map((block) => {
    const b = block;
    return typeof b?.text === "string" ? b.text : JSON.stringify(block);
  });
  return truncate(texts.join(`
`));
}
function createStream(onEvent, handle) {
  const stream = {
    allText: "",
    toolActivity: false,
    sessionId: undefined,
    result: null,
    emitText(delta) {
      if (!delta)
        return;
      stream.allText += delta;
      onEvent({ type: "text_delta", delta });
    },
    handleLine(line) {
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      handle(ev);
    }
  };
  return stream;
}
function createClaudeCodeStreamTranslator(onEvent) {
  let seenText = "";
  let seenThinking = "";
  let lastAggregate = "";
  const partialTools = new Map;
  const emitThinking = (delta) => onEvent({ type: "thinking_delta", delta });
  const emitSuffix = (full, seen, emit2) => {
    if (!full.startsWith(seen))
      emit2(full);
    else if (full.slice(seen.length).trim())
      emit2(full.slice(seen.length));
    return full;
  };
  const handleStreamEvent = (event) => {
    const index = typeof event.index === "number" ? event.index : 0;
    switch (event.type) {
      case "message_start":
        seenText = "";
        seenThinking = "";
        break;
      case "content_block_start": {
        const block = event.content_block ?? {};
        if (block.type === "tool_use" && typeof block.name === "string") {
          partialTools.set(index, { name: claudeToolName(block.name), args: "" });
        }
        break;
      }
      case "content_block_delta": {
        const delta = event.delta ?? {};
        if (delta.type === "text_delta" && typeof delta.text === "string") {
          seenText += delta.text;
          stream.emitText(delta.text);
        } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
          seenThinking += delta.thinking;
          emitThinking(delta.thinking);
        } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
          const pending = partialTools.get(index);
          if (pending) {
            pending.args += delta.partial_json;
            onEvent({
              type: "tool_partial",
              name: pending.name,
              chars: pending.args.length,
              args: pending.args
            });
          }
        }
        break;
      }
      case "content_block_stop":
        partialTools.delete(index);
        break;
    }
  };
  const handleAssistantMessage = (message) => {
    if (message.model === "<synthetic>")
      return;
    const content = Array.isArray(message.content) ? message.content : [];
    const joined = (type) => content.filter((b) => b?.type === type).map((b) => b?.[type]).join("");
    const fullThinking = joined("thinking");
    if (fullThinking)
      seenThinking = emitSuffix(fullThinking, seenThinking, emitThinking);
    const fullText = joined("text");
    if (fullText && fullText.trim() !== lastAggregate.trim()) {
      seenText = emitSuffix(fullText, seenText, stream.emitText);
      lastAggregate = fullText;
    }
    for (const block of content) {
      const b = block;
      if (b?.type !== "tool_use" || typeof b.name !== "string")
        continue;
      stream.toolActivity = true;
      onEvent({
        type: "tool_use",
        id: typeof b.id === "string" ? b.id : crypto.randomUUID(),
        name: claudeToolName(b.name),
        input: b.input && typeof b.input === "object" ? b.input : {}
      });
      seenText = "";
      lastAggregate = "";
    }
  };
  const stream = createStream(onEvent, (ev) => {
    if (typeof ev.session_id === "string" && ev.session_id)
      stream.sessionId = ev.session_id;
    if (ev.parent_tool_use_id)
      return;
    switch (ev.type) {
      case "stream_event":
        handleStreamEvent(ev.event ?? {});
        break;
      case "assistant":
        handleAssistantMessage(ev.message ?? {});
        break;
      case "user": {
        const message = ev.message ?? {};
        const content = Array.isArray(message.content) ? message.content : [];
        for (const block of content) {
          const b = block;
          if (b?.type !== "tool_result" || typeof b.tool_use_id !== "string")
            continue;
          onEvent({
            type: "tool_result",
            toolUseId: b.tool_use_id,
            content: stringifyToolResult(b.content),
            isError: b.is_error === true
          });
        }
        break;
      }
      case "result": {
        const usage = ev.usage ?? {};
        const inputTokens = typeof usage.input_tokens === "number" ? usage.input_tokens : 0;
        const outputTokens = typeof usage.output_tokens === "number" ? usage.output_tokens : 0;
        if (inputTokens || outputTokens) {
          onEvent({ type: "usage", usage: { inputTokens, outputTokens } });
        }
        stream.result = {
          isError: ev.is_error === true,
          text: typeof ev.result === "string" ? ev.result : "",
          ...stream.sessionId !== undefined ? { sessionId: stream.sessionId } : {}
        };
        break;
      }
    }
  });
  return stream;
}
var AUTH_FAILURE_RE = /failed to authenticate|oauth session expired|invalid api key|not logged in|please run .*(login|auth)/i;
function explainFailure(detail) {
  const text = detail.trim();
  if (!AUTH_FAILURE_RE.test(text))
    return text;
  return `Claude Code isn't signed in. Run \`claude\` in a terminal and sign in, then retry this message. (${text})`;
}
function isMissingSession(stderr) {
  return /no conversation found/i.test(stderr);
}
function isRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function mcpToolResultText(result) {
  const blocks = result.content;
  if (!Array.isArray(blocks))
    return null;
  const text = blocks.filter((b) => isRecord(b) && typeof b.text === "string").map((b) => b.text).join(`
`).trim();
  return text || null;
}
function cursorToolName(toolCall) {
  const key = Object.keys(toolCall)[0];
  if (!key)
    return { name: "tool", body: {} };
  const body = toolCall[key];
  return {
    name: key.replace(/ToolCall$/, ""),
    body: body && typeof body === "object" ? body : {}
  };
}
function createCursorStreamTranslator(onEvent) {
  let segmentText = "";
  let lastAggregate = "";
  const stream = createStream(onEvent, (ev) => {
    switch (ev.type) {
      case "assistant": {
        const message = ev.message;
        const text = (message?.content ?? []).filter((p) => p?.type === "text" && typeof p.text === "string").map((p) => p.text).join("");
        if (!text)
          break;
        const isDelta = "timestamp_ms" in ev && !("model_call_id" in ev);
        if (isDelta) {
          segmentText += text;
          stream.emitText(text);
        } else {
          if (text.startsWith(segmentText)) {
            const suffix = text.slice(segmentText.length);
            if (suffix.trim())
              stream.emitText(suffix);
            segmentText = text;
          } else if (text.trim() !== lastAggregate.trim()) {
            stream.emitText(text);
            segmentText += text;
          }
          lastAggregate = text;
        }
        break;
      }
      case "thinking": {
        if (ev.subtype === "delta" && typeof ev.text === "string" && ev.text) {
          onEvent({ type: "thinking_delta", delta: ev.text });
        }
        break;
      }
      case "tool_call": {
        const callId = typeof ev.call_id === "string" ? ev.call_id : crypto.randomUUID();
        let { name, body } = cursorToolName(ev.tool_call ?? {});
        let args = body.args;
        if (name === "mcp") {
          const a = args ?? {};
          if (typeof a.name === "string")
            name = a.name.replace(/^unifiedapp-/, "");
          args = a.args;
        }
        stream.toolActivity = true;
        segmentText = "";
        lastAggregate = "";
        if (ev.subtype === "started") {
          onEvent({
            type: "tool_use",
            id: callId,
            name,
            input: args && typeof args === "object" ? args : {}
          });
        } else if (ev.subtype === "completed") {
          const res = body.result;
          let isError;
          let content;
          if (!res) {
            isError = true;
            content = "[no tool result]";
          } else if ("success" in res) {
            if (isRecord(res.success)) {
              isError = res.success.isError === true;
              content = mcpToolResultText(res.success) ?? safeStringify(res.success);
            } else {
              isError = false;
              content = safeStringify(res.success);
            }
          } else {
            isError = true;
            content = safeStringify(res);
          }
          onEvent({ type: "tool_result", toolUseId: callId, content: truncate(content), isError });
        }
        break;
      }
      case "result": {
        stream.result = {
          isError: ev.is_error === true,
          text: typeof ev.result === "string" ? ev.result : "",
          ...typeof ev.session_id === "string" ? { sessionId: ev.session_id } : {}
        };
        break;
      }
    }
  });
  return stream;
}

// src/localAgents/run.ts
function latestUserText(messages) {
  for (let i = (messages?.length ?? 0) - 1;i >= 0; i--) {
    const m = messages?.[i];
    if (!m || m.role !== "user")
      continue;
    if (typeof m.content === "string")
      return m.content;
    if (Array.isArray(m.content))
      return flattenParts(m.content);
  }
  return "";
}
function flattenParts(parts) {
  return parts.map((p) => p && typeof p === "object" && ("text" in p) ? String(p.text ?? "") : "").filter(Boolean).join(`
`);
}
function runAttempt(lane, opts, messages, userText, system, signal, onEvent, resume, scope, sessionsKey) {
  const modelId = opts.model;
  const runId = crypto.randomUUID();
  const folded = foldHistoryPrompt(messages, userText, !!resume);
  const prompt = lane === "claude-code" ? folded : withSystemPrompt(system, folded);
  const tools = createToolServer(opts.tools, signal);
  const mcp = !!opts.tools?.length;
  const translator = lane === "claude-code" ? createClaudeCodeStreamTranslator(onEvent) : createCursorStreamTranslator(onEvent);
  return new Promise((resolve) => {
    let settled = false;
    let handle = null;
    const finish = (result) => {
      if (settled)
        return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const onAbort = () => {
      handle?.stop();
    };
    signal.addEventListener("abort", onAbort);
    const produced = () => translator.allText.length > 0 || translator.toolActivity;
    const cancel = (producedOutput) => finish({ ok: false, canceled: true, model: modelId, producedOutput, messages });
    const fail = (error, sessionMissing = false) => finish({
      ok: false,
      error,
      ...sessionMissing ? { sessionMissing: true } : {},
      model: modelId,
      producedOutput: produced(),
      messages
    });
    (async () => {
      try {
        if (signal.aborted)
          return cancel(false);
        handle = await startAgentRun(lane, {
          runId,
          prompt,
          model: lane === "claude-code" ? claudeCodeCliModel(modelId) : cursorCliModel(modelId),
          effort: opts.effort ?? null,
          systemPrompt: system || null,
          resume,
          workspace: opts.workspace ?? null,
          trustWorkspace: opts.trustWorkspace ?? false,
          extraDirs: opts.extraDirs ?? [],
          mcp
        }, {
          onLine: (line) => translator.handleLine(line),
          onMcpList: () => tools.list(),
          onMcpCall: (name, args) => tools.call(name, args),
          onExit({ code, canceled, stderr }) {
            if (canceled || signal.aborted)
              return cancel(produced());
            const sessionId = translator.result?.sessionId ?? translator.sessionId;
            if (sessionId)
              rememberSession(sessionsKey, scope, sessionId);
            const result = translator.result;
            if (result && !result.isError) {
              if (!translator.allText && result.text)
                translator.emitText(result.text);
              finish({
                ok: true,
                model: modelId,
                producedOutput: produced(),
                messages: [...messages, { role: "assistant", content: translator.allText }]
              });
              return;
            }
            const detail = result?.text.trim() || stderr.trim() || `${lane} exited with code ${code ?? "unknown"}`;
            fail(lane === "claude-code" ? explainFailure(detail) : detail, lane === "claude-code" && isMissingSession(stderr));
          }
        }, opts.source);
        if (signal.aborted)
          handle.stop();
      } catch (err) {
        fail(err instanceof Error ? err.message : String(err));
      }
    })();
  });
}
async function runLocalAgent(opts) {
  const lane = laneForModel(opts.model);
  if (!lane)
    throw new Error(`"${opts.model}" is not a local agent model.`);
  const messages = opts.messages ?? [
    ...opts.system ? [{ role: "system", content: opts.system }] : [],
    { role: "user", content: opts.prompt ?? "" }
  ];
  const promptText = typeof opts.prompt === "string" ? opts.prompt : Array.isArray(opts.prompt) ? flattenParts(opts.prompt) : latestUserText(messages);
  const signal = opts.signal ?? new AbortController().signal;
  const onEvent = opts.onEvent ?? (() => {});
  const conversationId = opts.conversationId ?? `${EPHEMERAL_CONVERSATION_PREFIX}${crypto.randomUUID()}`;
  const scope = sessionScope(conversationId, opts.workspace);
  const sessionsKey = lane === "claude-code" ? CLAUDE_CODE_SESSIONS_KEY : CURSOR_SESSIONS_KEY;
  const resume = sessionFor(sessionsKey, scope);
  const system = opts.system ?? systemText(messages);
  const run = (resume2) => runAttempt(lane, opts, messages, promptText, system, signal, onEvent, resume2, scope, sessionsKey);
  let attempt2 = await run(resume);
  if (resume && attempt2.sessionMissing && !attempt2.producedOutput && !signal.aborted) {
    forgetSession(sessionsKey, scope);
    attempt2 = await run(null);
  }
  return published(attempt2);
}
function published(attempt2) {
  const { sessionMissing: _sessionMissing, ...result } = attempt2;
  return result;
}
// src/core/_internal/pkce.ts
var ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";
function randomString(len) {
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join("");
}
function generateVerifier() {
  return randomString(64);
}
function generateState() {
  return randomString(32);
}
async function challengeFor(verifier) {
  const data = new TextEncoder().encode(verifier);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return bytesToBase64Url(new Uint8Array(digest));
}

// src/core/_internal/tokens.ts
function isTokenSet(value) {
  if (!value || typeof value !== "object")
    return false;
  const v = value;
  return typeof v.access_token === "string" && typeof v.refresh_token === "string" && typeof v.expires_at === "number" && typeof v.user_id === "string" && typeof v.client_id === "string";
}

// src/core/_internal/token-endpoint.ts
async function postTokenGrant(args) {
  const { tokenUrl, body, fetch: fetch2, makeError } = args;
  let res;
  try {
    res = await fetch2(tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    });
  } catch {
    throw makeError(`token endpoint ${tokenUrl} unreachable`);
  }
  if (!res.ok) {
    await drainResponse(res);
    throw makeError(`token endpoint returned ${res.status}`, res.status);
  }
  const parsed = await res.json();
  if (!isTokenSet(parsed)) {
    throw makeError("token endpoint returned malformed payload");
  }
  return parsed;
}

// src/auth/browser-sign-in.ts
async function signInWithBrowser(args) {
  const { clientId, authorizeUrl, tokenUrl, openUrl, loopback, signal } = args;
  const fetchImpl = args.fetch ?? globalThis.fetch;
  const verifier = generateVerifier();
  const challenge = await challengeFor(verifier);
  const state = generateState();
  const handle = await loopback.start();
  let stop = () => {};
  try {
    const stopped = new Promise((_, reject) => {
      stop = () => reject(new UnifiedError("aborted", "sign-in aborted"));
    });
    stopped.catch(() => {});
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted)
      stop();
    const url = new URL(authorizeUrl);
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("redirect_uri", handle.redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("state", state);
    if (!signal?.aborted)
      await openUrl(url.toString());
    const code = await Promise.race([stopped, handle.waitForCode(state)]);
    return await postTokenGrant({
      tokenUrl,
      fetch: fetchImpl,
      body: {
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        client_id: clientId,
        redirect_uri: handle.redirectUri
      },
      makeError: (msg, status2) => new UnifiedError("auth_token_exchange_failed", msg, status2)
    });
  } finally {
    signal?.removeEventListener("abort", stop);
    await loopback.stop();
  }
}
var runBrowserPkce = signInWithBrowser;

// src/auth/qr-sign-in.ts
var MAX_CODES = 6;
var REQUEST_TIMEOUT_MS3 = 1e4;
async function signInWithQr(args) {
  const { clientId, signal, pollMs = 2000 } = args;
  const fetchImpl = args.fetch ?? globalThis.fetch;
  const requests = args.tokenUrl.replace(/\/oauth\/token\/?$/, "/auth/qr");
  const post = async (path, body) => {
    try {
      const res = await fetchImpl(requests + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS3)
      });
      return { status: res.status, data: await res.json() };
    } catch {
      return { status: 0 };
    }
  };
  for (let shown = 0;shown < MAX_CODES; shown++) {
    if (signal?.aborted)
      throw aborted();
    const made = await post("", {
      client: "app",
      client_id: clientId,
      ...args.deviceName && { device_name: args.deviceName.slice(0, 128) }
    });
    const { id, secret } = made.data ?? {};
    if (made.status !== 200 || typeof id !== "string" || typeof secret !== "string") {
      throw failed2("could not get a sign-in code", made.status);
    }
    let done = false;
    let scanned = false;
    try {
      if (signal?.aborted)
        throw aborted();
      args.onCode(new URL(`/qr/${id}`, args.authorizeUrl).toString());
      waiting:
        for (;; ) {
          await sleep2(pollMs, signal);
          const { status: status2, data } = await post(`/${id}/status`, { secret });
          if (status2 === 0 || status2 === 429 || status2 >= 500)
            continue;
          const seen = status2 === 200 ? data : {};
          switch (seen.status) {
            case "pending":
              break;
            case "scanned":
              if (!scanned)
                args.onScanned?.(seen.approver_initials ?? "");
              scanned = true;
              break;
            case "approved": {
              if (signal?.aborted)
                throw aborted();
              const claim = await post(`/${id}/claim`, { secret });
              done = true;
              if (claim.status !== 200 || !isTokenSet(claim.data)) {
                throw failed2("could not finish the sign-in", claim.status);
              }
              return claim.data;
            }
            case "denied":
              done = true;
              throw new UnifiedError("auth_user_cancelled", "sign-in declined on the phone");
            default:
              done = true;
              break waiting;
          }
        }
    } finally {
      if (!done)
        post(`/${id}/cancel`, { secret });
    }
  }
  throw new UnifiedError("auth_timeout", "nobody scanned the sign-in code");
}
var aborted = () => new UnifiedError("aborted", "sign-in aborted");
var failed2 = (what, status2) => new UnifiedError("auth_token_exchange_failed", status2 ? `${what}: the server answered ${status2}` : `${what}: the server is unreachable`, status2 || undefined);
function sleep2(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted)
      return reject(aborted());
    const stop = () => {
      clearTimeout(timer);
      reject(aborted());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve();
    }, ms);
    signal?.addEventListener("abort", stop, { once: true });
  });
}

// src/core/_internal/upload-progress.ts
var PROGRESS_BLOB_MAX_BYTES = 100 * 1024 * 1024;
function estimateFormDataBytes(form) {
  const encoder2 = typeof TextEncoder !== "undefined" ? new TextEncoder : undefined;
  const byteLength = (s) => encoder2 ? encoder2.encode(s).length : s.length;
  let total = 50;
  for (const [name, value] of form.entries()) {
    total += 200;
    total += byteLength(name);
    total += typeof value === "string" ? byteLength(value) : value.size;
  }
  return total;
}
function progressStream(blob, onProgress) {
  const total = blob.size;
  const reader = blob.stream().getReader();
  let loaded = 0;
  return new ReadableStream({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      loaded += value.byteLength;
      controller.enqueue(value);
      safeEmit(onProgress, loaded, total);
    },
    async cancel(reason) {
      await reader.cancel(reason);
    }
  });
}
async function prepareUploadProgress(form, onProgress) {
  if (typeof onProgress !== "function")
    return;
  const estimatedBytes = estimateFormDataBytes(form);
  const blob = estimatedBytes <= PROGRESS_BLOB_MAX_BYTES ? await new Response(form).blob() : undefined;
  return new UploadProgress(onProgress, blob, estimatedBytes);
}

class UploadProgress {
  onProgress;
  blob;
  estimatedBytes;
  constructor(onProgress, blob, estimatedBytes) {
    this.onProgress = onProgress;
    this.blob = blob;
    this.estimatedBytes = estimatedBytes;
  }
  beginAttempt() {
    safeEmit(this.onProgress, 0, this.blob?.size ?? this.estimatedBytes);
  }
  body() {
    if (!this.blob)
      return;
    return { stream: progressStream(this.blob, this.onProgress), contentType: this.blob.type };
  }
  finish() {
    if (this.blob)
      return;
    safeEmit(this.onProgress, this.estimatedBytes, this.estimatedBytes);
  }
}

// src/core/client.ts
var RESERVED_HEADERS = new Set([
  "authorization",
  "content-type",
  "accept",
  "x-unified-app",
  "x-unified-caller"
]);
var DEFAULT_API_URL = "https://api.wolu.ai";
function envVar(name) {
  if (typeof process === "undefined" || !process.env)
    return;
  return process.env[name];
}
function oauthUnavailable(reason) {
  return new UnifiedError("not_implemented", `${reason}. Pass \`token\` for trusted-token mode, or import UnifiedAI from '@unifiedai/sdk/node' for OAuth.`);
}
function isFormData(body) {
  return typeof FormData !== "undefined" && body instanceof FormData;
}
function encodeBody(body, raw) {
  if (raw)
    return body;
  return body === undefined ? undefined : JSON.stringify(body);
}
function requestInit(options, headers, body) {
  const init = { method: options.method ?? "GET", headers };
  if (body !== undefined)
    init.body = body;
  if (options.signal)
    init.signal = options.signal;
  return init;
}
function requestFailed(message, res, body) {
  return new UnifiedAIError("request_failed", message, res.status, body, headersToRecord(res.headers));
}

class UnifiedAI extends Core {
  #resources = new Map;
  #resource(Resource) {
    let resource = this.#resources.get(Resource);
    if (resource === undefined) {
      resource = new Resource(this);
      this.#resources.set(Resource, resource);
    }
    return resource;
  }
  get models() {
    return this.#resource(Models);
  }
  get usage() {
    return this.#resource(Usage);
  }
  get users() {
    return this.#resource(Users);
  }
  get chat() {
    return this.#resource(Chat);
  }
  get responses() {
    return this.#resource(Responses);
  }
  get messages() {
    return this.#resource(Messages);
  }
  get images() {
    return this.#resource(Images);
  }
  get files() {
    return this.#resource(Files);
  }
  get audio() {
    return this.#resource(Audio);
  }
  get videos() {
    return this.#resource(Videos);
  }
  get embeddings() {
    return this.#resource(Embeddings);
  }
  get decisions() {
    return this.#resource(Decisions);
  }
  get helpers() {
    return this.#resource(Helpers);
  }
  get projects() {
    return this.#resource(Projects);
  }
  get references() {
    return this.#resource(References);
  }
  get artifacts() {
    return this.#resource(Artifacts);
  }
  get memory() {
    return this.#resource(Memory);
  }
  get actions() {
    return this.#resource(Actions);
  }
  get storage() {
    return this.#resource(Storage);
  }
  get fs() {
    return this.#resource(Fs);
  }
  get sync() {
    return this.#resource(Sync);
  }
  get agent() {
    return this.#resource(Agent);
  }
  session;
  trustedRefreshPromise;
  responseCache;
  constructor(options = {}) {
    super({
      ...options,
      apiUrl: options.apiUrl ?? envVar("UNIFIEDAI_API_URL") ?? DEFAULT_API_URL
    });
    const cacheCfg = resolveCacheConfig(this.options.cache);
    this.responseCache = cacheCfg ? new LruCache(cacheCfg) : undefined;
    this.session = new Session(this.options.token !== undefined ? "active" : "signed_out");
  }
  bootstrap() {
    if (this.options.token !== undefined)
      return Promise.resolve();
    return Promise.reject(oauthUnavailable("OAuth bootstrap is unavailable in the browser entry"));
  }
  identity() {
    throw new UnifiedError("not_bootstrapped", "identity() requires the node entry or a subclass that owns user-session state.");
  }
  accessToken() {
    return this.getInitialAccessToken();
  }
  async signOut() {
    this.session.markSignedOut();
  }
  async throwHttpError(op, path, res) {
    const status2 = res.status;
    const body = await readErrorBody(res);
    throw buildHttpError(httpErrorMessage(op, path, status2, body), status2, body, headersToRecord(res.headers));
  }
  async request(path, options = {}) {
    const method = options.method ?? "GET";
    let key;
    if (options.cache && this.responseCache) {
      key = cacheKey(method, path, options.body, options.query);
      const hit = this.responseCache.get(key);
      if (hit !== undefined)
        return hit;
    }
    const url = this.buildUrl(path, options.query);
    const form = isFormData(options.body) ? options.body : undefined;
    const isBinaryBody = options.body instanceof ArrayBuffer || options.body instanceof Uint8Array || typeof Blob !== "undefined" && options.body instanceof Blob;
    const upload = form ? await prepareUploadProgress(form, options.onUploadProgress) : undefined;
    const bodyInit = encodeBody(options.body, form !== undefined || isBinaryBody);
    const send = (accessToken) => {
      upload?.beginAttempt();
      const headers = this.buildHeaders(accessToken, bodyInit !== undefined && !form && !isBinaryBody, options.headers);
      const wrapped = upload?.body();
      if (wrapped)
        headers["content-type"] = wrapped.contentType;
      else if (isBinaryBody) {
        headers["content-type"] = options.contentType ?? "application/octet-stream";
      }
      const init = requestInit(options, headers, wrapped?.stream ?? bodyInit);
      if (wrapped)
        init.duplex = "half";
      return this.options.fetch(url, init);
    };
    const res = await this.executeWithRetry(send, method, options);
    if (res.ok)
      upload?.finish();
    if (!res.ok) {
      await this.throwHttpError("request", path, res);
    }
    if (res.status === 204)
      return;
    const parsed = await res.json();
    if (key !== undefined && this.responseCache) {
      this.responseCache.set(key, parsed);
    }
    return parsed;
  }
  async requestBinary(path, options = {}) {
    const url = this.buildUrl(path, options.query);
    const isMultipart = isFormData(options.body);
    const bodyInit = encodeBody(options.body, isMultipart);
    const send = (accessToken) => {
      const headers2 = this.buildHeaders(accessToken, bodyInit !== undefined && !isMultipart, options.headers);
      return this.options.fetch(url, requestInit(options, headers2, bodyInit));
    };
    const res = await this.executeWithRetry(send, options.method ?? "GET", options);
    if (!res.ok) {
      await this.throwHttpError("requestBinary", path, res);
    }
    const rawCt = res.headers.get("content-type") ?? "";
    const headers = headersToRecord(res.headers);
    if (res.status === 204) {
      await drainResponse(res);
      throw requestFailed(`requestBinary to ${path} returned 204 No Content (no bytes to return)`, res);
    }
    if (options.acceptedContentTypes && options.acceptedContentTypes.length > 0) {
      const ct = (rawCt.split(";")[0] ?? "").trim().toLowerCase();
      const ok = options.acceptedContentTypes.some((accepted) => {
        const a = accepted.toLowerCase();
        return a.endsWith("/") ? ct.startsWith(a) : ct === a;
      });
      if (!ok) {
        const peek = await readErrorBody(res) ?? "";
        throw requestFailed(`requestBinary to ${path} expected one of [${options.acceptedContentTypes.join(", ")}], got ${rawCt || "<none>"}`, res, peek);
      }
    }
    const bytes = await res.arrayBuffer();
    return { bytes, contentType: rawCt, headers };
  }
  async stream(path, options = {}) {
    const url = this.buildUrl(path, options.query);
    const bodyText = encodeBody(options.body, false);
    const send = (accessToken) => {
      const headers = this.buildHeaders(accessToken, bodyText !== undefined, options.headers);
      headers.accept = "text/event-stream";
      return this.options.fetch(url, requestInit(options, headers, bodyText));
    };
    const res = await this.executeWithRetry(send, options.method ?? "GET", options);
    if (!res.ok) {
      await this.throwHttpError("stream", path, res);
    }
    if (!res.body) {
      throw requestFailed(`stream to ${path} returned no body`, res);
    }
    const ct = res.headers.get("content-type") ?? "";
    if (!ct.toLowerCase().includes("text/event-stream")) {
      const body = await readErrorBody(res);
      throw requestFailed(`stream to ${path} expected text/event-stream, got ${ct || "<none>"}`, res, body);
    }
    return res.body;
  }
  async executeWithRetry(send, method, options) {
    const cfg = resolveRetryConfig(options.retry ?? this.options.retry);
    const idempotent = isIdempotent(method, options.idempotent);
    const listeners = [this.options.onRetry, options.onRetry];
    const startedAt = Date.now();
    let currentToken = await this.getInitialAccessToken();
    const runOnce = async () => {
      let res = await send(currentToken);
      if (res.status === 401) {
        let rejected401;
        try {
          rejected401 = await readErrorBody(res);
        } catch {}
        let freshToken;
        try {
          freshToken = await this.refreshAccessToken(currentToken);
        } catch (err) {
          await this.onAuthFailure();
          if (err instanceof UnifiedError)
            throw err;
          throw new UnifiedAIAuthError("auth_refresh_failed", err instanceof Error ? err.message : "refresh failed", undefined, undefined, undefined, err);
        }
        if (!freshToken || freshToken === currentToken) {
          await this.onAuthFailure();
          throw new UnifiedAIAuthError("auth_retry_still_unauthorized", `request 401 and refresh returned no new token: ${formatBody(rejected401)}`, 401, rejected401, headersToRecord(res.headers));
        }
        currentToken = freshToken;
        res = await send(freshToken);
        if (res.status === 401) {
          const body = await readErrorBody(res);
          await this.onAuthFailure();
          throw new UnifiedAIAuthError("auth_retry_still_unauthorized", `request still 401 after refresh: ${formatBody(body)}`, 401, body, headersToRecord(res.headers));
        }
      }
      return res;
    };
    for (let attempt2 = 0;; attempt2++) {
      let res;
      let err;
      try {
        res = await runOnce();
      } catch (e) {
        err = e;
      }
      const usageLimited429 = !!cfg && res?.status === 429 && await this.is429UsageLimit(res);
      const retryable = cfg ? res ? res.headers.get("x-should-retry") === "false" ? false : res.status === 429 ? !usageLimited429 : isRetryableStatus(res.status) && idempotent : isNetworkErrorRetryable(err) && idempotent : false;
      const giveUp = () => {
        if (err !== undefined)
          throw err;
        return res;
      };
      if (!retryable || !cfg || attempt2 >= cfg.maxRetries)
        return giveUp();
      const reason = res ?? err;
      const wait = nextDelay(attempt2, cfg, reason);
      const elapsed = Date.now() - startedAt;
      if (elapsed + wait > cfg.maxElapsedMs)
        return giveUp();
      const event = {
        attempt: attempt2 + 1,
        delayMs: wait,
        status: res?.status,
        reason
      };
      for (const listener of listeners) {
        try {
          listener?.(event);
        } catch {}
      }
      if (res)
        await drainResponse(res);
      await delay(wait, options.signal);
      if (options.signal?.aborted) {
        const reason2 = options.signal.reason;
        const abortError = typeof DOMException !== "undefined" ? new DOMException("Aborted", "AbortError") : Object.assign(new Error("Aborted"), { name: "AbortError" });
        if (reason2 !== undefined) {
          abortError.cause = reason2;
        }
        throw abortError;
      }
    }
  }
  async is429UsageLimit(res) {
    try {
      return isUsageLimitBody(await readErrorBody(res.clone()));
    } catch {
      return false;
    }
  }
  async getInitialAccessToken() {
    if (this.options.token !== undefined)
      return this.resolveTrustedToken();
    throw oauthUnavailable("no token configured");
  }
  async refreshAccessToken(rejectedToken) {
    if (this.options.token !== undefined) {
      if (this.trustedRefreshPromise)
        return this.trustedRefreshPromise;
      const p = this.resolveTrustedToken().finally(() => {
        if (this.trustedRefreshPromise === p)
          this.trustedRefreshPromise = undefined;
      });
      this.trustedRefreshPromise = p;
      p.then((token) => {
        if (token && token !== rejectedToken)
          this.session.markRefreshed();
      }, () => {});
      return p;
    }
    throw oauthUnavailable("no refresh strategy available");
  }
  async onAuthFailure() {
    this.session.markExpired();
  }
  async resolveTrustedToken() {
    const t = this.options.token;
    if (t === undefined) {
      throw new UnifiedError("not_bootstrapped", "trusted token provider not set");
    }
    return typeof t === "function" ? await t() : t;
  }
  buildUrl(path, query) {
    const base = this.options.apiUrl;
    const full = base ? `${base.replace(/\/$/, "")}${path.startsWith("/") ? path : `/${path}`}` : path;
    if (!query)
      return full;
    const params = new URLSearchParams;
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined)
        params.set(k, String(v));
    }
    const qs = params.toString();
    if (!qs)
      return full;
    return `${full}${full.includes("?") ? "&" : "?"}${qs}`;
  }
  buildHeaders(accessToken, hasBody, extra = {}) {
    const h = {};
    for (const [name, value] of Object.entries(extra)) {
      const key = name.toLowerCase();
      if (!RESERVED_HEADERS.has(key))
        h[key] = value;
    }
    if (accessToken)
      h.authorization = `Bearer ${accessToken}`;
    if (hasBody)
      h["content-type"] = "application/json";
    const appId = this.appId.trim();
    if (appId)
      h["x-unified-app"] = appId;
    if (this.callerKind === "agent")
      h["x-unified-caller"] = "agent";
    return h;
  }
}

// src/node/_internal/discovery.ts
import { join as join2 } from "node:path";

// src/node/_internal/discovery-file.ts
import { readFile } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { join } from "node:path";
function defaultDiscoveryDir() {
  const env = process.env.WOLUAI_ENV?.trim();
  const suffix = env && env !== "prod" ? `-${env}` : "";
  if (platform() === "win32") {
    const appData = process.env.APPDATA ?? join(homedir(), "AppData", "Roaming");
    return join(appData, `WoluAI${suffix}`);
  }
  return join(homedir(), `.woluai${suffix}`);
}
async function readDiscoveryJson(path, isValid) {
  try {
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw);
    return isValid(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// src/node/_internal/discovery.ts
function defaultDiscoveryPath() {
  return join2(defaultDiscoveryDir(), "desktop.json");
}
function createDefaultDiscoveryReader(path = defaultDiscoveryPath()) {
  return {
    read() {
      return readDiscoveryJson(path, (parsed) => {
        const p = parsed;
        return typeof p?.port === "number" && typeof p?.pid === "number" && typeof p?.started_at === "number";
      });
    }
  };
}

// src/node/_internal/env.ts
var defaultEnvReader = {
  read() {
    const portStr = process.env.UNIFIEDAI_HANDOFF_PORT;
    const port = portStr ? Number.parseInt(portStr, 10) : Number.NaN;
    return {
      handoffPort: Number.isFinite(port) ? port : undefined,
      clientId: process.env.UNIFIEDAI_CLIENT_ID,
      handoffToken: process.env.UNIFIEDAI_HANDOFF_TOKEN,
      authorizeUrl: process.env.UNIFIEDAI_AUTHORIZE_URL,
      tokenUrl: process.env.UNIFIEDAI_TOKEN_URL,
      revokeUrl: process.env.UNIFIEDAI_REVOKE_URL
    };
  }
};

// src/node/_internal/fetch-timeout.ts
function coerceTimeoutMs(requested, fallbackMs) {
  return typeof requested === "number" && Number.isFinite(requested) && requested > 0 ? requested : fallbackMs;
}
async function withTimeoutSignal(timeoutMs, fn, outerSignal) {
  const controller = new AbortController;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  const onOuterAbort = () => controller.abort(outerSignal?.reason);
  if (outerSignal) {
    if (outerSignal.aborted)
      controller.abort(outerSignal.reason);
    else
      outerSignal.addEventListener("abort", onOuterAbort, { once: true });
  }
  try {
    return await fn(controller.signal);
  } finally {
    clearTimeout(timer);
    outerSignal?.removeEventListener("abort", onOuterAbort);
  }
}

// src/node/_internal/handoff.ts
var DEFAULT_HANDOFF_TIMEOUT_MS = 3000;
async function requestHandoff(args) {
  const { port, clientId, fetch: fetch2, signal, handoffToken } = args;
  const url = `http://127.0.0.1:${port}/handoff`;
  const headers = { "content-type": "application/json" };
  if (handoffToken) {
    headers["x-handoff-token"] = handoffToken;
  }
  return withTimeoutSignal(coerceTimeoutMs(args.timeoutMs, DEFAULT_HANDOFF_TIMEOUT_MS), async (deadlineSignal) => {
    let res;
    try {
      res = await fetch2(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ client_id: clientId }),
        signal: deadlineSignal
      });
    } catch {
      throw new UnifiedError("handoff_unreachable", `desktop handoff at ${url} unreachable`);
    }
    if (res.status === 404) {
      throw new UnifiedError("app_not_installed", `client_id ${clientId} not installed on desktop`, 404);
    }
    if (!res.ok) {
      throw new UnifiedError("handoff_unreachable", `desktop handoff returned ${res.status}`, res.status);
    }
    let body;
    try {
      body = await res.json();
    } catch {}
    if (!isTokenSet(body)) {
      throw new UnifiedError("handoff_unreachable", "desktop handoff returned malformed payload");
    }
    return body;
  }, signal);
}

// src/node/_internal/keychain.ts
var SERVICE2 = "com.unifiedai.sdk";
var loaded = null;
async function loadKeyring() {
  if (loaded)
    return loaded;
  try {
    loaded = await import("@napi-rs/keyring");
    return loaded;
  } catch {
    throw new UnifiedError("keychain_unavailable", "OS keychain module not available");
  }
}
function createDefaultKeychain() {
  return {
    async get(clientId) {
      const { Entry } = await loadKeyring();
      const entry = new Entry(SERVICE2, clientId);
      let raw;
      try {
        raw = entry.getPassword();
      } catch {
        return null;
      }
      if (!raw)
        return null;
      try {
        const parsed = JSON.parse(raw);
        return isTokenSet(parsed) ? parsed : null;
      } catch {
        return null;
      }
    },
    async set(clientId, tokens2) {
      const { Entry } = await loadKeyring();
      new Entry(SERVICE2, clientId).setPassword(JSON.stringify(tokens2));
    },
    async clear(clientId) {
      const { Entry } = await loadKeyring();
      try {
        new Entry(SERVICE2, clientId).deletePassword();
      } catch {}
    }
  };
}

// src/node/_internal/loopback.ts
import { createServer } from "node:http";
var DEFAULT_SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000;
function sendPage(res, status2, html) {
  res.writeHead(status2, { "content-type": "text/html" }).end(html);
}
function createNodeLoopback(options = {}) {
  const timeoutMs = coerceTimeoutMs(options.timeoutMs, DEFAULT_SIGN_IN_TIMEOUT_MS);
  let server = null;
  let codePromise = null;
  let timer = null;
  let cancelPending = null;
  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  return {
    async start() {
      let resolveCode;
      let rejectCode;
      codePromise = new Promise((resolve, reject) => {
        resolveCode = resolve;
        rejectCode = reject;
      });
      codePromise.catch(() => {});
      let settled = false;
      const settle = (fn) => {
        if (settled)
          return;
        settled = true;
        clearTimer();
        fn();
      };
      cancelPending = () => settle(() => {});
      let expectedState = null;
      server = createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        if (url.pathname !== "/callback") {
          res.writeHead(404).end();
          return;
        }
        const err = url.searchParams.get("error");
        if (err) {
          sendPage(res, 200, "<h1>Sign-in cancelled</h1><p>You can close this window.</p>");
          settle(() => rejectCode(new UnifiedError("auth_user_cancelled", `oauth error: ${err}`)));
          return;
        }
        const code = url.searchParams.get("code");
        const state = url.searchParams.get("state");
        if (!code || !state) {
          res.writeHead(400).end();
          settle(() => rejectCode(new UnifiedError("auth_token_exchange_failed", "callback missing code/state")));
          return;
        }
        if (expectedState !== null && state !== expectedState) {
          sendPage(res, 400, "<h1>Invalid sign-in callback</h1><p>State mismatch; still waiting.</p>");
          return;
        }
        sendPage(res, 200, "<h1>Signed in</h1><p>You can close this window.</p>");
        settle(() => resolveCode({ code, state }));
      });
      const s = server;
      await new Promise((resolve, reject) => {
        s.once("error", reject);
        s.listen(0, "127.0.0.1", () => resolve());
      });
      timer = setTimeout(() => {
        settle(() => rejectCode(new UnifiedError("auth_timeout", `browser sign-in timed out after ${timeoutMs}ms waiting for the OAuth redirect`)));
      }, timeoutMs);
      timer.unref?.();
      const addr = s.address();
      const port = addr.port;
      const pending = codePromise;
      return {
        redirectUri: `http://127.0.0.1:${port}/callback`,
        async waitForCode(expected) {
          expectedState = expected;
          const { code, state } = await pending;
          if (state !== expected) {
            throw new UnifiedError("auth_state_mismatch", "oauth state mismatch");
          }
          return code;
        }
      };
    },
    async stop() {
      cancelPending?.();
      cancelPending = null;
      clearTimer();
      if (server) {
        const s = server;
        server = null;
        await new Promise((resolve) => s.close(() => resolve()));
      }
    }
  };
}

// src/node/_internal/open-url.ts
import { spawn } from "node:child_process";
import { platform as platform2 } from "node:os";
function makeOpenUrl(spawnImpl, platformImpl) {
  return (url) => {
    const p = platformImpl();
    const cmd = p === "darwin" ? "open" : p === "win32" ? "rundll32" : "xdg-open";
    const args = p === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
    return new Promise((resolve, reject) => {
      const child = spawnImpl(cmd, args, { detached: true, stdio: "ignore" });
      child.once("error", (cause) => {
        reject(new UnifiedError("browser_open_failed", `Failed to open browser via "${cmd}": ${cause.message}`));
      });
      child.once("spawn", () => {
        child.unref();
        resolve();
      });
    });
  };
}
var defaultOpenUrl = makeOpenUrl(spawn, platform2);

// src/node/_internal/refresh.ts
function refreshTokens(args) {
  return postTokenGrant({
    tokenUrl: args.tokenUrl,
    fetch: args.fetch,
    body: {
      grant_type: "refresh_token",
      refresh_token: args.refreshToken,
      client_id: args.clientId
    },
    makeError: (msg, status2) => new UnifiedAIAuthError("auth_refresh_failed", msg, status2)
  });
}

// src/node/_internal/revoke.ts
var DEFAULT_REVOKE_TIMEOUT_MS = 5000;
async function revokeToken(args) {
  const body = {
    token: args.token,
    client_id: args.clientId
  };
  if (args.tokenTypeHint)
    body.token_type_hint = args.tokenTypeHint;
  try {
    await withTimeoutSignal(coerceTimeoutMs(args.timeoutMs, DEFAULT_REVOKE_TIMEOUT_MS), (signal) => args.fetch(args.revokeUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal
    }));
  } catch {}
}
function deriveRevokeUrl(tokenUrl) {
  return tokenUrl.replace(/\/oauth\/token(\b|$)/, "/oauth/revoke$1");
}

// src/node/client.ts
var DEFAULT_AUTHORIZE_URL = "https://wolu.ai/oauth/authorize";
var DEFAULT_TOKEN_URL = "https://wolu.ai/api/oauth/token";
function abortedSignInError(cause) {
  return new UnifiedError("aborted", "sign-in aborted: signOut() was called while bootstrap was in flight", undefined, cause);
}
function revokeFamily(revokeUrl, tokens2, fetch2, timeoutMs) {
  return revokeToken({
    revokeUrl,
    clientId: tokens2.client_id,
    token: tokens2.refresh_token,
    tokenTypeHint: "refresh_token",
    fetch: fetch2,
    timeoutMs
  });
}
function isKeychainUnavailable(err) {
  return err instanceof UnifiedError && err.code === "keychain_unavailable";
}
var DEFAULT_REFRESH_SKEW_SECONDS = 60;
var MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

class UnifiedAI2 extends UnifiedAI {
  authorizeUrl;
  tokenUrl;
  revokeUrl;
  env;
  discovery;
  keychain;
  openUrl;
  loopback;
  revokeTimeoutMs;
  refreshSkewSeconds;
  onAuthEvent;
  autoBootstrapArmed = true;
  bootstrapPromise;
  refreshPromise;
  proactiveTimer;
  tokens;
  lastClientId;
  sessionGeneration = 0;
  constructor(options = {}) {
    super(options);
    this.env = options.env ?? defaultEnvReader;
    const envSnapshot = this.env.read();
    this.authorizeUrl = options.authorizeUrl ?? envSnapshot.authorizeUrl ?? DEFAULT_AUTHORIZE_URL;
    this.tokenUrl = options.tokenUrl ?? envSnapshot.tokenUrl ?? DEFAULT_TOKEN_URL;
    this.revokeUrl = options.revokeUrl ?? envSnapshot.revokeUrl ?? deriveRevokeUrl(this.tokenUrl);
    this.discovery = options.discovery ?? createDefaultDiscoveryReader();
    this.keychain = options.keychain ?? createDefaultKeychain();
    this.openUrl = options.openUrl ?? defaultOpenUrl;
    this.loopback = options.loopback ?? createNodeLoopback({ timeoutMs: options.signInTimeoutMs });
    this.revokeTimeoutMs = options.revokeTimeoutMs;
    this.refreshSkewSeconds = options.refreshSkewSeconds ?? DEFAULT_REFRESH_SKEW_SECONDS;
    this.onAuthEvent = options.onAuthEvent;
  }
  emitAuthEvent(event) {
    if (!this.onAuthEvent)
      return;
    try {
      this.onAuthEvent(event);
    } catch {}
  }
  get serverCapable() {
    return true;
  }
  bootstrap(options = {}) {
    if (this.options.token !== undefined)
      return Promise.resolve();
    if (!this.bootstrapPromise) {
      const generationAtStart = this.sessionGeneration;
      const p = this.doBootstrap(generationAtStart, options).then(() => {
        if (this.sessionGeneration !== generationAtStart) {
          throw abortedSignInError();
        }
        this.autoBootstrapArmed = false;
        if (this.tokens) {
          this.session.markSignedIn({
            expiresAt: this.tokens.expires_at * 1000,
            identity: this.identityFromTokens(this.tokens)
          });
          this.scheduleProactiveRefresh();
        }
      }).catch((err) => {
        if (this.bootstrapPromise === p)
          this.bootstrapPromise = undefined;
        throw err;
      });
      this.bootstrapPromise = p;
    }
    return this.bootstrapPromise;
  }
  identity() {
    if (this.options.token !== undefined) {
      throw new UnifiedError("not_bootstrapped", "identity() is unavailable in trusted-token mode; the host owns the user session");
    }
    if (!this.tokens) {
      throw new UnifiedError("not_bootstrapped", "call bootstrap() before identity()");
    }
    return this.identityFromTokens(this.tokens);
  }
  async signOut() {
    if (this.options.token !== undefined) {
      return super.signOut();
    }
    this.autoBootstrapArmed = false;
    this.emitAuthEvent({ type: "sign_out" });
    let clientId;
    try {
      clientId = this.resolveClientId();
    } catch {}
    let snapshot = this.tokens ?? null;
    if (!snapshot && clientId) {
      try {
        snapshot = await this.keychain.get(clientId) ?? null;
      } catch {
        snapshot = null;
      }
    }
    const failures = [];
    try {
      await this.clearLocalSession(clientId, { throwOnKeychain: true });
    } catch (err) {
      failures.push(err);
    }
    this.session.markSignedOut();
    if (snapshot) {
      try {
        await revokeFamily(this.revokeUrl, snapshot, this.options.fetch, this.revokeTimeoutMs);
      } catch (err) {
        failures.push(err);
      }
    }
    if (failures.length === 2) {
      throw new AggregateError(failures, "signOut: keychain.clear and revoke both failed");
    }
    if (failures.length === 1)
      throw failures[0];
  }
  async getInitialAccessToken() {
    if (this.options.token !== undefined)
      return super.getInitialAccessToken();
    if (!this.tokens && this.autoBootstrapArmed) {
      await this.bootstrap();
    }
    if (!this.tokens) {
      throw new UnifiedError("not_bootstrapped", "call bootstrap() before making requests");
    }
    return this.tokens.access_token;
  }
  async refreshAccessToken(rejectedToken) {
    if (this.options.token !== undefined)
      return super.refreshAccessToken(rejectedToken);
    if (!this.refreshPromise && this.tokens && this.tokens.access_token !== rejectedToken) {
      return this.tokens.access_token;
    }
    const fresh = await this.ensureFreshToken();
    return fresh.access_token;
  }
  async onAuthFailure() {
    if (this.options.token !== undefined)
      return super.onAuthFailure();
    const clientId = this.tokens?.client_id ?? this.lastClientId;
    await this.clearLocalSession(clientId);
    this.session.markExpired();
  }
  ensureFreshToken() {
    if (this.refreshPromise)
      return this.refreshPromise;
    const current = this.tokens;
    if (!current) {
      return Promise.reject(new UnifiedAIAuthError("auth_refresh_failed", "no tokens available to refresh"));
    }
    const generationAtStart = this.sessionGeneration;
    this.emitAuthEvent({ type: "refresh_start" });
    const p = refreshTokens({
      tokenUrl: this.tokenUrl,
      clientId: current.client_id,
      refreshToken: current.refresh_token,
      fetch: this.options.fetch
    }).catch((err) => {
      this.emitAuthEvent({
        type: "refresh_failure",
        code: err instanceof UnifiedError ? err.code : undefined
      });
      this.session.emitError(err);
      throw err;
    }).then(async (next) => {
      this.emitAuthEvent({ type: "refresh_success" });
      if (this.sessionGeneration !== generationAtStart) {
        throw new UnifiedAIAuthError("auth_refresh_failed", "session was cleared while refresh was in flight");
      }
      await this.persist(next.client_id, next, generationAtStart);
      if (this.sessionGeneration === generationAtStart) {
        this.session.markRefreshed({
          expiresAt: next.expires_at * 1000,
          identity: this.identityFromTokens(next)
        });
        this.scheduleProactiveRefresh();
      }
      return next;
    }).finally(() => {
      if (this.refreshPromise === p)
        this.refreshPromise = undefined;
    });
    this.refreshPromise = p;
    return p;
  }
  async clearLocalSession(clientId, opts = {}) {
    this.sessionGeneration++;
    this.tokens = undefined;
    this.lastClientId = undefined;
    this.bootstrapPromise = undefined;
    this.refreshPromise = undefined;
    this.cancelProactiveRefresh();
    if (!clientId)
      return;
    try {
      await this.keychain.clear(clientId);
    } catch (err) {
      if (!opts.throwOnKeychain)
        return;
      if (isKeychainUnavailable(err))
        return;
      throw err;
    }
  }
  async doBootstrap(generationAtStart, { qr, signal }) {
    const clientId = this.resolveClientId();
    let cached = null;
    let lookup;
    try {
      cached = await this.keychain.get(clientId);
      lookup = cached ? "hit" : "miss";
    } catch (err) {
      if (!isKeychainUnavailable(err))
        throw err;
      lookup = "unavailable";
    }
    this.emitAuthEvent({ type: "keychain_lookup", result: lookup });
    if (cached) {
      if (this.sessionGeneration !== generationAtStart) {
        throw abortedSignInError();
      }
      this.tokens = cached;
      this.lastClientId = clientId;
      return;
    }
    const envSnapshot = this.env.read();
    const handoffToken = envSnapshot.handoffToken;
    let tokens2 = null;
    if (envSnapshot.handoffPort !== undefined) {
      tokens2 = await this.tryHandoff(envSnapshot.handoffPort, clientId, "env", handoffToken);
    }
    if (!tokens2) {
      const disc = await this.discovery.read();
      if (disc)
        tokens2 = await this.tryHandoff(disc.port, clientId, "discovery", handoffToken);
    }
    if (!tokens2) {
      this.emitAuthEvent({ type: qr ? "qr_start" : "browser_pkce_start" });
      const ask = {
        clientId,
        authorizeUrl: this.authorizeUrl,
        tokenUrl: this.tokenUrl,
        fetch: this.options.fetch,
        ...signal && { signal }
      };
      tokens2 = qr ? await signInWithQr({ ...ask, ...qr }) : await runBrowserPkce({ ...ask, openUrl: this.openUrl, loopback: this.loopback });
    }
    await this.persistBootstrapTokens(clientId, tokens2, generationAtStart);
  }
  async persistBootstrapTokens(clientId, tokens2, generationAtStart) {
    try {
      await this.persist(clientId, tokens2, generationAtStart);
    } catch (err) {
      if (this.sessionGeneration !== generationAtStart) {
        this.tokens = undefined;
        this.lastClientId = undefined;
        await this.revokeAbandonedTokens(tokens2);
        throw abortedSignInError(err);
      }
      throw err;
    }
    if (this.sessionGeneration !== generationAtStart) {
      await this.revokeAbandonedTokens(tokens2);
      throw abortedSignInError();
    }
  }
  async revokeAbandonedTokens(tokens2) {
    try {
      await revokeFamily(this.revokeUrl, tokens2, this.options.fetch, this.revokeTimeoutMs);
    } catch {}
  }
  resolveClientId() {
    const configured = this.options.appId;
    if (configured)
      return configured;
    const fromEnv = this.env.read().clientId;
    if (fromEnv)
      return fromEnv;
    throw new UnifiedError("not_bootstrapped", "appId is required (set it in UnifiedAIOptions or via UNIFIEDAI_CLIENT_ID)");
  }
  async tryHandoff(port, clientId, source, handoffToken) {
    this.emitAuthEvent({ type: "handoff_attempt", source, port });
    try {
      const tokens2 = await requestHandoff({
        port,
        clientId,
        fetch: this.options.fetch,
        handoffToken
      });
      this.emitAuthEvent({ type: "handoff_result", source, result: "success" });
      return tokens2;
    } catch (err) {
      const code = err instanceof UnifiedError ? err.code : undefined;
      let result = "error";
      if (code === "handoff_unreachable")
        result = "unreachable";
      else if (code === "app_not_installed")
        result = "not_installed";
      this.emitAuthEvent({ type: "handoff_result", source, result });
      if (result === "unreachable" || result === "not_installed" && source === "discovery") {
        return null;
      }
      throw err;
    }
  }
  async persist(clientId, tokens2, generationAtStart) {
    this.tokens = tokens2;
    this.lastClientId = clientId;
    let wroteKeychain = true;
    try {
      await this.keychain.set(clientId, tokens2);
    } catch (err) {
      if (!isKeychainUnavailable(err))
        throw err;
      wroteKeychain = false;
    }
    if (this.sessionGeneration !== generationAtStart) {
      this.tokens = undefined;
      this.lastClientId = undefined;
      if (wroteKeychain) {
        try {
          await this.keychain.clear(clientId);
        } catch {}
      }
    }
  }
  identityFromTokens(tokens2) {
    return { user_id: tokens2.user_id, client_id: tokens2.client_id };
  }
  scheduleProactiveRefresh() {
    this.cancelProactiveRefresh();
    if (this.options.token !== undefined)
      return;
    if (this.refreshSkewSeconds <= 0)
      return;
    const tokens2 = this.tokens;
    if (!tokens2)
      return;
    const skewMs = this.refreshSkewSeconds * 1000;
    const fireAt = tokens2.expires_at * 1000 - skewMs;
    const delay2 = fireAt - Date.now();
    if (delay2 <= 0)
      return;
    const generationAtSchedule = this.sessionGeneration;
    const timer = setTimeout(() => {
      this.proactiveTimer = undefined;
      if (this.sessionGeneration !== generationAtSchedule)
        return;
      const current = this.tokens;
      if (!current)
        return;
      if (current.expires_at * 1000 - skewMs > Date.now()) {
        this.scheduleProactiveRefresh();
        return;
      }
      this.proactiveRefresh();
    }, Math.min(delay2, MAX_TIMER_DELAY_MS));
    timer.unref?.();
    this.proactiveTimer = timer;
  }
  cancelProactiveRefresh() {
    if (this.proactiveTimer !== undefined) {
      clearTimeout(this.proactiveTimer);
      this.proactiveTimer = undefined;
    }
  }
  async proactiveRefresh() {
    try {
      await this.ensureFreshToken();
    } catch {
      await this.onAuthFailure();
    }
  }
}
// src/node/_internal/ecosystem-discovery.ts
import { join as join3 } from "node:path";
function defaultEcosystemDiscoveryPath() {
  return join3(defaultDiscoveryDir(), "ecosystem.json");
}
function readRecord(path) {
  return readDiscoveryJson(path, (parsed) => {
    const p = parsed;
    return typeof p?.url === "string" && typeof p?.token === "string";
  });
}
async function enrollLocal(baseUrl, oauthToken, timeoutMs) {
  try {
    return await withTimeoutSignal(timeoutMs, async (signal) => {
      const res = await fetch(`${baseUrl}/enroll`, {
        method: "POST",
        headers: { authorization: `Bearer ${oauthToken}` },
        signal
      });
      if (!res.ok)
        return null;
      const body = await res.json();
      return typeof body.token === "string" ? body.token : null;
    });
  } catch {
    return null;
  }
}
async function discoverLocalEcosystem(opts = {}) {
  const envUrl = process.env.UNIFIEDAI_ECOSYSTEM_URL;
  const envToken = process.env.UNIFIEDAI_ECOSYSTEM_TOKEN;
  if (envUrl && envToken) {
    return { baseUrl: envUrl, token: envToken };
  }
  const record = await readRecord(opts.path ?? defaultEcosystemDiscoveryPath());
  if (!record)
    return null;
  const timeoutMs = opts.timeoutMs ?? 500;
  try {
    return await withTimeoutSignal(timeoutMs, async (signal) => {
      const res = await fetch(`${record.url}/health`, { signal });
      if (!res.ok)
        return null;
      const body = await res.json();
      if (body?.service !== "ecosystem")
        return null;
      if (opts.oauthToken) {
        const scoped = await enrollLocal(record.url, opts.oauthToken, timeoutMs);
        if (scoped)
          return { baseUrl: record.url, token: scoped };
      }
      return { baseUrl: record.url, token: record.token };
    });
  } catch {
    return null;
  }
}
export {
  Actions,
  Agent,
  Artifacts,
  Audio,
  AuthenticationError,
  BRIDGE_PORTS,
  BadRequestError,
  CLAUDE_CODE_MODEL_PREFIX,
  CURSOR_MODEL_PREFIX,
  Chat,
  ChatCompletions,
  CloudFsBackend,
  CloudStorageBackend,
  Core,
  Decisions,
  DeprecatedModelError,
  Embeddings,
  Files,
  ForbiddenError,
  Fs,
  Helpers,
  Images,
  Memory,
  MemoryBackend,
  MemoryGrantStore,
  MessageStream,
  Messages,
  Models,
  NamespaceSharing,
  NotFoundError,
  OPEN_ARTIFACT_ACTION,
  OPEN_ARTIFACT_PARAMS_SCHEMA,
  OPEN_ARTIFACT_SPEC,
  PLAN_FREE_ID,
  PlanRequiredError,
  Projects,
  RateLimitError,
  References,
  Responses,
  ServerError,
  Session,
  Storage,
  StreamInterruptedError,
  Sync,
  SyncDoc,
  UnifiedAI2 as UnifiedAI,
  UnifiedAIAuthError,
  UnifiedAIError,
  UnifiedError,
  UnifiedStream,
  Usage,
  UsageLimitError,
  Users,
  Videos,
  WorkspaceSync,
  _resetLocalAgentState,
  aggregateUsageHistory,
  artifactRefFromHit,
  artifactRefFromLink,
  bearerSubprotocol,
  bridgeCursorModels,
  bridgeDetect,
  bridgeHealth,
  bridgeListDir,
  bridgeMcpResult,
  bridgeOrigin,
  bridgePickFolder,
  bridgeStartRun,
  bridgeStopRun,
  bridgeToken,
  buildHttpError,
  calculateUsagePace,
  checkDesktopAvailable,
  claudeCodeModelName,
  clearBridgeToken,
  clientDeviceId,
  clientDeviceName,
  closeAllRelayHosts,
  closeRelayHost,
  confident,
  configureLocalAgents,
  connectDesktop,
  connectRelayHost,
  costsMore,
  createBridgeClient,
  decodeSnapshot,
  defaultConfig,
  defaultEcosystemDiscoveryPath,
  defaultPairName,
  defaultTiming,
  detectAgents,
  disconnectDesktop,
  discoverBridge,
  discoverLocalEcosystem,
  dispatchFrame,
  dispatchPrompt,
  encodeSnapshot2 as encodeSnapshot,
  extractServerMessage,
  fallbackDispatch,
  firstByHint,
  forgetRelayHosts,
  formatBody,
  formatTimeUntil,
  formatTokenCount,
  formatUsd,
  fsError,
  fsTools,
  gate,
  getLocalAgentStatus,
  hasBridgeToken,
  httpErrorCodeFromStatus,
  httpErrorMessage,
  invalidateBridgePort,
  invalidateCursorModels,
  isCloudPlan,
  isDesktopConnected,
  isEpochMismatch,
  isLocalAgentModel,
  isPlanRequiredBody,
  isResolvableArtifactRef,
  knockRelayHost,
  laneForModel,
  listLocalAgentDevices,
  listLocalAgentDir,
  listLocalModels,
  listRelayHosts,
  localAgentsConfig,
  namespaceAccess,
  normalizeDirListing,
  normalizeNs,
  normalizePrefix,
  normalizeRelPath,
  notGrantedError,
  onLocalAgentStatusChange,
  openRunEvents,
  pairBridge,
  parseDispatch,
  parsePlan,
  parseSSE,
  parseTestReport,
  pickWorker,
  pickWorkspaceFolder,
  placeholderLocalModel,
  planPrompt,
  planRequiredError,
  postRelayPresence,
  profileById,
  refreshLocalAgentDevices,
  refreshLocalAgents,
  refreshRelayHosts,
  relayStatus,
  resolveLocalAgentSource,
  resolveSourceFor,
  roleFor,
  runBrowserPkce,
  runLocalAgent,
  sequenceById,
  setLocalAgentSource,
  signInWithBrowser,
  signInWithQr,
  stepPrompt,
  storageAbortError,
  storageError,
  storageTools,
  summarizeUsage,
  syncError,
  syncTools,
  testPrompt,
  toChatAudioPart,
  toChatFilePart,
  toChatImagePart,
  toChatVideoPart,
  toMessagesDocumentPart,
  toMessagesImagePart,
  toOpenArtifactParams,
  toResponsesAudioPart,
  toResponsesFilePart,
  toResponsesImagePart,
  toResponsesVideoPart,
  webTools
};

//# debugId=FC789010FA41F28664756E2164756E21
//# sourceMappingURL=index.js.map
