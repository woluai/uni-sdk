import type { ActionDeclaration } from "../resources/declare.js";
import type { ItemEdit } from "../resources/items.js";
import { type ActionData } from "./data.js";
export type { ActionData, DataRecord, RecordQuery } from "./data.js";
export type { AccountActionEffect } from "../resources/actions.js";
export type { AccessScope, ActionDeclaration, ItemType } from "../resources/declare.js";
export { formatItemRef, parseItemRef, type ItemRef } from "../resources/itemRef.js";
export type { Item, ItemEdit, ItemPage, ItemRole, ItemText } from "../resources/items.js";
/** One record to write, in the app's own namespace. */
export type Write = {
    collection: string;
    id: string;
    /**
     * Written only while the record is still at this version (0: there is none).
     * Filled in for a record the action read through `data`.
     */
    expectVersion?: number;
} & ({
    patch: Record<string, unknown>;
} | {
    replace: Record<string, unknown>;
});
export declare const write: {
    /** Create the record, or replace it whole. */
    replace: (collection: string, id: string, record: Record<string, unknown>) => Write;
    /** Change the fields named; `null` removes one. */
    patch: (collection: string, id: string, fields: Record<string, unknown>) => Write;
    /** Delete. The person is always asked first. */
    remove: (collection: string, id: string) => Write;
};
/** Edits to the body of a live item, made to it as it was at `expectSeq`. */
export interface DocEdit {
    type: string;
    id: string;
    edits: ItemEdit[];
    expectSeq: number;
}
/** `expectSeq` is the `seq` that `data.text(ref)` returned. */
export declare function docEdit(type: string, id: string, edits: ItemEdit[], expectSeq: number): DocEdit;
/**
 * What an action answers. It never writes: it says what to write, and Wolu makes
 * the change, holding a big one until the person allows it. At most 1 MB.
 */
export interface ActionAnswer {
    /** What the chat is told. */
    result?: unknown;
    writes?: Write[];
    docEdits?: DocEdit[];
    /** Shown to the person as the app's own words. */
    summary?: string;
}
export interface ActionContext {
    /** Read-only: this app's own data, as this person. */
    data: ActionData;
    /** The person's id for this app: always the same, and meaningless to other apps. */
    userId: string;
    requestId: string;
}
export interface Action extends ActionDeclaration {
    /** `args` fit `params`. Answer within 15 seconds. */
    run(args: Record<string, any>, context: ActionContext): ActionAnswer | Promise<ActionAnswer>;
}
/**
 * Throw it to refuse with words meant for the person: the chat gets
 * `{ refused: message, code }` as the result and nothing is written. It is a 200,
 * since of a failed request Wolu only passes on the status.
 */
export declare class ActionError extends Error {
    readonly code: string;
    constructor(message: string, code?: string);
}
export interface ReplayStore {
    /**
     * Remember `id` until `expiresAt` (epoch ms). False when it is already there.
     * Must be atomic: a unique key, `SET NX`, or a Durable Object.
     */
    add(id: string, expiresAt: number): boolean | Promise<boolean>;
}
export interface ActionHandlerOptions {
    /** Your app id: a request signed for another app is refused. */
    app: string;
    /** By action id. The same declarations you give `sdk.actions.registerApp`. */
    actions: Record<string, Action>;
    /** Wolu's API, where its keys are fetched. Default `https://wolu.ai`. */
    baseUrl?: string;
    /** Default: memory of this process only. */
    replayStore?: ReplayStore;
}
/**
 * The endpoint Wolu calls. It checks the signature, audience, expiry, body hash
 * and that the request is new, then the arguments, and only then runs the action.
 */
export declare function createActionHandler(options: ActionHandlerOptions): (request: Request) => Promise<Response>;
//# sourceMappingURL=index.d.ts.map