/**
 * The attributes that tie a page to its device with no JavaScript (the proposal's §8.2), served at /_devui/bind.js and loaded
 * by thing.js only when the page has one of them: `tf`, `tf-true`, `tf-false`, `tf-action`, `tf-param-*`, `tf-live` and
 * `tf-device`. What enters and leaves the page later (React, another screen) is followed too.
 *
 * - The board owns the value. A control shows what the board published; while the person moves it, and until the answer to what
 *   it asked, it is the person's; then it is the board's again, whatever the answer was. The radios of a field are one control.
 * - What failed is told by the event `tf-error` of the element, which goes up the page: its `detail` is the error of
 *   `thing.set()` and of the actions, with `code`, `reason` and `field`.
 * - One request at a time for each control, with the last value; `tf-live` sends during the movement too, 3 a second at most.
 * - A control is locked with the board offline, before its state, and for who may not change it. A button too, and it leaves
 *   the page when the board is known not to have the action.
 * - Text goes as text: nothing here makes HTML out of a value.
 * - The events are heard in the document, so an element needs nothing put on it, and nothing taken from it when it leaves.
 */

import type { Device } from "./v1.ts";
import type { Core } from "./thing.ts";
import { INT, type Value } from "./schema.ts";

type Json = Record<string, unknown>;
/** The part of an input, of a select and of a button that is used here. */
type Control = HTMLElement & { value: string; checked: boolean; type: string; disabled: boolean; options?: ArrayLike<unknown> };

const BOUND = "[tf],[tf-action]";
/** The least time between two requests of a control with `tf-live`. */
const LIVE_MS = 334;

/** One element of the page. */
interface Bound {
  el: Control;
  core: Core;
  tf: string | null;
  action: string | null;
  /** The person changes it, and there is no `change` for it: an input, a select or a textarea with `tf`. */
  control: boolean;
  /** What the element had when it was found: shown while there is no value. */
  text: string;
  /** The attributes the author wrote, which are not touched. */
  own: ReadonlySet<string>;
  /** The person is moving it. */
  editing: boolean;
  /** A request of it waits for the answer; and what goes next. */
  flying: boolean;
  next: { v: unknown } | undefined;
  /** The last value asked for since the person took it. */
  last: { v: unknown } | undefined;
  /** When the last one went, and the timer of the next. */
  at: number;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/** The field of a path: `temperatura`, `lampada.intensidade`, or of an item of a list, `lampadas.56.intensidade`. */
interface Found {
  field: Value;
  list?: { name: string; at: string };
}
function find(core: Core, path: string): Found | null {
  for (const v of core.versions) {
    for (const f of v.screen) {
      if (f.name === path) return { field: f };
      if (f.type !== "list" || !path.startsWith(`${f.name}.`)) continue;
      const [at, name] = path.slice(f.name.length + 1).split(".") as [string, string?];
      const item = f.items.find((x) => x.name === name);
      if (item) return { field: item, list: { name: f.name, at } };
    }
  }
  return null;
}

/** The range of a number: the schema's, or its type's. */
function range(f: Value): [number, number] | null {
  const size = INT[f.type];
  if (!size) return f.more.min === undefined || f.more.max === undefined ? null : [Number(f.more.min), Number(f.more.max)];
  const top = 2 ** (8 * Math.abs(size) - (size < 0 ? 1 : 0)) - 1;
  const scale = f.type.startsWith("decimal") ? Number(f.extra) : 0;
  return [Number(f.more.min ?? (scale ? -top / scale : size < 0 ? -top - 1 : 0)), Number(f.more.max ?? top / (scale || 1))];
}

/** What a text of the page says, in the type of the field; none: null. */
function typed(f: Value, s: string): unknown {
  if (f.type === "text") return s;
  if (s.trim() === "") return null;
  // what is neither goes as it is, to be refused: never a false nobody wrote
  if (f.type === "bool") return s === "true" || (s === "false" ? false : s);
  return ["ipv4", "enum"].includes(f.type) ? s : Number(s.replace(",", "."));
}
const valueOf = (f: Value, el: Control): unknown => (el.type === "checkbox" ? el.checked : typed(f, el.value ?? el.textContent ?? ""));

let before: (() => void) | undefined;
/** The buttons that left the page, the board not having the action, and whether the page had hidden each by itself. */
const gone = new WeakMap<Element, boolean>();

/** @internal Ties the elements of `doc` to `things`, by alias (null: the only one there is), until `app` closes. A page that calls
 * connect() again has the last one. */
export function bind(doc: Document, things: ReadonlyMap<string | null, Core | null>, app: Device): void {
  before?.();
  const all = new Map<Element, Bound>();
  const told = new Set<string>();
  const say = (text: string): void => {
    if (told.has(text)) return;
    told.add(text);
    console.warn(text);
  };
  let tick: ReturnType<typeof setTimeout> | undefined;
  /** The sliders in the person's hand, by the finger. */
  const fingers = new Map<number, Element>();

  /** The device of an element; null: not linked, or not said which. */
  const coreOf = (el: Element): Core | null => {
    const only = things.size === 1 ? [...things][0] : undefined;
    if (only?.[0] === null) return only[1];
    const alias = el.closest("[tf-device]")?.getAttribute("tf-device") ?? only?.[0];
    if (alias === undefined) say(`tf: a página tem vários dispositivos: ponha tf-device="${[...things.keys()].join('" ou "')}" em volta do elemento.`);
    else if (!things.has(alias)) say(`tf-device="${alias}": o connect() desta página só tem ${[...things.keys()].join(", ")}.`);
    return (alias !== undefined && things.get(alias)) || null;
  };

  const add = (el: Element): void => {
    const was = all.get(el);
    const core = coreOf(el);
    const tf = el.getAttribute("tf");
    const action = el.getAttribute("tf-action");
    if (was && was.core === core && was.tf === tf && was.action === action) return show(was, core.state());
    drop(el);
    if (!core) {
      if ("disabled" in el) (el as Control).disabled = true;
      return;
    }
    const { name } = core.schema;
    if (tf !== null && !find(core, tf)) say(`tf="${tf}": o esquema ${name} não tem esse campo. Tem: ${core.newest.screen.map((f) => f.name).join(", ")}.`);
    if (action !== null && !core.versions.some((v) => v.actions.some((a) => a.name === action && a.to & 1))) {
      say(`tf-action="${action}": o esquema ${name} não tem essa action para a placa. Tem: ${core.newest.actions.filter((a) => a.to & 1).map((a) => a.name).join(", ")}.`);
    }
    const b: Bound = {
      el: el as Control, core, tf, action,
      control: tf !== null && /^(INPUT|SELECT|TEXTAREA)$/i.test(el.tagName),
      text: was?.text ?? el.textContent ?? "",
      own: was?.own ?? new Set(el.getAttributeNames()),
      editing: false, flying: false, next: undefined, last: undefined, at: 0, timer: undefined,
    };
    all.set(el, b);
    show(b, core.state());
  };
  const drop = (el: Element): void => {
    clearTimeout(all.get(el)?.timer);
    all.delete(el);
  };
  /** The elements of one control: the radios of a field, or the element alone. */
  const mates = (b: Bound): Bound[] => (b.el.type === "radio" ? [...all.values()].filter((x) => x.tf === b.tf && x.core === b.core && x.el.type === "radio") : [b]);
  const flying = (b: Bound): boolean => mates(b).some((x) => x.flying);
  /** In the person's hand, or with something still to go. */
  const held = (b: Bound): boolean => b.editing || !!b.next;
  const failed = (b: Bound, detail: unknown): void => void b.el.dispatchEvent(new CustomEvent("tf-error", { bubbles: true, detail }));

  // What the board says.

  const text = (b: Bound, f: Value, x: unknown): string => {
    if (typeof x === "boolean") {
      const [yes, no] = ["tf-true", "tf-false"].map((k) => b.el.getAttribute(k));
      return yes === null && no === null ? String(x) : ((x ? yes : no) ?? "");
    }
    if (typeof x === "number") {
      const n = f.type.startsWith("decimal") ? Math.round(Math.log10(Number(f.extra))) : undefined;
      const s = x.toLocaleString(app.user.locale ?? undefined, n === undefined ? {} : { minimumFractionDigits: n, maximumFractionDigits: n });
      const { unit } = f.more;
      return unit ? `${s}${unit === "%" ? "" : "\u00a0"}${String(unit)}` : s;
    }
    if (x instanceof Uint8Array) return Array.from(x, (y) => y.toString(16).padStart(2, "0")).join("");
    return Array.isArray(x) ? String(x.length) : String(x);
  };

  /** What the schema says of a control: its range, its step, its options. */
  const fit = (b: Bound, f: Value): void => {
    const { el } = b;
    const put = (k: string, v: string): void => {
      if (!b.own.has(k) && el.getAttribute(k) !== v) el.setAttribute(k, v);
    };
    if (el.type === "range" || el.type === "number") {
      const r = range(f);
      if (r) {
        put("min", String(r[0]));
        put("max", String(r[1]));
      }
      put("step", f.type === "float" ? "any" : f.type.startsWith("decimal") ? String(1 / Number(f.extra)) : "1");
    } else if (f.type === "text") put("maxlength", String(f.extra));
    else if (f.type === "enum" && el.options?.length === 0) {
      for (const x of f.extra as string[]) {
        const o = doc.createElement("option");
        o.value = o.textContent = x;
        el.append(o);
      }
    }
  };

  const show = (b: Bound, state: Json): void => {
    const { el, core, tf, action } = b;
    const found = tf === null ? null : find(core, tf);
    let locked = false;
    let lost = false;
    if (tf !== null) {
      // the state has every field; an item of a list may not be there
      const x = found && tf.split(".").reduce<unknown>((o, k) => (o as Json | null | undefined)?.[k], state);
      if (b.control) {
        locked = !(found && core.online && core.live && core.can(found.list?.name ?? tf));
        if (found) fit(b, found.field);
        if (locked) {
          // out of the person's hand, with nothing more to send; a field locked loses the focus with no event of it. What was
          // on its way fails by itself
          lost = held(b) && !flying(b);
          b.editing = false;
          b.next = undefined;
          clearTimeout(b.timer);
          b.timer = undefined;
        }
        // the browser unchecks a radio as another of its group is checked, and so would the board's value do to the person's
        if (locked || !(flying(b) || mates(b).some(held))) {
          const s = x === null || x === undefined ? "" : String(x);
          if (el.type === "checkbox") el.checked = x === true;
          else if (el.type === "radio") el.checked = s === el.value;
          // a slider has no empty: it stays where it is until the first value
          else if (el.value !== s && (s || el.type !== "range")) el.value = s;
        }
      } else {
        const s = !found || x === null || x === undefined ? b.text : text(b, found.field, x);
        if (el.textContent !== s) el.textContent = s;
      }
    }
    if (action !== null) {
      locked = b.flying || !core.online || !core.live || !core.can(action);
      // only this one hiding is ours: a button the page hides, or shows, by itself is the page's
      if (core.mode !== null && !core.has(action)) {
        if (!gone.has(el)) gone.set(el, !!el.hidden);
        el.hidden = true;
      } else if (gone.has(el)) {
        el.hidden = !!gone.get(el);
        gone.delete(el);
      }
    }
    if (action === null && !b.control) return;
    if ("disabled" in el) el.disabled = locked;
    else (el as HTMLElement).setAttribute("aria-disabled", String(locked));
    if (lost) failed(b, core.why());
  };

  const refresh = (core?: Core): void => {
    clearTimeout(tick);
    const states = new Map<Core, Json>();
    let counts = false;
    for (const b of [...all.values()]) {
      if (b.tf !== null) counts ||= !!find(b.core, b.tf)?.field.type.startsWith("count");
      if (core && b.core !== core) continue;
      if (!states.has(b.core)) states.set(b.core, b.core.state());
      show(b, states.get(b.core) as Json);
    }
    // a countdown and a countup go on by themselves
    if (counts) tick = setTimeout(refresh, 1000);
  };

  // What the person asks.

  const want = (b: Bound): void => {
    const f = b.tf === null ? null : find(b.core, b.tf);
    if (!f || (b.el.type === "radio" && !b.el.checked)) return;
    for (const x of mates(b)) x.next = undefined; // of a group, the last choice
    b.next = b.last = { v: valueOf(f.field, b.el) };
    go(b);
  };
  const go = (b: Bound): void => {
    if (flying(b) || b.timer || !b.next) return;
    const wait = b.el.hasAttribute("tf-live") ? b.at + LIVE_MS - Date.now() : 0;
    if (wait > 0) {
      b.timer = setTimeout(() => {
        b.timer = undefined;
        go(b);
      }, wait);
      return;
    }
    const { v } = b.next;
    const { name, at } = find(b.core, b.tf as string)?.list ?? {};
    const leaf = (b.tf as string).split(".").at(-1) as string;
    b.next = undefined;
    b.at = Date.now();
    ask(b, b.core.set(name === undefined ? { [b.tf as string]: v } : { [name]: { [at as string]: { [leaf]: v } } }), `tf="${b.tf}"`);
  };
  /** Until the answer; then the board's value, or what the person asked meanwhile. */
  const ask = (b: Bound, answer: Promise<unknown>, what: string): void => {
    b.flying = true;
    const end = (): void => {
      b.flying = false;
      for (const x of mates(b)) if (all.get(x.el) === x) go(x);
      refresh(b.core); // the others of a group of radios too
    };
    answer.then(end, (e: unknown) => {
      console.warn(`${what}: ${e instanceof Error ? e.message : String(e)}`);
      end();
      failed(b, e); // with the board's value back in the control
    });
  };

  const click = (e: Event): void => {
    const el = (e.target as Element | null)?.closest?.("[tf-action]");
    const b = el && all.get(el);
    if (!b || b.action === null) return;
    e.preventDefault(); // a button of a form would load the page again
    const { core, action } = b;
    if (b.flying || !core.online || !core.live || !core.can(action)) return;
    const params: Json = {};
    const def = core.def.actions.find((a) => a.name === action)?.params ?? [];
    for (const k of b.el.getAttributeNames()) {
      if (!k.startsWith("tf-param-")) continue;
      const name = k.slice(9);
      const s = b.el.getAttribute(k) ?? "";
      const f = def.find((x) => x.name === name);
      const from = s.startsWith("#") ? doc.getElementById(s.slice(1)) : null;
      if (!from && s.startsWith("#")) say(`${k}="${s}": não há elemento com esse id na página; o parâmetro vai com o próprio texto.`);
      params[name] = !f ? s : from ? valueOf(f, from as Control) : typed(f, s);
    }
    ask(b, core.act(action, params), `tf-action="${action}"`);
    show(b, core.state());
  };
  /** The person let it go; with no `change` by then, the value is the one there was. */
  const release = (el: Element): void => {
    setTimeout(() => {
      const b = all.get(el);
      if (!b?.editing) return;
      b.editing = false;
      show(b, b.core.state());
    }, 0);
  };
  const on: Record<string, (e: Event) => void> = {
    click,
    input: (e) => {
      const b = all.get(e.target as Element);
      if (!b?.control) return;
      if (!b.editing) b.last = undefined;
      b.editing = true;
      if (b.el.hasAttribute("tf-live")) want(b);
    },
    change: (e) => {
      const b = all.get(e.target as Element);
      if (!b?.control) return;
      b.editing = false;
      const f = find(b.core, b.tf as string);
      // with tf-live, the last value may be on its way, or there, already
      if (f && b.last && b.last.v === valueOf(f.field, b.el)) show(b, b.core.state());
      else want(b);
      b.last = undefined;
    },
    focusout: (e) => release(e.target as Element),
    pointerdown: (e) => {
      const b = all.get(e.target as Element);
      // the browser tells it of a locked one too, which nobody moves
      if (!b?.control || b.el.type !== "range" || b.el.disabled) return;
      fingers.set((e as PointerEvent).pointerId, b.el);
      b.editing = true;
      b.last = undefined;
    },
    pointerup: (e) => {
      const el = fingers.get((e as PointerEvent).pointerId);
      if (el) release(el);
      fingers.delete((e as PointerEvent).pointerId);
    },
  };
  on.pointercancel = on.pointerup as (e: Event) => void;

  // The page.

  const scan = (n: Node): void => {
    const el = n as Element;
    if (typeof el.querySelectorAll !== "function") return;
    if (el.matches?.(BOUND)) add(el);
    else drop(el);
    for (const x of el.querySelectorAll(BOUND)) add(x);
  };
  const Observer = (doc.defaultView as { MutationObserver?: typeof MutationObserver } | null)?.MutationObserver;
  const seen = Observer && new Observer((list) => {
    for (const m of list) for (const n of m.type === "attributes" ? [m.target] : m.addedNodes) scan(n);
    for (const el of [...all.keys()]) if (!el.isConnected) drop(el);
    refresh();
  });
  const offs = [...things.values()].flatMap((c) => {
    if (!c) return [];
    const fn = (): void => refresh(c);
    c.changes.add(fn);
    return [() => c.changes.delete(fn)];
  });
  // the language of the person: on a page of several devices, it is of the app alone
  offs.push(app.on("user", () => refresh()) as () => boolean);
  const stop = (): void => {
    if (before === stop) before = undefined;
    seen?.disconnect();
    clearTimeout(tick);
    for (const [k, fn] of Object.entries(on)) doc.removeEventListener(k, fn, true);
    for (const off of offs) off();
    for (const el of [...all.keys()]) drop(el);
  };
  before = stop;
  // before the page's own functions, which may stop the event
  for (const [k, fn] of Object.entries(on)) doc.addEventListener(k, fn, true);
  scan(doc);
  seen?.observe(doc, { childList: true, subtree: true, attributes: true, attributeFilter: ["tf", "tf-action", "tf-device", "tf-true", "tf-false"] });
  refresh();
  app.on("state", (s) => {
    if (s !== "closed") return;
    refresh(); // locked, for good
    stop();
  });
}
