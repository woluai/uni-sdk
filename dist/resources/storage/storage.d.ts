import type { Core } from "../../core/core.js";
import type { Namespace, NamespaceOptions } from "./types.js";
/**
 * App-namespaced storage. Reached as `sdk.storage`.
 *
 * `namespace()` opens the calling app's own (read-write) namespace; the
 * namespace id is derived from the client's `appId` (host-stamped per app).
 * `namespace("other-app")` opens another app's data and needs the person's
 * approval (`app.read:` / `app.write:`), which unified-api enforces.
 */
export declare class Storage {
    private readonly client;
    private readonly resolver;
    constructor(client: Core);
    /** Whether a usable storage backend exists in the current runtime. */
    available(): boolean;
    /** Open a namespace handle (defaults to the calling app's own namespace). */
    namespace(appId?: string, opts?: NamespaceOptions): Namespace;
    /** Only a MemoryBackend checks here; the server checks cloud calls itself. */
    private readonly assertAccess;
}
//# sourceMappingURL=storage.d.ts.map