/** What `route`, `visible` and `phone` have in common: the page's listeners, and the host's messages on the port. */
import type { PortLike } from "./v1.ts";

/** The `on()` of a set of listeners: gives back what turns the listener off. */
export const onOf = <F>(fns: Set<F>) => (fn: F): (() => void) => {
  fns.add(fn);
  return () => void fns.delete(fn);
};

/** Calls `fn` with each message of the host on `p` of this `type`, with `v` 1 and exactly `n` fields: one more or one less
 * drops it. */
export function hear(p: PortLike, type: string, n: number, fn: (m: Record<string, unknown>) => void): void {
  p.addEventListener("message", ({ data }) => {
    const m = data as Record<string, unknown> | null;
    if (m?.type === type && m.v === 1 && Object.keys(m).length === n) fn(m);
  });
}
