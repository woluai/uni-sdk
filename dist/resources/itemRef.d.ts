import type { ArtifactRef } from "./openArtifact.js";
export interface ItemRef {
    /** The app's id: "docs", "todo", or "plugins/<id>". */
    app: string;
    /** The declared item type name, not the storage collection. */
    type: string;
    id: string;
    /** The workspace holding the record: the owner's. */
    workspaceId: string;
    /** The app's own locator of a part. Absent or `{}` = the whole item. */
    fragment?: Record<string, unknown>;
}
/** The text form of a reference. Throws `invalid_input` for a part that can't stand in it. */
export declare function formatItemRef(ref: ItemRef): string;
/** Read the text form. Null for anything malformed: nothing is guessed or repaired. */
export declare function parseItemRef(text: string): ItemRef | null;
/** The same item as an `ArtifactRef` (its `kind` is the item type). */
export declare function itemRefToArtifactRef(ref: ItemRef): ArtifactRef;
/**
 * An `ArtifactRef` as an item reference, or null when it does not name one
 * (no app, id, kind or workspace). `workspaceId` is used when the ref has none.
 */
export declare function artifactRefToItemRef(ref: ArtifactRef, workspaceId?: string): ItemRef | null;
//# sourceMappingURL=itemRef.d.ts.map