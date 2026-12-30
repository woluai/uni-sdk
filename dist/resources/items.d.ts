import type { Core } from "../core/core.js";
import type { ItemRef } from "./itemRef.js";
export type ItemRole = "owner" | "editor" | "viewer";
export interface Item {
    ref: ItemRef;
    title: string;
    preview: string | null;
    hasThumb: boolean;
    /** Epoch milliseconds. */
    updatedAt: number;
    /** What the signed-in person may do with it. */
    role: ItemRole;
    /** Someone besides the owner may write in it: don't take its words as the owner's own. */
    othersCanEdit: boolean;
    owner: {
        id: string;
        name: string;
    } | null;
    typeLabel: string;
    appName: string;
    openUrl: string | null;
}
export interface ListItemsParams {
    /** Search text. */
    q?: string;
    app?: string;
    type?: string;
    /** Default `all`. */
    scope?: "mine" | "shared" | "all";
    /** `next` from the page before. */
    before?: number;
    /** At most 100. */
    limit?: number;
}
export interface ItemPage {
    /** Newest first. */
    items: Item[];
    /** Pass as `before` for the next page; null on the last. */
    next: number | null;
}
export interface ItemText {
    text: string;
    html?: string;
    /** The document log's seq, for live types: pass it to `edit` as `expectSeq`. */
    seq?: number;
    /** The text was cut at 200,000 characters. */
    truncated?: boolean;
}
/** Plain text in; the server escapes it and makes paragraphs of blank lines. */
export type ItemEdit = {
    op: "append";
    text: string;
}
/** `find` must match exactly once, else 409 `find_missing` / `find_not_unique`. */
 | {
    op: "replace";
    find: string;
    text: string;
};
export interface ItemPerson {
    id: string;
    name: string;
    email: string;
    role: ItemRole;
}
/** Someone an item can be shared with. `email` only when it was searched in full. */
export interface FoundPerson {
    id: string;
    name: string;
    email?: string;
}
/** Who else may use one item. Only the owner changes it. */
export declare class ItemAccess {
    private readonly client;
    constructor(client: Core);
    /** The owner first. */
    list(ref: ItemRef): Promise<ItemPerson[]>;
    /**
     * People to share with, by the start of a name or a whole email address.
     * `noAccount`: nobody has that email. Owner only; an app needs `share`.
     */
    search(ref: ItemRef, q: string): Promise<{
        people: FoundPerson[];
        noAccount?: boolean;
    }>;
    set(ref: ItemRef, userId: string, role: "viewer" | "editor"): Promise<void>;
    /** A guest may remove only themselves. */
    remove(ref: ItemRef, userId: string): Promise<void>;
}
export declare class Items {
    private readonly client;
    readonly access: ItemAccess;
    constructor(client: Core);
    list(params?: ListItemsParams): Promise<ItemPage>;
    get(ref: ItemRef): Promise<Item>;
    text(ref: ItemRef): Promise<ItemText>;
    rename(ref: ItemRef, title: string): Promise<void>;
    /** Owner or workspace member only. */
    remove(ref: ItemRef): Promise<void>;
    /** Change the body of a live item. */
    edit(ref: ItemRef, edits: ItemEdit[], options?: {
        expectSeq?: number;
    }): Promise<void>;
    thumb(ref: ItemRef): Promise<Blob>;
    /**
     * Store a png, jpeg, webp or gif (at most 5 MB) with the item; editors may.
     * Returns its id, which the document keeps and `picture()` reads.
     */
    addPicture(ref: ItemRef, picture: Blob | Uint8Array): Promise<string>;
    picture(ref: ItemRef, picture: string): Promise<Blob>;
    private blob;
}
//# sourceMappingURL=items.d.ts.map