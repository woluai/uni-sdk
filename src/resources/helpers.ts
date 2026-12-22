// Multimodal content-part helpers.
//
// unified-api accepts inline multimodal payloads on every chat/responses/messages
// surface (see UNI-69). These helpers normalise the per-surface wire format so
// callers can pass a Blob/File/Buffer/Uint8Array/data URL/hosted URL/file_id
// without remembering whether OpenAI wants `image_url`, Anthropic wants
// `source.base64`, etc.
//
// Pure functions / pure factory class — no transport, no client dependency.

import { bytesToBase64 } from "../core/_internal/base64";
import { UnifiedError } from "../core/errors";
import { detectMime, filenameOf, isBlobLike } from "./_internal/mime";

function inputError(message: string): UnifiedError {
  return new UnifiedError("invalid_input", message);
}

// ─── Input types ──────────────────────────────────────────────────────────────

/**
 * Anything we can turn into binary content + an optional mime type:
 *   - Blob/File          (browser, Node 18+)
 *   - Buffer/Uint8Array  (Node)
 *   - ArrayBuffer
 *   - string             (http(s) URL, data URL, or raw base64 — see `Source`)
 *   - { url }            (hosted URL — used verbatim, no fetch)
 *   - { data, mimeType } (raw base64 string + mime)
 *   - { fileId }         (provider Files-API id, passed through)
 */
export type MultimodalSource =
  | Blob
  | ArrayBuffer
  | Uint8Array
  | { url: string; mimeType?: string }
  | { data: string; mimeType: string }
  | { fileId: string; mimeType?: string }
  | string;

export type AudioFormat = "wav" | "mp3";

export interface PartOptions {
  /** Override the auto-detected mime type. */
  mimeType?: string;
  /** OpenAI image detail hint (chat / responses image parts only). */
  detail?: "auto" | "low" | "high";
  /** Filename hint sent to providers that expose it (responses input_file, chat file). */
  filename?: string;
}

export interface AudioPartOptions extends PartOptions {
  /** Audio format. Required for chat input_audio; auto-detected from mime if omitted. */
  format?: AudioFormat;
}

// ─── Public wire-shape types (sit alongside resource types) ───────────────────

export type ChatImagePart = {
  type: "image_url";
  image_url: { url: string; detail?: "auto" | "low" | "high" };
};
export type ChatAudioPart = {
  type: "input_audio";
  input_audio: { data: string; format: AudioFormat };
};
export type ChatVideoPart = { type: "video_url"; video_url: { url: string } };
export type ChatFilePart = {
  type: "file";
  file: { file_data?: string; file_url?: string; file_id?: string; filename?: string };
};

export type ResponsesImagePart = {
  type: "input_image";
  image_url?: string;
  file_id?: string;
  detail?: "auto" | "low" | "high";
};
export type ResponsesAudioPart = {
  type: "input_audio";
  input_audio: { data: string; format: AudioFormat };
};
export type ResponsesVideoPart = {
  type: "input_video";
  video_url?: string;
  file_data?: string;
  file_id?: string;
};
export type ResponsesFilePart = {
  type: "input_file";
  file_data?: string;
  file_url?: string;
  file_id?: string;
  filename?: string;
};

export type MessagesImageMediaType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";
export type MessagesImagePart =
  | { type: "image"; source: { type: "base64"; media_type: MessagesImageMediaType; data: string } }
  | { type: "image"; source: { type: "url"; url: string } }
  | { type: "image"; source: { type: "file"; file_id: string } };

export type MessagesDocumentPart =
  | {
      type: "document";
      source: { type: "base64"; media_type: "application/pdf"; data: string };
    }
  | { type: "document"; source: { type: "url"; url: string } }
  | { type: "document"; source: { type: "file"; file_id: string } };

// ─── Internal: normalised bytes/url/id representation ─────────────────────────

interface Normalised {
  /** Mutually exclusive: exactly one of base64 / url / fileId is set. */
  base64?: string | undefined;
  url?: string | undefined;
  fileId?: string | undefined;
  mimeType?: string | undefined;
  filename?: string | undefined;
}

async function normaliseSource(source: MultimodalSource, opts: PartOptions): Promise<Normalised> {
  const reference = (
    key: "base64" | "url" | "fileId",
    value: string,
    mimeType: string | undefined,
  ): Normalised => ({
    [key]: value,
    mimeType: opts.mimeType ?? mimeType,
    filename: opts.filename,
  });

  // Plain string — treat as URL (http(s) or data URL). Raw base64 strings are
  // ambiguous, so callers must pass them as { data, mimeType }.
  if (typeof source === "string") {
    if (isDataUrl(source)) {
      // Only base64-encoded data URLs are accepted. URL-encoded data URLs
      // (data:<mime>,<payload>) would slip through to providers as malformed
      // image_url/video_url, where they fail with opaque decode errors.
      if (!isBase64DataUrl(source)) {
        throw inputError(
          "data URL must be base64-encoded (data:<mime>;base64,<payload>). " +
            "URL-encoded data URLs are not supported.",
        );
      }
      return reference("url", source, mimeFromDataUrl(source));
    }
    if (/^(?:https?|gs):\/\//.test(source)) return reference("url", source, undefined);
    throw inputError(
      "string source must be an http(s) URL, data URL, or gs:// URL. " +
        "Pass raw base64 as `{ data, mimeType }` instead.",
    );
  }
  // fetch Response/Request expose both a string `.url` and an `arrayBuffer()`
  // method, so they'd otherwise take the URL-passthrough path (with the
  // fetched/request URL) or sneak past the duck-typed binary branch. Reject
  // them explicitly with a useful message rather than silently emitting a URL
  // part the caller didn't intend (or draining the body).
  if (typeof Response !== "undefined" && source instanceof Response) {
    throw inputError(
      "fetch Response is not a supported multimodal source. Convert it first " +
        "via `await res.blob()` or `new Uint8Array(await res.arrayBuffer())`.",
    );
  }
  if (typeof Request !== "undefined" && source instanceof Request) {
    throw inputError(
      "fetch Request is not a supported multimodal source. Pass the underlying " +
        "URL string or body bytes instead.",
    );
  }
  // Object-shape discriminators: refuse ambiguous inputs that set more than
  // one transport (e.g. { url, fileId }) so callers don't silently get a
  // different wire shape than they expected.
  if (typeof source === "object" && source !== null && !isBinaryLike(source)) {
    const s = source as { fileId?: string; url?: string; data?: string; mimeType?: string };
    const hits = (["fileId", "url", "data"] as const).filter((key) => typeof s[key] === "string");
    if (hits.length > 1) {
      throw inputError(
        `multimodal source has overlapping transports (${hits.join(", ")}); set exactly one of fileId / url / data`,
      );
    }
    const [hit] = hits;
    if (!hit) {
      throw inputError(
        "multimodal object source must set one of `fileId`, `url`, or `data` (with `mimeType`)",
      );
    }
    if (hit !== "data") return reference(hit, s[hit] as string, s.mimeType);
    if (typeof s.mimeType !== "string") {
      throw inputError("raw base64 source requires `mimeType` (got `{ data }` without `mimeType`)");
    }
    return reference("base64", s.data as string, s.mimeType);
  }

  // Binary inputs from here down.
  const bytes = await toBytes(source);
  const mime = opts.mimeType ?? detectMime(source, bytes) ?? undefined;
  return {
    base64: bytesToBase64(bytes),
    mimeType: mime,
    filename: opts.filename ?? filenameOf(source),
  };
}

function isBinaryLike(s: unknown): boolean {
  return s instanceof Uint8Array || s instanceof ArrayBuffer || isBlobLike(s);
}

// ─── Binary → bytes → base64 ──────────────────────────────────────────────────

async function toBytes(source: unknown): Promise<Uint8Array> {
  if (source instanceof Uint8Array) return source;
  if (source instanceof ArrayBuffer) return new Uint8Array(source);
  if (isBlobLike(source)) return new Uint8Array(await source.arrayBuffer());
  throw inputError(
    "unsupported multimodal source; expected Blob/File/Buffer/Uint8Array/ArrayBuffer",
  );
}

function isDataUrl(s: string): boolean {
  return s.startsWith("data:");
}
function isBase64DataUrl(s: string): boolean {
  if (!isDataUrl(s)) return false;
  const i = s.indexOf(",");
  if (i < 0) return false;
  // Match `;base64` anywhere in the metadata section, case-insensitive, so
  // `data:image/png;charset=utf-8;base64,...` still resolves.
  return /;base64(?:;|$)/i.test(s.slice(5, i));
}
function mimeFromDataUrl(s: string): string | undefined {
  return s.match(/^data:([^;,]+)[;,]/)?.[1];
}

/** The URL to pass through as a hosted reference; data URLs travel inline instead. */
function hostedUrl(n: Normalised): string | undefined {
  return n.url && !isDataUrl(n.url) ? n.url : undefined;
}

const DEFAULT_MIME = {
  image: "application/octet-stream",
  audio: "audio/mpeg",
  video: "video/mp4",
  file: "application/octet-stream",
};

function dataUrlFor(n: Normalised, kind: keyof typeof DEFAULT_MIME): string {
  if (n.url) return n.url;
  if (n.base64 === undefined) {
    throw inputError(`cannot build ${kind} part: source had no bytes or URL`);
  }
  return `data:${n.mimeType ?? DEFAULT_MIME[kind]};base64,${n.base64}`;
}

// ─── Chat completions parts ───────────────────────────────────────────────────

export async function toChatImagePart(
  source: MultimodalSource,
  opts: PartOptions = {},
): Promise<ChatImagePart> {
  const n = await normaliseSource(source, opts);
  if (n.fileId) {
    throw inputError(
      "chat.completions image_url does not accept file_id. Use sdk.helpers.toResponsesImagePart " +
        "or sdk.helpers.toChatFilePart instead.",
    );
  }
  const part: ChatImagePart = { type: "image_url", image_url: { url: dataUrlFor(n, "image") } };
  if (opts.detail) part.image_url.detail = opts.detail;
  return part;
}

export async function toChatAudioPart(
  source: MultimodalSource,
  opts: AudioPartOptions = {},
): Promise<ChatAudioPart> {
  const n = await normaliseSource(source, opts);
  if (n.fileId || n.url) {
    throw inputError(
      "chat.completions input_audio requires inline base64. Use a Blob/Buffer/Uint8Array, " +
        "or for hosted audio use sdk.helpers.toChatFilePart.",
    );
  }
  if (n.base64 === undefined) {
    throw inputError("audio part requires bytes");
  }
  const format = opts.format ?? formatFromMime(n.mimeType);
  if (!format) {
    throw inputError("audio format could not be inferred; pass `{ format: 'wav' | 'mp3' }`");
  }
  return { type: "input_audio", input_audio: { data: n.base64, format } };
}

export async function toChatVideoPart(
  source: MultimodalSource,
  opts: PartOptions = {},
): Promise<ChatVideoPart> {
  const n = await normaliseSource(source, opts);
  if (n.fileId) {
    throw inputError(
      "chat.completions video_url does not accept file_id. Use sdk.helpers.toChatFilePart instead.",
    );
  }
  return { type: "video_url", video_url: { url: dataUrlFor(n, "video") } };
}

export async function toChatFilePart(
  source: MultimodalSource,
  opts: PartOptions = {},
): Promise<ChatFilePart> {
  const n = await normaliseSource(source, opts);
  const file: ChatFilePart["file"] = {};
  const url = hostedUrl(n);
  if (n.fileId) file.file_id = n.fileId;
  else if (url) file.file_url = url;
  else file.file_data = dataUrlFor(n, "file");
  if (n.filename) file.filename = n.filename;
  return { type: "file", file };
}

// ─── Responses parts ──────────────────────────────────────────────────────────

export async function toResponsesImagePart(
  source: MultimodalSource,
  opts: PartOptions = {},
): Promise<ResponsesImagePart> {
  const n = await normaliseSource(source, opts);
  const part: ResponsesImagePart = { type: "input_image" };
  if (n.fileId) part.file_id = n.fileId;
  else part.image_url = dataUrlFor(n, "image");
  if (opts.detail) part.detail = opts.detail;
  return part;
}

export async function toResponsesAudioPart(
  source: MultimodalSource,
  opts: AudioPartOptions = {},
): Promise<ResponsesAudioPart> {
  // Audio on /responses uses the same shape as chat input_audio. Re-construct
  // through ResponsesAudioPart so divergence in either type surfaces at compile
  // time rather than silently passing wrong shapes downstream.
  const { input_audio } = await toChatAudioPart(source, opts);
  return { type: "input_audio", input_audio };
}

export async function toResponsesVideoPart(
  source: MultimodalSource,
  opts: PartOptions = {},
): Promise<ResponsesVideoPart> {
  const n = await normaliseSource(source, opts);
  const part: ResponsesVideoPart = { type: "input_video" };
  const url = hostedUrl(n);
  if (n.fileId) part.file_id = n.fileId;
  else if (url) part.video_url = url;
  else part.file_data = dataUrlFor(n, "video");
  return part;
}

export async function toResponsesFilePart(
  source: MultimodalSource,
  opts: PartOptions = {},
): Promise<ResponsesFilePart> {
  const n = await normaliseSource(source, opts);
  const part: ResponsesFilePart = { type: "input_file" };
  const url = hostedUrl(n);
  if (n.fileId) part.file_id = n.fileId;
  else if (url) part.file_url = url;
  else part.file_data = dataUrlFor(n, "file");
  if (n.filename) part.filename = n.filename;
  return part;
}

// ─── Messages (Anthropic) parts ───────────────────────────────────────────────

const ANTHROPIC_IMAGE_MIME = new Set<MessagesImageMediaType>([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
]);

export async function toMessagesImagePart(
  source: MultimodalSource,
  opts: PartOptions = {},
): Promise<MessagesImagePart> {
  const n = await normaliseSource(source, opts);
  if (n.fileId) return { type: "image", source: { type: "file", file_id: n.fileId } };
  const url = hostedUrl(n);
  if (url) return { type: "image", source: { type: "url", url } };
  // base64 path (covers both binary inputs and data URLs).
  const data = n.base64 ?? base64FromDataUrl(n.url);
  const mime = (n.mimeType ?? mimeFromDataUrl(n.url ?? "")) as MessagesImageMediaType | undefined;
  if (!mime || !ANTHROPIC_IMAGE_MIME.has(mime)) {
    throw inputError(
      `messages image requires media_type in ${[...ANTHROPIC_IMAGE_MIME].join(", ")}; got ${mime ?? "<unknown>"}`,
    );
  }
  if (!data) {
    throw inputError("messages image requires base64 data");
  }
  return { type: "image", source: { type: "base64", media_type: mime, data } };
}

export async function toMessagesDocumentPart(
  source: MultimodalSource,
  opts: PartOptions = {},
): Promise<MessagesDocumentPart> {
  const n = await normaliseSource(source, opts);
  if (n.fileId) return { type: "document", source: { type: "file", file_id: n.fileId } };
  const url = hostedUrl(n);
  if (url) return { type: "document", source: { type: "url", url } };
  const data = n.base64 ?? base64FromDataUrl(n.url);
  const mime = n.mimeType ?? mimeFromDataUrl(n.url ?? "");
  if (mime !== "application/pdf") {
    throw inputError(`messages document requires application/pdf; got ${mime ?? "<unknown>"}`);
  }
  if (!data) {
    throw inputError("messages document requires base64 data");
  }
  return { type: "document", source: { type: "base64", media_type: "application/pdf", data } };
}

function base64FromDataUrl(url: string | undefined): string | undefined {
  if (!url || !isBase64DataUrl(url)) return undefined;
  const i = url.indexOf(",");
  return url.slice(i + 1);
}

function formatFromMime(mime: string | undefined): AudioFormat | undefined {
  if (!mime) return undefined;
  if (mime === "audio/wav" || mime === "audio/x-wav") return "wav";
  if (mime === "audio/mpeg" || mime === "audio/mp3") return "mp3";
  return undefined;
}

// ─── Public Helpers facade ────────────────────────────────────────────────────

/**
 * Stateless factory exposed as `sdk.helpers`. All methods delegate to the free
 * functions exported above — keep them in sync. Methods live on the prototype
 * so we don't allocate fresh closures per UnifiedAI instance.
 *
 * `toImagePart` / `toAudioPart` / `toVideoPart` / `toFilePart` default to the
 * chat.completions wire shape; use `toResponses…` / `toMessages…` for the
 * other surfaces.
 */
export class Helpers {
  toImagePart(source: MultimodalSource, opts?: PartOptions): Promise<ChatImagePart> {
    return toChatImagePart(source, opts);
  }
  toAudioPart(source: MultimodalSource, opts?: AudioPartOptions): Promise<ChatAudioPart> {
    return toChatAudioPart(source, opts);
  }
  toVideoPart(source: MultimodalSource, opts?: PartOptions): Promise<ChatVideoPart> {
    return toChatVideoPart(source, opts);
  }
  toFilePart(source: MultimodalSource, opts?: PartOptions): Promise<ChatFilePart> {
    return toChatFilePart(source, opts);
  }

  toChatImagePart(source: MultimodalSource, opts?: PartOptions): Promise<ChatImagePart> {
    return toChatImagePart(source, opts);
  }
  toChatAudioPart(source: MultimodalSource, opts?: AudioPartOptions): Promise<ChatAudioPart> {
    return toChatAudioPart(source, opts);
  }
  toChatVideoPart(source: MultimodalSource, opts?: PartOptions): Promise<ChatVideoPart> {
    return toChatVideoPart(source, opts);
  }
  toChatFilePart(source: MultimodalSource, opts?: PartOptions): Promise<ChatFilePart> {
    return toChatFilePart(source, opts);
  }

  toResponsesImagePart(source: MultimodalSource, opts?: PartOptions): Promise<ResponsesImagePart> {
    return toResponsesImagePart(source, opts);
  }
  toResponsesAudioPart(
    source: MultimodalSource,
    opts?: AudioPartOptions,
  ): Promise<ResponsesAudioPart> {
    return toResponsesAudioPart(source, opts);
  }
  toResponsesVideoPart(source: MultimodalSource, opts?: PartOptions): Promise<ResponsesVideoPart> {
    return toResponsesVideoPart(source, opts);
  }
  toResponsesFilePart(source: MultimodalSource, opts?: PartOptions): Promise<ResponsesFilePart> {
    return toResponsesFilePart(source, opts);
  }

  toMessagesImagePart(source: MultimodalSource, opts?: PartOptions): Promise<MessagesImagePart> {
    return toMessagesImagePart(source, opts);
  }
  toMessagesDocumentPart(
    source: MultimodalSource,
    opts?: PartOptions,
  ): Promise<MessagesDocumentPart> {
    return toMessagesDocumentPart(source, opts);
  }
}
