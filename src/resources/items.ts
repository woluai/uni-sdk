// `sdk.items` — the items of every app: list, read, rename, edit, share, pictures
// (PROTOCOL.md §Items). An app's sign-in reaches its own items, and another app's
// only with `app.read:` / `app.write:`; a call without the access throws
// `AccessNeededError`. Items are created by writing their record (`sdk.storage`).
import type { Core, RequestOptions } from "../core/core";
import type { ItemRef } from "./itemRef";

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
  owner: { id: string; name: string } | null;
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
export type ItemEdit =
  | { op: "append"; text: string }
  /** `find` must match exactly once, else 409 `find_missing` / `find_not_unique`. */
  | { op: "replace"; find: string; text: string };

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

const itemPath = (ref: ItemRef, tail = "") =>
  `/api/v1/items/${[ref.workspaceId, ref.app, ref.type, ref.id].map(encodeURIComponent).join("/")}${tail}`;

/** Who else may use one item. Only the owner changes it. */
export class ItemAccess {
  constructor(private readonly client: Core) {}

  /** The owner first. */
  async list(ref: ItemRef): Promise<ItemPerson[]> {
    const res = await this.client.request<{ people: ItemPerson[] }>(itemPath(ref, "/access"));
    return res.people;
  }

  /**
   * People to share with, by the start of a name or a whole email address.
   * `noAccount`: nobody has that email. Owner only; an app needs `share`.
   */
  search(ref: ItemRef, q: string): Promise<{ people: FoundPerson[]; noAccount?: boolean }> {
    return this.client.request(itemPath(ref, "/access/people"), { query: { q } });
  }

  async set(ref: ItemRef, userId: string, role: "viewer" | "editor"): Promise<void> {
    await this.client.request(itemPath(ref, `/access/${encodeURIComponent(userId)}`), {
      method: "PUT",
      body: { role },
    });
  }

  /** A guest may remove only themselves. */
  async remove(ref: ItemRef, userId: string): Promise<void> {
    await this.client.request(itemPath(ref, `/access/${encodeURIComponent(userId)}`), {
      method: "DELETE",
    });
  }
}

export class Items {
  readonly access: ItemAccess;

  constructor(private readonly client: Core) {
    this.access = new ItemAccess(client);
  }

  list(params: ListItemsParams = {}): Promise<ItemPage> {
    return this.client.request<ItemPage>("/api/v1/items", {
      query: params as NonNullable<RequestOptions["query"]>,
    });
  }

  get(ref: ItemRef): Promise<Item> {
    return this.client.request<Item>(itemPath(ref));
  }

  text(ref: ItemRef): Promise<ItemText> {
    return this.client.request<ItemText>(itemPath(ref, "/text"));
  }

  async rename(ref: ItemRef, title: string): Promise<void> {
    await this.client.request(itemPath(ref), { method: "PATCH", body: { title } });
  }

  /** Owner or workspace member only. */
  async remove(ref: ItemRef): Promise<void> {
    await this.client.request(itemPath(ref), { method: "DELETE" });
  }

  /** Change the body of a live item. */
  async edit(ref: ItemRef, edits: ItemEdit[], options: { expectSeq?: number } = {}): Promise<void> {
    await this.client.request(itemPath(ref, "/edits"), {
      method: "POST",
      body: { edits, ...options },
    });
  }

  async thumb(ref: ItemRef): Promise<Blob> {
    return this.blob(itemPath(ref, "/thumb"));
  }

  /**
   * Store a png, jpeg, webp or gif (at most 5 MB) with the item; editors may.
   * Returns its id, which the document keeps and `picture()` reads.
   */
  async addPicture(ref: ItemRef, picture: Blob | Uint8Array): Promise<string> {
    const res = await this.client.request<{ picture: string }>(itemPath(ref, "/pictures"), {
      method: "POST",
      body: picture,
      ...(picture instanceof Uint8Array || !picture.type ? {} : { contentType: picture.type }),
    });
    return res.picture;
  }

  async picture(ref: ItemRef, picture: string): Promise<Blob> {
    return this.blob(itemPath(ref, `/pictures/${encodeURIComponent(picture)}`));
  }

  private async blob(path: string): Promise<Blob> {
    const { bytes, contentType } = await this.client.requestBinary(path, {
      acceptedContentTypes: ["image/"],
    });
    return new Blob([bytes], { type: contentType });
  }
}
