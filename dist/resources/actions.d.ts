import type { Core } from "../core/core.js";
import type { AccessScope, ActionDeclaration, ItemType } from "./declare.js";
/** An action as registered: its declaration under the id it is called by. */
export interface ActionSpec extends ActionDeclaration {
    id: string;
}
/** A developer-registered app. */
export interface RegisteredApp {
    appId: string;
    display: AppDisplay;
    declaredScopes: AccessScope[];
    itemTypes: ItemType[];
    /** Where Wolu sends action requests. */
    endpointUrl: string | null;
    /** Where an item of this app opens. */
    openUrl: string | null;
    actions: ActionSpec[];
    /** Until `approved`, the app works for its developer only. */
    reviewStatus: string;
    oauthClientId: string | null;
    createdAt: number;
    updatedAt: number;
}
export interface AppDisplay {
    /** What people see. */
    name?: string;
    icon?: string;
    description?: string;
    homepage?: string;
}
/** What is left out stays as it was; `actions` given replaces them all. URLs must be public https. */
export interface RegisterAppInput {
    /** `^[a-z0-9][a-z0-9-]{1,62}$`, unique, and yours once taken. */
    appId: string;
    display?: AppDisplay & {
        name: string;
    };
    declaredScopes?: AccessScope[];
    itemTypes?: ItemType[];
    endpointUrl?: string | null;
    openUrl?: string | null;
    actions?: ActionSpec[];
}
/** What the server does with an account action: `major` waits for the person to allow it. */
export type AccountActionEffect = "read" | "edit" | "major";
/** An app whose data in the account can be read and changed without the app. */
export interface AccountApp {
    id: string;
    name: string;
    actions: {
        id: string;
        description: string;
        effect: AccountActionEffect;
        /** JSON Schema of the arguments. */
        params: Record<string, unknown>;
    }[];
}
/** A change the server worked out and has not made. */
export interface HeldChange {
    id: string;
    summary: string;
    preview: {
        kind: "add" | "del" | "same";
        text: string;
    }[];
    /** ISO-8601. After this it can't be allowed any more. */
    expiresAt: string;
}
export type AccountActionResult = {
    status: "done";
    result: unknown;
} | {
    status: "needs_approval";
    approval: HeldChange;
}
/** It was allowed, but the data changed after it was worked out. Nothing was written. */
 | {
    status: "changed";
};
export declare class Actions {
    private readonly client;
    constructor(client: Core);
    /** The apps the server can act on by itself, installed or not, and what each can do. */
    accountApps(): Promise<AccountApp[]>;
    /**
     * Run an account action. A big change comes back as `needs_approval` with nothing
     * written: once the person has allowed it from their own sign-in, call this again
     * with `approvalId` to make exactly that change. The arguments are then ignored.
     */
    runAccount(appId: string, actionId: string, args?: Record<string, unknown>, options?: {
        approvalId?: string;
        signal?: AbortSignal;
    }): Promise<AccountActionResult>;
    /**
     * Register or change an app you develop: item types, scopes, actions and where
     * they run. From your own sign-in or key: an app's token is refused.
     */
    registerApp(input: RegisterAppInput): Promise<RegisteredApp>;
    /** List the apps you've registered. */
    listApps(): Promise<RegisteredApp[]>;
}
//# sourceMappingURL=actions.d.ts.map