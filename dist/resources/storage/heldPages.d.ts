import type { BackendPage, BackendRecord } from "./types.js";
/** `epoch` is opaque. With nothing held, no ids are sent. */
export interface Held {
    epoch?: string;
    syncIds: number[];
}
type HeldRecord = BackendRecord & {
    syncId: number;
};
export type HeldAnswer = {
    nextCursor?: string;
} & ({
    epoch: string;
    same: true;
} | {
    epoch: string;
    syncIds: number[];
    records: HeldRecord[];
}
/** A server that does not know `held`, or something in between that made its own answer. */
 | {
    epoch?: undefined;
    records: BackendRecord[];
});
export declare class HeldPages {
    private readonly maxChars;
    /** By query, the oldest use first. */
    private readonly pages;
    private chars;
    constructor(maxChars?: number);
    /** What to send as `held` with this query. */
    ask(key: string): Held;
    /**
     * The page, from what `ask` gave (`held`), its answer and the rows here. Null when they do not
     * make it whole (another answer came in between, or it does not say which rows it left out):
     * then it has to be asked for without `held`.
     */
    take(key: string, held: Held, answer: HeldAnswer): BackendPage | null;
    private hold;
    private drop;
}
export {};
//# sourceMappingURL=heldPages.d.ts.map