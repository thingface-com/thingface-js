/**
 * Whether the person sees the page (`visible`, spec §13r of devui-1.md; proposal of 26/12/2026). The app may load a
 * favorite's UI before the tap and keep it alive, out of sight: the browser does not know it (`document.hidden` stays
 * `false`), so the host says it on the port, with `devui:visible`. One value for the page: the host did not say it is
 * out of sight, and `document.hidden` is `false`.
 *
 * The host says it again at each port. A port that comes starts in sight, whatever the one before had said: a host that
 * says nothing never hides, and a page left paused for good is worse than one that runs until the message, which comes
 * right behind the port.
 */
import type { DocLike, PortLike, Visible } from "./v1.ts";

/** The page's `visible`, and what gives it the host's port, before the port starts. No `doc` (Node, a worker): only the
 * host's word. `call` runs a listener of the page. */
export function createVisible(doc: DocLike | undefined, call: (fn: (visible: boolean) => void, visible: boolean) => void): [Visible, (p: PortLike) => void] {
  const fns = new Set<(visible: boolean) => void>();
  /** The port that came last, and its host's word. */
  let port: PortLike | undefined;
  let shown = true;
  const now = (): boolean => shown && !doc?.hidden;
  let told = now();
  const check = (): void => {
    if (told === now()) return;
    told = now();
    for (const fn of [...fns]) call(fn, told);
  };
  doc?.addEventListener("visibilitychange", check);

  return [
    {
      get current() {
        return now();
      },
      on(fn) {
        fns.add(fn);
        return () => void fns.delete(fn);
      },
    },
    (p) => {
      port = p;
      shown = true; // nothing said yet by this host
      check();
      p.addEventListener("message", ({ data }) => {
        const m = data as { type?: unknown; v?: unknown; visible?: unknown } | null;
        if (p !== port || typeof m !== "object" || m?.type !== "devui:visible" || m.v !== 1 || typeof m.visible !== "boolean" || Object.keys(m).length !== 3) return;
        shown = m.visible;
        check();
      });
    },
  ];
}
