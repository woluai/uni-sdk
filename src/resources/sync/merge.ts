// What a write leaves in a row, in ONE place: the optimistic view (`WorkspaceSync.apply`),
// the `FakeSyncServer` and the in-memory storage backend all go by it, so none of them can
// drift from the server's app_objects_apply.

/**
 * A copy without the fields that are `null`, at every depth and in objects inside arrays
 * too: Postgres's `jsonb_strip_nulls`. A `null` that is itself an array's item stays.
 */
export function stripNulls<T>(value: T): T {
  if (Array.isArray(value)) return value.map(stripNulls) as T;
  if (!value || typeof value !== "object" || value.constructor !== Object) return value;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    if (v !== null && v !== undefined) out[key] = stripNulls(v);
  }
  return out as T;
}

/**
 * The metadata a write leaves behind. `replace` swaps it wholesale; otherwise the
 * top-level fields of `patch` take the place of those in `current`. A field that is
 * `null` is removed. Nothing passed in is changed or shared.
 */
export function nextMetadata(
  current: Record<string, unknown> | undefined,
  replace: Record<string, unknown> | undefined,
  patch: Record<string, unknown> | undefined,
): Record<string, unknown> {
  return stripNulls(replace ?? { ...current, ...patch });
}
