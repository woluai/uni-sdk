import type { ToolSpec } from "../types.js";
export declare function errText(e: unknown): string;
export declare function tool(name: string, description: string, parameters: Record<string, unknown>, execute: ToolSpec["execute"]): ToolSpec;
/** Turn a throw or rejection into an error result. A sync `run` stays sync. */
export declare function attempt(run: ToolSpec["execute"]): ToolSpec["execute"];
/** A model-supplied argument that should be an object, else undefined. */
export declare function objectArg(value: unknown): Record<string, unknown> | undefined;
/** Reads a collection-name argument, throwing when it is outside the allowlist. */
export declare function allowlist(collections?: readonly string[]): (name: unknown) => string;
//# sourceMappingURL=tool.d.ts.map