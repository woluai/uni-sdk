// `sdk.memories` — what Wolu remembers about the person (PROTOCOL.md §Memory).
// An app needs `memory.read` to search and `memory.suggest` to suggest; both are
// asked at first use (`AccessNeededError`). The person's own chats need neither.
import type { Core } from "../core/core";
import type { ItemRef } from "./itemRef";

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

export class Memories {
  constructor(private readonly client: Core) {}

  /** Keyword search, at most 20. Private and on-device memories are never returned. */
  async search(query: string, options: { limit?: number } = {}): Promise<Memory[]> {
    const res = await this.client.request<{ memories: Memory[] }>("/api/v1/memories/search", {
      method: "POST",
      body: { query, ...options },
      idempotent: true,
    });
    return res.memories;
  }

  /**
   * Propose one. It is never used until the person accepts it; the same words
   * twice are one suggestion.
   */
  suggest(input: SuggestMemoryInput): Promise<{ id: string }> {
    return this.client.request("/api/v1/memories/suggest", { method: "POST", body: input });
  }
}
