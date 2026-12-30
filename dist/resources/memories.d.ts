import type { Core } from "../core/core.js";
import type { ItemRef } from "./itemRef.js";
export type MemoryType = "user" | "feedback" | "project" | "reference";
export interface Memory {
    id: string;
    text: string;
    type: MemoryType;
    /** ISO-8601. */
    updatedAt: string;
}
export interface SuggestMemoryInput {
    text: string;
    /** Default `reference`. */
    type?: MemoryType;
    /** The item it came from: one of this app's own. */
    ref?: ItemRef;
}
export declare class Memories {
    private readonly client;
    constructor(client: Core);
    /** Keyword search, at most 20. Private and on-device memories are never returned. */
    search(query: string, options?: {
        limit?: number;
    }): Promise<Memory[]>;
    /**
     * Propose one. It is never used until the person accepts it; the same words
     * twice are one suggestion.
     */
    suggest(input: SuggestMemoryInput): Promise<{
        id: string;
    }>;
}
//# sourceMappingURL=memories.d.ts.map