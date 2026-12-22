import type { Core, RequestOptions } from "../../core/core.js";
/** Non-streaming POST: `compression` falls back to the client-level default when unset. */
export declare function generationPost(core: Core, params: {
    compression?: boolean;
}): RequestOptions;
/** The SSE `event:` name, else the frame's own `type`. */
export declare function frameType(parsed: Record<string, unknown>, eventName: string | undefined): string | undefined;
export declare function streamUsage(input?: number, output?: number, total?: number): {
    input_tokens: number;
    output_tokens: number;
    total_tokens: number;
};
//# sourceMappingURL=generation.d.ts.map