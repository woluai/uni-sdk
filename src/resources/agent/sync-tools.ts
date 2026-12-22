// The `sdk.sync`-backed tool pack — generic read/apply over one namespace
// inside a WorkspaceSync. Domain-agnostic: the app chooses `ns` (e.g.
// `"planner"`) and an optional collection allowlist. Compose into
// `sdk.agent.run({ tools })`.
import type { SyncOp, WorkspaceSync } from "../sync";
import { allowlist, attempt, objectArg, tool } from "./_internal/tool";
import type { ToolSpec } from "./types";

export interface SyncToolsOptions {
  /** Collection names the model may touch. Omit to allow any name in `ns`. */
  collections?: readonly string[];
  /** When false (default), omit `sync_apply`. */
  write?: boolean;
}

/**
 * Build sync tools bound to one `(workspace, ns)`. Records are opaque
 * metadata bags — the producing app owns the schema.
 */
export function syncTools(ws: WorkspaceSync, ns: string, opts: SyncToolsOptions = {}): ToolSpec[] {
  const allowed = allowlist(opts.collections);

  const tools: ToolSpec[] = [
    tool(
      "sync_get",
      "Get one live sync record by collection and id.",
      {
        type: "object",
        properties: {
          collection: { type: "string" },
          id: { type: "string" },
        },
        required: ["collection", "id"],
      },
      attempt((input) => {
        const collection = allowed(input.collection);
        const rec = ws.collection(ns, collection).get(String(input.id ?? ""));
        return { content: rec ? JSON.stringify(rec.metadata) : "null" };
      }),
    ),
    tool(
      "sync_list",
      "List live records in a collection. Optional equality `where` object.",
      {
        type: "object",
        properties: {
          collection: { type: "string" },
          where: { type: "object", additionalProperties: true },
        },
        required: ["collection"],
      },
      attempt((input) => {
        const collection = allowed(input.collection);
        const where = objectArg(input.where);
        const rows = ws
          .collection(ns, collection)
          .list(where ? { where } : undefined)
          .map((r) => ({ id: r.id, ...r.metadata }));
        return { content: JSON.stringify(rows) };
      }),
    ),
  ];

  if (opts.write === true) {
    tools.push(
      tool(
        "sync_apply",
        "Apply one mutation: pass exactly one of patch, replace (object), or delete (true).",
        {
          type: "object",
          properties: {
            collection: { type: "string" },
            id: { type: "string" },
            patch: { type: "object", additionalProperties: true },
            replace: { type: "object", additionalProperties: true },
            delete: { type: "boolean" },
          },
          required: ["collection", "id"],
        },
        attempt(async (input) => {
          const collection = allowed(input.collection);
          const op: SyncOp = { ns, collection, id: String(input.id ?? "") };
          const replace = objectArg(input.replace);
          const patch = objectArg(input.patch);
          if (input.delete === true) op.delete = true;
          else if (replace) op.replace = replace;
          else if (patch) op.patch = patch;
          else {
            return {
              content: "exactly one of patch, replace, or delete is required",
              isError: true,
            };
          }
          const results = await ws.apply([op]);
          return { content: JSON.stringify(results[0] ?? null) };
        }),
      ),
    );
  }

  return tools;
}
