// The portal's side of the page's route (devui-1.md §12.1; proposal of 25/12/2026, §3 and §4): the browser's history
// belongs to the portal's page, and the frame only says where it went. Plain JS, served as it is; the portal's page of
// the simulator, the tests and the proof in the three engines run this same code.
//
// Each entry keeps, in history.state under `tf`, its number `i`, its route with the name and the icon, and `trail`: the
// routes right behind it, the nearest last. The browser never tells what is behind, so this is how `back` finds a route
// after an F5. The part of the trail that this load saw with its own eyes (`known`) wins over the one kept in an entry
// ahead, which does not know that an entry behind it was replaced later; it is written back on arrival.
//
// history.go() is asynchronous: while one is on its way, what the frame says waits, and is done in order afterwards; the
// current route is already the one it goes to. It is asked again only when a popstate proved that another one crossed it.
// One that is late is not lost: asked twice, both land, and the second may take the user out of the device.
//
// Two steps in a row may have the same route (a brake that made a replace of a push, or a replace): the back between them
// changes nothing on the screen. The browser gives no way to skip or join them; the app's own stack skips them (§13q.5).

export const TRAIL_MAX = 50;
export const PUSH_MAX = 10;
export const PUSH_WINDOW_MS = 10_000;
export const AFTER_BACK_MS = 1_000;
/** How long a history.go() may take, how long to wait for its own arrival when the user's came first, and until when
 * the one given up is still known by its size when it lands. */
const TRAVEL_MS = 1_000;
const CROSS_MS = 200;
const LATE_MS = 10_000;
/** WebKit takes 100 writes in 10 s: the write it refused goes again after this. */
const RETRY_MS = 1_000;

const ROUTE = /^\/(?!\/)(?:[^\0- "#%&'<>?\\`\x7f-\uffff]|%[\dA-Fa-f]{2})*$/;
const BAD_TITLE = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const ICON = /^(?!(?:_devui|\.well-known)\/)(?!(?:.*\/)?\.\.?\/)(?:[\w.-]+\/)*[\w.-]+\.png$/i;
const KEYS = ["type", "v", "n", "route", "mode", "title", "icon"];

export const isRoute = (r) => typeof r === "string" && r.length <= 256 && ROUTE.test(r);
export const titleOf = (t) => (typeof t === "string" && t.trim() !== "" && t.length <= 60 && !BAD_TITLE.test(t) ? t : null);
export const iconOf = (i) => (typeof i === "string" && i.length <= 100 && ICON.test(i) ? i : null);

/** The number an entry gets when nothing says what is right behind it: far from every other's, of this load and of the ones
 * before it, whose entries may still be in the history. The entries that follow count from it. */
let base = 0;
const newBase = () => (base = Math.max(base + 1_000, Date.now() * 1_000));

/** What is wrong with a devui:route of the frame, or null. A title or an icon out of shape is only none (§3.2). */
export function badRoute(m) {
  const extra = Object.keys(m).filter((k) => !KEYS.includes(k));
  const missing = KEYS.filter((k) => !(k in m));
  if (extra.length) return `campo a mais: ${extra.join(", ")}`;
  if (missing.length) return `falta: ${missing.join(", ")}`;
  if (m.v !== 1) return `v = ${JSON.stringify(m.v)}, não 1`;
  if (!Number.isInteger(m.n) || m.n < 1 || m.n > 2 ** 31) return "n não é inteiro de 1 a 2³¹";
  if (!["push", "replace", "back"].includes(m.mode)) return `mode ${JSON.stringify(m.mode)} desconhecido`;
  if (!isRoute(m.route)) return `rota fora da forma: ${JSON.stringify(m.route)?.slice(0, 80)}`;
  return null;
}

/**
 * @param {{ window?: Window, url?: boolean, active?: () => boolean | undefined, now?: () => number, log?: (text: string) => void }} o
 *   `url`: the route also goes in the address, as `#r=` (a device's page); without it only in history.state (the guest's
 *   link and the vault mode).
 */
export function createRouteHost(o = {}) {
  const w = o.window ?? globalThis.window;
  const now = o.now ?? Date.now;
  const log = o.log ?? (() => {});
  const active = o.active ?? (() => w.navigator?.userActivation?.isActive);
  /** The number of the last devui:route processed. */
  let seen = 0;
  let send = null;
  let waiting = [];
  /** A history.go() on its way: the step it serves, the entry it should reach, whether another popstate crossed it. */
  let travel = null;
  /** The one given up: how many steps it takes, and until when it may still land. */
  let late = null;
  let retry = null;
  let backAt = -Infinity;
  let pushes = [];
  const known = new Map();
  /** The entries whose last replace the browser refused, by number: each is written when it can be, never forgotten. */
  const owed = new Map();
  const forget = (from) => {
    for (const map of [known, owed]) for (const k of [...map.keys()]) if (k >= from) map.delete(k);
  };

  const fromUrl = () => {
    const kv = o.url ? w.location.hash.slice(1).split("&").find((x) => x.startsWith("r=")) : undefined;
    return isRoute(kv?.slice(2)) ? kv.slice(2) : "/";
  };
  const read = () => {
    const e = w.history.state?.tf;
    if (typeof e !== "object" || e === null || !Number.isInteger(e.i) || !isRoute(e.route) || !Array.isArray(e.trail) || !e.trail.every(isRoute)) return null;
    return { i: e.i, route: e.route, title: titleOf(e.title), icon: iconOf(e.icon), trail: e.trail };
  };
  const learn = (e) => {
    const first = e.i - e.trail.length;
    e.trail = e.trail.map((r, k) => known.get(first + k) ?? r);
    e.trail.forEach((r, k) => known.set(first + k, r));
    known.set(e.i, e.route);
    return e;
  };
  /** Writes `e` as the current entry, or as a new one, once the current one owes nothing; false when the browser refused. */
  const write = (e, push) => {
    if (push && owed.has(at.i) && !write(at, false)) return false;
    clearTimeout(retry);
    const url = o.url ? w.location.pathname + w.location.search + (e.route === "/" ? "" : `#r=${e.route}`) : undefined;
    try {
      // what others keep in the state of this entry stays
      w.history[push ? "pushState" : "replaceState"]({ ...(push ? {} : w.history.state), tf: e }, "", url);
      if (!push) owed.delete(e.i);
      return true;
    } catch {
      if (push) return false;
      owed.set(e.i, e);
      retry = setTimeout(() => write(at, false), RETRY_MS);
      return false;
    }
  };

  let at = read();
  if (at) learn(at);
  else write((at = learn({ i: newBase(), route: fromUrl(), title: null, icon: null, trail: [] })), false);

  /** The current step: the one a history.go() is taking the page to, when there is one. */
  const step = () => travel?.m ?? at;
  const tell = () => send?.({ type: "devui:route", v: 1, seen, route: step().route });

  const replace = (m) => {
    at = learn({ ...at, route: m.route, title: titleOf(m.title), icon: iconOf(m.icon) });
    known.set(at.i, at.route);
    write(at, false);
  };
  const push = (m) => {
    const t = now();
    pushes = pushes.filter((p) => t - p < PUSH_WINDOW_MS);
    const why = active() === false ? "sem gesto do usuário" : t - backAt < AFTER_BACK_MS ? "logo depois de um voltar" : pushes.length >= PUSH_MAX ? `mais de ${PUSH_MAX} passos em ${PUSH_WINDOW_MS / 1000} s` : null;
    if (why) {
      log(`devui:route ${m.route}: push virou replace (${why})`);
      return replace(m);
    }
    const e = { i: at.i + 1, route: m.route, title: titleOf(m.title), icon: iconOf(m.icon), trail: [...at.trail, at.route].slice(-TRAIL_MAX) };
    if (!write(e, true)) return replace(m);
    pushes.push(t);
    forget(at.i + 1);
    at = learn(e);
  };

  const arrive = () => {
    const m = travel.m;
    clearTimeout(travel.timer);
    travel = null;
    replace(m); // the route is already this one, unless the entry was another's; the name and the icon are the new ones
    tell(); // a page that opened its port meanwhile
    drain();
  };
  /** Another's arrival: from wherever the page is now (the entry may be ahead), once more. None, or for the second time:
   * the current entry becomes it. */
  const settle = () => {
    const { m, i, again, crossed, d } = travel;
    travel = null;
    if (crossed && !again && known.get(i) === m.route) go(m, i, true);
    else {
      replace(m);
      if (!crossed) late = { d, until: now() + LATE_MS };
    }
    if (!travel) {
      tell();
      drain();
    }
  };
  function go(m, i, again) {
    late = null;
    travel = { m, i, again, crossed: false, d: i - at.i, timer: setTimeout(settle, TRAVEL_MS) };
    w.history.go(travel.d);
  }
  const back = (m) => {
    const k = m.route === at.route ? -1 : at.trail.lastIndexOf(m.route);
    if (k < 0) replace(m);
    else go(m, at.i + k - at.trail.length, false);
  };

  function drain() {
    while (waiting.length > 0 && !travel) {
      const m = waiting.shift();
      seen = m.n;
      if (m.mode === "back") back(m);
      else if (m.mode === "push" && m.route !== at.route) push(m);
      else replace(m);
    }
  }

  const onPop = () => {
    clearTimeout(retry);
    const from = at;
    const found = read();
    const debt = owed.get(found?.i);
    const e = debt ?? found;
    const kept = e?.trail.join();
    if (e) at = learn(e);
    else {
      // an entry that is not ours: an address typed with another #r=, always right after the current one
      at = { i: at.i + 1, route: o.url ? fromUrl() : at.route, title: null, icon: null, trail: [...at.trail, at.route].slice(-TRAIL_MAX) };
      forget(at.i);
      learn(at);
    }
    if (debt || kept !== at.trail.join()) write(at, false);
    if (!travel) {
      const ours = late && at.i - from.i === late.d && now() < late.until;
      if (!ours) backAt = now();
      else {
        late = null;
        // the page went elsewhere after it was given up: back to that step
        if (at.route !== from.route) return go(from, from.i, false);
      }
      return tell();
    }
    if (at.i === travel.i) return arrive();
    // the user's own back crossed ours, which is still on its way: it must not be asked twice
    clearTimeout(travel.timer);
    travel.crossed = true;
    travel.timer = setTimeout(settle, CROSS_MS);
  };
  w.addEventListener("popstate", onPop);

  return {
    /** The current step: its route, name and icon. */
    current: () => ({ route: step().route, title: titleOf(step().title), icon: iconOf(step().icon) }),
    /** The frame's fragment: `route=` only when there is one. */
    fragment: () => (step().route === "/" ? "" : `route=${encodeURIComponent(step().route)}`),
    /** The frame got its port (after devui:vault and devui:user, in the vault mode): the announcement. What the port
     * before it left waiting goes: a live page sends its route again, and one that reloaded itself did not say it. */
    open(post) {
      send = post;
      waiting = [];
      tell();
    },
    /** A devui:route of the frame, already checked by badRoute(). */
    receive(m) {
      waiting.push(m);
      drain();
    },
    close() {
      w.removeEventListener("popstate", onPop);
      clearTimeout(retry);
      clearTimeout(travel?.timer);
      send = null;
    },
  };
}
