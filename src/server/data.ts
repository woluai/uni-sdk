// What an action handler may read: its app's own data, as the person who asked,
// with the two-minute read-only token that came in the signed request.
import { httpErrorMessage, readErrorBody } from "../core/_internal/http-errors";
import { buildHttpError, headersToRecord } from "../core/errors";
import type { ItemRef } from "../resources/itemRef";
import type { ItemPage, ItemText } from "../resources/items";
import type { BackendWhere, OrderType, SortOrder } from "../resources/storage/types";

export type DataRecord = Record<string, unknown> & { id: string };

export interface RecordQuery {
  where?: BackendWhere[];
  orderBy?: { field: string; type?: OrderType; dir?: SortOrder };
  /** Default 100. */
  limit?: number;
  /** `next` from the page before. */
  after?: string;
}

export interface ActionData {
  /** One record of the app's own, or null (none, or deleted). */
  get(collection: string, id: string): Promise<DataRecord | null>;
  /** One page of a collection, deleted records left out. */
  list(collection: string, query?: RecordQuery): Promise<{ records: DataRecord[]; next?: string }>;
  /**
   * The app's items as the person sees them, shared ones included: where an
   * `ItemRef` comes from. `writes` and `docEdit` reach the person's own only.
   */
  items(params?: { type?: string; q?: string; before?: number; limit?: number }): Promise<ItemPage>;
  /** An item's text; for a live type also `seq`, which `docEdit` needs. */
  text(ref: ItemRef): Promise<ItemText>;
}

interface StoredRecord {
  id: string;
  version?: number;
  metadata: Record<string, unknown>;
}

/**
 * `seen`: the version of each record read, by `<collection>/<id>` (0: there was
 * none), so that a write made from it can't undo a change made since. The first
 * read counts: a later one may differ from what the action already used.
 */
export function actionData(
  app: string,
  api: { baseUrl: string; token: string },
): { data: ActionData; seen: Map<string, number> } {
  const base = api.baseUrl.replace(/\/+$/, "");
  const seen = new Map<string, number>();
  const saw = (collection: string, id: string, version: number | undefined) => {
    const key = `${collection}/${id}`;
    if (version !== undefined && !seen.has(key)) seen.set(key, version);
  };

  async function call<T>(path: string, body?: unknown): Promise<T> {
    const res = await fetch(base + path, {
      headers: {
        authorization: `Bearer ${api.token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    });
    if (!res.ok) {
      const error = await readErrorBody(res);
      const message = httpErrorMessage("request", path, res.status, error);
      throw buildHttpError(message, res.status, error, headersToRecord(res.headers));
    }
    return (await res.json()) as T;
  }

  const record = (r: StoredRecord): DataRecord => ({ ...r.metadata, id: r.id });

  const data: ActionData = {
    async get(collection, id) {
      const res = await call<{ record: StoredRecord | null }>("/api/v1/storage/get", {
        ns: app,
        collection,
        id,
      });
      saw(collection, id, res.record ? res.record.version : 0);
      return res.record && !res.record.metadata.deletedAt ? record(res.record) : null;
    },
    async list(collection, query = {}) {
      const where = [...(query.where ?? []), { field: "deletedAt", op: "exists", value: false }];
      const res = await call<{ records: StoredRecord[]; nextCursor?: string }>(
        "/api/v1/storage/query-v2",
        { ns: app, collection, query: { ...query, where } },
      );
      for (const r of res.records) saw(collection, r.id, r.version);
      return {
        records: res.records.map(record),
        ...(res.nextCursor ? { next: res.nextCursor } : {}),
      };
    },
    items(params = {}) {
      const query = new URLSearchParams({ app });
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined) query.set(key, String(value));
      }
      return call<ItemPage>(`/api/v1/items?${query}`);
    },
    text(ref) {
      const path = [ref.workspaceId, ref.app, ref.type, ref.id].map(encodeURIComponent).join("/");
      return call<ItemText>(`/api/v1/items/${path}/text`);
    },
  };
  return { data, seen };
}
