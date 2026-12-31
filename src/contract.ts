/**
 * The binary contract of the page (spec contrato-1.md, P95), served at /_devui/contract.js and loaded by v1.js at the first
 * `contract()` or `history()`: a page that uses neither never downloads it. The device sends only the values, in the
 * order of a contract the page carries too; here they become an object again, a lost message is noticed by its number,
 * and the history the cloud kept is joined with what comes live.
 *
 * Nothing here knows the WebSocket nor the portal's port: `Host` is what v1.ts gives it.
 */

import type { ConnectOptions, Contract, ContractMeta, ContractState, ContractVersion, Device, DevuiError, DocLike, HistoryMeta, HistoryOptions, HistoryPoint } from "./v1.ts";

/** @internal What v1.ts gives the engine, one per device. */
export interface Host {
  device: Device;
  /** Whose connection it is: `device` itself or, for a device of an app's page, the app's. */
  root: Device;
  opts: ConnectOptions;
  doc: DocLike | undefined;
  /** The binary messages since the last whole one of this connection, with when each came: what came before this module. */
  tail: readonly (readonly [Uint8Array, number])[];
  /** Each binary message from now on. */
  tap(fn: (b: Uint8Array, at: number) => void): void;
  /** WANT_STATE to the relay (§6): who may not send asks for the whole state so. */
  want(): void;
  /** The cloud's clock minus the browser's. */
  skew(): number;
  /** One `devui:db` through the portal's port. */
  ask(port: ConnectOptions["storagePort"], waitMs: number, doc: DocLike | undefined, scope: string, query: object): Promise<unknown>;
  DevuiError: new (code: string) => DevuiError;
  /** Runs a listener of the page: what it throws goes to the console. */
  call(fn: (...a: never[]) => void, ...args: unknown[]): void;
}

type Fn = (...a: never[]) => void;
/** @internal The page's listeners of one contract: [event, function]. */
export type Listeners = Set<[string, Fn]>;

const SCREEN = 1, SAMPLE = 2, WHOLE = 4;
/** The destinations of a field. */
const TO_SCREEN = 1, TO_HISTORY = 2;
/** The question for the whole state: this long after a loss, and then at each (contrato-1.md §3, §6). */
const ASK_FIRST_MS = 1_500;
const ASK_EVERY_MS = 3_000;
/** How many versions the page asks the cloud for, at most. */
const MAX_LOOKUPS = 8;
/** The cloud did not say whether it has a version: asked again after this, twice as much at each, up to. */
const LOOKUP_MS = 2_000;
const LOOKUP_MAX_MS = 60_000;
/** The history: a hole is read again at each, up to; and a history with nothing live is read again at each. */
const HOLE_EVERY_MS = 10_000;
const HOLE_MAX_MS = 70_000;
const POLL_MS = 60_000;
/** A live point's time is its arrival, later than the board's: a read from it starts this much before. */
const MARGIN_MS = 10_000;
/** How long the cloud's answer to one read may take, the port's way included (as `s.db`'s). */
const ANSWER_MS = 10_000;
/** The last instant a Date takes. */
const MAX_DATE = 8.64e15;
/** Past the cloud's limit of requests, a read waits what the cloud says, and at least this. */
const LIMIT_MS = 1_000;
/** The answers one read may take, following `next`; what is left goes on after HOLE_EVERY_MS. */
const MAX_PAGES = 50;

const UNITS: Record<string, number> = { ms: 1, s: 1000, min: 60_000, h: 3_600_000, d: 86_400_000 };
/** "8h" (the units of the contract) or a number of ms; 0 out of shape. */
function duration(v: unknown): number {
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
  const m = typeof v === "string" ? /^(\d{1,9})(ms|s|min|h|d)$/.exec(v) : null;
  return m ? Number(m[1]) * (UNITS[m[2] as string] as number) : 0;
}

interface Field {
  name: string;
  type: string;
  to: number;
  extra: unknown;
}
/** One version the reader knows. */
interface Version {
  v: number;
  /** The first 4 bytes of the contract's hash, in hex: what a whole state carries. */
  hash: string;
  fields: Field[];
  screen: Field[];
  /** It has a field of the history alone: the samples never come to a page. */
  only: boolean;
  /** `history.every`, in ms; 0: none, or not said. */
  every: number;
}
export type Kind = "whole" | "changed" | "same" | "missed" | "outdated" | "refused";
interface Sample {
  series: number;
  n: number;
  values: Map<string, unknown>;
}
interface Parsed {
  kind: "whole" | "changed" | "same";
  def: Version;
  num: number;
  series: number;
  got: Map<string, unknown>;
  sample: Map<string, unknown> | null;
  n: number;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): v is Json => typeof v === "object" && v !== null;

/** A version as the generated module has it, which is how the cloud gives one too (contrato-1.md §8); null out of shape. */
function version(v: number, hash: string, d: unknown): Version | null {
  if (!obj(d) || !Array.isArray(d.fields)) return null;
  const fields = d.fields.map((f: unknown): Field => {
    const a: unknown[] = Array.isArray(f) ? f : [];
    return { name: String(a[0]), type: String(a[1]), to: Number(a[2]), extra: a[3] };
  });
  // a type this version of the lib does not know: nothing of it could be read
  if (fields.some((f) => !(f.type in SIZE) && f.type !== "text" && f.type !== "bytes")) return null;
  return {
    v,
    hash: hash.slice(0, 8).toLowerCase(),
    fields,
    screen: fields.filter((f) => f.to & TO_SCREEN),
    only: fields.some((f) => f.to === TO_HISTORY),
    every: obj(d.history) ? duration(d.history.every) : 0,
  };
}

const SIZE: Record<string, number> = {
  bool: 1, enum: 1, int8: 1, uint8: 1, int16: 2, uint16: 2, int32: 4, uint32: 4,
  float: 4, decimal: 2, decimal32: 4, ipv4: 4, countdown: 2, countup: 4,
};

/** A message out of shape: refused, and nothing changes. */
class Refused extends Error {}

/** The bytes of a message, in order; past the end, Refused. */
class Bytes {
  at = 0;
  end: number;
  #b: Uint8Array;
  #v: DataView;
  constructor(b: Uint8Array) {
    this.#b = b;
    this.#v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    this.end = b.length;
  }
  take(n: number): number {
    const at = this.at;
    if (at + n > this.end) throw new Refused();
    this.at += n;
    return at;
  }
  u8 = (): number => this.#v.getUint8(this.take(1));
  u16 = (): number => this.#v.getUint16(this.take(2), true);
  u32 = (): number => this.#v.getUint32(this.take(4), true);
  raw(n: number): Uint8Array {
    const at = this.take(n);
    return this.#b.slice(at, at + n);
  }
  value(f: Field): unknown {
    const v = this.#v;
    switch (f.type) {
      case "bool": {
        const x = this.u8();
        if (x > 1) throw new Refused();
        return x === 1;
      }
      case "enum": {
        const name = (f.extra as unknown[])[this.u8()];
        if (name === undefined) throw new Refused();
        return name;
      }
      case "int8":
        return v.getInt8(this.take(1));
      case "uint8":
        return this.u8();
      case "int16":
        return v.getInt16(this.take(2), true);
      case "uint16":
      case "countdown":
        return this.u16();
      case "int32":
        return v.getInt32(this.take(4), true);
      case "uint32":
      case "countup":
        return this.u32();
      case "float": {
        const x = v.getFloat32(this.take(4), true);
        return x !== x ? null : x;
      }
      case "decimal":
      case "decimal32": {
        const [x, none] = f.type === "decimal" ? [v.getInt16(this.take(2), true), -32768] : [v.getInt32(this.take(4), true), -2147483648];
        return x === none ? null : x / Number(f.extra);
      }
      case "ipv4":
        return this.raw(4).join(".");
      case "text":
        try {
          return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(this.raw(this.u8()));
        } catch {
          throw new Refused();
        }
      default:
        return this.raw(this.u16()); // bytes
    }
  }
}

/** @internal The reader of contrato-1.md §3.1: takes each message, and keeps the last state accepted. */
export class Reader {
  /** Every version known, by hash and number. */
  versions = new Map<string, Version>();
  /** The version of the last whole state accepted in this connection: none, no change is applied. */
  cur: Version | null = null;
  behind = false;
  #num = 0;
  #series = 0;
  /** The version the values are of, and each value with when it came (ms, the browser's clock). */
  #of: Version | null = null;
  #vals = new Map<string, [unknown, number]>();
  /** The sample of the last message accepted. */
  sample: Sample | null = null;
  /** With `outdated`: the version and the hash the message says. */
  unknown: { v: number; hash: string } | null = null;

  constructor(c: Contract) {
    for (const [v, d] of Object.entries(c.versions)) this.add(Number(v), d.hash, d);
  }

  add(v: number, hash: string, d: unknown): boolean {
    const x = version(v, hash, d);
    if (x) this.versions.set(`${x.hash}-${v}`, x);
    return x !== null;
  }

  /** The device is of a contract nobody knows: the values of before are no state of it. */
  forget(): void {
    this.#of = null;
    this.#vals.clear();
  }

  /** Another connection: a whole state first. The last values stay, for the page to go on showing. */
  reset(): void {
    this.cur = null;
    this.behind = false;
  }

  read(b: Uint8Array, at = Date.now()): Kind {
    this.sample = null;
    const m = this.#parse(b);
    if (typeof m === "string") {
      // the device is of another contract now: no change of its fits the state before
      if (m === "outdated") this.cur = null;
      return m;
    }
    if (m.kind === "whole") {
      this.cur = m.def;
      this.behind = false;
      this.#series = m.series;
      this.#vals.clear();
    } else if (this.cur !== m.def || this.behind || m.num !== ((this.#num + (m.kind === "changed" ? 1 : 0)) & 0xffff)) {
      this.behind = true;
      return "missed";
    }
    this.#num = m.num;
    this.#set(m, at);
    if (m.sample) this.sample = { series: this.#series, n: m.n, values: m.sample };
    return m.kind;
  }

  /** A whole state the cloud kept: the values to show, and nothing a change may follow. */
  kept(b: Uint8Array, at: number): Kind {
    const m = this.#parse(b);
    if (typeof m === "string") return m;
    if (m.kind !== "whole") return "refused";
    this.#vals.clear();
    this.#set(m, at);
    return "whole";
  }

  #set(m: Parsed, at: number): void {
    this.#of = m.def;
    for (const [k, x] of m.got) this.#vals.set(k, [x, at]);
  }

  /** The state, with `group.field` in `group`; countdown and countup by now. Null before the first. */
  state(now = Date.now()): Record<string, unknown> | null {
    if (!this.#of) return null;
    const out: Record<string, unknown> = {};
    for (const f of this.#of.screen) {
      const [x, at] = this.#vals.get(f.name) as [unknown, number];
      const s = Math.max(0, Math.floor((now - at) / 1000));
      const v = f.type === "countdown" ? Math.max(0, (x as number) - s) : f.type === "countup" ? (x as number) + s : x;
      const [a, b] = f.name.split(".") as [string, string?];
      if (b === undefined) out[a] = v;
      else ((Object.hasOwn(out, a) ? out[a] : (out[a] = {})) as Record<string, unknown>)[b] = v;
    }
    return out;
  }

  get version(): number {
    return this.#of?.v ?? 0;
  }

  #parse(b: Uint8Array): Parsed | "outdated" | "refused" {
    try {
      return this.#message(new Bytes(b));
    } catch (e) {
      if (e instanceof Refused) return "refused";
      throw e;
    }
  }

  #message(r: Bytes): Parsed | "outdated" | "refused" {
    const marks = r.u8();
    // 0xD1 to 0xD7, with the screen: a sample alone, or a block, never comes to a page
    if (marks >> 3 !== 0x1a || !(marks & SCREEN)) return "refused";
    let n = 0;
    let from = 0;
    let to = 0;
    if (marks & SAMPLE) {
      n = r.u32();
      r.u32(); // when: the cloud's; for the page, the arrival
      const size = r.u16();
      from = r.take(size);
      to = r.at;
    }
    const v = r.u16();
    const num = r.u16();
    const whole = (marks & WHOLE) !== 0;
    let def: Version | undefined;
    let series = 0;
    if (whole) {
      const hash = Array.from(r.raw(4), (x) => x.toString(16).padStart(2, "0")).join("");
      series = r.u32();
      r.u16(); // `alive` in force
      def = this.versions.get(`${hash}-${v}`);
      if (!def) {
        this.unknown = { v, hash };
        return "outdated";
      }
    } else def = this.cur?.v === v ? this.cur : [...this.versions.values()].find((x) => x.v === v);
    if (!def) return "refused";

    const got = new Map<string, unknown>();
    let sample: Map<string, unknown> | null = null;
    if (marks & SAMPLE) {
      const { at, end } = r;
      sample = new Map();
      r.at = from;
      r.end = to;
      for (const f of def.fields) {
        if (!(f.to & TO_HISTORY)) continue;
        const x = r.value(f);
        sample.set(f.name, x);
        if (f.to & TO_SCREEN) got.set(f.name, x);
      }
      if (r.at !== to) return "refused";
      r.at = at;
      r.end = end;
    }
    const out = (kind: Parsed["kind"]): Parsed => ({ kind, def, num, series, got, sample, n });
    let todo = def.screen;
    if (whole) todo = todo.filter((f) => !got.has(f.name));
    else if (r.at === r.end) return out(sample ? "changed" : "same");
    else {
      const mask = r.raw((todo.length + 7) >> 3);
      const on = (i: number): number => (mask[i >> 3] as number) & (1 << (i & 7));
      for (let i = todo.length; i < mask.length * 8; i++) if (on(i)) return "refused";
      todo = todo.filter((_f, i) => on(i));
    }
    for (const f of todo) got.set(f.name, r.value(f));
    return r.at === r.end ? out(whole ? "whole" : "changed") : "refused";
  }
}

/** One `contract()` of the page: the reader, the questions for the whole state and the page's listeners. */
class Reading {
  readonly reader: Reader;
  readonly contract: Contract;
  /** Who joins the history hears each sample. */
  readonly samples = new Set<(s: Sample, at: number) => void>();
  outdated = false;
  #h: Host;
  #all: Listeners;
  /** The last message was live, in this connection; and when the values last changed (the browser's clock). */
  #live = false;
  #at = 0;
  #mute = true;
  /** The last whole state was of a contract the page does not have: asking for another would bring the same. */
  #foreign = false;
  #ask: ReturnType<typeof setTimeout> | undefined;
  /** What came behind a whole state whose version is being asked for. */
  #held: [Uint8Array, number][] | null = null;
  #looked = new Map<string, Promise<boolean | null>>();
  /** Who waits for the version, the last to ask; and the next try, after so many with no answer. */
  #wait: ((ok: boolean) => void) | null = null;
  #tries = 0;
  #retry: ReturnType<typeof setTimeout> | undefined;

  constructor(h: Host, c: Contract, state: ContractState, all: Listeners) {
    this.#h = h;
    this.contract = c;
    this.reader = new Reader(c);
    this.#all = all;
    Object.defineProperties(state, {
      current: { get: () => this.reader.state() },
      behind: { get: () => this.reader.behind && !this.outdated },
      outdated: { get: () => this.outdated },
    });
    // what came before this module, told to the page as one state
    for (const [b, at] of h.tail) this.feed(b, at);
    this.kept();
    this.#mute = false;
    if (this.#at) this.#emit("state", this.reader.state(), this.#meta());
    // from here on, who listens later hears what there is
    state.on = (ev: string, fn: Fn) => {
      const l: [string, Fn] = [ev, fn];
      all.add(l);
      queueMicrotask(() => {
        if (!all.has(l)) return;
        if (ev === "state" && had && this.reader.version) h.call(fn, this.reader.state(), this.#meta());
        if (ev === "outdated" && old && this.outdated) h.call(fn);
      });
      const had = this.#at;
      const old = this.outdated;
      return () => all.delete(l);
    };
  }

  #meta(): ContractMeta {
    return { live: this.#live, at: this.#at, version: this.reader.version };
  }

  #emit(ev: string, ...args: unknown[]): void {
    for (const l of [...this.#all]) if (l[0] === ev) this.#h.call(l[1], ...args);
  }

  #changed(live: boolean, at: number): void {
    this.#live = live;
    this.#at = at;
    this.outdated = false;
    if (!this.#mute) this.#emit("state", this.reader.state(), this.#meta());
  }

  /** The whole state the cloud kept (`lastKnown`): shown while nothing newer came. */
  kept(): void {
    const k = this.#h.device.lastKnown;
    if (!k || this.reader.cur || !(k.data instanceof ArrayBuffer)) return;
    const at = k.at - this.#h.skew();
    if (at <= this.#at + 1000) return; // what the page already has, by the clocks' tolerance
    const b = new Uint8Array(k.data);
    const kind = this.reader.kept(b, at);
    if (kind === "whole") this.#changed(false, at);
    // behind a live whole state that waits for its version, the kept one does not matter
    else if (kind === "outdated" && !this.#held) this.#lookup((ok) => (ok ? this.kept() : this.reader.cur || this.#old()));
  }

  feed(b: Uint8Array, at: number): void {
    const whole = ((b[0] ?? 0) >> 2) === 0x35;
    if (this.#held && !whole) {
      if (this.#held.length < 1000) this.#held.push([b, at]);
      return;
    }
    const kind = this.reader.read(b, at);
    if (kind === "refused") return;
    this.#held = null;
    if (whole) this.#still();
    if (kind === "outdated") {
      this.#quiet();
      this.#foreign = true;
      const held: [Uint8Array, number][] = (this.#held = [[b, at]]);
      this.#lookup((ok) => {
        this.#held = null;
        if (ok) for (const [m, t] of held) this.feed(m, t);
        else this.#old();
      });
      return;
    }
    if (kind === "missed") {
      if (!this.#foreign) this.#ask ??= setTimeout(this.#question, ASK_FIRST_MS);
      return;
    }
    this.#quiet();
    this.#foreign = false;
    this.#changed(true, at);
    const s = this.reader.sample;
    if (s) for (const fn of [...this.samples]) fn(s, at);
  }

  #old(): void {
    if (this.outdated) return;
    this.outdated = true;
    this.reader.forget();
    this.#emit("outdated");
  }

  /** The version the reader does not know, by the cloud: asked once for each. With no answer from it (the network, a 5xx),
   * nothing is said of the version: asked again later, until a newer whole state or another connection. */
  #lookup(done: (ok: boolean) => void, of = this.reader.unknown as { v: number; hash: string }): void {
    this.#still();
    this.#wait = done;
    const { v, hash } = of;
    const key = `${hash}-${v}`;
    let p = this.#looked.get(key);
    if (!p) {
      const get = this.#h.opts.fetch ?? fetch;
      if (this.#h.device.transport === "local" || this.#looked.size >= MAX_LOOKUPS) p = Promise.resolve(false);
      else {
        p = Promise.resolve()
          .then(() => get(`/_devui/contract/${key}.json`, {}))
          .then(async (r) => {
            if (!r.ok && r.status !== 404) throw new Error(String(r.status));
            const d = r.ok ? await r.json() : null;
            // the address has 8 digits of the hash: the whole one, the number and the name are to match (§8)
            return obj(d) && d.name === this.contract.name && d.version === v && typeof d.hash === "string" && /^[0-9a-f]{64}$/.test(d.hash) &&
              d.hash.startsWith(hash) && this.reader.add(v, d.hash, d);
          })
          .catch(() => {
            this.#looked.delete(key);
            return null;
          });
        this.#looked.set(key, p);
      }
    }
    void p.then((ok) => {
      if (this.#wait !== done) return; // a newer whole state, or another connection
      if (ok === null) this.#retry = setTimeout(() => this.#lookup(done, of), Math.min(LOOKUP_MAX_MS, LOOKUP_MS * 2 ** this.#tries++));
      else {
        this.#tries = 0;
        done(ok);
      }
    });
  }

  /** Nobody waits for a version any more. */
  #still(): void {
    this.#wait = null;
    clearTimeout(this.#retry);
  }

  /** Asks for the whole state: who may send, with the message the SDK keeps for itself; who may not, through the relay. */
  #question = (): void => {
    const d = this.#h.device;
    if (d.state === "online") {
      if (d.user.canSend) d.send(new Uint8Array([0xdf])).catch(() => {});
      else this.#h.want();
    }
    this.#ask = setTimeout(this.#question, ASK_EVERY_MS);
  };

  #quiet(): void {
    clearTimeout(this.#ask);
    this.#ask = undefined;
  }

  /** The connection fell, or the page closed it. */
  reset(): void {
    this.#quiet();
    this.#still();
    this.#tries = 0;
    this.#held = null;
    this.#live = this.#foreign = false;
    this.reader.reset();
  }
}

interface Range {
  /** ms; 0: `from` says it. */
  last: number;
  from: number;
  to: number | undefined;
  points: number | undefined;
}

/** The board knew the time of the sample. */
const timed = (p: HistoryPoint): boolean => !p.approx;

/** One `history()` of the page (contrato-1.md §5; the proposal's §10): listens, reads what the cloud kept and joins the
 * two by the series and the number, which only go up inside a series. */
class Joined {
  #h: Host;
  #r: Reading;
  #fields: string[];
  #fn: (points: HistoryPoint[], meta: HistoryMeta) => void;
  #o: Range;
  /** The points by series and number; the series in the order they came to be known. */
  #all = new Map<number, Map<number, HistoryPoint>>();
  /** By series, the last number a reduced answer has: up to it, no sample goes among the stretches. */
  #cut = new Map<number, number>();
  /** The fields of type `bytes`: base64 in the cloud's answer. */
  #bytes = new Set<string>();
  /** The last point, by the join: the last of the cloud's answer, or the last live. */
  #end: HistoryPoint | null = null;
  /** A sample came live and the ones before it are missing: from `after` (null: nothing known), up to `before`. */
  #holes: { after: HistoryPoint | null; before: HistoryPoint; since: number }[] = [];
  /** The points around the last hole given up on. */
  #gap: { from: HistoryPoint; to: HistoryPoint } | null = null;
  /** The first answer, or refusal, came; and an answer did. */
  #ready = false;
  #stored = false;
  /** A read the cloud has not finished (a failure on the way, or MAX_PAGES): the request with its cursor, and `top` (#check). */
  #more: { q: Json; top: Map<number, number> } | null = null;
  #busy = false;
  #again = false;
  #over = false;
  #fails = 0;
  /** A failed read is tried again at this moment, never before; 0: the last one did not fail. */
  #retryAt = 0;
  #heardAt = Date.now();
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** The ones the engine has going: this leaves it at the end. */
  #going: Set<Joined>;

  constructor(h: Host, r: Reading, fields: string[], o: Range, fn: (points: HistoryPoint[], meta: HistoryMeta) => void, going: Set<Joined>) {
    this.#going = going.add(this);
    this.#h = h;
    this.#r = r;
    this.#fields = fields;
    this.#o = o;
    this.#fn = fn;
    for (const v of r.reader.versions.values()) for (const f of v.fields) if (f.type === "bytes") this.#bytes.add(f.name);
    if (o.to === undefined) r.samples.add(this.#live);
    void this.#read();
  }

  /** The end, by the page or by itself: nothing holds the points any more. */
  stop(): void {
    this.#over = true;
    this.#going.delete(this);
    this.#all.clear();
    this.#cut.clear();
    this.#holes = [];
    this.#end = this.#gap = this.#more = null;
    this.#r.samples.delete(this.#live);
    clearTimeout(this.#timer);
  }

  /** The page is connected again: what it did not hear is read at once. */
  back(): void {
    if (this.#ready && this.#o.to === undefined) void this.#read();
  }

  #now(): number {
    return Date.now() + this.#h.skew();
  }

  #emit(live: boolean, error: DevuiError | null = null): void {
    if (this.#over) return;
    const since = this.#o.last ? this.#now() - this.#o.last : -Infinity;
    /** Each series in order, with when it starts: one with no time at all, where the cloud put it, behind the one before. */
    const lists: [number, HistoryPoint[]][] = [];
    let start = 0;
    for (const [series, m] of this.#all) {
      const l = [...m.values()].sort((a, b) => a.n - b.n);
      let old = l.length;
      while (old && !((l[old - 1] as HistoryPoint).t < since && !l[old - 1]?.approx)) old--;
      for (const p of l.splice(0, old)) m.delete(p.n);
      if (l.length === 0) {
        this.#all.delete(series);
        continue;
      }
      start = l.find(timed)?.t ?? start;
      lists.push([start, l]);
    }
    lists.sort((a, b) => a[0] - b[0]);
    const points = lists.map((x) => x[1]);
    this.#place(points);
    if (this.#gap && this.#gap.to.t < since) this.#gap = null;
    this.#h.call(this.#fn as never, points.flat(), { live, gap: this.#gap && { from: this.#gap.from.t, to: this.#gap.to.t }, error } satisfies HistoryMeta);
  }

  /** `history.every` of the device's version, in ms; 0: not known. */
  get #every(): number {
    return (this.#r.reader.cur ?? [...this.#r.reader.versions.values()].at(-1))?.every ?? 0;
  }

  /** A time for each point the board knew none for: between the ones of its series that have one, by the numbers; with one
   * side only, at the contract's rate from it; with none, right before the next series, or now. */
  #place(lists: HistoryPoint[][]): void {
    const every = this.#every || 1000;
    const now = this.#now();
    let floor = 0;
    lists.forEach((l, i) => {
      let a: HistoryPoint | undefined;
      let b: HistoryPoint | undefined;
      l.forEach((p, k) => {
        if (!p.approx) a = p;
        else {
          if (!b || b.n < p.n) b = l.slice(k).find(timed) ?? { ...p, n: Infinity };
          let t: number;
          if (b.n < Infinity) t = a ? a.t + ((b.t - a.t) * (p.n - a.n)) / (b.n - a.n) : b.t - every * (b.n - p.n);
          else if (a) t = Math.min(now, a.t + every * (p.n - a.n));
          else t = (lists.slice(i + 1).flat().find(timed)?.t ?? now) - every * ((l.at(-1) as HistoryPoint).n + 1 - p.n);
          p.t = Math.round(Math.max(floor, t));
        }
        floor = p.t;
      });
    });
  }

  /** Takes a point; false when it was there, by itself or in a stretch of a reduced answer. */
  #add(p: HistoryPoint): boolean {
    let m = this.#all.get(p.series);
    if (!m) this.#all.set(p.series, (m = new Map()));
    if (m.has(p.n) || (!p.min && p.n <= (this.#cut.get(p.series) ?? -1))) return false;
    m.set(p.n, p);
    return true;
  }

  #live = (s: Sample, at: number): void => {
    this.#heardAt = Date.now();
    const p: HistoryPoint = { t: at + this.#h.skew(), series: s.series, n: s.n, values: {} };
    for (const f of this.#fields) p.values[f] = s.values.get(f) ?? null;
    if (!this.#add(p)) return;
    if (!this.#ready) return; // the first answer of the cloud goes first; the join is made then
    this.#join(p);
    this.#emit(true);
  };

  /** The live point after the last one known: right behind it, or the start of a hole. */
  #join(p: HistoryPoint): void {
    const e = this.#end;
    if (e?.series === p.series && p.n < e.n) return; // late, and in its place
    this.#end = p;
    if (e?.series === p.series ? p.n === e.n + 1 : this.#all.get(p.series)?.has(p.n - 1) || p.n === 0) return;
    this.#holes.push({ after: e, before: p, since: Date.now() });
    // a new series: the board started again, and the end of the one before may be in the cloud by now
    if (e && e.series !== p.series) void this.#read();
    else this.#next();
  }

  /** After an answer: each hole filled, given up on, or still waiting. `top`, by series: the greatest number the cloud
   * has. It keeps them in order, so what is missing below that was lost by the board, and will not come. */
  #check(top: Map<number, number>): boolean {
    let told = false;
    this.#holes = this.#holes.filter(({ after, before, since }) => {
      const m = this.#all.get(before.series);
      const same = after?.series === before.series;
      // the points around what is missing
      let from = after;
      let to = before;
      for (let n = (same ? after.n : before.n - 2) + 1, open = true; n < before.n; n++) {
        const p = m?.get(n);
        if (!p) [open, to] = [false, before];
        else if (open) from = p;
        else if (to === before) to = p;
      }
      if (from?.series === before.series && from.n === before.n - 1) return false;
      const over = (top.get(before.series) ?? -1) >= before.n;
      if (!over && Date.now() - since < HOLE_MAX_MS) return true;
      // with nothing known before it in its series, only the numbering says so when the cloud has it: no hole to show
      if (same || !over) {
        this.#gap = { from: from ?? to, to };
        told = true;
      }
      return false;
    });
    return told;
  }

  /** Goes on with the read that was cut; or reads from the last point before the holes (or the last one), or the whole
   * interval when nothing is known. */
  async #read(): Promise<void> {
    if (this.#over) return;
    if (this.#busy) {
      this.#again = true;
      return;
    }
    if (this.#retryAt > Date.now()) return this.#next();
    this.#busy = true;
    this.#again = false;
    clearTimeout(this.#timer);
    const first = !this.#ready;
    const o = this.#o;
    const hole = this.#holes[0];
    const last = !this.#stored ? null : hole ? hole.after : this.#end;
    const known = last?.approx ? null : last;
    const more = this.#more;
    const q: Json = more?.q ?? { op: "history", contract: this.#r.contract.name, fields: this.#fields };
    const iso = (t: number): string => new Date(t).toISOString();
    if (!more) {
      if (known) q.from = iso(Math.max(0, Math.round(known.t) - MARGIN_MS));
      else if (o.last) q.last_ms = o.last;
      else q.from = iso(o.from);
      if (o.to !== undefined) q.to = iso(o.to);
      if (o.points !== undefined && !known) q.points = o.points;
    }
    let error: DevuiError | null = null;
    let news = false;
    const top = more?.top ?? new Map<number, number>();
    const fresh = new Set<HistoryPoint>();
    try {
      for (let page = 0; page < MAX_PAGES; page++) {
        const h = this.#h;
        const a = await h.ask(h.opts.storagePort, h.opts.dbMs ?? ANSWER_MS, h.doc, "device", q);
        if (this.#over) return;
        news = this.#merge(a, top, fresh) || news;
        const next = obj(a) ? a.next : null;
        this.#fails = this.#retryAt = 0;
        this.#more = typeof next === "string" ? { q, top } : null;
        if (!this.#more) break;
        q.cursor = next;
      }
      this.#stored = true;
    } catch (e) {
      if (this.#over) return;
      const x = e as DevuiError & { status?: number; field?: string };
      const status = x.status ?? 0;
      // the cloud of before does not know the operation; and in the local mode there is no cloud to ask
      const none = status === 400 && x.field === "op";
      // a cursor of before that the cloud does not take any more: from the start
      const stale = status === 400 && x.field === "cursor" && more !== null;
      if (stale) this.#more = null;
      error = none || stale ? new this.#h.DevuiError("UNAVAILABLE") : x;
      const wait = x.retryAfterMs ?? 0;
      this.#retryAt = Date.now() + (status === 429 && wait ? Math.max(LIMIT_MS, wait) : Math.max(wait, Math.min(POLL_MS, HOLE_EVERY_MS * 2 ** this.#fails++)));
      if (this.#h.device.transport === "local" || (status >= 400 && status < 500 && status !== 429 && !stale)) {
        this.#emit(false, error);
        this.stop();
        return;
      }
    }
    this.#busy = false;
    if (first) {
      this.#ready = true;
      this.#joinAll(top);
    }
    const gap = !error && !this.#more && this.#check(top);
    if (first || news || gap || error) this.#emit(false, error);
    if (this.#over) return;
    if (this.#again && !error) void this.#read();
    else this.#next();
  }

  /** One answer of the cloud. `fresh`: the points this read brought. A reduced one (`bucket_ms`) has a stretch of time in each
   * point, `n` being its last sample, and takes the place of what was known up to there. */
  #merge(a: unknown, top: Map<number, number>, fresh: Set<HistoryPoint>): boolean {
    let news = false;
    if (!obj(a) || !Array.isArray(a.series)) return news;
    const reduced = typeof a.bucket_ms === "number";
    for (const s of a.series) {
      if (!obj(s) || !Array.isArray(s.t) || !Array.isArray(s.n) || !obj(s.v)) continue;
      const series = Number(s.series);
      const { t, n: numbers, v } = s;
      if (reduced) {
        const end = Number(numbers.at(-1));
        const m = this.#all.get(series);
        for (const [n, p] of m ?? []) if (n <= end && !fresh.has(p)) m?.delete(n);
        this.#cut.set(series, Math.max(end, this.#cut.get(series) ?? -1));
      }
      numbers.forEach((n: number, i: number) => {
        const p: HistoryPoint = { t: Number(t[i]), series, n, values: {} };
        if (t[i] === null) p.approx = true;
        if (reduced) [p.min, p.max] = [{}, {}];
        for (const f of this.#fields) {
          let x = (v[f] as unknown[] | undefined)?.[i] ?? null;
          if (reduced) {
            const c = obj(x) ? x : {};
            x = c.last ?? null;
            if ("min" in c) [(p.min as Json)[f], (p.max as Json)[f]] = [c.min, c.max];
          }
          p.values[f] = typeof x === "string" && this.#bytes.has(f) ? Uint8Array.from(atob(x), (c) => c.charCodeAt(0)) : x;
        }
        top.set(series, Math.max(top.get(series) ?? -1, n));
        if (this.#add(p)) {
          news = true;
          fresh.add(p);
        }
        const e = this.#end;
        if (!this.#ready || !e || (e.series === series ? n > e.n : !p.approx && p.t > e.t)) this.#end = p;
      });
    }
    return news;
  }

  /** The first answer is here: what came live meanwhile joins it, in order. */
  #joinAll(top: Map<number, number>): void {
    for (const [series, m] of this.#all) {
      for (const p of [...m.values()].sort((a, b) => a.n - b.n)) if (p.n > (top.get(series) ?? -1)) this.#join(p);
    }
  }

  /** When to read again: a hole, or a read not finished, at each 10 s; a history with nothing live, at each minute; a
   * failure, by its wait. `least`: never before it. */
  #next(least = 0): void {
    if (this.#over || this.#busy) return;
    clearTimeout(this.#timer);
    const retry = this.#retryAt;
    if (this.#o.to !== undefined && !retry && !this.#more) return this.stop(); // an interval that ended: read, and done
    const { cur, versions } = this.#r.reader;
    const only = (cur ?? [...versions.values()].at(-1))?.only;
    // the samples may come in packets the page never sees (`live` off, a board catching up): silence is read too
    const quiet = only ? POLL_MS : Math.max(POLL_MS, 2 * this.#every);
    const ms = Math.max(least, retry ? retry - Date.now() : this.#more || this.#holes.length ? HOLE_EVERY_MS : quiet);
    this.#timer = setTimeout(() => {
      const still = this.#more || this.#holes.length > 0 || retry > 0 || only || Date.now() - this.#heardAt >= quiet;
      const doc = (globalThis as { document?: { hidden: boolean } }).document;
      const d = this.#h.device.state;
      if (still && !doc?.hidden && d !== "reconnecting") void this.#read();
      else this.#next(HOLE_EVERY_MS); // the wait of a failure is over already
    }, ms);
  }
}

/** @internal What v1.ts makes, one per device, at the first `contract()` or `history()`. */
export class Engine {
  #h: Host;
  #readings: Reading[] = [];
  #joined = new Set<Joined>();

  constructor(h: Host) {
    this.#h = h;
    h.tap((b, at) => {
      for (const r of this.#readings) r.feed(b, at);
    });
    let away = false;
    h.device.on("state", (s) => {
      if (s === "closed") for (const j of this.#joined) j.stop();
      if (s === "closed" || s === "reconnecting") {
        away = true;
        for (const r of this.#readings) r.reset();
        return;
      }
      for (const r of this.#readings) r.kept(); // the cloud's word of this connection
      if (away) for (const j of this.#joined) j.back();
      away = false;
    });
  }

  contract(c: Contract, state: ContractState, all: Listeners): void {
    this.#readings.push(new Reading(this.#h, c, state, all));
  }

  history(fields: string | readonly string[], o: HistoryOptions, fn: (points: HistoryPoint[], meta: HistoryMeta) => void): () => void {
    const h = this.#h;
    const list = [...new Set(typeof fields === "string" ? [fields] : fields)];
    const ms = (v: unknown): number | undefined => (v instanceof Date ? v.getTime() : (v as number | undefined));
    const last = o.last === undefined ? 0 : duration(o.last);
    const from = ms(o.from);
    const to = ms(o.to);
    // the last contract of the page with every one of the fields in its history
    const has = (v: ContractVersion): boolean => list.every((n) => v.fields.some((f) => f[0] === n && Number(f[2]) & TO_HISTORY));
    const r = [...this.#readings].reverse().find((x) => Object.values(x.contract.versions).some(has));
    const whole = (v: unknown, min = 0, max = MAX_DATE): boolean => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
    const ok = list.length > 0 && r && (o.last === undefined ? whole(from) : last > 0 && from === undefined && to === undefined) &&
      (to === undefined || whole(to)) && (o.points === undefined || whole(o.points, 2, 2000));
    // no history: an app's page, the board's own page
    const code = !ok ? "INVALID" : h.root !== h.device || h.root.devices.length > 0 || h.device.transport === "local" ? "UNAVAILABLE" : h.device.state === "closed" ? "CLOSED" : null;
    if (code || !r) {
      h.call(fn as never, [], { live: false, gap: null, error: new h.DevuiError(code ?? "INVALID") } satisfies HistoryMeta);
      return () => {};
    }
    const j = new Joined(h, r, list, { last, from: from ?? 0, to, points: o.points }, fn, this.#joined);
    return () => j.stop();
  }
}
