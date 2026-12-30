import type { Core } from "../core/core.js";
import type { AccessScope, ItemType } from "./declare.js";
export interface AppApproval {
    app: string;
    name: string;
    scopes: AccessScope[];
    /** A plugin's as approved, an app's from the registry. */
    itemTypes: ItemType[];
    /** Epoch milliseconds. */
    approvedAt: number;
}
export declare class AppAccess {
    private readonly client;
    constructor(client: Core);
    /** The apps allowed now. */
    list(): Promise<AppApproval[]>;
    /** Allow `app` exactly these scopes, replacing what it had. `itemTypes` is for plugins (`plugins/<id>`). */
    approve(app: string, scopes: readonly AccessScope[], options?: {
        itemTypes?: ItemType[];
    }): Promise<AppApproval>;
    /** Nothing of the app works after this, its own data included, until approved again. */
    turnOff(app: string): Promise<void>;
}
//# sourceMappingURL=appAccess.d.ts.map