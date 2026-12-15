import { UnifiedError } from "../../core/errors.js";
/**
 * Error codes raised by the storage subsystem. `conflict`: a put with
 * `expectVersion` found the record at another version. `quota_exceeded` is
 * reserved for a later phase with a quota policy.
 */
export type StorageErrorCode = "storage_unavailable" | "storage_read_only" | "storage_not_granted" | "not_found" | "invalid_input" | "conflict" | "aborted";
/** Construct a typed storage error (a plain `UnifiedError`, not an HTTP error). */
export declare const storageError: (code: StorageErrorCode, message: string) => UnifiedError;
/** Construct the `UnifiedError` raised when a caller's `signal` aborts a storage call. */
export declare function storageAbortError(what: string, reason?: unknown): UnifiedError;
/**
 * Throw a `storageAbortError` if `signal` has already fired. Used both as a
 * pre-check (before issuing a request) and inside a catch block (to prefer
 * the abort reason over whatever error the aborted network call surfaced).
 */
export declare function throwIfAborted(signal: AbortSignal | undefined, what: string, cause?: unknown): void;
//# sourceMappingURL=errors.d.ts.map