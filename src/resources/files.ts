import { base64ToBytes } from "../core/_internal/base64";
import type { Core, UploadProgressListener } from "../core/core";
import { UnifiedError } from "../core/errors";
import {
  CHUNKED_UPLOAD_THRESHOLD,
  type ChunkedUploadPersist,
  performChunkedUpload,
} from "./_internal/chunkedUpload";
import { parseContentDispositionFilename } from "./_internal/contentDisposition";
import { filenameOf, isBlobLike, sniffMime } from "./_internal/mime";
import { withSignal } from "./_internal/request";

export type { UploadProgressEvent, UploadProgressListener } from "../core/core";
export type { ChunkedUploadPersist } from "./_internal/chunkedUpload";

/**
 * Source for `files.upload`. Anything that resolves to raw bytes:
 *   - Blob / File              (browser, Node 18+)
 *   - Buffer / Uint8Array      (Node)
 *   - ArrayBuffer
 *   - base64 data URL string
 *
 * Hosted URLs (`https://...`) and provider file ids (`{ fileId }`) are
 * intentionally rejected with a targeted error — there is nothing to upload,
 * and accepting them silently would mask programming errors.
 */
export type FileUploadSource = Blob | ArrayBuffer | Uint8Array | string;

export interface FileRequestOptions {
  signal?: AbortSignal;
}

export interface FileUploadOptions extends FileRequestOptions {
  /** Override the multipart filename. Defaults to the source's name (if any), else a mime-based default. */
  filename?: string;
  /** Override the multipart content type. Defaults to the source's type, magic-byte sniff, or `application/octet-stream`. */
  contentType?: string;
  /**
   * Byte-level upload progress. Fires once with `loaded: 0` before any bytes
   * are sent, then again each time a chunk reaches the network, ending with
   * `loaded === total`. On a 401-refresh retry the sequence is restarted from
   * 0 because the body has to be re-sent.
   */
  onProgress?: UploadProgressListener;
}

export interface FileUploadResponse {
  /**
   * Stable id for the uploaded file. Pass it as `file_id` to any multimodal
   * content part (`input_image`, `input_audio`, `input_video`, `input_file`,
   * or chat `file`) across `responses.create`, `chat.completions.create`,
   * and `messages.create` — the gateway resolves it server-side to the
   * right transport for the routed provider. Also acceptable wherever an
   * `image_url`-shaped reference is taken (e.g. `images.edit`).
   */
  file_id: string;
  /** Time-limited signed URL (the backend currently expires it after ~1h). */
  image_url: string;
  /** Optional expiry timestamp, if the backend includes it. */
  expires_at?: string;
}

/**
 * A file managed by the gateway. Returned by `files.create`, `files.list`,
 * and `files.retrieve`. The `id` is usable as a `file_id` in any multimodal
 * content part across `chat.completions.create`, `responses.create`, and
 * `messages.create` — the gateway resolves it to the right transport for
 * the routed provider at request time.
 */
export interface FileObject {
  id: string;
  filename: string;
  mime_type: string;
  bytes: number;
  /** Free-form tag from `create({ purpose })`. Default is `"assistants"`. */
  purpose: string;
  /** ISO 8601 timestamp. */
  created_at: string;
}

export interface FileListResponse {
  data: FileObject[];
}

export interface FileDeleteResponse {
  id: string;
  deleted: boolean;
}

export interface FileCreateOptions extends FileUploadOptions {
  /** Free-form tag stored on the file. Defaults to `"assistants"`. */
  purpose?: string;
  /**
   * Size in bytes above which `create()` switches from single-shot multipart
   * to the resumable chunked-upload protocol. Defaults to 5 MB — matches the
   * server-side chunk size, so anything smaller is one chunk anyway and the
   * chunked-path overhead is wasted.
   *
   * Set to `Infinity` to disable chunked uploads entirely (legacy behavior).
   * The server refuses a file over 10 MB that is sent in one piece.
   */
  chunkedUploadThreshold?: number;
  /**
   * Resume an interrupted chunked upload. Pass the `upload_id` that was
   * persisted (via `onPersistUploadId`) from a prior call that failed
   * mid-flight. The SDK queries the server for which chunks made it through
   * and only re-sends the missing ones.
   *
   * The resumed call must pass the same payload identity as the original
   * init — same `filename` (or none, so the same default applies), same
   * mime type, and same total byte count. The SDK enforces this by
   * comparing against the server's recorded session and throwing
   * `invalid_input` on mismatch, to prevent silently stitching a different
   * file onto the original session's metadata.
   */
  resumeFrom?: string;
  /**
   * Persistence hook for the active chunked-upload session id. Called with
   * the id immediately after session init, and with `null` once the upload
   * completes (or aborts). The SDK does NOT pick a storage location — the
   * host writes it to `localStorage`, `IndexedDB`, or whatever else matches
   * the runtime. Hook errors are swallowed; losing resume-on-crash must not
   * break an otherwise-good upload.
   */
  onPersistUploadId?: ChunkedUploadPersist;
}

export interface FileContent {
  bytes: ArrayBuffer;
  contentType: string;
  filename?: string;
}

function inputError(message: string): UnifiedError {
  return new UnifiedError("invalid_input", message);
}

const DEFAULT_CT = "application/octet-stream";

const EXT_FOR_MIME: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

function defaultFilenameFor(mime: string | undefined): string {
  const ext = mime ? EXT_FOR_MIME[mime] : undefined;
  return ext ? `upload${ext}` : "upload";
}

interface NormalisedUpload {
  blob: Blob;
  filename: string;
}

const UNSUPPORTED_SOURCE =
  "unsupported file source; expected Blob/File/Buffer/Uint8Array/ArrayBuffer or a base64 data URL";

// The multimodal-helper source shapes (see helpers.ts), each with its own hint.
const HELPER_SHAPES = {
  fileId:
    "files.upload does not accept `{ fileId }` — a fileId is the OUTPUT of upload. Pass it directly to images.edit / responses.create / chat.completions.create instead.",
  url: "files.upload does not accept `{ url }` — hosted URLs cannot be re-uploaded. Fetch the bytes yourself (`await (await fetch(url)).blob()`) and pass the Blob.",
  data: "files.upload does not accept `{ data, mimeType }` — pass a base64 data URL string (`data:<mime>;base64,<payload>`) or decode the bytes yourself.",
} as const;

/** Targeted errors for callers who pass a multimodal-helper-shaped source. */
function rejectHelperShape(source: object): void {
  const s = source as { fileId?: unknown; url?: unknown; data?: unknown };
  const hits = (["fileId", "url", "data"] as const).filter((key) => typeof s[key] === "string");
  if (hits.length > 1) {
    throw inputError(
      `files.upload source has overlapping transports (${hits.join(", ")}); pass a single Blob/Buffer/Uint8Array/ArrayBuffer or base64 data URL`,
    );
  }
  const [hit] = hits;
  if (hit) throw inputError(HELPER_SHAPES[hit]);
}

/** Pairs the blob with its filename: explicit override → source name → mime-based default. */
function named(
  blob: Blob,
  mime: string,
  opts: FileUploadOptions,
  sourceName?: string,
): NormalisedUpload {
  // `||` (not `??`) so an empty-string filename still falls back — some
  // browser File sources (clipboard, synthesised Blobs) produce `name === ""`.
  return { blob, filename: opts.filename || sourceName || defaultFilenameFor(mime) };
}

async function normalise(
  source: FileUploadSource,
  opts: FileUploadOptions,
): Promise<NormalisedUpload> {
  if (typeof source === "string") {
    if (!source.startsWith("data:")) {
      throw inputError(
        "string source must be a base64 data URL. Hosted URLs and raw base64 cannot be uploaded directly; " +
          "fetch the bytes yourself and pass a Blob/Uint8Array.",
      );
    }
    const comma = source.indexOf(",");
    if (comma < 0) throw inputError("malformed data URL (missing comma)");
    const meta = source.slice(5, comma);
    if (!/;base64(?:;|$)/i.test(meta)) {
      throw inputError("data URL must be base64-encoded (data:<mime>;base64,<payload>)");
    }
    const bytes = base64ToBytes(source.slice(comma + 1));
    // Prefer explicit override → declared mime → magic-byte sniff → default.
    const mime = opts.contentType || meta.split(";")[0] || sniffMime(bytes) || DEFAULT_CT;
    return named(new Blob([bytes as BlobPart], { type: mime }), mime, opts);
  }

  // Reject fetch Response/Request explicitly — both expose `arrayBuffer()` and
  // would otherwise slip through the duck-type check below, silently draining
  // the body in a way the caller didn't intend.
  if (typeof Response !== "undefined" && source instanceof Response) {
    throw inputError(
      "fetch Response is not a supported file source. Convert it first via `await res.blob()`.",
    );
  }
  if (typeof Request !== "undefined" && source instanceof Request) {
    throw inputError(
      "fetch Request is not a supported file source. Pass the underlying body bytes or a Blob.",
    );
  }

  if (source instanceof Uint8Array || source instanceof ArrayBuffer) {
    const view = source instanceof Uint8Array ? source : new Uint8Array(source);
    const mime = opts.contentType || sniffMime(view) || DEFAULT_CT;
    return named(new Blob([source as BlobPart], { type: mime }), mime, opts);
  }

  if (typeof Blob !== "undefined" && source instanceof Blob) {
    const sourceType = source.type || "";
    // `||` (not `??`): an empty string from `source.type` must fall through to
    // the sniff/default, otherwise we'd send Content-Type: "" which the
    // image-only backend rejects with 400.
    let mime = opts.contentType || sourceType;
    let blob = source;
    if (!mime) {
      // Sniff bytes when the Blob lacks a declared type (clipboard / drag-drop
      // sources often have type === "").
      const bytes = new Uint8Array(await source.arrayBuffer());
      mime = sniffMime(bytes) || DEFAULT_CT;
      blob = new Blob([bytes as BlobPart], { type: mime });
    } else if (mime !== sourceType) {
      blob = new Blob([source], { type: mime });
    }
    return named(blob, mime, opts, filenameOf(source));
  }

  if (typeof source === "object" && source !== null) {
    // Discriminated-object sources first: a multimodal-helper-shaped object
    // (`{ fileId }`, `{ url }`, `{ data, mimeType }`) gets a targeted error
    // before the loose cross-realm duck-type below could mistake it for a
    // Blob-like (e.g. `{ fileId, arrayBuffer, size: 0 }`).
    rejectHelperShape(source);
    // Cross-realm Blob — duck-type the Blob shape (arrayBuffer + numeric size).
    // Loose by design so minimal Blob-likes from streaming polyfills (which may
    // omit `slice`) still upload; the discriminator above is what guards against
    // the multimodal-helper shapes.
    if (isBlobLike(source)) {
      const s = source as { type?: unknown };
      const buf = await source.arrayBuffer();
      const sourceType = typeof s.type === "string" ? s.type : "";
      const mime = opts.contentType || sourceType || sniffMime(new Uint8Array(buf)) || DEFAULT_CT;
      return named(new Blob([buf], { type: mime }), mime, opts, filenameOf(source));
    }
  }

  throw inputError(UNSUPPORTED_SOURCE);
}

function throwIfAborted(signal: AbortSignal | undefined, method: "upload" | "create"): void {
  if (signal?.aborted) {
    throw new UnifiedError("aborted", `files.${method} aborted before request was sent`);
  }
}

function filePath(method: "retrieve" | "del" | "content", id: string): string {
  if (!id) throw new UnifiedError("invalid_input", `files.${method} requires a non-empty id`);
  return `/api/v1/files/${encodeURIComponent(id)}`;
}

function postForm<T>(
  core: Core,
  path: string,
  form: FormData,
  options: FileUploadOptions,
): Promise<T> {
  const req = withSignal({ method: "POST", body: form }, options.signal);
  if (options.onProgress) req.onUploadProgress = options.onProgress;
  return core.request<T>(path, req);
}

/**
 * Files resource. Wraps the unified-api file endpoints.
 *
 * Two upload surfaces are available:
 *   - `upload()` — image-only convenience that also returns a signed
 *     `image_url`, intended for `images.edit` callers who want both a stable
 *     handle and a URL they can pass directly back as `image_url`.
 *   - `create()` — general-purpose upload that accepts any allowed MIME
 *     (image, audio, video, PDF) and returns a `FileObject` with metadata.
 *     Use this for non-image inputs to `chat.completions.create`,
 *     `responses.create`, and `messages.create`.
 *
 * Files created via either path are managed through the same surface:
 * `list()`, `retrieve(id)`, `del(id)`, and `content(id)` for raw bytes.
 *
 * The returned `file_id` is usable as a multimodal `file_id` reference in
 * any content part (`input_image`, `input_audio`, `input_video`,
 * `input_file`, or chat `file`); the gateway resolves it server-side.
 */
export class Files {
  constructor(private readonly client: Core) {}

  /**
   * Upload a user-supplied reference image and return both a stable
   * `file_id` and a short-lived signed `image_url` that can be passed
   * back to `images.edit` as `image_url`. Image-only — for audio / video /
   * PDF uploads, use `create()` instead.
   */
  async upload(
    source: FileUploadSource,
    options: FileUploadOptions = {},
  ): Promise<FileUploadResponse> {
    // Honor a pre-aborted signal before doing any work (especially before
    // potentially-large arrayBuffer() copies in normalise()).
    throwIfAborted(options.signal, "upload");
    const { blob, filename } = await normalise(source, options);
    throwIfAborted(options.signal, "upload");
    const form = new FormData();
    form.append("file", blob, filename);
    return postForm<FileUploadResponse>(this.client, "/api/v1/images/uploads", form, options);
  }

  /**
   * Upload a file of any allowed MIME type (image, audio, video, PDF) to
   * the gateway. Returns a `FileObject` whose `id` can be passed as
   * `file_id` to any multimodal content part. Unlike `upload()`, this does
   * NOT return a signed URL — use `content(id)` to fetch raw bytes back, or
   * call `upload()` instead if you need an `image_url` for `images.edit`.
   */
  async create(source: FileUploadSource, options: FileCreateOptions = {}): Promise<FileObject> {
    throwIfAborted(options.signal, "create");
    const { blob, filename } = await normalise(source, options);
    throwIfAborted(options.signal, "create");

    // Resumable path. Triggered above the threshold OR when the caller is
    // explicitly resuming a prior session. Mime type is required by the
    // chunked endpoint, so we use the normalized blob type (which has
    // already been resolved through opts.contentType → source.type →
    // magic-byte sniff → application/octet-stream).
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
        signal: options.signal,
      });
    }

    const form = new FormData();
    form.append("file", blob, filename);
    if (options.purpose) form.append("purpose", options.purpose);
    return postForm<FileObject>(this.client, "/api/v1/files", form, options);
  }

  /** List files owned by the authenticated user, newest first. */
  async list(options: FileRequestOptions = {}): Promise<FileListResponse> {
    return this.client.request<FileListResponse>(
      "/api/v1/files",
      withSignal({ method: "GET" }, options.signal),
    );
  }

  /** Fetch metadata for a single file. Throws if the file does not exist or is owned by another user. */
  async retrieve(id: string, options: FileRequestOptions = {}): Promise<FileObject> {
    return this.client.request<FileObject>(
      filePath("retrieve", id),
      withSignal({ method: "GET" }, options.signal),
    );
  }

  /**
   * Delete a file. Removes both the metadata row and the underlying blob.
   * Idempotent against follow-up retrieves (subsequent calls 404).
   *
   * Method named `del` because `delete` is a JavaScript reserved word in
   * some legacy contexts; `del` matches the convention used by other
   * OpenAI-compatible SDKs.
   */
  async del(id: string, options: FileRequestOptions = {}): Promise<FileDeleteResponse> {
    return this.client.request<FileDeleteResponse>(
      filePath("del", id),
      withSignal({ method: "DELETE" }, options.signal),
    );
  }

  /**
   * Download the raw bytes of a previously uploaded file. The returned
   * `contentType` is the value stored at upload time (the same MIME echoed
   * by `retrieve(id).mime_type`); `filename` mirrors `retrieve(id).filename`.
   */
  async content(id: string, options: FileRequestOptions = {}): Promise<FileContent> {
    const { bytes, contentType, headers } = await this.client.requestBinary(
      `${filePath("content", id)}/content`,
      withSignal({ method: "GET" }, options.signal),
    );
    const filename = parseContentDispositionFilename(headers["content-disposition"]);
    return filename ? { bytes, contentType, filename } : { bytes, contentType };
  }
}
