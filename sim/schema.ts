/**
 * The board of a schema in the simulator (contrato-2.md): what the program and the SDK do with `casa.h`, enough for a page to be
 * written with no board. The names are the ones of the firmware (`on`, `ui`, `done`), and `loop()` is the `thing.loop()`, which
 * the simulator calls 20 times a second. Not simulated: `from` of the API, the deadline of a request in the program's queue, and
 * what contract.ts says of the state.
 */

import { allowed, Bytes, put, putAll, Version, wire, type Schema, type Value } from "../src/schema.ts";
import type { Contract } from "../src/v1.ts";
import type { Publisher } from "./contract.ts";

type Json = Record<string, unknown>;
const obj = (v: unknown): v is Json => typeof v === "object" && v !== null;

/** What a function of an action, or `on.set`, gives back: `p.ok`, `p.later`, or a reason of the schema (`p.sem_energia`). */
export interface SimOutcome {
  readonly result: "ok" | "later" | "refused";
  /** The position of the reason in the schema. */
  readonly reason: number;
}
/** What a function of an action gets: the parameters, `ok`, `later`, each reason, `reply` (what it returns) and who asked. */
export type SimCall = Json & { ok: SimOutcome; later: SimOutcome; reply: Json; from: "people"; role: string; who: string };
type Handler = (p: SimCall) => unknown;

/** `device.thing(schema)`: the program's side of the schema, with the names of the firmware. */
export interface SimThing {
  /** The variables: `thing.state.lampada.intensidade = 125` goes to the pages by itself. */
  readonly state: Json;
  /** The program's functions: `on.portao.abrir = (p) => …`, `on.set = (novo) => …`, `on.changed = (state) => …`. */
  readonly on: Json;
  /** The actions to the pages: `ui.portao.abrir({ tempo: 5 })`. */
  readonly ui: Json;
  /** The end of an action that answered `p.later`: `done.cartao.formatar.ok({ livre: 1200 })`, or a reason of it. */
  readonly done: Json;
  /** The start of the board, which `once` goes by. */
  readonly boot: number;
  /** Compares the variables and publishes what changed. */
  loop(): void;
  /** The board starts again: another start, and nothing of the `once` before. The variables stay. */
  restart(): void;
}

const RESULT = { ok: 0, refused: 1, invalid: 2, scheme: 3, unknown: 4, busy: 5, forbidden: 6, no_handler: 8, pending: 9, restarted: 10, repeated: 11 };
const ROLES = ["", "owner", "operator", "reader"];

const zero = (f: Value): unknown => {
  if (f.type === "bool") return false;
  if (f.type === "enum") return (f.extra as unknown[])[0];
  if (f.type.startsWith("decimal")) return null;
  if (f.type === "text") return "";
  if (f.type === "bytes") return new Uint8Array(0);
  if (f.type === "ipv4") return "0.0.0.0";
  if (f.type === "list") return f.fixed ? Array.from({ length: f.count }, () => Object.fromEntries(f.items.map((x) => [x.name, zero(x)]))) : [];
  return 0;
};
const at = (root: Json, name: string): [Json, string] => {
  const [a, b] = name.split(".") as [string, string?];
  return b === undefined ? [root, a] : [(Object.hasOwn(root, a) ? root[a] : (root[a] = {})) as Json, b];
};

export interface SimBoardHost {
  /** A new publisher: at the start, and at each restart. */
  publisher(contract: Contract, version: number): Publisher;
  /** To every page. */
  emit(b: Uint8Array): void;
  log(text: string): void;
}

/** @internal */
export class Board implements SimThing {
  readonly state: Json = {};
  readonly on: Json = {};
  readonly ui: Json = {};
  readonly done: Json = {};
  readonly version: Version;
  /** Some action takes a reader: the relay lets readers send (READER_DATA). */
  readonly readers: boolean;
  #schema: Schema;
  #h: SimBoardHost;
  #p: Publisher;
  #once = new Map<string, Uint8Array | null>();
  #later = new Map<string, (b: Uint8Array) => void>();
  #quick = "";
  #timer: ReturnType<typeof setInterval>;

  constructor(schema: Schema, version: number | undefined, h: SimBoardHost) {
    this.#schema = schema;
    this.#h = h;
    const n = version ?? Math.max(...Object.keys(schema.versions).map(Number));
    if (!schema.versions[n]) throw new RangeError(`devui-sim: o esquema ${schema.name} não tem a versão ${n}`);
    this.version = new Version(n, schema.versions[n]);
    this.readers = this.version.actions.some((a) => a.to & 1 && a.more.role === 3);
    for (const f of this.version.fields) {
      const [o, k] = at(this.state, f.name);
      o[k] = zero(f);
    }
    this.version.actions.forEach((a, i) => {
      if (a.to & 1) {
        at(this.on, a.name);
        const end = (code: number, detail: number[] = []): void => {
          const answer = this.#later.get(a.name);
          if (!answer) throw new Error(`devui-sim: done.${a.name}: nenhuma chamada esperando`);
          this.#later.delete(a.name);
          answer(Uint8Array.from([0xe2, code, ...detail]));
        };
        const [o, k] = at(this.done, a.name);
        o[k] = Object.fromEntries([["ok", (v: Json = {}) => end(RESULT.ok, putAll(a.returns, v))], ...a.refuse.map((r, j) => [String(r), () => end(RESULT.refused, [j])])]);
      }
      if (a.to & 2) {
        const [o, k] = at(this.ui, a.name);
        o[k] = (params: Json = {}) => {
          this.#h.emit(Uint8Array.from([0xe3, ...this.version.mark, i, ...putAll(a.params, params)]));
          this.#h.log(`ui.${a.name}(${JSON.stringify(params)})`);
        };
      }
    });
    this.#p = h.publisher(schema as unknown as Contract, n);
    this.#timer = setInterval(() => this.loop(), 50);
    this.#timer.unref();
  }

  get boot(): number {
    return this.#p.series;
  }
  get publisher(): Publisher {
    return this.#p;
  }

  loop(): void {
    this.#p.publish(this.state);
    // bool and enum do not wait for the screen's rate
    const quick = JSON.stringify(this.version.screen.filter((f) => f.type === "bool" || f.type === "enum").map((f) => {
      const [o, k] = at(this.state, f.name);
      return o[k];
    }));
    if (quick !== this.#quick) this.#p.soon();
    this.#quick = quick;
  }

  restart(): void {
    this.#once.clear();
    this.#later.clear();
    this.#p.stop();
    this.#p = this.#h.publisher(this.#schema as unknown as Contract, this.version.v);
    this.loop();
  }

  stop(): void {
    clearInterval(this.#timer);
    this.#p.stop();
  }

  /** A reader's message the board takes: an action with `role` of a reader. */
  forReader(b: Uint8Array): boolean {
    return b[0] === 0xe1 && this.version.actions[b[5] as number]?.more.role === 3;
  }

  /** A message of a page, answered by `reply`; false: it is not of the schema. The checks and their order are of contrato-2.md §4.1. */
  take(b: Uint8Array, user: { id: string; role: string }, reply: (b: Uint8Array) => void): boolean {
    if (b[0] !== 0xe0 && b[0] !== 0xe1) return false;
    const end = (code: number, ...detail: number[]): true => {
      reply(Uint8Array.from([0xe2, code, ...detail]));
      return true;
    };
    const v = this.version;
    if (v.mark.some((x, i) => b[1 + i] !== x)) return end(RESULT.scheme, ...wire(v.v, 2), ...v.mark);
    const may = (more: Json): boolean => {
      const r = ROLES.indexOf(user.role);
      return r > 0 && r <= Number(more.set ?? more.role ?? 2) && (Number(more.from ?? 3) & 1) === 1;
    };
    const r = new Bytes(b.subarray(5));
    if (b[0] === 0xe0) {
      const change = new Map<Value, unknown>();
      try {
        const bits = r.bits(v.settable.length);
        v.settable.forEach((f, i) => bits[i] && change.set(f, f.type === "list" ? this.#positions(r, f) : r.value(f)));
        if (!r.done || change.size === 0) return end(RESULT.invalid, 255);
      } catch {
        return end(RESULT.invalid, 255);
      }
      for (const f of change.keys()) if (!may(f.more)) return end(RESULT.forbidden);
      for (const [f, x] of change) if (!allowed(f, f.type === "list" ? Object.values(x as Json) : x)) return end(RESULT.invalid, v.settable.indexOf(f));
      return this.#change(change, user, end);
    }
    const n = b[5] as number;
    const a = v.actions[n];
    if (!a || !(a.to & 1)) return end(RESULT.unknown);
    let id = "";
    let boot = 0;
    let params: Json;
    try {
      r.int(1);
      if (a.more.once) {
        id = r.hex(8);
        boot = r.int(4);
      }
      params = r.all(a.params);
      if (!r.done) return end(RESULT.invalid, 255);
    } catch {
      return end(RESULT.invalid, 255);
    }
    if (!may(a.more)) return end(RESULT.forbidden);
    const wrong = a.params.findIndex((f) => !allowed(f, params[f.name]));
    if (wrong >= 0) return end(RESULT.invalid, wrong);
    if (id) {
      if (boot !== this.boot) return end(RESULT.restarted, ...wire(this.boot, 4));
      const known = this.#once.get(id);
      if (known === null) return end(RESULT.pending);
      if (known) return known[1] === RESULT.ok ? end(RESULT.repeated) : (reply(known), true);
    }
    if (this.#later.has(a.name)) return end(RESULT.busy);
    const [o, k] = at(this.on, a.name);
    const fn = o[k] as Handler | undefined;
    if (typeof fn !== "function") return end(RESULT.no_handler);
    if (id) {
      if (this.#once.size >= 16) {
        const old = [...this.#once].find(([, x]) => x);
        if (!old) return end(RESULT.busy); // none of them ended: to forget one would let its repetition be done again
        this.#once.delete(old[0]);
      }
      this.#once.set(id, null);
    }
    const answer = (x: Uint8Array): void => {
      if (id && this.#once.has(id)) this.#once.set(id, x);
      this.loop();
      this.#p.soon(); // the state first
      reply(x);
    };
    const p = this.#call(params, a.refuse, user);
    void Promise.resolve(fn(p)).then((out) => {
      const { result = "ok", reason = 0 } = (obj(out) ? out : {}) as Partial<SimOutcome>;
      if (result === "later") this.#later.set(a.name, answer);
      else answer(Uint8Array.from(result === "refused" ? [0xe2, RESULT.refused, reason] : [0xe2, RESULT.ok, ...putAll(a.returns, p.reply)]));
    }).catch((e: unknown) => this.#h.log(`erro em on.${a.name}: ${String(e)}`));
    return true;
  }

  #call(values: Json, reasons: unknown[], user: { id: string; role: string }): SimCall {
    const out = (result: SimOutcome["result"], reason = 0): SimOutcome => ({ result, reason });
    return {
      ...Object.fromEntries(reasons.map((x, i) => [String(x), out("refused", i)])),
      ...values, ok: out("ok"), later: out("later"), reply: {}, from: "people", role: user.role, who: user.id,
    };
  }

  /** The items of a list in a change, by position. */
  #positions(r: Bytes, f: Value): Json {
    const out: Json = {};
    const k = r.int(1);
    if (k === 0) throw new RangeError();
    for (let i = 0, last = -1; i < k; i++) {
      const p = r.int(1);
      if (p <= last || p >= f.count) throw new RangeError();
      last = p;
      const bits = r.bits(f.items.length);
      if (!bits.includes(true)) throw new RangeError();
      out[p] = Object.fromEntries(f.items.filter((_x, j) => bits[j]).map((x) => [x.name, r.value(x)]));
    }
    return out;
  }

  #change(change: Map<Value, unknown>, user: { id: string; role: string }, end: (code: number, ...detail: number[]) => true): true {
    const next = structuredClone(this.state);
    for (const [f, x] of change) {
      const [o, k] = at(next, f.name);
      if (f.type !== "list") o[k] = x;
      else for (const [p, item] of Object.entries(x as Json)) Object.assign((o[k] as Json[])[Number(p)] as Json, item);
    }
    const { set, changed } = this.on as { set?: Handler; changed?: (s: Json) => void };
    let out: unknown;
    try {
      out = set?.(this.#call(next, this.version.refuse, user));
    } catch (e) {
      this.#h.log(`erro em on.set: ${String(e)}`); // as an action's: no answer, and the simulator goes on
      return true;
    }
    if (obj(out) && out.result === "refused") return end(RESULT.refused, Number(out.reason));
    // the variables the program holds go on being the same objects
    for (const f of change.keys()) {
      const [from, k] = at(next, f.name);
      at(this.state, f.name)[0][k] = from[k];
    }
    changed?.(this.state);
    this.loop();
    this.#p.soon();
    return end(RESULT.ok);
  }
}

/** @internal A board with no program (`devui-sim --schema`): each action answers ok, and the numbers nobody sets go up and down. */
export function demo(t: SimThing, v: Version): void {
  for (const a of v.actions) {
    if (!(a.to & 1)) continue;
    const [o, k] = at(t.on, a.name);
    o[k] = (p: SimCall) => {
      for (const f of a.returns) p.reply[f.name] = f.optional ? null : zero(f);
      return p.ok;
    };
  }
  const moving = v.fields.filter((f) => !f.more.set && (f.type === "float" || f.type.startsWith("decimal")));
  setInterval(() => {
    for (const f of moving) {
      const [o, k] = at(t.state, f.name);
      o[k] = 20 + 5 * Math.sin(Date.now() / 20_000);
    }
  }, 1000).unref();
}

/** The value of a list, whole: what contract.ts writes in a state. */
export const listBytes = (f: { name: string; type: string; extra: unknown }, x: unknown): Buffer => {
  const [v] = new Version(0, { hash: "", fields: [[f.name, f.type, 1, f.extra]] }).fields;
  return Buffer.from(put(v as Value, x));
};
/** And only the items that are other than before, when that is less (contrato-2.md §3). */
export function listChange(f: { name: string; type: string; extra: unknown }, x: unknown[], old: unknown[] | undefined): Buffer {
  const [, fixed, items] = f.extra as [number, number, unknown[][]];
  const one = (i: unknown): Buffer => listBytes({ name: f.name, type: "list", extra: [1, 1, items] }, [i]);
  const now = x.map(one);
  const news = now.flatMap((b, i) => (old && i < old.length && one(old[i]).equals(b) ? [] : [Buffer.concat([Buffer.from([i]), b])]));
  const some = Buffer.concat(news);
  const all = Buffer.concat(now);
  const head = fixed ? [] : [x.length];
  return news.length === 255 || all.length < some.length ? Buffer.from([...head, 255, ...all]) : Buffer.from([...head, news.length, ...some]);
}
