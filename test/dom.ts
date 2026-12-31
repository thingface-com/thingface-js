// The least of a document the page's attributes need (src/bind.ts): elements with attributes, events heard by the document in
// the capture, a MutationObserver, and an HTML of plain tags. An input keeps its value as a browser does: a slider takes no
// text, and the attributes min and max say its ends.

type Init = { type: string; target: El; prevented: boolean };
type Listener = (e: Event) => void;
interface Options { childList?: boolean; subtree?: boolean; attributes?: boolean; attributeFilter?: string[] }
interface Record_ { type: "attributes" | "childList"; target: El | Doc; addedNodes: (El | object)[]; removedNodes: (El | object)[] }

const matches = (el: El, selector: string): boolean =>
  selector.split(",").some((s) => {
    const m = /^([a-z]*)(?:\[([\w-]+)\])?$/.exec(s.trim());
    if (!m?.[0]) throw new Error(`seletor que o DOM do teste não conhece: ${s}`);
    return (!m[1] || el.tagName === m[1].toUpperCase()) && (!m[2] || el.hasAttribute(m[2]));
  });

export class El {
  readonly tagName: string;
  readonly doc: Doc;
  parent: El | Doc | null = null;
  readonly children: El[] = [];
  #attrs = new Map<string, string>();
  #text = "";
  #value: string | null = null;
  #checked = false;
  hidden = false;
  /** Only what a browser gives it has it at all (`"disabled" in el`). */
  declare disabled?: boolean;
  readonly style: { cssText?: string } = {};
  /** How many times the text was written. */
  writes = 0;
  constructor(doc: Doc, tag: string) {
    this.doc = doc;
    this.tagName = tag.toUpperCase();
    if (/^(INPUT|SELECT|TEXTAREA|BUTTON)$/.test(this.tagName)) this.disabled = false;
  }
  get checked(): boolean {
    return this.#checked;
  }
  /** A radio checked unchecks the others of its name, as in a browser. */
  set checked(v: boolean) {
    const name = this.type === "radio" && v ? this.getAttribute("name") : null;
    if (name) for (const e of this.doc.querySelectorAll("[name]")) if (e.type === "radio" && e.getAttribute("name") === name) e.#checked = false;
    this.#checked = v;
  }
  getAttribute = (k: string): string | null => this.#attrs.get(k) ?? null;
  hasAttribute = (k: string): boolean => this.#attrs.has(k);
  getAttributeNames = (): string[] => [...this.#attrs.keys()];
  setAttribute(k: string, v: string): void {
    this.#attrs.set(k, v);
    this.doc.mutated({ type: "attributes", target: this, addedNodes: [], removedNodes: [] }, k);
  }
  removeAttribute(k: string): void {
    this.#attrs.delete(k);
    this.doc.mutated({ type: "attributes", target: this, addedNodes: [], removedNodes: [] }, k);
  }
  get id(): string {
    return this.getAttribute("id") ?? "";
  }
  get type(): string {
    return this.getAttribute("type") ?? (this.tagName === "INPUT" ? "text" : "");
  }
  get options(): El[] | undefined {
    return this.tagName === "SELECT" ? this.children : undefined;
  }
  get value(): string {
    if (!/^(INPUT|SELECT|TEXTAREA|BUTTON|OPTION)$/.test(this.tagName)) return undefined as unknown as string; // as in a browser
    return this.#value ?? this.getAttribute("value") ?? (this.type === "range" ? "50" : "");
  }
  set value(v: string) {
    if (this.type === "range") {
      const n = Number(v);
      if (v === "" || Number.isNaN(n)) throw new Error("um controle deslizante não tem valor vazio");
      this.#value = String(Math.min(Number(this.getAttribute("max") ?? 100), Math.max(Number(this.getAttribute("min") ?? 0), n)));
    } else this.#value = v;
  }
  get textContent(): string {
    return this.#text + this.children.map((c) => c.textContent).join("");
  }
  set textContent(s: string) {
    this.writes++;
    this.children.length = 0;
    this.#text = s;
    this.doc.mutated({ type: "childList", target: this, addedNodes: [{}], removedNodes: [] });
  }
  set innerHTML(_: string) {
    throw new Error("innerHTML");
  }
  get isConnected(): boolean {
    let n: El | Doc | null = this;
    while (n instanceof El) n = n.parent;
    return n !== null;
  }
  append(...els: El[]): void {
    for (const e of els) {
      e.remove();
      e.parent = this;
      this.children.push(e);
      this.doc.mutated({ type: "childList", target: this, addedNodes: [e], removedNodes: [] });
    }
  }
  remove(): void {
    const p = this.parent;
    if (!p) return;
    p.children.splice(p.children.indexOf(this), 1);
    this.parent = null;
    this.doc.mutated({ type: "childList", target: p, addedNodes: [], removedNodes: [this] });
  }
  matches = (s: string): boolean => matches(this, s);
  closest(s: string): El | null {
    let n: El | Doc | null = this;
    while (n instanceof El && !matches(n, s)) n = n.parent;
    return n instanceof El ? n : null;
  }
  querySelectorAll(s: string): El[] {
    return this.children.flatMap((c) => [...(matches(c, s) ? [c] : []), ...c.querySelectorAll(s)]);
  }
  querySelector = (s: string): El | null => this.querySelectorAll(s)[0] ?? null;

  dispatchEvent(e: CustomEvent): boolean {
    return e.bubbles && this.isConnected ? this.doc.fire(e.type, this, { detail: e.detail }) : true;
  }

  // What the person does.

  fire(type: string, more: object = {}): boolean {
    return this.doc.fire(type, this, more);
  }
  click(): boolean {
    if (this.disabled) return false;
    if (this.type === "checkbox") {
      this.checked = !this.checked;
      this.fire("input");
      this.fire("change");
    }
    return this.fire("click");
  }
  /** Moves a control, or types in it, without letting it go. */
  move(v: string): void {
    this.value = v;
    this.fire("input");
  }
  /** Moves it, and lets it go. */
  set(v: string): void {
    this.move(v);
    this.fire("change");
  }
}

export class Doc {
  hidden = false;
  readonly children: El[] = [];
  readonly body: El;
  readonly documentElement = { lang: "" };
  #on = new Map<string, Set<Listener>>();
  #observers = new Set<{ options: Options; records: Record_[]; call: () => void }>();
  readonly defaultView: { MutationObserver: unknown };
  constructor(html = "") {
    const doc = this;
    this.defaultView = {
      MutationObserver: class {
        #fn: (l: Record_[]) => void;
        #o: { options: Options; records: Record_[]; call: () => void } | null = null;
        constructor(fn: (l: Record_[]) => void) {
          this.#fn = fn;
        }
        observe(_target: unknown, options: Options): void {
          const o = { options, records: [] as Record_[], call: () => this.#fn(o.records.splice(0)) };
          doc.#observers.add((this.#o = o));
        }
        disconnect(): void {
          if (this.#o) doc.#observers.delete(this.#o);
        }
      },
    };
    this.body = new El(this, "body");
    this.body.parent = this;
    this.children.push(this.body);
    this.body.append(...this.parse(html));
  }
  /** Elements of an HTML with plain tags. */
  parse(html: string): El[] {
    const root = new El(this, "root");
    let at = root;
    for (const m of html.matchAll(/<(\/?)([a-z]+)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*>|([^<]+)/g)) {
      const [, close, tag, attrs, text] = m;
      if (text !== undefined) {
        if (text.trim() && at !== root) at.textContent = text;
      } else if (close) at = at.parent as El;
      else {
        const e = new El(this, tag as string);
        for (const [, k, v] of (attrs ?? "").matchAll(/([\w-]+)(?:="([^"]*)")?/g)) e.setAttribute(k as string, v ?? "");
        if (e.hasAttribute("checked")) e.checked = true;
        if (e.hasAttribute("hidden")) e.hidden = true;
        at.append(e);
        if (!/^(input|meta|br)$/.test(tag as string)) at = e;
      }
    }
    return root.children.splice(0).map((e) => ((e.parent = null), e));
  }
  mutated(r: Record_, attribute?: string): void {
    for (const o of this.#observers) {
      const top = (n: El | Doc | null): boolean => (n instanceof El ? top(n.parent) : n !== null);
      if (!top(r.target)) continue;
      if (r.type === "attributes" ? !o.options.attributes || (o.options.attributeFilter && !o.options.attributeFilter.includes(attribute as string)) : !o.options.childList) continue;
      if (o.records.push(r) === 1) queueMicrotask(() => o.records.length && this.#observers.has(o) && o.call());
    }
  }
  addEventListener(type: string, fn: Listener): void {
    if (!this.#on.has(type)) this.#on.set(type, new Set());
    this.#on.get(type)?.add(fn);
  }
  removeEventListener(type: string, fn: Listener): void {
    this.#on.get(type)?.delete(fn);
  }
  /** How many MutationObserver there are. */
  get watching(): number {
    return this.#observers.size;
  }
  /** How many functions hear the clicks: one for each time the page is tied to a device. */
  get listeners(): number {
    return this.#on.get("click")?.size ?? 0;
  }
  /** False: someone stopped what the browser would do. */
  fire(type: string, target: El, more: object = {}): boolean {
    const e: Init & { preventDefault(): void } = { ...more, type, target, prevented: false, preventDefault: () => (e.prevented = true) };
    for (const fn of this.#on.get(type) ?? []) fn(e as unknown as Event);
    return !e.prevented;
  }
  querySelectorAll = (s: string): El[] => this.children.flatMap((c) => [...(matches(c, s) ? [c] : []), ...c.querySelectorAll(s)]);
  querySelector = (s: string): El | null => this.querySelectorAll(s)[0] ?? null;
  getElementById(id: string): El | null {
    return this.querySelectorAll("[id]").find((e) => e.id === id) ?? null;
  }
  createElement = (tag: string): El => new El(this, tag);
}
