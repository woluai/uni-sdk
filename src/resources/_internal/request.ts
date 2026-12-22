// Request-building steps shared by the flat resources.
import type { RequestOptions } from "../../core/core";

/** Sets `signal` only when there is one: `exactOptionalPropertyTypes` forbids an explicit undefined. */
export function withSignal(req: RequestOptions, signal: AbortSignal | undefined): RequestOptions {
  return signal ? { ...req, signal } : req;
}

/** Append the listed params that are set, in list order. */
export function appendDefined<T>(
  form: FormData,
  params: T,
  keys: ReadonlyArray<keyof T & string>,
): void {
  for (const key of keys) {
    if (params[key] !== undefined) form.append(key, String(params[key]));
  }
}
