/** Call each listener in turn. One that throws must not break the owner or starve the others. */
export function emit<A extends unknown[]>(
  listeners: Iterable<(...args: A) => void>,
  ...args: A
): void {
  for (const listener of listeners) {
    try {
      listener(...args);
    } catch {
      // isolated
    }
  }
}
