/** Identity key for one record: ["ns","collection","id"]. */
export declare function pkOf(ns: string, collection: string, id: string): string;
/** What `pkOf` was given: `[ns, collection, id]`. */
export declare function refOf(pk: string): [string, string, string];
/** Bucket key grouping a collection's records: ["ns","collection"]. */
export declare function cpkOf(ns: string, collection: string): string;
//# sourceMappingURL=keys.d.ts.map