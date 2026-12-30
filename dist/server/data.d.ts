import type { ItemRef } from "../resources/itemRef.js";
import type { ItemPage, ItemText } from "../resources/items.js";
import type { BackendWhere, OrderType, SortOrder } from "../resources/storage/types.js";
export type DataRecord = Record<string, unknown> & {
    id: string;
};
export interface RecordQuery {
    where?: BackendWhere[];
    orderBy?: {
        field: string;
        type?: OrderType;
        dir?: SortOrder;
    };
    /** Default 100. */
    limit?: number;
    /** `next` from the page before. */
    after?: string;
}
export interface ActionData {
    /** One record of the app's own, or null (none, or deleted). */
    get(collection: string, id: string): Promise<DataRecord | null>;
    /** One page of a collection, deleted records left out. */
    list(collection: string, query?: RecordQuery): Promise<{
        records: DataRecord[];
        next?: string;
    }>;
    /**
     * The app's items as the person sees them, shared ones included: where an
     * `ItemRef` comes from. `writes` and `docEdit` reach the person's own only.
     */
    items(params?: {
        type?: string;
        q?: string;
        before?: number;
        limit?: number;
    }): Promise<ItemPage>;
    /** An item's text; for a live type also `seq`, which `docEdit` needs. */
    text(ref: ItemRef): Promise<ItemText>;
}
/**
 * `seen`: the version of each record read, by `<collection>/<id>` (0: there was
 * none), so that a write made from it can't undo a change made since. The first
 * read counts: a later one may differ from what the action already used.
 */
export declare function actionData(app: string, api: {
    baseUrl: string;
    token: string;
}): {
    data: ActionData;
    seen: Map<string, number>;
};
//# sourceMappingURL=data.d.ts.map