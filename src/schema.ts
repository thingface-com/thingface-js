/**
 * The codec of the page for the schema of `format` 2 (spec contrato-2.md): the state with its lists, the requests (a change of
 * the state, an action), their answers, and the actions the board sends. Only bytes: no connection, no deadline, no DOM. The
 * schema comes ready from the generator: nothing here normalizes one nor computes a hash. It goes inside thing.js
 * (src/thing.ts), and nothing of v1.ts nor of contract.ts depends on it.
 *
 * The module the generator writes (casa.js) is the one of `format` 1 (contrato-1.md §8) and three keys more, so that whoever
 * reads the first four places of a field (the history of contract.ts) goes on reading them, and one module may hold versions of
 * both formats: the ones of `format` 1 have no `refuse`, no `actions` and no fifth place, and are read here too.
 *
 *     { format: 2, name: "casa",               format: the mark of a schema; of the newest version
 *       versions: { "1": {
 *         hash: "<64 hex>",
 *         fields: [[name, type, to, extra, more?]],
 *         refuse: ["reason"],                  of the changes of the state
 *         actions: [[name, to, params, more?]],
 *         historyOnly, screen, history         as in format 1
 *       } } }
 *
 *     field          to: 1 screen, 2 history, 3 both
 *     param, return, item of a list: [name, type, optional, extra, more?], optional: 0 or 1
 *     extra          scale (decimals), values (enum), max (text, bytes), [count, fixed (0 or 1), items] (list), or null
 *     more           only what is not the default: set (1 owner, 2 operator), from (1 people, 2 API; default 3), null (a request
 *                    may come empty), min and max (in the unit of the value, not of the wire; default: the type's)
 *     action         to: 1 board, 2 front, 3 both
 *     more           only what is not the default: role (1 owner, 2 operator, 3 reader; default 2), from (default 3),
 *                    returns ([]), refuse ([]), timeout (ms; default 10000), once and reads (false)
 *
 * `unit` and `label` are out of the canonical form and of the hash; the generator writes them in `more`.
 */

/** A module of the generator. */
export interface Schema {
  format: number;
  name: string;
  versions: { [version: string]: SchemaVersion };
}
export interface SchemaVersion {
  /** The SHA-256 of the schema, in hex: a state is only read by the very schema the device has. */
  hash: string;
  fields: readonly (readonly unknown[])[];
  refuse?: readonly string[];
  actions?: readonly (readonly unknown[])[];
  historyOnly?: boolean;
  screen?: unknown;
  history?: unknown;
}

/** Why a request did not go, or was not done (the table "Os resultados" of the proposal, §9). */
export type Code = "refused" | "invalid" | "busy" | "role" | "outdated" | "unsupported" | "timeout" | "pending" | "restarted";

/** A request that cannot be written: `field` is the field or the parameter that is wrong, when one is. */
export class SchemaError extends Error {
  readonly code: Code;
  readonly field: string | undefined;
  constructor(code: Code, field?: string) {
    super(code);
    this.code = code;
    this.field = field;
  }
}

/** What the board answered. */
export type Answer =
  /** `values`: what the action returns. `repeated`: it had been done already, by an attempt before, and the board does not keep
   * what it returned. */
  | { ok: true; values: Json; repeated: boolean }
  | {
      ok: false;
      code: Code;
      /** With `refused`: the reason, by its name in the schema, if there is one. */
      reason?: string;
      /** With `invalid`: the field or the parameter; none when it is the message that was out of shape. */
      field?: string;
      /** With `outdated`: the schema of the board, its version and the first 4 bytes of its hash. */
      version?: number;
      hash?: string;
      /** With `restarted`: the start the board is in. */
      boot?: number;
    };

/** The `once` of an action: 8 bytes drawn for the call, the same at each attempt, and the start of the board it is for. */
export interface Once {
  id: Uint8Array;
  boot: number;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): v is Json => typeof v === "object" && v !== null;
/** Only what the object itself has: `constructor` is a name of every object, and none of the schema (contrato-2.md §1.5). */
const own = (o: Json, k: string): unknown => (Object.hasOwn(o, k) ? o[k] : undefined);

const SCREEN = 1, SAMPLE = 2, WHOLE = 4;
const BOARD = 1, FRONT = 2;
const SET = 0xe0, ACTION = 0xe1, REPLY = 0xe2, EMIT = 0xe3;
/** `k` of a list that comes whole in a change. */
const ALL = 255;
/** By the number of the result, from 1: contrato-2.md §4.2. */
const CODES: readonly Code[] = ["refused", "invalid", "outdated", "unsupported", "busy", "role", "timeout", "unsupported", "pending", "restarted"];
const RESTARTED = 10, REPEATED = 11;

/** The types that are an integer on the wire: how many bytes, negative if it has a sign. */
export const INT: Record<string, number> = {
  int8: -1, uint8: 1, int16: -2, uint16: 2, int32: -4, uint32: 4, decimal: -2, decimal32: -4, countdown: 2, countup: 4,
};
const OTHERS = ["bool", "enum", "float", "ipv4", "text", "bytes"];

export interface Value {
  name: string;
  type: string;
  /** Of a field: 1 screen, 2 history, 3 both. */
  to: number;
  optional: boolean;
  extra: unknown;
  more: Json;
  /** Of a list. */
  count: number;
  fixed: boolean;
  items: Value[];
}
export interface Action {
  name: string;
  to: number;
  params: Value[];
  returns: Value[];
  refuse: unknown[];
  more: Json;
}

/** Bytes out of shape: nothing of them is used. */
class Refused extends Error {}

const list = (v: unknown): unknown[] => {
  if (!Array.isArray(v)) throw new Refused();
  return v;
};
const values = (v: unknown, field = false): Value[] =>
  list(v).map((x) => {
    const [name, type, at, extra, more] = list(x);
    const isList = type === "list";
    // a type this version of the lib does not know: nothing after it could be read
    if (!isList && !Object.hasOwn(INT, String(type)) && !OTHERS.includes(String(type))) throw new Refused();
    const [count, fixed, items] = isList ? list(extra) : [];
    return {
      name: String(name),
      type: String(type),
      to: field ? Number(at) : 0,
      optional: !field && !!at,
      extra,
      more: obj(more) ? more : {},
      count: Number(count),
      fixed: !!fixed,
      items: isList ? values(items) : [],
    };
  });

// Reading.

/** The bytes of a message, in order; past the end, Refused. */
export class Bytes {
  #b: Uint8Array;
  #at = 0;
  /** A text may have the character zero: only in `format` 1. */
  zero = false;
  constructor(b: Uint8Array) {
    this.#b = b;
  }
  get done(): boolean {
    return this.#at === this.#b.length;
  }
  raw(n: number): Uint8Array {
    const at = this.#at;
    if (at + n > this.#b.length) throw new Refused();
    this.#at += n;
    return new Uint8Array(this.#b.subarray(at, at + n)); // a copy: the slice() of a Buffer of node is not one
  }
  /** An integer of so many bytes, little-endian; negative: with a sign. */
  int(size: number): number {
    const b = this.raw(Math.abs(size));
    const x = b.reduce((sum, y, i) => sum + y * 2 ** (8 * i), 0);
    const top = 2 ** (8 * b.length);
    return size < 0 && x >= top / 2 ? x - top : x;
  }
  /** One bit for each of `n`; a bit of none is refused. */
  bits(n: number): boolean[] {
    const b = this.raw((n + 7) >> 3);
    const all = Array.from({ length: 8 * b.length }, (_, i) => (((b[i >> 3] as number) >> (i & 7)) & 1) === 1);
    if (all.lastIndexOf(true) >= n) throw new Refused();
    return all.slice(0, n);
  }
  hex(n: number): string {
    return Array.from(this.raw(n), (x) => x.toString(16).padStart(2, "0")).join("");
  }
  /** At most `max`. */
  size(bytes: number, max: number): number {
    const n = this.int(bytes);
    if (n > max) throw new Refused();
    return n;
  }
  value(f: Value): unknown {
    const max = Number(f.extra);
    switch (f.type) {
      case "bool":
        return this.size(1, 1) === 1;
      case "enum":
        return list(f.extra)[this.size(1, list(f.extra).length - 1)];
      case "float": {
        const x = new DataView(this.raw(4).buffer).getFloat32(0, true);
        return x !== x ? null : x;
      }
      case "ipv4":
        return this.raw(4).join(".");
      case "text":
        try {
          const s = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(this.raw(this.size(max > 254 ? 2 : 1, max)));
          if (this.zero || !s.includes("\0")) return s;
        } catch {}
        throw new Refused();
      case "bytes":
        return this.raw(this.size(2, max));
      case "list":
        return this.items(f, this.count(f));
    }
    const size = INT[f.type] as number;
    const x = this.int(size);
    if (!f.type.startsWith("decimal")) return x;
    return x === -(2 ** (-8 * size - 1)) ? null : x / max; // max: here, the scale
  }
  /** The values in order, after the bits of the optional ones; an absent one is null. */
  all(fs: Value[]): Json {
    const here = this.bits(fs.filter((f) => f.optional).length);
    const out: Json = {};
    let k = 0;
    for (const f of fs) out[f.name] = f.optional && !here[k++] ? null : this.value(f);
    return out;
  }
  count = (f: Value): number => (f.fixed ? f.count : this.size(1, f.count));
  items = (f: Value, n: number): Json[] => Array.from({ length: n }, () => this.all(f.items));
  /** A list in a change, over the one there was (§3). */
  change(f: Value, old: Json[]): Json[] {
    const n = this.count(f);
    const k = this.int(1);
    if (k === ALL) return this.items(f, n);
    const out = old.slice(0, n);
    for (let i = 0, last = -1; i < k; i++) {
      const p = this.int(1);
      if (p <= last || p >= n || p > out.length) throw new Refused();
      last = p;
      out[p] = this.all(f.items);
    }
    if (out.length !== n) throw new Refused();
    return out;
  }
}
/** What `fn` reads; null when the bytes are out of shape. */
function attempt<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch (e) {
    if (e instanceof Refused) return null;
    throw e;
  }
}

// Writing.

export const wire = (x: number, size: number): number[] => Array.from({ length: size }, (_, i) => Math.floor(x / 2 ** (8 * i)) & 255);
export const pack = (bits: boolean[]): number[] => {
  const out = wire(0, (bits.length + 7) >> 3);
  bits.forEach((on, i) => on && ((out[i >> 3] as number) |= 1 << (i & 7)));
  return out;
};

/** A value on the wire. What the type cannot hold throws, a text longer than `max` too: a request is never cut, or the person would
 * read "ok" for a value never asked (§4.1). The range of the schema is the board's to check, which knows its own. */
export function put(f: Value, v: unknown): number[] {
  const max = Number(f.extra);
  const size = INT[f.type];
  if (size) {
    const bytes = Math.abs(size);
    const top = 2 ** (8 * bytes - (size < 0 ? 1 : 0));
    if (f.type.startsWith("decimal")) {
      if (v === null) return wire(-top, bytes);
      if (Number.isFinite(v)) {
        const x = (v as number) * max; // max: here, the scale
        const n = Math.floor(Math.abs(x) + 0.5);
        if (n < top) return wire(Math.sign(x) * n, bytes);
      }
    } else if (Number.isInteger(v) && (v as number) < top && (v as number) >= (size < 0 ? -top : 0)) return wire(v as number, bytes);
  } else if (f.type === "bool") {
    if (typeof v === "boolean") return [Number(v)];
  } else if (f.type === "enum") {
    const i = list(f.extra).indexOf(v);
    if (i >= 0) return [i];
  } else if (f.type === "float") {
    if (v === null) return [0, 0, 0xc0, 0x7f];
    if (typeof v === "number" && Number.isFinite(Math.fround(v))) {
      const b = new DataView(new ArrayBuffer(4));
      b.setFloat32(0, v, true);
      return [...new Uint8Array(b.buffer)];
    }
  } else if (f.type === "ipv4") {
    const b = typeof v === "string" && /^\d{1,3}(\.\d{1,3}){3}$/.test(v) ? v.split(".").map(Number) : [];
    if (b.length && b.every((x) => x < 256)) return b;
  } else if (f.type === "text") {
    // the character zero, and half of a pair, which would go as another character
    if (typeof v === "string" && !/[\0\p{Cs}]/u.test(v)) {
      const b = new TextEncoder().encode(v);
      if (b.length <= max) return [...wire(b.length, max > 254 ? 2 : 1), ...b];
    }
  } else if (f.type === "bytes") {
    if (v instanceof Uint8Array && v.length <= max) return [...wire(v.length, 2), ...v];
  } else if (Array.isArray(v) && (f.fixed ? v.length === f.count : v.length <= f.count)) {
    return [...(f.fixed ? [] : [v.length]), ...v.flatMap((x) => putAll(f.items, x))];
  }
  throw new SchemaError("invalid", f.name);
}
/** `put`, and what is wrong inside a list is of the list, as in the board's answer. */
function named(f: Value, fn: () => number[]): number[] {
  try {
    return fn();
  } catch (e) {
    throw e instanceof SchemaError ? new SchemaError(e.code, f.name) : e;
  }
}
/** A name the schema does not have. */
function known(fs: Value[], vals: unknown): Json {
  if (!obj(vals)) throw new SchemaError("invalid");
  for (const k of Object.keys(vals)) if (!fs.some((f) => f.name === k)) throw new SchemaError("invalid", k);
  return vals;
}
/** The values in order, after the bits of the optional ones: null, or not given, an optional one does not go. */
export function putAll(fs: Value[], vals: unknown): number[] {
  const v = known(fs, vals);
  const goes = (f: Value): boolean => !f.optional || (own(v, f.name) ?? null) !== null;
  return [...pack(fs.filter((f) => f.optional).map(goes)), ...fs.filter(goes).flatMap((f) => named(f, () => put(f, own(v, f.name))))];
}
/** A value a request may bring: `min`, `max`, and the empty one only with `null` (§4.1). Of a list, its items; one of a change has only
 * some of the fields. */
export const allowed = (f: Value, x: unknown): boolean => {
  if (f.type === "list") return (x as Json[]).every((i) => f.items.every((y) => i[y.name] === undefined || (i[y.name] === null && y.optional) || allowed(y, i[y.name])));
  if (x === null) return f.optional || !!f.more.null;
  if (typeof x !== "number") return true;
  return Number.isFinite(x) && x >= Number(f.more.min ?? -Infinity) - 1e-6 && x <= Number(f.more.max ?? Infinity) + 1e-6;
};
/** Some of the values, after one bit for each of `fs`: at least one. */
function putSome(fs: Value[], v: Json, one: (f: Value, x: unknown) => number[]): number[] {
  const here = fs.map((f) => Object.hasOwn(v, f.name));
  if (!here.includes(true)) throw new SchemaError("invalid");
  return [...pack(here), ...fs.filter((_f, i) => here[i]).flatMap((f) => named(f, () => one(f, v[f.name])))];
}
/** A list in a change asked for: {position: {field: value}}. */
function putPositions(f: Value, v: unknown): number[] {
  const all = obj(v) ? Object.entries(v).map(([k, x]) => [String(+k) === k ? +k : -1, x] as const).sort((a, b) => a[0] - b[0]) : [];
  if (!all.length || all.some(([p]) => !(Number.isInteger(p) && p >= 0 && p < f.count))) throw new SchemaError("invalid");
  return [all.length, ...all.flatMap(([p, x]) => [p, ...putSome(f.items, known(f.items, x), put)])];
}

/** One version of the schema: what the page writes to a device that has it, and reads from it. */
export class Version {
  readonly v: number;
  /** The first 4 bytes of the hash, in hex: what a whole state and every request carry. */
  readonly hash: string;
  /** The same 4, as bytes. */
  readonly mark: number[];
  readonly fields: Value[];
  readonly screen: Value[];
  readonly settable: Value[];
  readonly refuse: unknown[];
  readonly actions: Action[];
  /** Of `format` 1, which has neither of the two keys. */
  readonly old: boolean;

  /** Throws when `d` is out of shape, or has a type this version of the lib does not know. */
  constructor(v: number, d: unknown) {
    if (!obj(d)) throw new Refused();
    this.v = v;
    this.hash = String(d.hash).slice(0, 8).toLowerCase();
    this.mark = (this.hash.match(/../g) ?? []).map((x) => parseInt(x, 16));
    this.fields = values(d.fields, true);
    this.screen = this.fields.filter((f) => f.to & SCREEN);
    this.settable = this.fields.filter((f) => f.more.set);
    this.old = !d.refuse && !d.actions;
    this.refuse = list(d.refuse ?? []);
    this.actions = list(d.actions ?? []).map((a) => {
      const [name, to, params, more] = list(a);
      const m = obj(more) ? more : {};
      return { name: String(name), to: Number(to), params: values(params), returns: values(m.returns ?? []), refuse: list(m.refuse ?? []), more: m };
    });
  }

  /** The request of a change: `{temperatura: 1}`, `{lampada: {intensidade: 125}}`, or `{"lampada.intensidade": 125}`; of a list,
   * by position, `{lampadas: {56: {intensidade: 125}}}`. */
  set(change: Json): Uint8Array {
    const asked: Json = {};
    const take = (name: string, x: unknown): boolean => {
      const is = this.settable.some((f) => f.name === name);
      if (is) asked[name] = x;
      return is;
    };
    for (const [k, x] of Object.entries(change)) {
      if (take(k, x)) continue;
      if (!obj(x)) throw new SchemaError("invalid", k);
      for (const [g, y] of Object.entries(x)) if (!take(`${k}.${g}`, y)) throw new SchemaError("invalid", `${k}.${g}`);
    }
    return Uint8Array.from([SET, ...this.mark, ...putSome(this.settable, asked, (f, x) => (f.type === "list" ? putPositions(f, x) : put(f, x)))]);
  }

  /** The request of an action. One of `once` takes who calls it, and in which start of the board. */
  action(name: string, params: Json = {}, once?: Once): Uint8Array {
    const n = this.actions.findIndex((a) => a.name === name);
    const a = this.actions[n];
    if (!a || !(a.to & BOARD)) throw new SchemaError("unsupported");
    if (a.more.once && once?.id.length !== 8) throw new SchemaError("invalid");
    return Uint8Array.from([ACTION, ...this.mark, n, ...(a.more.once && once ? [...once.id, ...wire(once.boot, 4)] : []), ...putAll(a.params, params)]);
  }

  /** The answer to a request of this version: `name` is the action's, and none for a change. Null: it is no answer, or its
   * detail is of the wrong size, and whoever asked goes on not knowing, as with no answer at all (§4.2). */
  reply(b: Uint8Array, name?: string): Answer | null {
    if (b[0] !== REPLY || b.length < 2) return null;
    const a = this.actions.find((x) => x.name === name);
    const r = new Bytes(b.subarray(2));
    const n = b[1] as number;
    if (n === 0) {
      return attempt(() => {
        const vals = r.all(a?.returns ?? []);
        return r.done ? { ok: true, values: vals, repeated: false } : null;
      });
    }
    if (n === REPEATED) return r.done ? { ok: true, values: {}, repeated: true } : null;
    const code = CODES[n - 1];
    // a result of after this lib: not done, and no reason to give
    if (!code) return { ok: false, code: "refused" };
    const out: Answer = { ok: false, code };
    return attempt(() => {
      if (code === "refused") {
        const reason = (a ? a.refuse : this.refuse)[r.int(1)];
        if (reason !== undefined) out.reason = String(reason);
      } else if (code === "invalid") {
        const f = (a ? a.params : this.settable)[r.int(1)];
        if (f) out.field = f.name;
      } else if (code === "outdated") {
        const v = r.int(2);
        out.hash = r.hex(4);
        out.version = v;
      } else if (n === RESTARTED) out.boot = r.int(4);
      return r.done ? out : null;
    });
  }

  /** An action the board sent; null when it is not of this version, or is out of shape. */
  emitted(b: Uint8Array): { name: string; params: Json } | null {
    return attempt(() => {
      const r = new Bytes(b);
      if (r.int(1) !== EMIT || r.hex(4) !== this.hash) return null;
      const a = this.actions[r.int(1)];
      if (!a || !(a.to & FRONT)) return null;
      const params = r.all(a.params);
      return r.done ? { name: a.name, params } : null;
    });
  }
}

export type Kind = "whole" | "changed" | "same" | "missed" | "outdated" | "refused";

/** The reader of contrato-1.md §3.1 with the lists of contrato-2.md §3: takes each message, and keeps the last state accepted. */
export class Reader {
  /** Every version known, by hash and number. */
  readonly versions = new Map<string, Version>();
  /** The version of the last whole state accepted in this connection: none, no change is applied. */
  cur: Version | null = null;
  behind = false;
  /** The start of the board, of the last whole state: what `once` takes. */
  boot = 0;
  /** With `outdated`: the version and the hash the message says. */
  unknown: { v: number; hash: string } | null = null;
  #num = 0;
  /** The version the values are of, and each value with when it came (ms, the browser's clock). */
  #of: Version | null = null;
  #vals = new Map<string, [unknown, number]>();

  constructor(s: Schema) {
    for (const [v, d] of Object.entries(s.versions)) this.add(Number(v), d);
  }

  /** False: out of shape, or of a type this version of the lib does not know. */
  add(v: number, d: unknown): boolean {
    const x = attempt(() => new Version(v, d));
    if (x) this.versions.set(`${x.hash}-${v}`, x);
    return x !== null;
  }

  /** Another connection: a whole state first. The last values stay, for the page to go on showing. */
  reset(): void {
    this.cur = null;
    this.behind = false;
  }

  /** The device is of a schema nobody knows: the values of before are no state of it. */
  forget(): void {
    this.#of = null;
    this.#vals.clear();
  }

  /** A state that came another way (the JSON of a board of before the schema), `{a: {b: 1}}` or `{"a.b": 1}`: the fields of
   * `v` it has, over the ones that came so before. No change follows it. */
  take(v: Version, state: Json, at = Date.now()): void {
    if (this.#of !== v) this.forget();
    this.#of = v;
    for (const { name } of v.screen) {
      const [a, b] = name.split(".") as [string, string?];
      const g = own(state, a);
      const x = b === undefined || Object.hasOwn(state, name) ? own(state, name) : obj(g) ? own(g, b) : undefined;
      if (x !== undefined) this.#vals.set(name, [x, at]);
    }
  }

  /** Refused: nothing changes. */
  read(b: Uint8Array, at = Date.now()): Kind {
    return attempt(() => this.#message(new Bytes(b), at)) ?? "refused";
  }

  /** The state, with `group.field` in `group`; countdown and countup by now. Null before the first. */
  state(now = Date.now()): Json | null {
    if (!this.#of) return null;
    const out: Json = {};
    for (const f of this.#of.screen) {
      const [x, at] = this.#vals.get(f.name) ?? [null, 0]; // none: take() did not have it
      const s = Math.max(0, Math.floor((now - at) / 1000));
      // a copy: the next change of a list is applied over the one kept here, whatever the page did to its own
      const v = x === null ? x : f.type === "countdown" ? Math.max(0, (x as number) - s) : f.type === "countup" ? (x as number) + s : structuredClone(x);
      const [a, b] = f.name.split(".") as [string, string?];
      if (b === undefined) out[a] = v;
      else ((Object.hasOwn(out, a) ? out[a] : (out[a] = {})) as Json)[b] = v;
    }
    return out;
  }

  /** An action the board sent, by whichever version it is of; null when the page does not have it. */
  emitted(b: Uint8Array): { name: string; params: Json } | null {
    for (const v of this.versions.values()) {
      const x = v.emitted(b);
      if (x) return x;
    }
    return null;
  }

  #message(r: Bytes, at: number): Kind {
    const marks = r.int(1);
    // 0xD1 to 0xD7, with the screen: a sample alone, or a block, never comes to a page
    if (marks >> 3 !== 0x1a || !(marks & SCREEN)) return "refused";
    let sample: Bytes | null = null;
    if (marks & SAMPLE) {
      r.raw(8); // its number and when
      sample = new Bytes(r.raw(r.int(2)));
    }
    const v = r.int(2);
    const num = r.int(2);
    let def: Version | undefined;
    let boot = 0;
    if (marks & WHOLE) {
      const hash = r.hex(4);
      boot = r.int(4);
      r.raw(2); // `alive` in force
      def = this.versions.get(`${hash}-${v}`);
      if (!def) {
        // the device is of another schema now: no change of its fits the state before
        this.cur = null;
        this.unknown = { v, hash };
        return "outdated";
      }
    } else def = this.cur?.v === v ? this.cur : [...this.versions.values()].find((x) => x.v === v);
    if (!def) return "refused";
    r.zero = def.old;
    if (sample) sample.zero = def.old;

    const got = new Map<string, unknown>();
    if (sample) {
      for (const f of def.fields) {
        if (!(f.to & SAMPLE)) continue;
        const x = sample.value(f);
        if (f.to & SCREEN) got.set(f.name, x);
      }
      if (!sample.done) return "refused";
    }
    let kind: Kind = "whole";
    if (marks & WHOLE) {
      for (const f of def.screen) if (!got.has(f.name)) got.set(f.name, r.value(f));
    } else {
      const mask = r.done ? null : r.bits(def.screen.length);
      // a board of `format` 1 sends the bits even when what changed is all in the sample
      if (mask && !mask.includes(true) && !(def.old && mask.length)) return "refused";
      kind = sample || mask ? "changed" : "same";
      if (this.cur !== def || this.behind || num !== ((this.#num + (kind === "changed" ? 1 : 0)) & 0xffff)) {
        // without the state before, the change of a list cannot be read
        this.behind = true;
        return "missed";
      }
      for (const [i, f] of def.screen.entries()) {
        if (!mask?.[i]) continue;
        if (got.has(f.name)) return "refused"; // it came in the sample
        got.set(f.name, f.type === "list" ? r.change(f, (this.#vals.get(f.name) as [Json[], number])[0]) : r.value(f));
      }
    }
    if (!r.done) return "refused";
    if (kind === "whole") {
      this.cur = this.#of = def;
      this.behind = false;
      this.boot = boot;
      this.#vals.clear();
    }
    this.#num = num;
    for (const [k, x] of got) this.#vals.set(k, [x, at]);
    return kind;
  }
}
