import type { Core } from "../core/core.js";
/** An action declaration. `id` is the actionId; the rest is the opaque, shell-owned spec. */
export interface ActionSpec {
    id: string;
    [key: string]: unknown;
}
export interface RegisteredAction {
    appId: string;
    actionId: string;
    spec: Record<string, unknown>;
    createdAt: number;
    updatedAt: number;
    /** On list: whether the app has a live pull channel. */
    live?: boolean;
}
export interface Invocation {
    id: string;
    appId: string;
    actionId: string;
    args: unknown;
    createdAt: number;
}
/** A developer-registered app (the platform-first identity root). */
export interface RegisteredApp {
    appId: string;
    display: Record<string, unknown>;
    declaredScopes: string[];
    reviewStatus: string;
    /** Its OAuth client, which only an operator can link to it. */
    oauthClientId: string | null;
    createdAt: number;
    updatedAt: number;
}
export interface RegisterAppInput {
    /** Developer-chosen, unique. Cannot claim an app_id another developer owns. */
    appId: string;
    display?: Record<string, unknown>;
    declaredScopes?: string[];
}
export type InvokeResult = {
    id: string;
} | {
    status: "offline";
};
export type InvocationResult = {
    status: "pending";
} | {
    status: "done";
    result?: unknown;
    error?: {
        code: string;
        message: string;
    };
};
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
    /** The same change as data, for an app that draws its own card of this `kind`. */
    view?: {
        kind: string;
        [key: string]: unknown;
    };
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
/** A handler for one action: receives the invocation args, returns a JSON result. */
export type ActionHandler = (args: unknown) => Promise<unknown> | unknown;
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
     * Register (or update) an app you develop: metadata + declared scopes. For the
     * person or their API key, not for an app. An `appId` that is an OAuth client's
     * id is that client's alone: 403 `oauth_client_taken`.
     */
    registerApp(input: RegisterAppInput): Promise<RegisteredApp>;
    /** List the apps you've registered. */
    listApps(): Promise<RegisteredApp[]>;
    /** Declare this app's ActionSpecs (idempotent upsert). */
    register(actions: ActionSpec[]): Promise<RegisteredAction[]>;
    /**
     * List registered actions (optionally one app), each with liveness. An app or an
     * agent sees its own and those of apps whose namespace the person lets it read.
     */
    list(appId?: string): Promise<RegisteredAction[]>;
    /**
     * Enqueue an invocation for a (possibly other) app. `offline` if it has no channel.
     * An app or an agent needs the person's grant to write to the other app's namespace:
     * 403 `storage_not_granted` without it.
     */
    invoke(appId: string, actionId: string, args?: unknown): Promise<InvokeResult>;
    /**
     * Poll a single invocation's result. Only the app that asked and the person read it
     * (another app: 404), and only once: the server drops a finished result as it hands it over.
     */
    result(id: string): Promise<InvocationResult>;
    /** Poll until the invocation completes or the deadline passes. */
    awaitResult(id: string, options?: {
        timeoutMs?: number;
        intervalMs?: number;
    }): Promise<InvocationResult>;
    /** Register a push webhook (the server POSTs invocations to it), or clear it with "". */
    setWebhook(url: string): Promise<{
        ok: boolean;
    }>;
    /** Pull (and clear) this app's pending invocations. Also marks the app live. */
    pull(): Promise<Invocation[]>;
    /** Post an invocation's result or error. */
    respond(id: string, payload: {
        result?: unknown;
    } | {
        error: {
            code: string;
            message: string;
        };
    }): Promise<{
        ok: boolean;
    }>;
    /**
     * Serve registered actions: poll for work on an interval, dispatch to `handlers`, and
     * post each result. Returns a stop function. Unknown actions and handler throws are
     * reported back as errors so the invoker never hangs.
     */
    serve(handlers: Record<string, ActionHandler>, options?: {
        intervalMs?: number;
    }): () => void;
}
//# sourceMappingURL=actions.d.ts.map