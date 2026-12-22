/**
 * The metadata a write leaves behind. `replace` swaps it wholesale; otherwise
 * `patch` is shallow-merged over `current`, where a JSON `null` value REMOVES
 * that key (the documented delete-a-field convention). `current` is not mutated.
 */
export declare function nextMetadata(current: Record<string, unknown> | undefined, replace: Record<string, unknown> | undefined, patch: Record<string, unknown> | undefined): Record<string, unknown>;
//# sourceMappingURL=merge.d.ts.map