/**
 * The accumulated arguments of one streamed tool call.
 *
 * Providers mix shapes: empty object `{}` on the first delta, then a JSON
 * string; or incremental strings; or a complete object on the finalized
 * `tool-call` event after `tool-input-start` already opened the call with "".
 * Appending `{}` + `{"cards":[...]}` produces unparseable JSON that collapses
 * back to `{}`. Replace empty/incomplete current text with a richer complete
 * payload; otherwise concatenate string chunks.
 */
export declare class ToolArgumentsStream {
    text: string;
    private scan;
    merge(incoming: unknown): void;
    private replace;
    private append;
}
/** Parse model tool-call JSON, recovering from trailing commas, truncated objects, and double-encoded strings. */
export declare function parseToolArguments(raw?: string): Record<string, unknown>;
/** Exported for the test that compares it with the version that tried every bracket. */
export declare function parseJsonLenient(raw: string): unknown;
//# sourceMappingURL=tool-arguments.d.ts.map