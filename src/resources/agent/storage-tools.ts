// The `sdk.storage`-backed tool pack — generic collection CRUD bound to a
// namespace handle. Domain-agnostic: the app chooses the namespace (and
// therefore the grant) and optionally a collection allowlist. Compose into
// `sdk.agent.run({ tools })` the same way as `fsTools()`.
import type { Namespace } from "../storage/types";
import { allowlist, attempt, objectArg, tool } from "./_internal/tool";
import type { ToolSpec } from "./types";

export interface StorageToolsOptions {
  /**
   * Collection names the model may touch. Omit to allow any name (the
   * namespace grant still applies). Planner (and any other app) passes its
   * own collection list — the SDK never hard-codes them.
   */
  collections?: readonly string[];
  /** When false (default), omit `storage_put` / `storage_delete`. */
  write?: boolean;
}

/**
 * Build storage tools bound to `ns` (typically `sdk.storage.namespace()` or
 * `sdk.storage.namespace("other-app")` after a grant). Records are opaque
 * JSON objects — the producing app owns the schema.
 */
export function storageTools(ns: Namespace, opts: StorageToolsOptions = {}): ToolSpec[] {
  const allowed = allowlist(opts.collections);
  const collection = (name: unknown) =>
    ns.collection<Record<string, unknown>>(allowed(name), { key: "id" });

  const tools: ToolSpec[] = [
    tool(
      "storage_get",
      "Get one record by collection and id from the bound namespace.",
      {
        type: "object",
        properties: {
          collection: { type: "string" },
          id: { type: "string" },
        },
        required: ["collection", "id"],
      },
      attempt(async (input) => {
        const rec = await collection(input.collection).get(String(input.id ?? ""));
        return { content: rec ? JSON.stringify(rec) : "null" };
      }),
    ),
    tool(
      "storage_query",
      "List records in a collection. Optional equality `where` object.",
      {
        type: "object",
        properties: {
          collection: { type: "string" },
          where: { type: "object", additionalProperties: true },
          limit: { type: "number" },
        },
        required: ["collection"],
      },
      attempt(async (input) => {
        const where = objectArg(input.where);
        const limit = typeof input.limit === "number" ? input.limit : undefined;
        const rows = await collection(input.collection).query({
          ...(where ? { where } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        return { content: JSON.stringify(rows) };
      }),
    ),
  ];

  if (opts.write === true) {
    tools.push(
      tool(
        "storage_put",
        "Insert or replace a record. `record` must include an `id` string key.",
        {
          type: "object",
          properties: {
            collection: { type: "string" },
            record: { type: "object", additionalProperties: true },
          },
          required: ["collection", "record"],
        },
        attempt(async (input) => {
          const record = objectArg(input.record);
          if (!record || Array.isArray(record) || !record.id) {
            return { content: "record.id is required", isError: true };
          }
          const ref = await collection(input.collection).put(record);
          return { content: JSON.stringify(ref) };
        }),
      ),
      tool(
        "storage_delete",
        "Delete a record by collection and id.",
        {
          type: "object",
          properties: {
            collection: { type: "string" },
            id: { type: "string" },
          },
          required: ["collection", "id"],
        },
        attempt(async (input) => {
          const deleted = await collection(input.collection).delete(String(input.id ?? ""));
          return { content: deleted ? "deleted" : "not found" };
        }),
      ),
    );
  }

  return tools;
}
