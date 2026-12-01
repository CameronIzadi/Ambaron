// A loop of housekeeping that waits on a provider once for each item tells the health check,
// after each item, that it has moved on (Ticker.beat in src/workflows/ticker.ts). A whole pass
// is bounded by nothing, one item by its provider's own time limit, so the check holds the
// time between two signs to its limit and never the time of a pass.

/**
 * Calls `onProgress` if there is one. Never awaited, and a throw from it is dropped, and so is a
 * rejected promise: a hook typed `() => void` can be an async function.
 */
export function tellProgress(onProgress: (() => void) | undefined): void {
  try {
    const result: unknown = onProgress?.();
    if (typeof (result as { then?: unknown } | null | undefined)?.then === "function") {
      Promise.resolve(result).catch(() => {});
    }
  } catch {
    // A sign of progress must never change the work it reports on.
  }
}

/**
 * Yields each item and, once the loop's body for it has ended (by its end or a `continue`),
 * tells `onProgress`. A `break` or a throw out of the loop ends it with no sign for that item.
 */
export function* eachWithProgress<T>(
  items: Iterable<T>,
  onProgress: (() => void) | undefined,
): Generator<T, void, undefined> {
  for (const item of items) {
    yield item;
    tellProgress(onProgress);
  }
}
