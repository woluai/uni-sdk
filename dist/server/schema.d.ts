type Schema = Record<string, unknown>;
/** Why `schema` can't be an action's `params`, or null. */
export declare function schemaError(schema: unknown): string | null;
/** Why `value` doesn't fit a schema that passed `schemaError`, or null. */
export declare function valueError(s: Schema, value: unknown, path?: string): string | null;
export {};
//# sourceMappingURL=schema.d.ts.map