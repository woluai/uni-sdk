import type { RequestOptions } from "../../core/core.js";
/** Sets `signal` only when there is one: `exactOptionalPropertyTypes` forbids an explicit undefined. */
export declare function withSignal(req: RequestOptions, signal: AbortSignal | undefined): RequestOptions;
/** Append the listed params that are set, in list order. */
export declare function appendDefined<T>(form: FormData, params: T, keys: ReadonlyArray<keyof T & string>): void;
//# sourceMappingURL=request.d.ts.map