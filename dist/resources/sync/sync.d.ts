import type { Core } from "../../core/core.js";
import type { ItemType } from "../declare.js";
import type { ItemRef } from "../itemRef.js";
import { SyncDoc } from "./doc.js";
import type { SyncDeltaOptions, SyncDeltaPage, WorkspaceSummary, WorkspaceSyncOptions } from "./types.js";
import { WorkspaceSync } from "./workspace.js";
export declare class Sync {
    private readonly client;
    private readonly workspaces;
    constructor(client: Core);
    /**
     * List the workspaces the authenticated caller belongs to (id, name, kind,
     * role) via unified-api's `GET /sync/workspaces`. An app uses this to discover
     * its personal workspace id without a round-trip to base-api.
     */
    listWorkspaces(): Promise<WorkspaceSummary[]>;
    /**
     * A delta cursor at the workspace's newest write. Read it before a first full
     * read to follow changes from that moment, without the engine or a bootstrap.
     */
    head(workspaceId: string): Promise<string>;
    /**
     * One page of changes since `cursor`, including tombstones. `ns` narrows to one
     * namespace; `thin` drops the payload, keeping each row's identity and
     * `metadata.conversationId`. A 409 means the epoch moved: read `head()` again.
     */
    delta(workspaceId: string, opts: SyncDeltaOptions): Promise<SyncDeltaPage>;
    /**
     * Open (or reuse) the sync engine for `workspaceId`. `opts` is honored only on
     * the first call for a given id — later calls return the cached handle.
     */
    workspace(workspaceId: string, opts?: WorkspaceSyncOptions): WorkspaceSync;
    /**
     * Open the live document of an item, wherever it is: your own, or one shared
     * with you from someone else's workspace. `type` is its declared item type (the
     * app's own). Then `load()` it, or `bindYDoc` it; see `role`, `readOnly` and
     * `onAccess`. Call `close()` when done. `opts` also applies to the owner's
     * workspace socket only on the first call for that workspace.
     */
    openItem(ref: ItemRef, type: Pick<ItemType, "collection">, opts?: Pick<WorkspaceSyncOptions, "wsBaseUrl" | "webSocket">): Promise<SyncDoc>;
    private resolveBackend;
}
//# sourceMappingURL=sync.d.ts.map