// What an app or plugin says about itself (PROTOCOL.md §Apps): its item types,
// the access it asks for and the actions it offers. Types only, no runtime.
import type { AccountActionEffect } from "./actions";

/** One kind of thing an app keeps: its records in `collection` are items. */
export interface ItemType {
  /** The declared name, used in an `ItemRef`: "list", "document". */
  type: string;
  /** What people read: "List". */
  label: string;
  /** The `sdk.storage` collection that holds these records. */
  collection: string;
  /** The record field holding the title. */
  titleField: string;
  /** The record field holding a short plain-text preview. */
  previewField?: string;
  /** The record field holding a thumbnail. */
  thumbField?: string;
  mime?: string;
  /**
   * Present when items are edited together as a Yjs document log. `html` names
   * the `Y.Text` holding the body; `titleMap` the `[Y.Map name, key]` of the title.
   */
  live?: { format: "yjs"; html?: string; titleMap?: [string, string] };
}

/**
 * Access a person can give an app. `items` is always implied; `memory.*` and
 * `app.*:<app id>` are asked at first use, the rest when the app is installed.
 */
export type AccessScope =
  | "items"
  | "share"
  | "agent"
  | "chat"
  | "projects"
  | "models"
  | "memory.read"
  | "memory.suggest"
  | `app.read:${string}`
  | `app.write:${string}`;

/** An action an app offers chat and agents: what it does, not where it runs. */
export interface ActionDeclaration {
  description: string;
  /** `major` waits for the person to allow it. */
  effect: AccountActionEffect;
  /** JSON Schema of the arguments (an object schema). */
  params: Record<string, unknown>;
  /** It changes data outside Wolu, so the person is asked before the request is sent. */
  external?: boolean;
}
