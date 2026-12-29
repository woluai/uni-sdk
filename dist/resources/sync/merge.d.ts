/**
 * A copy without the fields that are `null`, at every depth and in objects inside arrays
 * too: Postgres's `jsonb_strip_nulls`. A `null` that is itself an array's item stays.
 */
export declare function stripNulls<T>(value: T): T;
/**
 * The metadata a write leaves behind. `replace` swaps it wholesale; otherwise the
 * top-level fields of `patch` take the place of those in `current`. A field that is
 * `null` is removed. Nothing passed in is changed or shared.
 */
export declare function nextMetadata(current: Record<string, unknown> | undefined, replace: Record<string, unknown> | undefined, patch: Record<string, unknown> | undefined): Record<string, unknown>;
//# sourceMappingURL=merge.d.ts.map