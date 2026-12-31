/**
 * The device's side of the binary contract in the simulator (contrato-1.md, P95): what the SDK's `publish()` does, enough for
 * a page to be written with no board. The screen by its rates, the samples by theirs, and the history the cloud would
 * keep, in memory. Not simulated: `tolerance`, `urgent`, the packets, the remote rates and the time of keeping. The state of a
 * schema of `format` 2 goes by here too (sim/schema.ts), with its lists.
 */

import type { Contract, ContractVersion } from "../src/v1.ts";
import { listBytes, listChange } from "./schema.ts";

/** `device.contract(contract)`: the simulated device's `publish()`. */
export interface SimContract {
  /** The start of the device: drawn, as at each power up. */
  readonly series: number;
  /** The device's state, `{ temperature, heat: { relay } }` or `{ "heat.relay": … }`: kept, and sent when due. */
  publish(state: Record<string, unknown>): void;
}

export interface SimSample {
  series: number;
  version: number;
  n: number;
  t: number;
  values: Map<string, unknown>;
}

interface Field {
  name: string;
  type: string;
  to: number;
  extra: unknown;
}
export type Values = ReadonlyMap<string, unknown>;

const fieldsOf = (v: ContractVersion): Field[] =>
  v.fields.map((f) => ({ name: f[0] as string, type: f[1] as string, to: f[2] as number, extra: f[3] }));

/** The state as `group.field` → value. */
export function flat(state: Record<string, unknown>, v: ContractVersion): Map<string, unknown> {
  const out = new Map<string, unknown>();
  for (const { name } of fieldsOf(v)) {
    const [a, b] = name.split(".") as [string, string?];
    const x = name in state ? state[name] : b === undefined ? undefined : (state[a] as Record<string, unknown> | undefined)?.[b];
    if (x === undefined) throw new TypeError(`devui-sim: publish() sem o campo ${name} do contrato`);
    out.set(name, x);
  }
  return out;
}

/** One value on the wire (contrato-1.md §1.1). */
export function encodeValue(f: { name: string; type: string; extra: unknown }, x: unknown): Buffer {
  const b = Buffer.alloc(4);
  const n = x as number;
  const bad = (): never => {
    throw new RangeError(`devui-sim: ${f.name} (${f.type}) não aceita ${JSON.stringify(x)}`);
  };
  switch (f.type) {
    case "bool":
      return Buffer.from([x ? 1 : 0]);
    case "enum": {
      const i = (f.extra as unknown[]).indexOf(x);
      return i < 0 ? bad() : Buffer.from([i]);
    }
    case "int8":
      return b.subarray(0, b.writeInt8(n));
    case "uint8":
      return b.subarray(0, b.writeUInt8(n));
    case "int16":
      return b.subarray(0, b.writeInt16LE(n));
    case "uint16":
    case "countdown":
      return b.subarray(0, b.writeUInt16LE(n));
    case "int32":
      return b.subarray(0, b.writeInt32LE(n));
    case "uint32":
    case "countup":
      return b.subarray(0, b.writeUInt32LE(n));
    case "float":
      return x === null ? Buffer.from([0, 0, 0xc0, 0x7f]) : b.subarray(0, b.writeFloatLE(n));
    case "decimal":
    case "decimal32": {
      const top = f.type === "decimal" ? 32767 : 2 ** 31 - 1;
      // to the nearest, the half away from zero; the generated module does not say `null`, so none is the null
      const w = x === null ? -top - 1 : Math.max(-top, Math.min(top, Math.sign(n) * Math.floor(Math.abs(n) * Number(f.extra) + 0.5)));
      return b.subarray(0, f.type === "decimal" ? b.writeInt16LE(w) : b.writeInt32LE(w));
    }
    case "ipv4":
      return Buffer.from(String(x).split(".").map(Number));
    case "text": {
      const t = Buffer.from(String(x));
      return t.length > 254 ? bad() : Buffer.concat([Buffer.from([t.length]), t]);
    }
    case "bytes": {
      const d = Buffer.from(x as Uint8Array);
      return Buffer.concat([b.subarray(0, b.writeUInt16LE(d.length)), d]);
    }
    case "list":
      return listBytes(f, x);
    default:
      return bad();
  }
}

/** A message as it comes to the tabs (contrato-1.md §3): with a field of the history alone in the contract, no sample. */
export function encodeMessage(version: number, v: ContractVersion, state: Values, o: {
  kind: "whole" | "changed" | "same";
  number: number;
  sample?: { n: number; when: number } | undefined;
  series?: number;
  alive?: number;
  changed?: readonly string[];
  /** The lists as the page has them: of a list, only the items that changed go. */
  before?: Values;
}): Uint8Array {
  const fields = fieldsOf(v);
  const values = (list: Field[]): Buffer => Buffer.concat(list.map((f) =>
    f.type === "list" && o.kind === "changed" ? listChange(f, state.get(f.name) as unknown[], o.before?.get(f.name) as unknown[] | undefined) : encodeValue(f, state.get(f.name))));
  const sample = fields.some((f) => f.to === 2) ? undefined : o.sample;
  const screen = fields.filter((f) => f.to & 1);
  const parts: Buffer[] = [Buffer.from([0xd1 | (sample ? 2 : 0) | (o.kind === "whole" ? 4 : 0)])];
  if (sample) {
    const x = values(fields.filter((f) => f.to & 2));
    const h = Buffer.alloc(10);
    h.writeUInt32LE(sample.n, 0);
    h.writeUInt32LE(sample.when, 4);
    h.writeUInt16LE(x.length, 8);
    parts.push(h, x);
  }
  const h = Buffer.alloc(4);
  h.writeUInt16LE(version, 0);
  h.writeUInt16LE(o.number, 2);
  parts.push(h);
  const here = (f: Field): boolean => !(sample && f.to & 2);
  if (o.kind === "whole") {
    const w = Buffer.alloc(10);
    w.write(v.hash.slice(0, 8), 0, "hex");
    w.writeUInt32LE(o.series ?? 0, 4);
    w.writeUInt16LE(o.alive ?? 30, 8);
    parts.push(w, values(screen.filter(here)));
  } else if (o.kind === "changed") {
    const mask = Buffer.alloc((screen.length + 7) >> 3);
    const list = screen.filter((f) => o.changed?.includes(f.name) && here(f));
    for (const f of list) mask[screen.indexOf(f) >> 3] = (mask[screen.indexOf(f) >> 3] as number) | (1 << (screen.indexOf(f) & 7));
    // with the change all in the sample, a schema of `format` 2 has no bits (contrato-2.md §3)
    if (list.length || !("actions" in v)) parts.push(mask, values(list));
  }
  return new Uint8Array(Buffer.concat(parts));
}

const UNITS: Record<string, number> = { ms: 1, s: 1000, min: 60_000, h: 3_600_000, d: 86_400_000 };
/** A rate of the module: ms, or as the contract's file writes it (`"2s"`). */
function rate(o: unknown, key: string, def: number): number {
  const x = (o as Record<string, unknown> | null | undefined)?.[key];
  const m = typeof x === "string" ? /^(\d+)(ms|s|min|h|d)$/.exec(x) : null;
  return m ? Number(m[1]) * (UNITS[m[2] as string] as number) : typeof x === "number" && x > 0 ? x : def;
}

/** @internal The device's publisher and its history. */
export class Publisher implements SimContract {
  readonly name: string;
  readonly contract: Contract;
  readonly series = 1 + Math.floor(Math.random() * 0xfffffffe);
  readonly stored: SimSample[] = [];
  #v: ContractVersion;
  #version: number;
  #every: number;
  #sampleEvery: number;
  #send: (b: Uint8Array, whole: boolean) => boolean;
  #state: Map<string, unknown> | null = null;
  #sent = new Map<string, string>();
  /** Of a countdown and a countup: the value the page has, and when it went. */
  #counts = new Map<string, [number, number]>();
  /** The lists the page has. */
  #lists = new Map<string, unknown>();
  #number = Math.floor(Math.random() * 0x10000);
  #n = 0;
  #sample: { n: number; when: number } | undefined;
  #at = { sent: 0, whole: 0, sample: 0 };
  #timer: ReturnType<typeof setTimeout> | undefined;
  #due = true;
  readonly #from = Date.now();

  /** `send`: false when there is nobody to send to. */
  constructor(contract: Contract, version: number | undefined, send: (b: Uint8Array, whole: boolean) => boolean) {
    this.name = contract.name;
    this.contract = contract;
    this.#version = version ?? Math.max(...Object.keys(contract.versions).map(Number));
    const v = contract.versions[this.#version];
    if (!v) throw new RangeError(`devui-sim: o contrato ${contract.name} não tem a versão ${this.#version}`);
    this.#v = v;
    this.#every = rate(v.screen, "every", 2000);
    this.#sampleEvery = v.history ? rate(v.history, "every", 60_000) : Infinity;
    this.#send = send;
  }

  publish(state: Record<string, unknown>): void {
    this.#state = flat(state, this.#v);
    for (const f of fieldsOf(this.#v)) encodeValue(f, this.#state.get(f.name)); // out of shape: here, in the script's call
    this.#pump();
  }

  /** The whole state, asked for or because someone opened the page: one a second at most. */
  whole(): void {
    this.#due = true;
    this.#pump();
  }

  /** What changed goes now, without waiting for the screen's rate: a request changed it. */
  soon(): void {
    if (this.#state) this.#out(this.#state, this.#due, Date.now());
  }

  stop(): void {
    clearTimeout(this.#timer);
  }

  #pump(): void {
    const s = this.#state;
    if (!s) return;
    const now = Date.now();
    const at = this.#at;
    if (now - at.sample >= this.#sampleEvery) {
      at.sample = now;
      const n = this.#n++;
      this.stored.push({ series: this.series, version: this.#version, n, t: now, values: new Map(s) });
      if (this.stored.length > 20_000) this.stored.shift();
      this.#sample = { n, when: now - this.#from };
    }
    const whole = this.#due || now - at.whole >= rate(this.#v.screen, "whole", 60_000);
    const wait = Math.max(0, this.#due ? (at.whole ? at.whole + 1000 - now : 0) : at.sent + this.#every - now);
    if (wait === 0) this.#out(s, whole, now);
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#pump();
    }, wait || this.#every);
    this.#timer.unref();
  }

  #out(s: Map<string, unknown>, whole: boolean, now: number): void {
    const wire = (f: Field): string => encodeValue(f, s.get(f.name)).toString("hex");
    const screen = fieldsOf(this.#v).filter((f) => f.to & 1);
    // a countdown and a countup go on by themselves in the page: they come again when they are off from there by more than a
    // second, as the board's do (a count that restarted, stopped or jumped)
    const count = (f: Field): boolean => f.type.startsWith("count");
    const off = (f: Field): boolean => {
      const [x, t] = this.#counts.get(f.name) ?? [0, 0];
      const gone = Math.floor((now - t) / 1000);
      return Math.abs(Number(s.get(f.name)) - (f.type === "countup" ? x + gone : Math.max(0, x - gone))) > 1;
    };
    const changed = screen.filter((f) => (count(f) ? off(f) : this.#sent.get(f.name) !== wire(f))).map((f) => f.name);
    const only = this.#v.historyOnly ?? fieldsOf(this.#v).some((f) => f.to === 2);
    const sample = only ? undefined : this.#sample;
    const alive = rate(this.#v.screen, "alive", 30_000);
    if (!whole && !sample && changed.length === 0 && now - this.#at.sent < alive) return;
    const kind = whole ? "whole" : changed.length ? "changed" : "same";
    const number = kind === "same" && !sample ? this.#number : (this.#number + 1) & 0xffff;
    if (!this.#send(encodeMessage(this.#version, this.#v, s, { kind, number, sample, series: this.series, alive: alive / 1000, changed, before: this.#lists }), whole)) return;
    this.#number = number;
    this.#sample = undefined;
    this.#at.sent = now;
    if (whole) {
      this.#at.whole = now;
      this.#due = false;
    }
    for (const f of screen) {
      if (f.type === "list") this.#lists.set(f.name, structuredClone(s.get(f.name)));
      if (!count(f)) this.#sent.set(f.name, wire(f));
      else if (whole || changed.includes(f.name)) this.#counts.set(f.name, [Number(s.get(f.name)), now]);
    }
  }
}

/** The samples of one answer, as the cloud's. */
const MAX_SAMPLES = 6000;
/** A value in the cloud's JSON: `bytes` in base64. */
const inJson = (x: unknown): unknown => (x instanceof Uint8Array ? Buffer.from(x).toString("base64") : (x ?? null));

/** The cloud's answer to `{op: "history"}` (contrato-1.md §8), from the samples of the simulator. */
export function history(p: Pick<Publisher, "name" | "stored"> | null, q: Record<string, unknown>): { status: number; body: unknown } {
  const no = (field: string, why: string) => ({ status: 400, body: { error: "invalido", field, why } });
  if (q["op"] !== "history") return { status: 503, body: { error: "indisponivel", why: "o simulador não tem o banco simples: ele é da nuvem (portal de verdade)" } };
  const fields = q["fields"];
  if (!Array.isArray(fields) || fields.length === 0) return no("fields", "a lista dos campos");
  const instant = (k: string, none: number): number => (q[k] === undefined ? none : typeof q[k] === "string" ? Date.parse(q[k]) : NaN);
  const from = typeof q["last_ms"] === "number" ? Date.now() - q["last_ms"] : instant("from", NaN);
  const to = instant("to", Infinity);
  if (Number.isNaN(from)) return no("from", "last_ms, ou from em ISO");
  if (Number.isNaN(to)) return no("to", "to em ISO");
  const after = q["cursor"] === undefined ? -1 : Number(q["cursor"]);
  if (Number.isNaN(after)) return no("cursor", "cursor inválido");
  const samples = p && p.name === q["contract"] ? p.stored : [];
  const list = samples.filter((s) => s.t >= from && s.t <= to && s.n > after);
  const points = q["points"] as number | undefined;
  const answer = (l: SimSample[], t: number[], v: (f: string) => unknown[], more: object) => ({
    status: 200,
    body: { series: l[0] ? [{ series: l[0].series, first: l[0].n, version: l[0].version, t, n: l.map((s) => s.n), v: Object.fromEntries(fields.map((f: string) => [f, v(f)])) }] : [], ...more },
  });
  if (points === undefined || list.length <= MAX_SAMPLES) {
    const l = list.slice(0, MAX_SAMPLES);
    return answer(l, l.map((s) => s.t), (f) => l.map((s) => inJson(s.values.get(f))), { next: l.length < list.length ? String(l.at(-1)?.n) : null });
  }
  // reduced: a point for each stretch of time with samples
  const start = (list[0] as SimSample).t;
  const step = Math.floor(((list.at(-1) as SimSample).t - start) / points) + 1;
  const by = new Map<number, SimSample[]>();
  for (const s of list) {
    const i = Math.floor((s.t - start) / step);
    const l = by.get(i);
    if (l) l.push(s);
    else by.set(i, [s]);
  }
  const stretches = [...by];
  return answer(stretches.map(([, l]) => l.at(-1) as SimSample), stretches.map(([i]) => start + i * step), (f) => stretches.map(([, l]) => {
    const all = l.map((s) => s.values.get(f));
    const numbers = all.filter((x) => typeof x === "number");
    const number = all.some((x) => typeof x === "number");
    return { ...(number ? { min: Math.min(...numbers), max: Math.max(...numbers) } : {}), last: inJson(all.at(-1)) };
  }), { next: null, bucket_ms: step });
}
