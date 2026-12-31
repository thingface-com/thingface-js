/**
 * The device by its schema (contrato-2.md; the proposal's §8.1), served at /_devui/thing.js and loaded by v1.js only when
 * `connect()` gets the module `devui schema gen` writes. It makes, over the `Device` of always (`thing.tf`), the object the page
 * uses: `thing.state`, `thing.set()`, a method for each action, `thing.on`, `can()` and `history()`.
 *
 * What is decided here:
 * - A request goes out in the version of the board, which is known by its whole state in this connection: before it, the
 *   request waits, for up to 10 s, and only then its own deadline starts. With the board offline it fails at once.
 * - "Another schema" (the board changed and its state is still to come): written again once, when the page has that schema and
 *   what was asked for is in it.
 * - An action of `once`: the identifier is drawn at the call and the start of the board is the one known as it first goes out;
 *   `error.retry()` repeats with the same two, so the board never does it twice. Only "another schema" at the first attempt,
 *   which did nothing, takes the start the board is in now, by its state.
 * - A version the page does not have is asked to the cloud, as in contract.ts; only when the cloud has not got it, `outdated`.
 * - A board from before the schema goes by the page's adapter (`ThingAdapter`): its JSON becomes the same state, and its
 *   commands take the place of the requests. It knows neither the roles nor the ranges of the schema: they are checked here.
 * - The controls with an attribute of the page are locked until bind.ts takes them: by the schema's own module, which comes
 *   before the page's `load`, and from the first moment of this file for a schema with no such lock (`hold`).
 * - "Too large" said by the other side, of a request that left here, is the memory of the board then: `busy`.
 *
 * The bytes are schema.ts's. The binary messages, WANT_STATE and the cloud's clock come by the door v1.ts already has for the
 * contract's module (`Host`), so v1.ts has nothing of this. The attributes of the page (`tf="…"`) are bind.ts's.
 */

import type { ConnectOptions, Contract, ContractState, Device, DocLike, HistoryMeta, HistoryOptions, HistoryPoint, Message, ThingAdapter, ThingOptions } from "./v1.ts";
import type { Engine, Host, Listeners } from "./contract.ts";
import type { bind as Bind } from "./bind.ts";
import { allowed, Reader, SchemaError, wire, type Answer, type Code as SchemaCode, type Schema, type Value, type Version } from "./schema.ts";

type Json = Record<string, unknown>;
type Fn = (...a: never[]) => void;
const obj = (v: unknown): v is Json => typeof v === "object" && v !== null;
const own = (o: Json | undefined, k: string): unknown => (o && Object.hasOwn(o, k) ? o[k] : undefined);
/** The same, with each value by `leaf`. */
const each = (x: unknown, leaf: (y: unknown) => unknown): unknown =>
  Array.isArray(x) ? x.map((y) => each(y, leaf)) : obj(x) && !(x instanceof Uint8Array) ? Object.fromEntries(Object.entries(x).map(([k, y]) => [k, each(y, leaf)])) : leaf(x);
/** The request is of when it was made: what the page does to its object afterwards does not change it, nor its `retry()`. */
const copy = (x: unknown): Json => each(x, (y) => (y instanceof Uint8Array ? y.slice() : y)) as Json;
/** An infinite float is no value (contrato-2.md §1.2). */
const finite = (x: Json): Json => each(x, (y) => (y === Infinity || y === -Infinity ? null : y)) as Json;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** How long a request waits for the state, and the deadline of a change of the state. */
const WAIT_MS = 10_000;
/** The question for the whole state: this long after a loss, and then at each (contrato-1.md §3, §6). */
const ASK_FIRST_MS = 1_500;
const ASK_EVERY_MS = 3_000;
/** The cloud did not say whether it has a version: asked again after this, twice as much at each, up to. */
const LOOKUP_MS = 2_000;
const LOOKUP_MAX_MS = 60_000;
const MAX_LOOKUPS = 8;
/** The largest request a schema may have (contrato-2.md §1.6). */
const REQUEST_MAX = 4_000;

const BOARD = 1, FRONT = 2, PEOPLE = 1, OPERATOR = 2;
const ROLE = ["", "owner", "operator", "reader"];

/** The codes of the table "Os resultados" (the proposal's §9), and `adapter`: the page's adapter did not say what the board's
 * answer means. */
export type Code = SchemaCode | "offline" | "adapter";

/** What a request fails with. */
export class ThingError extends Error {
  readonly code: Code;
  /** With `refused`: the reason, by its name in the schema, when there is one. */
  readonly reason: string | undefined;
  /** With `invalid`: the field or the parameter. */
  readonly field: string | undefined;
  /** Of an action of `once`: the same call again, with no risk of being done twice. */
  retry?: () => Promise<Json>;
  constructor(code: Code, message: string, more: { reason?: string | undefined; field?: string | undefined; cause?: unknown } = {}) {
    super(message, { cause: more.cause });
    this.name = "ThingError";
    this.code = code;
    this.reason = more.reason;
    this.field = more.field;
  }
}

/** What the page asked: a change of the state, or an action (`name`). */
interface Job {
  name?: string;
  data: Json;
  /** Of `once`: drawn as it first goes out, and the start of the board then. */
  id?: Uint8Array;
  boot?: number;
  /** It went as a command of before the schema, which nothing keeps from being done twice. */
  old?: boolean;
}

/** What the type and the range of a value are, for who writes the page. */
function shape(f: Value): string {
  const { min, max } = f.more;
  const at = f.type === "text" || f.type === "bytes" ? `, até ${String(f.extra)} B` : f.type === "enum" ? `: ${(f.extra as unknown[]).join(", ")}` : "";
  return f.type + at + (min === undefined ? "" : `, de ${String(min)}`) + (max === undefined ? "" : `${min === undefined ? "," : ""} até ${String(max)}`);
}

/** `{"a.b": 1}` as `{a: {b: 1}}`, for the adapter to read one shape alone. */
function grouped(change: Json): Json {
  const out: Json = {};
  for (const [k, x] of Object.entries(change)) {
    const [a, b] = k.split(".") as [string, string?];
    if (b === undefined) out[a] = obj(x) && obj(own(out, a)) ? { ...(out[a] as Json), ...x } : x;
    else out[a] = { ...(own(out, a) as Json | undefined), [b]: x };
  }
  return out;
}

/** A module of the lib's own folder: four tries, each with an address of its own, since the browser may keep a failure. */
async function module<M>(given: (() => Promise<M>) | undefined, file: string): Promise<M | null> {
  for (let i = 0; ; i++) {
    try {
      return await (given?.() ?? (import(new URL(`${file}?${i}`, import.meta.url).href) as Promise<M>));
    } catch (e) {
      if (i > 2) {
        console.error(e);
        return null;
      }
    }
    await sleep(1000 * 2 ** i);
  }
}

/** The contract asked only for v1.ts to give the `Host`. */
const NONE: Contract = { name: "", versions: {} };
const waiting = new WeakMap<Device, (h: Host) => void>();

/** What v1.ts takes for the contract's module: hands the `Host` over, and goes on to the real one for a page that uses
 * `thing.tf.contract()` or `thing.tf.history()` by itself. */
function door(real: (() => Promise<{ Engine: typeof Engine }>) | undefined) {
  return class {
    #h: Host;
    #taps = new Set<(b: Uint8Array, at: number) => void>();
    #engine: Promise<Engine | null> | undefined;
    constructor(h: Host) {
      this.#h = h;
      h.tap((b, at) => {
        for (const fn of this.#taps) fn(b, at);
      });
      waiting.get(h.device)?.({ ...h, tap: (fn) => this.#taps.add(fn) });
    }
    #real(): Promise<Engine | null> {
      return (this.#engine ??= module(real, "contract.js").then((m) => {
        if (!m) this.#engine = undefined; // who asks later tries again
        return m && new m.Engine({ ...this.#h, tap: (fn) => this.#taps.add(fn) });
      }));
    }
    contract(c: Contract, state: ContractState, all: Listeners): void {
      if (c !== NONE) void this.#real().then((e) => e?.contract(c, state, all));
    }
    history(fields: string | readonly string[], o: HistoryOptions, fn: HistoryFn): () => void {
      return later(this.#h, this.#real(), fields, o, fn);
    }
  };
}

type HistoryFn = (points: HistoryPoint[], meta: HistoryMeta) => void;
/** The history by an engine still to come. */
function later(h: Host, engine: Promise<Engine | null>, fields: string | readonly string[], o: HistoryOptions, fn: HistoryFn): () => void {
  let on = true;
  let off: (() => void) | undefined;
  void engine.then((e) => {
    if (!on) return;
    if (e) off = e.history(fields, o, fn);
    else h.call(fn as Fn, [], { live: false, gap: null, error: new h.DevuiError("UNAVAILABLE") } satisfies HistoryMeta);
  });
  return () => {
    on = false;
    off?.();
  };
}

/** @internal One device by its schema: what `thing` and the attributes of the page use. */
export class Core {
  readonly dev: Device;
  readonly schema: Schema;
  readonly reader: Reader;
  /** The newest version the page has: what is shown while the board's is not known. */
  readonly newest: Version;
  /** How the board talks: a version of the schema, or JSON; null while it is not known. It stays as the board leaves. */
  mode: Version | "json" | null = null;
  /** Its state came in this connection: a request may go. */
  live = false;
  outdated = false;
  /** The page's functions, by name: `state`, `online`, `outdated`, and each action to the front. */
  readonly fns: Record<string, Fn | null> = Object.create(null) as Record<string, Fn | null>;
  /** Hears each change: of the state and of the connection. */
  readonly changes = new Set<() => void>();
  #h!: Host;
  #a: ThingAdapter | undefined;
  #real: (() => Promise<{ Engine: typeof Engine }>) | undefined;
  /** Each version, as data, by hash and number: also the ones the cloud gave. */
  #raw = new Map<string, Json>();
  #at = 0;
  #was = false;
  #waiters = new Set<{ go: () => void; no: (e: ThingError) => void }>();
  /** The requests on their way, by what ends each as the board leaves. */
  #flying = new Set<() => void>();
  #asking: ReturnType<typeof setTimeout> | undefined;
  #first: ReturnType<typeof setTimeout> | undefined;
  /** The last whole state was of a schema the page does not have: asking for another would bring the same. */
  #foreign = false;
  /** The board spoke binary: it takes the question for the whole state. */
  #binary = false;
  /** Of the search for a version: a newer whole state, or another connection, ends it. */
  #turn = 0;
  #looked = new Map<string, boolean>();
  #samples: ((b: Uint8Array, at: number) => void) | undefined;
  #engine: Promise<Engine | null> | undefined;

  constructor(dev: Device, schema: Schema, adapter: ThingAdapter | undefined, real: (() => Promise<{ Engine: typeof Engine }>) | undefined) {
    this.dev = dev;
    this.schema = schema;
    this.#a = adapter;
    this.#real = real;
    this.reader = new Reader(schema);
    const all = [...this.reader.versions.values()].sort((a, b) => b.v - a.v);
    if (!all[0]) throw new Error(`O esquema ${schema.name} não tem versão que esta página leia: gere o arquivo de novo com "devui schema gen".`);
    this.newest = all[0];
    for (const [v, d] of Object.entries(schema.versions)) this.#raw.set(`${d.hash.slice(0, 8)}-${v}`, { ...d, name: schema.name, version: Number(v) });
  }

  start(h: Host): void {
    this.#h = h;
    // what came before this module
    for (const [b, at] of h.tail) this.#feed(b, at);
    h.tap((b, at) => this.#feed(b, at));
    if (this.#a) this.dev.on("message", (m) => m instanceof ArrayBuffer || h.call(() => this.#json(m, Date.now(), true)));
    this.dev.on("state", () => this.#moved());
    this.#was = this.online;
    this.#moved();
  }

  get online(): boolean {
    return this.dev.state === "online";
  }

  /** The version of the board, with its actions; the newest of the page while it is not known, and for a board of before. */
  get def(): Version {
    return this.board && !this.old ? this.board : this.newest;
  }
  /** The version of the board, of either format; null for JSON, or while it is not known. */
  get board(): Version | null {
    return this.mode === "json" ? null : this.mode;
  }
  /** The board is of before the schema: its commands are the adapter's. */
  get old(): boolean {
    return this.mode === "json" || this.mode?.old === true;
  }

  /** Every version, the board's first. */
  get versions(): Version[] {
    return [...new Set([...(this.board ? [this.board] : []), this.newest, ...this.reader.versions.values()])];
  }

  /** What the version of the board has by that name: an action it takes, or a field the page may change. */
  #asked(name: string, v = this.def): { more: Json } | undefined {
    return v.actions.find((a) => a.name === name && a.to & BOARD) ?? v.settable.find((f) => f.name === name);
  }
  /** The board has it, by what is known of it. */
  has(name: string): boolean {
    const a = this.#asked(name);
    return a !== undefined && (!this.old || (this.def.settable.includes(a as Value) ? !!this.#a?.set : own(this.#a?.actions, name) !== undefined));
  }
  /** Why the person may not ask for it; "" when nothing is in the way. */
  #lacks(a: { more: Json } | undefined): string {
    if (!a) return "";
    const need = Number(a.more.set ?? a.more.role ?? OPERATOR);
    const { role, canSend } = this.dev.user;
    if (!(Number(a.more.from ?? PEOPLE) & PEOPLE)) return "o esquema só a aceita da API";
    const is = ROLE.indexOf(role);
    if (is < 1 || is > need) return `o esquema pede ${ROLE[need]}, e esta pessoa é ${role}`;
    return canSend ? "" : "esta página só pode ler";
  }
  can(name: string): boolean {
    return this.has(name) && !this.#lacks(this.#asked(name));
  }

  /** The state, never null: every field there is, null when it is not known. */
  state(): Json {
    const out = finite(this.reader.state() ?? {});
    for (const v of this.versions) {
      for (const f of v.screen) {
        const [a, b] = f.name.split(".") as [string, string?];
        const o = b === undefined ? out : (own(out, a) ?? (out[a] = {}));
        const k = b ?? a;
        // a group in one version may be a field in another
        if (obj(o) && own(o, k) === undefined) o[k] = null;
      }
    }
    return out;
  }

  // What comes.

  #call(name: string, ...args: unknown[]): void {
    const fn = this.fns[name];
    if (fn) this.#h.call(fn, ...args);
  }
  /** A function of the page put after what it tells happened hears it all the same. */
  replay(name: string): void {
    if (name === "state" && this.#at) this.#call(name, this.state());
    if (name === "online") this.#call(name, this.online);
    if (name === "outdated" && this.outdated) this.#call(name);
  }
  #told(): void {
    for (const fn of [...this.changes]) this.#h.call(fn);
  }
  #changed(at: number): void {
    this.#at = at;
    this.outdated = false;
    this.#call("state", this.state());
    this.#told();
  }
  /** The state of the board came in this connection. */
  #alive(mode: Version | "json", at: number): void {
    this.mode = mode;
    this.live = true;
    clearTimeout(this.#first);
    this.#changed(at);
    for (const w of [...this.#waiters]) w.go();
  }

  #feed(b: Uint8Array, at: number): void {
    const x = this.reader.emitted(b);
    if (x) return this.#call(x.name, finite(x.params));
    const kind = this.reader.read(b, at);
    if (kind === "refused") return;
    this.#binary = true;
    if (kind === "missed") {
      if (!this.#foreign) this.#asking ??= setTimeout(this.#question, ASK_FIRST_MS);
      return;
    }
    this.#quiet();
    this.#foreign = kind === "outdated";
    if (this.#foreign) {
      this.live = false;
      void this.#lookup(() => this.#feed(b, at));
      return;
    }
    this.#turn++; // no older one is waiting for its version any more
    const v = this.reader.cur as Version;
    // the history has a reader of its own (contract.ts), which knows no list: for it, each sample goes as a whole state with the
    // fields of the history alone
    if (this.#samples && (b[0] as number) & 2) {
      const end = 11 + (b[9] as number) + 256 * (b[10] as number);
      this.#samples(Uint8Array.from([0xd7, ...b.subarray(1, end + 4), ...v.mark, ...wire(this.reader.boot, 4), 30, 0]), at);
    }
    this.#alive(v, at);
  }

  /** The state the cloud kept: shown while nothing newer came, and no request goes by it. */
  #kept(): void {
    const k = this.dev.lastKnown;
    const at = k ? k.at - this.#h.skew() : 0;
    if (!k || this.live || at <= this.#at + 1000) return;
    if (!(k.data instanceof ArrayBuffer)) return this.#h.call(() => this.#json(k.data, at, false));
    const kind = this.reader.read(new Uint8Array(k.data), at);
    this.reader.reset(); // no change follows it
    if (kind === "whole") this.#changed(at);
    else if (kind === "outdated") void this.#lookup(() => this.#kept());
  }

  /** A message in JSON, by the adapter. */
  #json(m: Message, at: number, live: boolean): void {
    const a = this.#a;
    // a board of the schema that still sends JSON, for the pages of before: its own state and actions are here already
    if (!a || (this.live && !this.old)) return;
    const [name, params] = (live && a.event?.(m)) || [];
    if (name !== undefined) this.#call(name, params ?? {});
    if (this.live && this.mode !== "json") return; // of format 1: the state is the contract's
    const s = a.state?.(m);
    if (!obj(s)) return;
    this.reader.take(this.newest, s, at);
    if (live) this.#alive("json", at);
    else this.#changed(at);
  }

  /** The connection, or the board, came or went. */
  #moved(): void {
    const on = this.online;
    clearTimeout(this.#first);
    if (on) {
      this.#kept();
      // no state so far: a board of before, that only tells it when it changes, or when asked
      if (this.#a && !this.live) this.#first = setTimeout(() => this.#h.call(() => this.#older()), ASK_FIRST_MS);
    } else {
      this.live = this.#foreign = false;
      this.#turn++;
      this.#quiet();
      this.reader.reset();
      this.#kept();
      for (const w of [...this.#waiters]) w.no(this.#offline());
      for (const no of this.#flying) no();
    }
    if (on !== this.#was) this.#call("online", (this.#was = on));
    this.#told();
  }

  #older(): void {
    const { ask, state } = this.#a as ThingAdapter;
    if (ask !== undefined) {
      const turn = this.#turn;
      this.dev.request(ask).then((m) => this.#h.call(() => this.#json(m, Date.now(), true)), () => {
        // lost: asked again, in this same connection
        if (turn === this.#turn && this.online && !this.live && this.dev.user.canSend) this.#first = setTimeout(() => this.#h.call(() => this.#older()), ASK_EVERY_MS);
      });
    }
    const k = this.dev.lastKnown;
    if (state && k && !(k.data instanceof ArrayBuffer) && state.call(this.#a, k.data)) this.#alive("json", this.#at);
  }

  /** Asks for the whole state: who may send, with the message the SDK keeps for itself; who may not, through the relay. A reader
   * whose actions the board takes may not send this one. */
  #question = (): void => {
    const { user } = this.dev;
    if (user.canSend && user.role !== "reader") this.dev.send(new Uint8Array([0xdf])).catch(() => {});
    else this.#h.want();
    this.#asking = setTimeout(this.#question, ASK_EVERY_MS);
  };
  #quiet(): void {
    clearTimeout(this.#asking);
    this.#asking = undefined;
  }

  /** The version the page does not have, by the cloud (contrato-1.md §8). With no answer from it, nothing is said of the version:
   * asked again later. */
  async #lookup(found: () => void): Promise<void> {
    const { v, hash } = this.reader.unknown as { v: number; hash: string };
    const key = `${hash}-${v}`;
    const turn = ++this.#turn;
    for (let i = 0; turn === this.#turn; i++) {
      if (!this.#looked.has(key)) {
        if (this.dev.transport === "local" || this.#looked.size >= MAX_LOOKUPS) this.#looked.set(key, false);
        else {
          try {
            const r = await (this.#h.opts.fetch ?? fetch)(`/_devui/contract/${key}.json`, {});
            const d = r.ok ? await r.json() : null;
            if (r.ok || r.status === 404) {
              // the address has 8 digits of the hash: the whole one, the number and the name are to match
              const ok = obj(d) && d.name === this.schema.name && d.version === v && /^[0-9a-f]{64}$/.test(String(d.hash)) && String(d.hash).startsWith(hash) && this.reader.add(v, d);
              if (ok) this.#raw.set(key, d);
              this.#looked.set(key, ok);
            }
          } catch {
            // the network
          }
        }
      }
      if (turn !== this.#turn) return;
      const ok = this.#looked.get(key);
      if (ok) return found();
      if (ok === false) return this.#old();
      await sleep(Math.min(LOOKUP_MAX_MS, LOOKUP_MS * 2 ** i));
    }
  }

  #old(): void {
    for (const w of [...this.#waiters]) w.no(this.#other());
    if (this.outdated) return;
    this.outdated = true;
    this.reader.forget();
    this.#call("outdated");
    this.#told();
  }

  // What goes.

  /** Why nothing may go now: the connection, or the version of the board. */
  why(): ThingError {
    return this.online ? this.#other() : this.#offline();
  }
  #offline = (): ThingError =>
    new ThingError("offline", this.dev.state === "offline" ? "A placa está desligada ou sem rede. Nada foi enviado." : `Esta página está sem conexão com a nuvem${this.dev.closeReason ? ` (${this.dev.closeReason}): abra-a de novo` : ""}. Nada foi enviado.`);
  #other = (): ThingError =>
    new ThingError("outdated", `A placa usa uma versão do esquema ${this.schema.name} que esta página não tem. Gere os arquivos de novo com "devui schema gen" e publique a página, ou grave a placa.`);

  /** Until the board's state came in this connection: it says the version to write in, and the start `once` is for. */
  #ready(): Promise<void> {
    if (!this.online) return Promise.reject(this.#offline());
    if (this.live) return Promise.resolve();
    if (this.outdated) return Promise.reject(this.#other());
    // a board that speaks the schema and whose whole state did not come
    if (this.#binary && !this.#foreign) this.#asking ??= setTimeout(this.#question, ASK_FIRST_MS);
    return new Promise((resolve, reject) => {
      const end = (fn: () => void): void => {
        clearTimeout(t);
        this.#waiters.delete(w);
        fn();
      };
      const w = { go: () => end(resolve), no: (e: ThingError) => end(() => reject(e)) };
      const t = setTimeout(() => w.no(new ThingError("timeout", `A placa não mandou o estado em ${WAIT_MS / 1000} s. Nada foi enviado. Confira se o firmware usa o esquema ${this.schema.name}; para uma placa de antes dele, passe um "adapter" ao connect().`)), WAIT_MS);
      this.#waiters.add(w);
    });
  }

  set(change: Json): Promise<void> {
    return this.#run({ data: copy(change ?? {}) }).then(() => undefined);
  }
  act(name: string, params: Json = {}): Promise<Json> {
    return this.#run({ name, data: copy(params) });
  }

  async #run(job: Job): Promise<Json> {
    try {
      await this.#ready();
      return await (this.old ? this.#command(job) : this.#send(job, this.mode as Version, true));
    } catch (e) {
      const x = this.#error(e, job);
      if (x instanceof ThingError && !job.old && job.name !== undefined && this.#asked(job.name)?.more.once) x.retry = () => this.#run(job);
      throw x;
    }
  }

  /** The person may ask for all of it. */
  #allow(job: Job, v: Version): void {
    const asked = job.name === undefined ? Object.keys(job.data).flatMap((k) => this.#within(v, k, job.data[k])) : [job.name];
    for (const n of asked) {
      const lacks = this.#lacks(this.#asked(n, v));
      if (lacks) throw this.#role(n, lacks);
    }
  }

  /** The answer, or the fall of the board: what came by a connection that ended is never answered (contrato-2.md §4.1), and to
   * wait for the deadline would hold the control, or the button, with the board already back. */
  #answer<T>(job: Job, answer: Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const no = (): void => reject(this.#fell(job));
      this.#flying.add(no);
      void answer.then(resolve, reject).then(() => this.#flying.delete(no));
    });
  }

  async #send(job: Job, v: Version, again: boolean): Promise<Json> {
    const more = v.actions.find((a) => a.name === job.name)?.more ?? {};
    this.#allow(job, v);
    const first = !job.id;
    let once;
    if (more.once) once = { id: (job.id ??= crypto.getRandomValues(new Uint8Array(8))), boot: (job.boot ??= this.reader.boot) };
    const bytes = job.name === undefined ? v.set(job.data) : v.action(job.name, job.data, once);
    // A request over the board's own limit is refused in the call itself, by v1.ts: that promise is born rejected, and its
    // `catch` runs before the microtask below. A 4413 that comes later is of a board with no memory for the pieces now.
    let left = false;
    const asked = this.dev.request(bytes, { timeout: Number(more.timeout ?? WAIT_MS) }).catch((e: { code?: unknown }) => {
      throw left && e.code === "TOO_LARGE" && bytes.length <= REQUEST_MAX ? this.#refusal("busy", job, {}, v) : e;
    });
    queueMicrotask(() => (left = true));
    const m = await this.#answer(job, asked);
    const r: Answer | null = m instanceof ArrayBuffer ? v.reply(new Uint8Array(m), job.name) : null;
    // an answer that is not one: as with none
    if (!r) throw this.#silent(job);
    if (r.ok) return r.repeated ? { repeated: true } : finite(r.values);
    if (r.code === "outdated") {
      const other = this.reader.versions.get(`${r.hash}-${r.version}`);
      if (!again || !other || other === v) throw this.#other();
      if (more.once && first) {
        // the board started again, and nothing was done: its start now comes with its state
        delete job.boot;
        if (this.mode !== other) {
          this.live = false;
          await this.#ready();
          if (this.mode !== other) throw this.#other();
        }
      }
      try {
        return await this.#send(job, other, false);
      } catch (e) {
        throw e instanceof SchemaError ? this.#other() : e;
      }
    }
    throw this.#refusal(r.code, job, r, v);
  }
  /** The names of the fields in one key of a change. */
  #within(v: Version, k: string, x: unknown): string[] {
    return v.settable.some((f) => f.name === k) || !obj(x) ? [k] : Object.keys(x).map((g) => `${k}.${g}`);
  }

  /** To a board of before the schema: the adapter's command, after the very checks of the schema. */
  async #command(job: Job): Promise<Json> {
    const a = this.#a;
    const { name } = job;
    const v = this.newest;
    // it went by the schema, with no answer, and the board has other firmware since: a command would do it twice
    if (job.id) throw this.#refusal("restarted", job, {}, v);
    this.#allow(job, v);
    const data = name === undefined ? grouped(job.data) : job.data;
    if (name === undefined) v.set(data);
    else v.action(name, data, { id: new Uint8Array(8), boot: 0 });
    for (const f of name === undefined ? v.settable : (v.actions.find((x) => x.name === name)?.params ?? [])) {
      const [g, k] = (name === undefined ? f.name.split(".") : [f.name]) as [string, string?];
      const x = k === undefined ? own(data, g) : own(own(data, g) as Json | undefined, k);
      if (x !== undefined && !allowed(f, f.type === "list" ? Object.values(x as Json) : x)) throw new SchemaError("invalid", f.name);
    }
    const m = name === undefined ? a?.set?.(data) : (own(a?.actions, name) as ((p: Json) => Message) | undefined)?.call(a?.actions, data);
    if (m === undefined || m === null) {
      throw new ThingError("unsupported", `Esta placa é de antes do esquema: diga no "adapter" do connect() o comando que ela conhece para ${name ?? Object.keys(data).join(", ")}.`);
    }
    job.old = true;
    const timeout = Number(v.actions.find((x) => x.name === name)?.more.timeout ?? WAIT_MS);
    if (!a?.reply) {
      await this.#answer(job, this.dev.send(m, { ack: "device", timeout }));
      return {};
    }
    const r = await a.reply(await this.#answer(job, this.dev.request(m, { timeout })), name ?? null);
    if (r === false || typeof r === "string") throw this.#refusal("refused", job, { reason: r || undefined }, v);
    const list = Array.isArray(r);
    if (obj(r) && !list) return r;
    // `r.ok || r.why` with no why in the answer, or `r.ok || r.errors`: it may be a refusal, which must not show as done
    if (r !== true) {
      throw new ThingError("adapter", `O "reply" do adapter devolveu ${list ? "uma lista" : String(r)} para ${name ?? "a mudança"}: não se sabe se foi feito. Ele deve devolver true, ou um objeto, se a placa fez; false, ou um texto com o motivo, se ela recusou.`);
    }
    return {};
  }

  // The errors, each saying what to do.

  #role = (name: string, why: string): ThingError => new ThingError("role", `Sem permissão para ${name}: ${why}.`);
  #fell = (job: Job, cause?: unknown): ThingError => new ThingError("offline", `A conexão caiu durante ${job.name ?? "a mudança"}: não se sabe se foi feito.`, { cause });
  #silent = (job: Job, cause?: unknown): ThingError =>
    new ThingError("timeout", `Sem resposta da placa para ${job.name ?? "a mudança"}: não se sabe se foi feito. Mostre o estado (thing.state), não o que foi pedido.`, { cause });

  #refusal(code: Code, job: Job, more: { reason?: string | undefined; field?: string | undefined }, v: Version): ThingError {
    const what = job.name ?? "a mudança";
    const { reason, field } = more;
    if (code === "role") return this.#role(what, "a placa não a aceita deste papel, ou desta origem");
    if (code === "timeout") return new ThingError(code, `O prazo de ${what} venceu antes de a placa atender: nada foi feito. Pode tentar de novo.`);
    if (code === "invalid") {
      const f = (job.name === undefined ? v.settable : (v.actions.find((a) => a.name === job.name)?.params ?? [])).find((x) => x.name === field);
      const why = f ? `${field} aceita ${shape(f)}` : field === undefined ? "falta dizer o que mudar, ou o pedido está fora da forma do esquema" : `${field} não está no esquema${job.name === undefined ? ", ou a página não pode mudá-lo (falta \"set\")" : ""}`;
      return new ThingError(code, `Valor inválido em ${what}: ${why}.`, more);
    }
    const text: Partial<Record<Code, string>> = {
      refused: `A placa recusou ${what}${reason ? `: ${reason}` : ""}.`,
      busy: `A placa está ocupada e não fez ${what}: tente de novo em instantes.`,
      unsupported: `A placa não atende ${what}: a versão dela não tem essa action, ou falta a função no programa (thing.on.${what}).`,
      pending: `A placa ainda está fazendo ${what}, do pedido anterior: espere e use error.retry() para saber o resultado.`,
      restarted: `A placa reiniciou, e não se sabe se ${what} foi feito antes. Confira o estado e, se for o caso, chame de novo.`,
    };
    return new ThingError(code, text[code] ?? code, more);
  }

  /** Whatever a request failed with, as one of these; what the page's adapter throws goes as it is. */
  #error(e: unknown, job: Job): unknown {
    if (e instanceof SchemaError) return this.#refusal(e.code, job, { field: e.field }, this.def);
    if (!(e instanceof this.#h.DevuiError)) return e;
    if (e.code === "FORBIDDEN") return this.#role(job.name ?? "a mudança", "esta página só pode ler");
    if (e.code === "TIMEOUT") return this.#silent(job, e);
    if (e.code === "EXPIRED") return this.#refusal("timeout", job, {}, this.def);
    if (e.code === "RATE_LIMITED") return this.#refusal("busy", job, {}, this.def);
    if (e.code === "TOO_LARGE") return new ThingError("invalid", `O pedido de ${job.name ?? "mudança"} é maior do que esta placa recebe: mande menos de uma vez.`, { cause: e });
    return this.#fell(job, e);
  }

  /** The history: contract.ts's, by the fields of the history alone. */
  history(fields: string | readonly string[], o: HistoryOptions, fn: HistoryFn): () => void {
    this.#engine ??= module(this.#real, "contract.js").then((m) => {
      if (!m) {
        this.#engine = undefined;
        return null;
      }
      const { dev } = this;
      const h = this.#h;
      const only = (d: Json): Json => ({ ...d, fields: (d.fields as unknown[][]).filter((f) => Number(f[2]) & 2).map((f) => f.slice(0, 4)) });
      // the device without its kept state, which is not in this form
      const device = {
        lastKnown: null,
        devices: dev.devices,
        get state() {
          return dev.state;
        },
        get transport() {
          return dev.transport;
        },
        on: (ev: "state", f: () => void) => dev.on(ev, f),
      } as unknown as Device;
      const get = async (url: string) => {
        const d = this.#raw.get(/([0-9a-f]{8}-\d+)\.json$/.exec(url)?.[1] ?? "");
        return { ok: !!d, status: d ? 200 : 404, headers: { get: () => null }, json: async () => d && only(d) };
      };
      const e = new m.Engine({ ...h, device, root: h.root === h.device ? device : h.root, tail: [], tap: (f) => (this.#samples = f), opts: { ...h.opts, fetch: get } });
      const versions = Object.fromEntries([...this.#raw.values()].map((d) => [d.version, only(d)])) as unknown as Contract["versions"];
      e.contract({ name: this.schema.name, versions }, {} as ContractState, new Set());
      return e;
    });
    return later(this.#h, this.#engine, fields, o, fn);
  }
}

/** The page's `thing`. */
function thingOf(core: Core): object {
  const on: Json = {};
  const thing: Json = {
    tf: core.dev,
    on,
    set: (change: Json) => core.set(change),
    can: (name: string) => core.can(name),
    history: (fields: string | readonly string[], o: HistoryOptions, fn: HistoryFn) => core.history(fields, o, fn),
  };
  const groups = [thing, on];
  const put = (root: Json, name: string, d: PropertyDescriptor): void => {
    const [a, b] = name.split(".") as [string, string?];
    if (b !== undefined && !Object.hasOwn(root, a)) {
      Object.defineProperty(root, a, { value: {}, enumerable: true });
      groups.push(root[a] as Json);
    }
    const o = b === undefined ? root : root[a];
    // an action in one version and a group in another: the first one there stays, of the board's version or of the newest
    if (obj(o) && !Object.hasOwn(o, b ?? a)) Object.defineProperty(o, b ?? a, { enumerable: true, ...d });
  };
  const slot = (name: string): void =>
    put(on, name, {
      get: () => core.fns[name] ?? null,
      set: (fn: Fn | null) => {
        core.fns[name] = fn;
        queueMicrotask(() => fn && core.fns[name] === fn && core.replay(name));
      },
    });
  put(thing, "state", { get: () => core.state() });
  for (const name of ["state", "online", "outdated"]) slot(name);
  for (const v of core.versions) {
    for (const a of v.actions) {
      if (a.to & BOARD) put(thing, a.name, { value: (params?: Json) => core.act(a.name, params) });
      if (a.to & FRONT) slot(a.name);
    }
  }
  // the version the board talks in, null while it is not known: internal, of the "Testar" page of the platform (the relay's testar.html)
  Object.defineProperty(core.dev, "schema", { get: () => core.board });
  // a name that is not in the schema throws where it is written, instead of never being called
  for (const g of groups) Object.preventExtensions(g);
  return thing;
}

/** What has an attribute bind.ts reads. */
const BOUND = "[tf],[tf-action]";
interface Page extends DocLike {
  querySelectorAll(s: string): Iterable<HTMLInputElement>;
  activeElement?: unknown;
  body?: unknown;
  defaultView?: { MutationObserver?: typeof MutationObserver } | null;
  /** The lock of the schema's module (PAGE_HOLD of the SDK's devui_contract.py), while it is on: it ends it, and gives the control
   * that had the focus. Null: the page is tied, and a module that comes later locks nothing. */
  __tfHold?: (() => HTMLInputElement | undefined) | null;
}
type Cores = ReadonlyMap<string | null, Core | null>;

/** From the start of `connect()`, before there is a connection: loads bind.js when the page has, or comes to have, one of its
 * attributes, and locks what has them until it takes over. A control that moved with nobody to hear it would show a value the
 * board never got. What the person did is not kept to be sent later: before bind.js a slider does not even have the range of the
 * schema, and a gate would open when nobody expects it. The lock is the one bind.ts puts before the state (`disabled`). What
 * it gives ties the page to the devices; with none, it lets the page go. Where the schema's module has a lock on, that one stays
 * until the page is tied, whatever fails before: it also tells the person when that takes long. */
function hold(doc: Page | undefined, given: ThingOptions["bindModule"]): (things?: Cores, app?: Device) => void {
  if (!doc?.querySelectorAll) return () => {};
  let over = false;
  let bind: typeof Bind | undefined;
  let to: [Cores, Device] | undefined;
  /** The control that had the focus as it was locked, and when: it has it back, unless the person went elsewhere. */
  let focus: HTMLInputElement | undefined;
  let at = 0;
  let tries = 0;
  /** Until it comes, since without it the controls stay locked: again 1, 2, 4… s after a try that failed, up to 10, and 10 s
   * after one that says nothing, which may still come. The addresses are as in `module`. */
  const load = (): void => {
    if (over || bind) return;
    const i = tries++;
    const silent = setTimeout(load, WAIT_MS);
    (given?.() ?? (import(new URL(`bind.js?${i}`, import.meta.url).href) as Promise<{ bind: typeof Bind }>)).then((m) => {
      clearTimeout(silent);
      bind = m.bind;
      tie();
    }, (e) => {
      if (i === 3) console.error(e);
      clearTimeout(silent);
      if (tries === i + 1) setTimeout(load, Math.min(WAIT_MS, 1000 * 2 ** i)); // or the next one went already
    });
  };
  const lock = (): void => {
    for (const el of doc.querySelectorAll(BOUND)) {
      if (!tries) load();
      // a text of the page is no control
      if (doc.__tfHold || !el.matches("[tf-action],input,select,textarea")) continue;
      if (el === doc.activeElement) {
        focus = el;
        at = Date.now();
      }
      if ("disabled" in el) el.disabled = true;
      else (el as HTMLElement).setAttribute("aria-disabled", "true");
    }
  };
  const Observer = doc.defaultView?.MutationObserver;
  const o = Observer && new Observer(lock);
  const stop = (): void => {
    over = true;
    o?.disconnect();
  };
  const tie = (): void => {
    if (over || !bind || !to) return;
    stop();
    bind(doc as unknown as Document, ...to);
    const had = doc.__tfHold?.();
    doc.__tfHold = null;
    if (had) {
      focus = had;
      at = Date.now();
    }
    const back = (): void => {
      if (!focus || focus.disabled) return;
      if (doc.activeElement === doc.body && Date.now() - at < WAIT_MS) focus.focus({ preventScroll: true });
      focus = undefined;
    };
    back();
    for (const c of to[0].values()) c?.changes.add(back);
  };
  lock();
  o?.observe(doc as unknown as Node, { childList: true, subtree: true, attributes: true, attributeFilter: ["tf", "tf-action"] });
  return (things, app) => {
    if (!things || !app || app.state === "closed") return stop();
    app.on("state", (s) => s === "closed" && stop());
    to = [things, app];
    queueMicrotask(tie); // whatever goes wrong there is no failure of connect()
  };
}

/** @internal The door of v1.ts: `what` is a schema, or one for each alias. */
export async function open(what: object, opts: ThingOptions, connect: (o: ConnectOptions) => Promise<Device>): Promise<unknown> {
  const held = hold((opts.document ?? (globalThis as { document?: DocLike }).document) as Page | undefined, opts.bindModule);
  try {
    return await start(what, opts, connect, held);
  } catch (e) {
    held(); // the page may call connect() again
    throw e;
  }
}
async function start(what: object, opts: ThingOptions, connect: (o: ConnectOptions) => Promise<Device>, tie: ReturnType<typeof hold>): Promise<unknown> {
  const { adapter, contractModule: real } = opts;
  const app = await connect({ ...opts, contractModule: async () => ({ Engine: door(real) as unknown as typeof Engine }) });
  const make = async (dev: Device, schema: Schema, a: ThingAdapter | undefined): Promise<Core> => {
    const core = new Core(dev, schema, a, real);
    core.start(await new Promise<Host>((resolve) => {
      waiting.set(dev, resolve);
      dev.contract(NONE);
    }));
    return core;
  };
  const cores = new Map<string | null, Core | null>();
  const one = "format" in what && what.format === 2;
  const [alias] = app.devices;
  if (one && alias) {
    app.close();
    throw new Error(`Esta página tem vários dispositivos (${app.devices.join(", ")}): diga o esquema de cada um, connect({ ${alias}: esquema }).`);
  }
  if (one) cores.set(null, await make(app, what as Schema, adapter as ThingAdapter | undefined));
  else {
    for (const [alias, schema] of Object.entries(what as Record<string, Schema>)) {
      const dev = app.device(alias);
      cores.set(alias, dev && (await make(dev, schema, own(adapter as Json | undefined, alias) as ThingAdapter | undefined)));
    }
  }
  const things = [...cores].map(([alias, c]) => [alias, c && thingOf(c)] as const);
  tie(cores, app);
  return one ? things[0]?.[1] : Object.fromEntries(things as unknown as [string, object | null][]);
}
