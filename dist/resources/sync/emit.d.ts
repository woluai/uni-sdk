/** Call each listener in turn. One that throws must not break the owner or starve the others. */
export declare function emit<A extends unknown[]>(listeners: Iterable<(...args: A) => void>, ...args: A): void;
//# sourceMappingURL=emit.d.ts.map