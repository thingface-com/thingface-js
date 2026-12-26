/**
 * The page's own route (`route`, spec §12.1 of devui-1.md; proposal of 25/12/2026, §3): which screen of the UI is open.
 *
 * The host (the portal's frame, the app) owns the history. The page says where it went (`go`: the screen changes at
 * once, and `devui:route` tells the host), and on the user's back or forward the host says where to go (`on`). Nothing
 * reloads the page.
 *
 * Two forms of the same route. Inside this file, on the port, in the fragment and in the portal's address it starts with
 * `/` (`/cameras/3`; `/` is the first screen). What the page's code sees has no slash in front (`cameras/3`; `""` is the
 * first screen): the cloud and `devui pack` refuse a bundle with a quoted absolute path in its text (spec §13a), and
 * `go("/cameras/3")` or `current === "/cameras"` would be one. `go()` takes the slash too, and it means the same.
 *
 * - `n` counts each `go()` told, for the whole page, whatever port it goes by; the host answers with the last one it
 *   processed (`seen`). A route that comes with an older `seen` crossed a `go()` on its way: the page already is
 *   somewhere else, and the host is about to know, so it is dropped.
 * - The first valid `devui:route` of a port is the host saying it keeps a history. Without one (a host of before, the
 *   board's own page, no frame at all), the route lives in the page's memory only, and nothing is posted.
 * - A `go()` before that is not queued: the announcement gets the current route once, as a `replace`. The same for the
 *   `go()`s of the port before that this host did not process. The count goes on from the greater of the two, so a page
 *   that reloaded itself (its count back to 0) does not take what the host had on its way for an answer to it.
 *   Only a `go()` that changed the route wins over the announced one: when all it did was name the screen (a page that
 *   reloaded itself and names its first one), the page goes where the host says, and the name, of another screen, goes.
 * - The `go()`s of one instant go together: a `replace` right after a `push` or a `replace` is only what that one
 *   opened; every other step goes, in order.
 */
import type { PortLike, Route, RouteOptions } from "./v1.ts";

/** §3.3, with its slash: `/` and up to 255 more of printable ASCII, never `//` in front; the rest goes as `%XX`. */
const ROUTE = /^\/(?!\/)(?:[^\0- "#%&'<>?\\`\x7f-\uffff]|%[\dA-Fa-f]{2})*$/;
/** What a name on the user's screen never has: controls, lone surrogates, line separators and marks of direction. */
const BAD_TITLE = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
/** A PNG of the bundle by its exact name, from the root (the rule of the bundle's paths, DVU1). */
const ICON = /^(?!(?:_devui|\.well-known)\/)(?!(?:.*\/)?\.\.?\/)(?:[\w.-]+\/)*[\w.-]+\.png$/i;

const isRoute = (r: unknown): r is string => typeof r === "string" && r.length <= 256 && ROUTE.test(r);

interface Told {
  type: "devui:route";
  v: 1;
  n: number;
  route: string;
  mode: string;
  title: string | null;
  icon: string | null;
}

/** The route of a page that opened at `first` (its fragment's), and what gives it the host's port, before the port
 * starts. `first` has the slash. `call` runs a listener of the page; `invalid` is what `go()` fails with. */
export function createRoute(first: string, call: (fn: (route: string) => void, route: string) => void, invalid: () => Error): [Route, (p: PortLike) => void] {
  const fns = new Set<(route: string) => void>();
  let now = isRoute(first) ? first : "/";
  let title: string | null = null;
  let icon: string | null = null;
  let n = 0;
  /** The `n` of the last `go()` told that the host is not known to have processed; 0: none. */
  let wait = 0;
  /** The `n` of the last one of them that changed the route, and not only its name. */
  let went = 0;
  /** A `go()` no host was told of: 1, only a name; 2, one of them changed the route. */
  let untold = 0;
  /** The port that came last, and whether its host announced itself. */
  let port: PortLike | undefined;
  let linked = false;
  let out: Told[] = [];

  const flush = (): void => {
    const q = out;
    out = [];
    for (const m of q) port?.postMessage(m);
  };
  const tell = (mode: string, moved: boolean): void => {
    wait = ++n;
    if (moved) went = n;
    const last = out[out.length - 1];
    const joins = last && mode === "replace" && last.mode !== "back";
    if (joins) out.pop();
    out.push({ type: "devui:route", v: 1, n, route: now, mode: joins ? last.mode : mode, title, icon });
    if (!last) queueMicrotask(flush);
  };
  const show = (to: string): void => {
    for (const fn of [...fns]) {
      if (now !== to) return; // a listener went elsewhere: the others already heard it
      call(fn, to.slice(1));
    }
  };

  return [
    {
      get current() {
        return now.slice(1);
      },
      go(to: string, o: RouteOptions = {}) {
        let mode = o.mode ?? "push";
        // encodeURIComponent leaves the quote as it is, and a route has none (a name such as "caixa d'água")
        if (typeof to === "string") to = (to.startsWith("/") ? "" : "/") + to.replaceAll("'", "%27");
        if (!isRoute(to) || !["push", "replace", "back"].includes(mode)) throw invalid();
        title = typeof o.title === "string" && o.title.trim() && o.title.length <= 60 && !BAD_TITLE.test(o.title) ? o.title : null;
        icon = typeof o.icon === "string" && o.icon.length <= 100 && ICON.test(o.icon) ? o.icon : null;
        const moved = to !== now;
        if (!moved) mode = "replace"; // the same screen: no step, only its name and icon
        now = to;
        if (linked) tell(mode, moved);
        else if (untold < 2) untold = moved ? 2 : 1;
        if (moved) show(to);
      },
      on(fn) {
        fns.add(fn);
        return () => void fns.delete(fn);
      },
    },
    (p) => {
      port = p;
      linked = false;
      out = []; // `wait` still owes them
      p.addEventListener("message", ({ data }) => {
        const m = data as { type?: unknown; v?: unknown; seen?: unknown; route?: unknown } | null;
        if (p !== port || typeof m !== "object" || m?.type !== "devui:route" || m.v !== 1 || Object.keys(m).length !== 4 || !Number.isInteger(m.seen) || (m.seen as number) < 0 || !isRoute(m.route)) return;
        const seen = m.seen as number;
        const opens = !linked;
        linked = true;
        if (opens) n = Math.max(n, seen);
        const moved = untold > 1 || went > seen;
        const owes = untold || wait > seen;
        untold = 0;
        if (owes && (!opens || moved || m.route === now)) {
          if (opens) tell("replace", moved);
          return;
        }
        wait = went = 0;
        if (m.route !== now) show((now = m.route));
      });
    },
  ];
}
