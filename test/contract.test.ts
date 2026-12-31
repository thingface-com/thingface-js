// The binary contract and the history (contrato-1.md, P95): every message and every reader of contrato-1.vec, and then the
// page's side through connect() against a fake relay and a fake portal. The contracts refused are the generator's (the
// SDK's CLI); here only their number is checked, so that a vector never goes by unseen.

import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { connect, type ConnectOptions, type Contract, type ContractMeta, type Device, type HistoryMeta, type HistoryPoint, type PortLike } from "../src/v1.ts";
import { Engine, Reader } from "../src/contract.ts";
import { encodeMessage, flat, history } from "../sim/contract.ts";
import { FakeWS, last, opts, tlvs, u64, u8, utf8 } from "./fake.ts";

type Json = Record<string, unknown>;
interface Canon {
  name: string;
  version: number;
  fields: { name: string; type: string; to: number; scale?: number; values?: string[]; null?: boolean; max?: number }[];
  screen: unknown;
  history: unknown;
}

const unhex = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, "hex"));

/** The module the CLI writes, from the canonical JSON. */
function moduleOf(c: Canon, hash: string): Contract {
  return {
    name: c.name,
    versions: {
      [c.version]: {
        hash,
        fields: c.fields.map((f) => [f.name, f.type, f.to, f.scale ?? f.values ?? f.max ?? null]),
        historyOnly: c.fields.some((f) => f.to === 2),
        screen: c.screen,
        history: c.history,
      },
    },
  };
}

// The vectors.

const blocks = readFileSync(new URL("./vectors/contrato-1.vec", import.meta.url), "utf8").split("\n").filter((l) => l && !l.startsWith("#"))
  .join("\n").split(/\nend(?:\n|$)/).filter(Boolean).map((b) => b.split("\n").map((l) => {
    const t = l.trim();
    const i = t.indexOf(" ");
    return i < 0 ? [t, ""] as const : [t.slice(0, i), t.slice(i + 1)] as const;
  }));
const of = (kind: string) => blocks.filter((b) => b[0]?.[0] === kind).map((b) => ({ name: b[0]?.[1] as string, lines: b.slice(1), get: (k: string) => b.find(([w]) => w === k)?.[1] as string }));
const canon = new Map(of("contract").filter((c) => c.get("canon")).map((c) => [c.name, { c: JSON.parse(c.get("canon")) as Canon, hash: c.get("hash"), text: c.get("canon") }]));
const contractOf = (name: string): Contract => {
  const x = canon.get(name);
  assert.ok(x, name);
  return moduleOf(x.c, x.hash);
};
/** The reader's state as the vectors write it: `group.field`, and bytes in hex. */
function plain(state: Json | null): Json {
  const out: Json = {};
  for (const [k, v] of Object.entries(state ?? {})) {
    if (v instanceof Uint8Array) out[k] = Buffer.from(v).toString("hex");
    else if (typeof v === "object" && v !== null) for (const [g, x] of Object.entries(v)) out[`${k}.${g}`] = x;
    else out[k] = v;
  }
  return out;
}
/** What is left of a value after the wire. */
function wired(f: Canon["fields"][number], v: unknown): unknown {
  if (f.type === "float") return v === null ? null : Math.fround(v as number);
  if (f.type === "decimal" || f.type === "decimal32") {
    if (v === null) return f.null ? null : 0;
    const top = f.type === "decimal" ? 32767 : 2 ** 31 - 1;
    const n = Math.sign(v as number) * Math.floor(Math.abs(v as number) * (f.scale as number) + 0.5);
    return Math.max(-top, Math.min(top, n)) / (f.scale as number);
  }
  if (f.type === "text") {
    let t = v as string;
    while (Buffer.byteLength(t) > (f.max as number)) t = t.slice(0, -1);
    return t;
  }
  return v;
}

test("contrato: os vetores estão todos aqui, e o hash de cada contrato é o do JSON canônico", () => {
  assert.deepEqual([of("contract").length, canon.size, of("message").length, of("reader").length], [34, 6, 12, 8]);
  for (const [name, { text, hash }] of canon) assert.equal(createHash("sha256").update(text).digest("hex"), hash, name);
});

test("contrato: cada mensagem dos vetores, lida e escrita", () => {
  for (const m of of("message")) {
    const { c, hash } = canon.get(m.get("contract")) as { c: Canon; hash: string };
    const contract = moduleOf(c, hash);
    const w = JSON.parse(m.get("write")) as { kind: "whole" | "changed" | "same" | "none"; number: number; series?: number; alive?: number; changed?: string[]; sample?: [number, number] };
    const state = JSON.parse(m.get("state")) as Json;
    const want = Object.fromEntries(c.fields.map((f) => [f.name, wired(f, state[f.name])]));
    const r = new Reader(contract);
    if (m.get("tabs") === "-") {
      assert.equal(r.read(unhex(m.get("bytes"))), "refused", `${m.name}: a sample alone is not for a page`);
      continue;
    }
    const v = Object.values(contract.versions)[0] as Contract["versions"][string];
    const values = (s: Json) => flat(Object.fromEntries(c.fields.map((f) => [f.name, f.type === "bytes" ? unhex(s[f.name] as string) : s[f.name]])), v);
    // written: the simulator's encoder gives the same bytes (it has no `null: false`: a value that is none goes as 0)
    const sample = w.sample && { n: w.sample[0], when: w.sample[1] };
    if (w.kind === "none") assert.fail(m.name);
    const tabs = encodeMessage(c.version, v, values({ ...want, ...(c.name === "types" ? { d: state["d"], dn: state["dn"] } : {}) }), { kind: w.kind, number: w.number, sample, series: w.series ?? 0, alive: (w.alive ?? 30000) / 1000, changed: w.changed ?? [] });
    if (c.name !== "energy" || w.kind !== "whole") assert.equal(Buffer.from(tabs).toString("hex"), m.get("tabs"), m.name);
    // read: a change goes over a whole state of other values, with the number before it
    const blank: Json = Object.fromEntries(c.fields.map((f) => [f.name, f.type === "enum" ? "waiting" : f.type === "ipv4" ? "1.2.3.4" : f.type === "text" ? "?" : f.type === "bytes" ? "07" : f.type === "bool" ? false : 7]));
    if (w.kind !== "whole") {
      const before = (w.number + 65536 - (w.kind === "changed" || w.sample ? 1 : 0)) % 65536;
      assert.equal(r.read(encodeMessage(c.version, v, values(blank), { kind: "whole", number: before, series: 7 })), "whole");
    }
    const at = Date.now();
    assert.equal(r.read(unhex(m.get("tabs")), at), w.kind === "same" && w.sample ? "changed" : w.kind, m.name);
    const only = c.fields.some((f) => f.to === 2);
    const sent = (f: Canon["fields"][number]): boolean => w.kind === "whole" || (w.changed ?? []).includes(f.name) || (!!w.sample && !only && (f.to & 2) !== 0);
    assert.deepEqual(plain(r.state(at)), Object.fromEntries(c.fields.filter((f) => f.to & 1).map((f) => [f.name, sent(f) ? want[f.name] : blank[f.name]])), m.name);
    if (w.sample && !only) {
      assert.deepEqual([r.sample?.n, Object.fromEntries(r.sample?.values ?? [])], [w.sample[0], Object.fromEntries(c.fields.filter((f) => f.to & 2).map((f) => [f.name, want[f.name]]))], m.name);
    } else assert.equal(r.sample, null, m.name);
  }
});

test("contrato: cada leitor dos vetores, com o contrato do módulo e com a versão que veio da nuvem", () => {
  for (const x of of("reader")) {
    const { c, hash } = canon.get(x.get("contract")) as { c: Canon; hash: string };
    const cloud = new Reader({ name: c.name, versions: {} });
    assert.ok(cloud.add(c.version, hash, moduleOf(c, hash).versions[c.version]));
    for (const r of [new Reader(moduleOf(c, hash)), cloud]) {
      let steps = 0;
      const at = Date.now();
      for (const [i, [word, rest]] of x.lines.entries()) {
        if (word !== "read") continue;
        const [, want] = x.lines[i + 1] as readonly [string, string];
        const sp = want.indexOf(" ");
        const before = plain(r.state(at));
        const kind = r.read(unhex(rest), at);
        assert.equal(kind, sp < 0 ? want : want.slice(0, sp), `${x.name}, ${++steps}`);
        assert.deepEqual(plain(r.state(at)), sp < 0 ? before : JSON.parse(want.slice(sp + 1)), `${x.name}, ${steps}`);
      }
      assert.ok(steps > 1);
    }
  }
});

test("contrato: um byte trocado no hash é outro contrato; bit da máscara além dos campos, enum fora e UTF-8 partido são recusados", () => {
  const full = contractOf("full");
  const whole = of("message").find((m) => m.name === "completo")?.get("tabs") as string;
  const b = unhex(whole);
  (b[5] as number) ^= 1;
  assert.equal(new Reader(full).read(b), "outdated");
  const r = new Reader(full);
  assert.equal(r.read(unhex(whole)), "whole");
  assert.equal(r.read(unhex("d10200000004" + "03")), "refused", "enum 3 of 3 values");
  assert.equal(r.read(unhex("d1020000008001c3")), "refused", "half a character");
  assert.equal(r.read(unhex("d10200000002" + "02")), "refused", "a bool is 0 or 1");
  assert.equal(r.read(unhex("d10200000004" + "00")), "changed");
  const types = contractOf("types"); // 12 fields: 4 bits left in the mask
  const t = new Reader(types);
  assert.equal(t.read(unhex(of("message").find((m) => m.name.startsWith("todos os tipos"))?.get("tabs") as string)), "whole");
  assert.equal(t.read(unhex("d1ffff01000010")), "refused");
});

test("contrato: depois de uma perda ou de outro contrato, nem o número certo faz uma mudança valer", () => {
  const whole = msg({ kind: "whole", number: 1 });
  const two = msg({ kind: "changed", number: 2, changed: ["note"] }, { note: "b" });
  const r = new Reader(FULL);
  assert.deepEqual([r.read(whole), r.read(msg({ kind: "same", number: 9 })), r.read(two)], ["whole", "missed", "missed"]);
  const q = new Reader(FULL);
  assert.deepEqual([q.read(whole), q.read(msg({ kind: "whole", number: 1 }, {}, { ...V, hash: "ab".repeat(32) })), q.read(two)], ["whole", "outdated", "missed"]);
  // a sample of 4 bytes where the contract has 3
  const n = new Reader(FULL);
  n.read(whole);
  assert.equal(n.read(unhex("d37111010047ab1400040000800000" + "02000200")), "refused");
  assert.equal(n.read(unhex("d37111010047ab14000300008000" + "02000200")), "changed");
});

// The page's side.

const VERSION = 2;
/** What the cloud answers at /_devui/contract/6faecd8b-2.json. */
const ofCloud = { name: "thermostat", version: VERSION, ...contractOf("full").versions[VERSION] };
const FULL = contractOf("full");
const V = FULL.versions[VERSION] as Contract["versions"][string];
const STATE = { temperature: 20, "heat.relay": false, "heat.state": "off", "heat.wait_s": 90, uptime_s: 100, wifi_rssi: -60, ip: "10.0.0.1", note: "a" };
const msg = (o: Parameters<typeof encodeMessage>[3], s: Json = {}, v = V, version = VERSION): Uint8Array => encodeMessage(version, v, flat({ ...STATE, ...s }, v), { series: 7, ...o });

const flush = async (): Promise<void> => {
  for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
};
/** Moves the mocked clock, running the promises between the steps. */
async function advance(ms: number, step = 500): Promise<void> {
  for (let t = 0; t < ms; t += step) {
    mock.timers.tick(Math.min(step, ms - t));
    await flush();
  }
}

let id = 0;
const push = (b: Uint8Array, flags = 0): void => last().push(0x20, flags, ++id, b);
const STATE_FLAG = 0x10;
function welcome(extra: [number, Uint8Array][] = [], canSend = 1): void {
  FakeWS.greet = (ws) => {
    id = 1;
    ws.push(0x70, 0, 1, tlvs(...new Map<number, Uint8Array>([[0x60, u8(canSend ? 1 : 3)], [0x77, u8(canSend)], [0x61, new Uint8Array(8)], [0x78, u8(1)], ...extra])));
  };
}
const devices: Device[] = [];
async function open(o: Partial<ConnectOptions> = {}): Promise<Device> {
  const p = connect(opts({ welcomeMs: 1000, contractModule: async () => ({ Engine }), fetch: async () => ({ ok: false, status: 404, headers: { get: () => null }, json: async () => null }), ...o }));
  mock.timers.tick(0);
  await flush();
  const d = await p;
  devices.push(d);
  return d;
}
/** The questions for the whole state that went out: 0xDF, or WANT_STATE. */
const asks = (): string[] => last().sent.filter((b) => b[0] === 0x76 || (b[0] === 0x20 && b.length === 9 && b[8] === 0xdf)).map((b) => (b[0] === 0x76 ? `want ${b.length} ${b[4]}` : `df ${b[1]}`));

test.beforeEach(() => mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_800_000_000_000 }));
test.afterEach(async () => {
  for (const d of devices.splice(0)) d.close();
  await flush();
  FakeWS.greet = null;
  mock.timers.reset();
});

test("contract(): o estado como objeto, com grupos; as contagens andam sozinhas; o on('message') segue igual e na ordem", async () => {
  welcome();
  const d = await open();
  const seen: unknown[] = [];
  d.on("message", (m) => seen.push(m instanceof ArrayBuffer ? m.byteLength : m));
  const s = d.contract<{ temperature: number; uptime_s: number; heat: { relay: boolean; state: string; wait_s: number } }>(FULL);
  assert.equal(String(s.current), "null");
  assert.equal(d.contract(FULL), s, "the same contract, the same state");
  const got: [unknown, ContractMeta][] = [];
  const off = s.on("state", (x, meta) => got.push([x.temperature, meta]));
  await flush();
  const a = msg({ kind: "whole", number: 1 });
  push(a, STATE_FLAG);
  push(utf8('{"led":true}'), 4);
  const b = msg({ kind: "changed", number: 2, changed: ["temperature"] }, { temperature: 21.5 });
  push(b);
  assert.deepEqual(seen, [a.length, { led: true }, b.length]);
  assert.deepEqual(got, [[20, { live: true, at: Date.now(), version: 2 }], [21.5, { live: true, at: Date.now(), version: 2 }]]);
  assert.deepEqual(s.current?.heat, { relay: false, state: "off", wait_s: 90 });
  await advance(30_000);
  assert.deepEqual([s.current?.heat.wait_s, s.current?.uptime_s], [60, 130]);
  last().push(0x74, 0, 0); // PONG: the connection is alive
  await advance(70_000);
  assert.equal(s.current?.heat.wait_s, 0, "never below zero");
  off();
  push(msg({ kind: "same", number: 2 }));
  assert.equal(got.length, 2);
  assert.deepEqual(asks(), []);
  assert.deepEqual([s.behind, s.outdated], [false, false]);
});

test("contract(): o que chegou antes do módulo e antes do contract() vale, com ou sem quem ouça as mensagens", async () => {
  for (const listens of [false, true]) {
    welcome();
    const d = await open();
    const seen: unknown[] = [];
    if (listens) d.on("message", (m) => seen.push(m));
    push(msg({ kind: "whole", number: 5 }), STATE_FLAG);
    push(msg({ kind: "changed", number: 6, changed: ["note"] }, { note: "b" }));
    await advance(10_000);
    const s = d.contract(FULL);
    const got: unknown[] = [];
    s.on("state", (x) => got.push([x["note"], x["uptime_s"]]));
    push(msg({ kind: "changed", number: 7, changed: ["note"] }, { note: "c" }));
    await flush();
    assert.deepEqual([...got], [["c", 110]], "one state, counted from the arrival");
    s.on("state", (x) => got.push(x["note"]));
    await flush();
    assert.deepEqual([...got], [["c", 110], "c"], "who comes later hears the one there is");
    if (!listens) d.on("message", (m) => seen.push(m));
    await flush();
    assert.equal(seen.length, 3, "the early messages stay the page's");
    d.close();
  }
});

test("contract(): o que se guarda para um contract() que ainda vem recomeça a cada completo", async () => {
  welcome();
  const d = await open();
  push(msg({ kind: "whole", number: 1 }));
  for (let i = 0; i < 80; i++) push(msg({ kind: "same", number: 1 }));
  push(msg({ kind: "whole", number: 40 }));
  push(msg({ kind: "changed", number: 41, changed: ["note"] }, { note: "b" }));
  const s = d.contract(FULL);
  await flush();
  assert.deepEqual([s.current?.["note"], s.behind], ["b", false]);
});

test("contract(): perdeu uma: behind, pergunta em 1,5 s e a cada 3 s, até o completo; leitor pergunta pelo WANT_STATE", async () => {
  for (const [canSend, ask] of [[1, "df 0"], [0, "want 8 0"]] as const) {
    welcome([], canSend);
    const d = await open();
    const s = d.contract(FULL);
    await flush();
    push(msg({ kind: "whole", number: 1 }));
    push(msg({ kind: "changed", number: 3, changed: ["note"] }, { note: "perdida" }));
    assert.deepEqual([s.behind, s.current?.["note"]], [true, "a"]);
    await advance(1000);
    push(msg({ kind: "same", number: 3 }));
    assert.deepEqual(asks(), []);
    await advance(500);
    assert.deepEqual(asks(), [ask]);
    await advance(2500);
    assert.equal(asks().length, 1);
    await advance(500);
    assert.deepEqual(asks(), [ask, ask]);
    push(msg({ kind: "whole", number: 9 }, { note: "z" }));
    assert.deepEqual([s.behind, s.current?.["note"]], [false, "z"]);
    await advance(10_000);
    assert.equal(asks().length, 2);
    d.close();
  }
});

test("contract(): outra conexão pede um completo; o valor fica na tela; a placa offline não é perguntada", async () => {
  welcome();
  const d = await open();
  const s = d.contract(FULL);
  await flush();
  push(msg({ kind: "whole", number: 1 }));
  last().drop(1006);
  await advance(3000);
  assert.equal(d.state, "online");
  assert.equal(s.current?.["note"], "a");
  push(msg({ kind: "changed", number: 2, changed: ["note"] }, { note: "b" }));
  assert.deepEqual([s.behind, s.current?.["note"]], [true, "a"], "the number fits, the connection does not");
  last().push(0x71, 0, ++id, tlvs([0x7a, u8(1)], [0x78, u8(0)]));
  await advance(6000);
  assert.deepEqual(asks(), []);
  push(msg({ kind: "whole", number: 30 }, { note: "c" }));
  assert.deepEqual([s.behind, s.current?.["note"]], [false, "c"]);
});

test("contract(): o lastKnown completo mostra o estado, com live false, e nunca habilita mudanças", async () => {
  const kept = msg({ kind: "whole", number: 4 }, { note: "guardado" });
  const now = Date.now();
  welcome([[0x03, u64(now + 5000)], [0x7e, kept], [0x7d, u64(now + 5000 - 20_000)], [0x7f, u8(STATE_FLAG)]]);
  const d = await open();
  const s = d.contract(FULL);
  const got: unknown[] = [];
  s.on("state", (x, m) => got.push([x["note"], x["uptime_s"], m.live]));
  await flush();
  assert.deepEqual(got, [["guardado", 120, false]], "20 s old, by the cloud's clock");
  push(msg({ kind: "changed", number: 5, changed: ["note"] }, { note: "b" }));
  assert.deepEqual([got.length, s.behind], [1, true]);
  push(msg({ kind: "whole", number: 6 }, { note: "vivo" }), STATE_FLAG);
  assert.deepEqual(got.at(-1), ["vivo", 100, true]);
});

test("contract(): placa em JSON, texto ou outro binário: nada acontece, e nada vai à placa", async () => {
  welcome([[0x03, u64(Date.now())], [0x7e, utf8('{"led":1}')], [0x7d, u64(Date.now())], [0x7f, u8(STATE_FLAG | 4)]]);
  const d = await open();
  const s = d.contract(FULL);
  s.on("state", () => assert.fail("state"));
  s.on("outdated", () => assert.fail("outdated"));
  const seen: unknown[] = [];
  d.on("message", (m) => seen.push(m));
  await flush();
  push(utf8('{"led":true}'), 4);
  push(utf8("oi"), 4);
  push(new Uint8Array([1, 2, 3]));
  push(new Uint8Array(0));
  push(new Uint8Array([0xd1, 9, 9, 9, 9]), 0); // the shape of a change, of a version nobody has
  await advance(20_000);
  assert.deepEqual([seen.length, s.current, s.behind, s.outdated], [5, null, false, false]);
  assert.equal(last().sent.length, 0);
});

test("contract(): versão que a página não tem: busca pelo hash uma vez, e o que veio atrás dela espera", async () => {
  const urls: string[] = [];
  let answer!: (v: unknown) => void;
  welcome();
  const d = await open({
    fetch: ((url: string) => {
      urls.push(url);
      return new Promise((r) => (answer = (v) => r({ ok: v !== null, status: v ? 200 : 404, json: async () => v })));
    }) as never,
  });
  const s = d.contract({ name: "thermostat", versions: { "1": { ...V, hash: "00".repeat(32) } } });
  await flush();
  push(msg({ kind: "whole", number: 1 }));
  push(msg({ kind: "changed", number: 2, changed: ["note"] }, { note: "b" }));
  await flush();
  assert.deepEqual([urls, s.current, s.outdated], [["/_devui/contract/6faecd8b-2.json"], null, false]);
  answer(ofCloud);
  await flush();
  assert.deepEqual([s.current?.["note"], s.behind], ["b", false]);
  assert.equal(urls.length, 1);
  // an answer that comes after the device is of a known contract again says nothing
  push(msg({ kind: "whole", number: 1 }, {}, { ...V, hash: "cd".repeat(32) }));
  await flush();
  push(msg({ kind: "whole", number: 3 }, { note: "c" }));
  answer(null);
  await flush();
  assert.deepEqual([urls.length, s.current?.["note"], s.outdated], [2, "c", false]);
});

test("contract(): versão que ninguém tem: outdated uma vez, uma busca só, nenhuma pergunta à placa; o completo certo a desfaz", async () => {
  const urls: string[] = [];
  welcome();
  const d = await open({ fetch: (async (url: string) => (urls.push(url), { ok: false, status: 404, json: async () => null })) as never });
  const s = d.contract(FULL);
  let old = 0;
  s.on("outdated", () => old++);
  await flush();
  let states = 0;
  push(msg({ kind: "whole", number: 7 }));
  assert.equal(s.current?.["note"], "a");
  const other = { ...V, hash: "ab".repeat(32) };
  for (const n of [1, 2]) {
    push(msg({ kind: "whole", number: n }, {}, other));
    push(msg({ kind: "changed", number: n + 1, changed: ["note"] }, {}, other));
    await flush();
    push(msg({ kind: "changed", number: n + 2, changed: ["note"] }, {}, other));
    await advance(8000);
  }
  assert.deepEqual([old, s.outdated, urls, asks()], [1, true, ["/_devui/contract/abababab-2.json"], []]);
  s.on("outdated", () => old++);
  s.on("state", () => states++);
  await flush();
  assert.deepEqual([old, states], [2, 0], "who comes later hears it too, and no state of before");
  assert.deepEqual([s.current, s.behind], [null, false], "what was there is of another contract, and nothing was asked for");
  push(msg({ kind: "whole", number: 8 }));
  assert.deepEqual([s.outdated, s.current?.["note"]], [false, "a"]);
});

test("contract(): a falha passageira da busca não é outdated: a página espera e busca de novo, em 2 s, 4 s… até 1 min", async () => {
  const at: number[] = [];
  let answer: () => Promise<unknown> = async () => ({ ok: false, status: 503, json: async () => null });
  welcome();
  const d = await open({ fetch: (() => (at.push(Date.now() - T0), answer())) as never });
  const s = d.contract({ name: "thermostat", versions: { "1": { ...V, hash: "00".repeat(32) } } });
  let old = 0;
  s.on("outdated", () => old++);
  await flush();
  push(msg({ kind: "whole", number: 1 }));
  push(msg({ kind: "changed", number: 2, changed: ["note"] }, { note: "b" }));
  await flush();
  await advance(6000);
  assert.deepEqual([at, old, s.outdated, s.current], [[0, 2000, 6000], 0, false, null]);
  answer = async () => Promise.reject(new TypeError("Failed to fetch"));
  for (let i = 0; i < 6; i++) {
    await advance(30_000);
    last().push(0x74, 0, 0);
  }
  assert.deepEqual([at.slice(3), old], [[14_000, 30_000, 62_000, 122_000, 182_000], 0]);
  answer = async () => ({ ok: true, status: 200, json: async () => ofCloud });
  await advance(60_000);
  assert.deepEqual([s.current?.["note"], s.outdated, old], ["b", false, 0], "with what came behind it");
  const n = at.length;
  await advance(200_000, 5000);
  assert.equal(at.length, n);
  assert.deepEqual(asks(), []);
});

test("contract(): a busca que espera a vez acaba com o completo conhecido, com outra conexão e com o fechar; o 404 depois do 503 é outdated", async () => {
  const other = { ...V, hash: "ab".repeat(32) };
  let status = 503;
  const start = async () => {
    let n = 0;
    welcome();
    const d = await open({ fetch: (async () => (n++, { ok: false, status, json: async () => null })) as never });
    const s = d.contract(FULL);
    await flush();
    push(msg({ kind: "whole", number: 1 }, {}, other));
    await flush();
    assert.deepEqual([n, s.outdated], [1, false]);
    return { d, s, count: () => n };
  };
  let x = await start();
  push(msg({ kind: "whole", number: 2 }));
  await advance(130_000, 1000);
  assert.deepEqual([x.count(), x.s.current?.["note"]], [1, "a"], "a known whole state");
  x = await start();
  last().drop(1006);
  await advance(130_000, 1000);
  assert.equal(x.count(), 1, "another connection");
  x = await start();
  x.d.close();
  await advance(130_000, 1000);
  assert.equal(x.count(), 1, "closed");
  x = await start();
  status = 404;
  await advance(130_000, 1000);
  assert.deepEqual([x.count(), x.s.outdated, x.s.current], [2, true, null]);
});

test("contract(): o lastKnown de versão que a página não tem também espera a falha passageira", async () => {
  let ok = false;
  welcome();
  const d = await open({ fetch: (async () => (ok ? { ok, status: 200, json: async () => ofCloud } : { ok, status: 503, json: async () => null })) as never });
  const whole = msg({ kind: "whole", number: 1 });
  Object.defineProperty(d, "lastKnown", { get: () => ({ data: whole.slice().buffer, at: T0 - 60_000 }) });
  const s = d.contract({ name: "thermostat", versions: {} });
  let old = 0;
  s.on("outdated", () => old++);
  await flush();
  assert.deepEqual([s.current, s.outdated], [null, false]);
  ok = true;
  await advance(2000);
  assert.deepEqual([s.current?.["note"], s.outdated, old], ["a", false, 0]);
});

test("contract(): a versão que a nuvem manda só vale com o hash inteiro, o nome e o número do pedido", async () => {
  for (const [body, ok] of [
    [ofCloud, true],
    [{ ...ofCloud, hash: `7${ofCloud.hash?.slice(1)}` }, false],
    [{ ...ofCloud, hash: ofCloud.hash?.slice(0, 8) }, false],
    [{ ...ofCloud, version: 3 }, false],
    [{ ...ofCloud, name: "energy" }, false],
    [{ ...ofCloud, fields: [["x", "tipo_de_depois", 1, null]] }, false],
    [canon.get("full")?.c, false],
    [null, false],
  ] as const) {
    welcome();
    const d = await open({ fetch: (async () => ({ ok: true, status: 200, json: async () => body })) as never });
    const s = d.contract({ name: "thermostat", versions: {} });
    await flush();
    push(msg({ kind: "whole", number: 1 }));
    await flush();
    assert.deepEqual([s.outdated, s.current?.["note"]], [!ok, ok ? "a" : undefined], JSON.stringify(body)?.slice(0, 90));
    d.close();
  }
});

test("contract(): o módulo que falhou quatro vezes segue sendo pedido, cada vez mais devagar até 1 min; quando vem, tudo começa", async () => {
  const at: number[] = [];
  const c = cloud([past(1), past(2)]);
  welcome();
  let up = false;
  const start = Date.now();
  const d = await open({ storagePort: async () => c.port, contractModule: async () => (at.push(Math.round((Date.now() - start) / 1000)), up ? { Engine } : Promise.reject(new Error("rede"))) });
  const s = d.contract(FULL);
  const calls: string[] = [];
  const hear = (name: string) => (p: HistoryPoint[], m: HistoryMeta): void => void calls.push(`${name} ${m.error?.code ?? p.length}`);
  d.history("temperature", { last: "8h" }, hear("a"));
  const off = d.history("temperature", { last: "8h" }, hear("b"));
  await flush();
  await advance(6500);
  assert.deepEqual([at, calls], [[0, 1, 3], []]);
  await advance(1000);
  assert.deepEqual([at, calls], [[0, 1, 3, 7], ["a UNAVAILABLE", "b UNAVAILABLE"]]);
  off();
  for (let i = 0; i < 9; i++) {
    await advance(20_000);
    last().push(0x74, 0, 0);
  }
  assert.deepEqual(at, [0, 1, 3, 7, 15, 31, 63, 123, 183]);
  up = true;
  push(msg({ kind: "whole", number: 1 }));
  assert.equal(s.current, null);
  calls.length = 0;
  await advance(60_000);
  assert.deepEqual([at.at(-1), at.length, calls, s.current?.["note"]], [243, 10, ["a 2"], "a"]);
  d.contract(FULL);
  await advance(120_000);
  assert.equal(at.length, 10, "here: never again");
});

test("contract(): o módulo que falha deixa de ser pedido quando o dispositivo fecha", async () => {
  welcome();
  let n = 0;
  const d = await open({ contractModule: async () => (n++, Promise.reject(new Error("rede"))) });
  d.contract(FULL);
  // a page that asks again from inside the refusal waits for the next try
  let refused = 0;
  const again = (): void => void d.history("temperature", { last: "8h" }, () => (refused++, again()));
  again();
  await advance(8000);
  assert.deepEqual([n, refused], [4, 1]);
  d.close();
  await advance(300_000, 5000);
  assert.equal(n, 4);
  let code = "";
  d.history("temperature", { last: "8h" }, (_p, m) => (code = String(m.error?.code)));
  await advance(8000);
  assert.deepEqual([n, code], [8, "UNAVAILABLE"], "closed: told all the same");
});

test("contract(): o módulo que não veio é pedido de novo; sem ele, a página segue sem estado e o history() diz UNAVAILABLE", async () => {
  welcome();
  let n = 0;
  const d = await open({ contractModule: async () => (++n < 3 ? Promise.reject(new Error("rede")) : { Engine }) });
  const s = d.contract(FULL);
  push(msg({ kind: "whole", number: 1 }));
  await advance(4000);
  assert.deepEqual([n, s.current?.["note"]], [3, "a"]);
  welcome();
  const e = await open({ contractModule: async () => Promise.reject(new Error("404")) });
  let code = "";
  e.history("temperature", { last: "8h" }, (p, m) => (code = `${p.length} ${m.error?.code}`));
  await advance(10_000);
  assert.equal(code, "0 UNAVAILABLE");
});

// The history.

interface Stored { series: number; n: number; t: number; v: number; none?: boolean }
/** A portal whose `devui:db` answers from `store`, by the shape of the cloud. */
function cloud(store: Stored[]) {
  const c = {
    store,
    queries: [] as Json[],
    fail: null as null | { status: number; body: Json; retry_after_ms?: number },
    hold: null as null | Promise<void>,
    page: Infinity,
    /** What it refuses, by the number of the request (from 1); null: answers. */
    refuse: null as null | ((n: number) => Json | null),
    /** What it answers, as it is; null: from the store. */
    answer: null as null | Json,
  };
  const fns = new Set<(ev: { data: unknown }) => void>();
  const port: PortLike = {
    postMessage(m) {
      const { id: rid, query, scope, type } = m as { id: number; query: Json; scope: string; type: string };
      assert.deepEqual([type, scope, query["op"]], ["devui:db", "device", "history"]);
      const asked = c.queries.push({ ...query, at: Date.now() });
      void (async () => {
        await c.hold;
        const say = (x: object): void => {
          for (const f of [...fns]) f({ data: { type: "devui:db", id: rid, ...x } });
        };
        if (c.fail) return say(c.fail);
        const no = c.refuse?.(asked);
        if (no) return say(no);
        if (c.answer) return say({ status: 200, body: c.answer });
        for (const k of ["from", "to"]) if (k in query) assert.equal(new Date(query[k] as string).toISOString(), query[k], `${k} in ISO`);
        const from = "last_ms" in query ? Date.now() - (query["last_ms"] as number) : Date.parse(query["from"] as string);
        const all = c.store.filter((s) => s.t >= from && s.t <= ("to" in query ? Date.parse(query["to"] as string) : Infinity)).slice(Number(query["cursor"] ?? 0));
        const list = all.slice(0, c.page);
        const series = [...new Set(list.map((s) => s.series))].map((x) => {
          const l = list.filter((s) => s.series === x);
          return { series: x, first: l[0]?.n, version: 2, t: l.map((s) => (s.none ? null : s.t)), n: l.map((s) => s.n), v: { temperature: l.map((s) => s.v), "heat.relay": l.map(() => true) } };
        });
        say({ status: 200, body: { series, next: all.length > list.length ? String(Number(query["cursor"] ?? 0) + list.length) : null } });
      })();
    },
    addEventListener: (_t, f) => void fns.add(f),
    removeEventListener: (_t, f) => void fns.delete(f),
  };
  return { ...c, port, set: (x: Partial<typeof c>) => Object.assign(c, x), get queries() { return c.queries; }, get store() { return c.store; } };
}
const sampleMsg = (n: number, number: number, v: number, series = 7): Uint8Array => msg({ kind: "same", number, sample: { n, when: 0 }, series }, { temperature: v });

async function historyOf(store: Stored[], o: Partial<ConnectOptions> = {}, contract = FULL) {
  const c = cloud(store);
  welcome();
  const d = await open({ storagePort: async () => c.port, ...o });
  d.contract(contract);
  await flush();
  const calls: { points: HistoryPoint[]; meta: HistoryMeta }[] = [];
  const start = (f: string | readonly string[] = "temperature", q = { last: "8h" } as Parameters<Device["history"]>[1]) => d.history(f, q, (points, meta) => calls.push({ points, meta }));
  const ns = () => calls.at(-1)?.points.map((p) => p.n);
  return { c, d, calls, start, ns };
}
const T0 = 1_800_000_000_000;
const past = (n: number, series = 7): Stored => ({ series, n, t: T0 - (10 - n) * 1000, v: n });

test("history(): o guardado primeiro, depois cada amostra ao vivo, sem repetir o que chegou durante a leitura", async () => {
  const h = await historyOf([past(8), past(9)]);
  push(msg({ kind: "whole", number: 1 }));
  let go!: () => void;
  h.c.set({ hold: new Promise((r) => (go = r)) });
  const off = h.start(["temperature", "heat.relay"]);
  await flush();
  push(sampleMsg(9, 2, 9)); // stored already by the time of the answer
  push(sampleMsg(10, 3, 10.5));
  await flush();
  assert.equal(h.calls.length, 0, "the stored part goes first");
  go();
  await flush();
  assert.deepEqual(h.calls.map((c) => [c.points.map((p) => [p.n, p.values["temperature"]]), c.meta]), [[[[8, 8], [9, 9], [10, 10.5]], { live: false, gap: null, error: null }]]);
  assert.deepEqual(h.c.queries.map(({ at: _, ...q }) => q), [{ op: "history", contract: "thermostat", fields: ["temperature", "heat.relay"], last_ms: 8 * 3_600_000 }]);
  await advance(1000);
  push(sampleMsg(11, 4, 11));
  assert.deepEqual([h.ns(), h.calls.at(-1)?.meta.live], [[8, 9, 10, 11], true]);
  assert.deepEqual(h.calls.at(-1)?.points.at(-1), { t: T0 + 1000, series: 7, n: 11, values: { temperature: 11, "heat.relay": false } });
  await advance(30_000);
  assert.equal(h.c.queries.length, 1, "nothing missing, nothing read again");
  off();
  push(sampleMsg(12, 5, 12));
  assert.equal(h.calls.length, 2);
});

test("history(): um buraco é relido a partir do último conhecido, a cada 10 s, e se fecha sem dizer gap", async () => {
  const h = await historyOf([past(1), past(2)]);
  push(msg({ kind: "whole", number: 1 }));
  h.start();
  await flush();
  push(sampleMsg(5, 2, 5));
  assert.deepEqual(h.ns(), [1, 2, 5], "shown at once");
  await advance(9500);
  assert.equal(h.c.queries.length, 1);
  await advance(500);
  assert.equal(h.c.queries.length, 2);
  const q = h.c.queries[1] as Json;
  assert.ok(!("last_ms" in q) && Date.parse(q["from"] as string) <= past(2).t && Date.parse(q["from"] as string) > past(2).t - 60_000, "only from the last known");
  h.c.store.push(past(3), past(4), past(5));
  await advance(10_000);
  assert.deepEqual([h.ns(), h.calls.at(-1)?.meta.gap], [[1, 2, 3, 4, 5], null]);
  const reads = h.c.queries.length;
  await advance(30_000);
  assert.equal(h.c.queries.length, reads);
});

test("history(): o buraco que não se fecha em 70 s vira gap; o que a nuvem já passou vira gap na hora", async () => {
  const h = await historyOf([past(1), past(2)]);
  push(msg({ kind: "whole", number: 1 }));
  h.start();
  await flush();
  push(sampleMsg(5, 2, 5));
  await advance(69_500);
  assert.equal(h.calls.at(-1)?.meta.gap, null);
  await advance(1000);
  assert.deepEqual(h.calls.at(-1)?.meta.gap, { from: past(2).t, to: T0 });
  assert.equal(h.c.queries.length, 8, "the first, and one each 10 s up to 70 s");
  // the cloud has 7 and not 6: the board lost it, and waiting brings nothing
  push(sampleMsg(7, 3, 7));
  h.c.store.push({ series: 7, n: 7, t: Date.now(), v: 7 });
  await advance(10_000);
  assert.deepEqual(h.calls.at(-1)?.meta.gap, { from: T0, to: T0 + 70_500 });
  const n = h.c.queries.length;
  await advance(30_000);
  assert.equal(h.c.queries.length, n);
});

test("history(): série nova relê na hora o fim da anterior e recomeça a emenda", async () => {
  const h = await historyOf([past(1), past(2)]);
  push(msg({ kind: "whole", number: 1 }));
  h.start();
  await flush();
  h.c.store.push(past(3), { series: 99, n: 0, t: T0 - 500, v: 0 });
  push(msg({ kind: "whole", number: 500, sample: { n: 1, when: 0 }, series: 99 }, { temperature: 1 }));
  await flush();
  assert.equal(h.c.queries.length, 2, "at once");
  push(sampleMsg(2, 501, 2, 99));
  await advance(10_000);
  assert.deepEqual(h.calls.at(-1)?.points.map((p) => `${p.series}:${p.n}`), ["7:1", "7:2", "7:3", "99:0", "99:1", "99:2"]);
});

test("history(): campo só de histórico: nada ao vivo, relido a cada 60 s", async () => {
  const only = contractOf("private");
  const mk = (n: number): Stored => ({ series: 9, n, t: T0 + n * 1000, v: n });
  const h = await historyOf([mk(0)], {}, only);
  h.start("presence", { from: T0 });
  await flush();
  assert.deepEqual(h.ns(), [0]);
  h.c.store.push(mk(1));
  await advance(59_500);
  assert.equal(h.c.queries.length, 1);
  await advance(500);
  assert.deepEqual([h.c.queries.length, h.ns()], [2, [0, 1]]);
  await advance(60_000);
  assert.equal(h.calls.length, 2, "nothing new, nothing said");
});

test("history(): o next da nuvem é seguido; intervalo fechado lê uma vez e não ouve", async () => {
  const h = await historyOf([past(1), past(2), past(3), past(4), past(5)]);
  h.c.set({ page: 2 });
  push(msg({ kind: "whole", number: 1 }));
  h.start("temperature", { from: new Date(T0 - 60_000), to: T0 - 1, points: 100 });
  await flush();
  await flush();
  assert.deepEqual([h.ns(), h.calls.length, h.c.queries.length], [[1, 2, 3, 4, 5], 1, 3]);
  const [a, b, c] = h.c.queries.map(({ at: _, ...q }) => q) as [Json, Json, Json];
  assert.deepEqual(a, { op: "history", contract: "thermostat", fields: ["temperature"], from: new Date(T0 - 60_000).toISOString(), to: new Date(T0 - 1).toISOString(), points: 100 });
  assert.deepEqual([b, c], [{ ...a, cursor: "2" }, { ...a, cursor: "4" }], "the same request, with the cursor");
  push(sampleMsg(6, 2, 6));
  await advance(200_000, 5000);
  assert.deepEqual([h.calls.length, h.c.queries.length], [1, 3]);
});

test("history(): a amostra sem hora fica entre as vizinhas, com a hora estimada e approx", async () => {
  const none = (n: number, series = 7): Stored => ({ series, n, t: T0 - 5000, v: n, none: true });
  const at = (h: { calls: { points: HistoryPoint[] }[] }) => h.calls.at(-1)?.points.map((p) => [`${p.series}:${p.n}`, (p.t - T0) / 1000, p.approx ?? false]);
  // thermostat: a sample each 120 s. Between two; before the first of its series; after the last, never past now
  let h = await historyOf([none(2), { ...past(4), t: T0 - 600_000 }, none(5), none(6), none(7), { ...past(8), t: T0 - 200_000 }, none(9), none(10)]);
  h.start();
  await flush();
  assert.deepEqual(at(h), [["7:2", -840, true], ["7:4", -600, false], ["7:5", -500, true], ["7:6", -400, true], ["7:7", -300, true], ["7:8", -200, false], ["7:9", -80, true], ["7:10", 0, true]]);
  push(msg({ kind: "whole", number: 1 }));
  push(sampleMsg(11, 2, 11));
  assert.deepEqual(at(h)?.slice(-3), [["7:9", -133.333, true], ["7:10", -66.667, true], ["7:11", 0, false]], "better known now");
  // read again from a time the board said, or the whole interval
  push(sampleMsg(13, 3, 13));
  await advance(10_000);
  assert.equal(Date.parse(h.c.queries.at(-1)?.["from"] as string), T0 - 10_000);
  h.d.close();
  h = await historyOf([past(1), none(2)]);
  h.start();
  await flush();
  push(msg({ kind: "whole", number: 1 }));
  push(sampleMsg(4, 2, 4));
  await advance(10_000);
  assert.equal(h.c.queries.at(-1)?.["last_ms"], 8 * 3_600_000);
  h.d.close();
  // a series with no hour at all: where the cloud put it, right before the next, or up to now
  // the clock is 20 s ahead of T0 by now
  h = await historyOf([{ ...past(1, 5), t: T0 - 1_000_000 }, none(0, 6), none(1, 6), { ...past(0, 7), t: T0 - 500_000 }, none(3, 8), none(4, 8)]);
  h.start();
  await flush();
  assert.deepEqual(at(h), [["5:1", -1000, false], ["6:0", -740, true], ["6:1", -620, true], ["7:0", -500, false], ["8:3", -220, true], ["8:4", -100, true]]);
});

test("history(): o intervalo reduzido: value = last, min e max no ponto; a emenda segue do número da última amostra", async () => {
  const cell = (min: number, max: number, last: number) => ({ min, max, last });
  const reduced = {
    series: [{ series: 7, first: 99, version: 2, t: [T0 - 300_000, T0 - 200_000, T0 - 100_000], n: [99, 199, 299],
      v: { temperature: [cell(1, 9, 5), cell(-2, 3, 0), { min: null, max: null, last: null }], "heat.relay": [{ last: true }, { last: false }, { last: null }] } }],
    next: null, bucket_ms: 100_000,
  };
  const h = await historyOf([]);
  h.c.set({ answer: reduced });
  push(msg({ kind: "whole", number: 1 }));
  let go!: () => void;
  h.c.set({ hold: new Promise((r) => (go = r)) });
  h.start(["temperature", "heat.relay"], { last: "8h", points: 3 });
  await flush();
  push(sampleMsg(299, 2, 29.9)); // inside the last stretch
  push(sampleMsg(300, 3, 30));
  go();
  await flush();
  assert.equal(h.c.queries[0]?.["points"], 3);
  assert.deepEqual(h.calls.at(-1)?.points, [
    { t: T0 - 300_000, series: 7, n: 99, values: { temperature: 5, "heat.relay": true }, min: { temperature: 1 }, max: { temperature: 9 } },
    { t: T0 - 200_000, series: 7, n: 199, values: { temperature: 0, "heat.relay": false }, min: { temperature: -2 }, max: { temperature: 3 } },
    { t: T0 - 100_000, series: 7, n: 299, values: { temperature: null, "heat.relay": null }, min: { temperature: null }, max: { temperature: null } },
    { t: T0, series: 7, n: 300, values: { temperature: 30, "heat.relay": false } },
  ]);
  await advance(30_000);
  assert.deepEqual([h.c.queries.length, h.calls.at(-1)?.meta.gap], [1, null], "no hole between the stretches, nor to the live ones");
  // a hole later is read whole, with no points, and no sample goes among the stretches
  h.c.set({ answer: null });
  h.c.store.push(...[298, 299, 300, 301, 302].map((n) => ({ series: 7, n, t: T0, v: n })));
  push(sampleMsg(302, 4, 302));
  await advance(10_000);
  assert.ok(!("points" in (h.c.queries.at(-1) as Json)));
  assert.deepEqual(h.ns(), [99, 199, 299, 300, 301, 302]);
});

test("history(): bytes vem da nuvem em base64 e chega à página como ao vivo, em Uint8Array", async () => {
  const h = await historyOf([], {}, contractOf("private"));
  h.c.set({ answer: { series: [{ series: 9, first: 1, version: 7, t: [T0 - 5], n: [1], v: { raw: ["AP+A"], presence: [true] } }], next: null } });
  h.start(["raw", "presence"]);
  await flush();
  assert.deepEqual(h.calls[0]?.points[0]?.values, { raw: new Uint8Array([0, 255, 128]), presence: true });
});

test("simulador: a resposta do histórico tem a forma da nuvem: ISO, cursor e a reduzida", () => {
  const stored = Array.from({ length: 6002 }, (_x, n) => ({ series: 3, version: 2, n, t: T0 + n * 1000, values: new Map<string, unknown>([["a", n], ["b", new Uint8Array([n & 1])]]) }));
  const ask = (q: Json) => history({ name: "c", stored }, { op: "history", contract: "c", fields: ["a", "b"], ...q }) as { status: number; body: { series: { t: number[]; n: number[]; v: Record<string, unknown[]> }[]; next: string | null; bucket_ms?: number; field?: string } };
  const from = new Date(T0).toISOString();
  const one = ask({ from });
  assert.deepEqual([one.body.series[0]?.n.length, one.body.next, one.body.series[0]?.v["b"]?.[1]], [6000, "5999", "AQ=="]);
  const two = ask({ from, cursor: one.body.next });
  assert.deepEqual([two.body.series[0]?.n, two.body.next], [[6000, 6001], null]);
  const r = ask({ from, points: 2 });
  assert.deepEqual([r.body.bucket_ms, r.body.next, r.body.series[0]?.t, r.body.series[0]?.n], [3000501, null, [T0, T0 + 3000501], [3000, 6001]]);
  assert.deepEqual([r.body.series[0]?.v["a"]?.[0], r.body.series[0]?.v["b"]?.[0]], [{ min: 0, max: 3000, last: 3000 }, { last: "AA==" }]);
  assert.equal(ask({ from, to: new Date(T0 + 5000).toISOString(), points: 2 }).body.bucket_ms, undefined, "few samples: whole");
  assert.deepEqual([ask({ from: T0 }).body.field, ask({ from, to: 5 }).body.field, ask({}).body.field], ["from", "to", "from"]);
});

test("history(): os erros vêm no meta: definitivo para, passageiro tenta de novo, nuvem de antes é UNAVAILABLE", async () => {
  const code = (h: Awaited<ReturnType<typeof historyOf>>) => h.calls.map((c) => c.meta.error?.code);
  let h = await historyOf([past(1)]);
  h.c.set({ fail: { status: 400, body: { error: "invalido", field: "op", why: "operação desconhecida" } } });
  h.start();
  await advance(130_000, 5000);
  assert.deepEqual([code(h), h.c.queries.length], [["UNAVAILABLE"], 1]);

  h = await historyOf([past(1)]);
  h.c.set({ fail: { status: 403, body: { error: "proibido" } } });
  h.start();
  await advance(130_000, 5000);
  assert.deepEqual([code(h), h.c.queries.length], [["FORBIDDEN"], 1]);

  h = await historyOf([past(1), past(2)]);
  h.c.set({ fail: { status: 429, body: { error: "limite" }, retry_after_ms: 15_000 } });
  h.start();
  push(msg({ kind: "whole", number: 1 }));
  await flush();
  push(sampleMsg(3, 2, 3));
  await advance(14_500);
  assert.equal(h.c.queries.length, 1);
  h.c.set({ fail: null });
  await advance(500);
  assert.equal(h.calls[0]?.meta.error?.retryAfterMs, 15_000);
  assert.deepEqual([h.ns(), h.calls.at(-1)?.meta], [[1, 2, 3], { live: false, gap: null, error: null }], "the whole interval once the cloud is back");

  // nor does another series, or the whole numbering of a new one, cut the wait or hide what was never read
  h = await historyOf([past(1), past(2)]);
  h.c.set({ fail: { status: 503, body: { error: "indisponivel" } } });
  h.start();
  await flush();
  push(msg({ kind: "whole", number: 1, sample: { n: 5, when: 0 }, series: 98 }));
  push(msg({ kind: "whole", number: 2, sample: { n: 0, when: 0 }, series: 99 }));
  push(msg({ kind: "whole", number: 3, sample: { n: 5, when: 0 }, series: 100 }));
  await flush();
  assert.equal(h.c.queries.length, 1);
  h.d.close();
  h = await historyOf([past(1), past(2)]);
  h.c.set({ fail: { status: 503, body: { error: "indisponivel" } } });
  h.start();
  await flush();
  push(msg({ kind: "whole", number: 2, sample: { n: 0, when: 0 }, series: 99 }));
  h.c.set({ fail: null });
  await advance(10_000);
  assert.deepEqual(h.calls.at(-1)?.points.map((p) => `${p.series}:${p.n}`), ["7:1", "7:2", "99:0"]);
});

test("history(): a espera vencida sem poder ler (reconectando, página escondida) não vira laço de temporizador", async () => {
  const g = globalThis as { document?: unknown };
  for (const hidden of [false, true]) {
    const h = await historyOf([past(1)], { random: () => 0.5 });
    h.c.set({ fail: { status: 503, body: { error: "indisponivel" } } });
    h.start();
    await flush();
    assert.equal(h.calls.at(-1)?.meta.error?.code, "UNAVAILABLE");
    const before = globalThis.setTimeout;
    let zero = 0;
    globalThis.setTimeout = ((f: () => void, ms?: number) => {
      // the clock of the tests goes on forever in a timer of 0 ms that arms itself again
      if ((ms ?? 0) < 1 && ++zero > 50) throw new Error("a loop of 0 ms");
      return before(f, ms);
    }) as never;
    const doc = Object.getOwnPropertyDescriptor(g, "document");
    try {
      if (hidden) Object.defineProperty(g, "document", { value: { hidden: true }, configurable: true, writable: true });
      else {
        [FakeWS.refuse, FakeWS.openDelay] = [true, 5];
        last().drop(1006);
      }
      h.c.set({ fail: null });
      await advance(60_000);
      assert.equal(h.c.queries.length, 1);
      if (hidden) {
        g.document = { hidden: false };
        await advance(10_000);
        assert.deepEqual([h.c.queries.length, h.ns()], [2, [1]], "in sight again");
      }
    } finally {
      globalThis.setTimeout = before;
      [FakeWS.refuse, FakeWS.openDelay] = [false, 0];
      if (doc) Object.defineProperty(g, "document", doc);
      else delete g.document;
    }
    h.d.close();
  }
});

const many = (n: number): Stored[] => Array.from({ length: n }, (_x, i) => ({ series: 7, n: i, t: T0 - 200_000 + i * 1000, v: i }));

test("history(): a leitura cortada por 429 ou 503 segue da página em que parou, e o 429 espera só o que a nuvem disse", async () => {
  const h = await historyOf(many(60));
  h.c.set({ page: 2, refuse: (n) => (n === 21 ? { status: 429, body: { error: "limite" }, retry_after_ms: 1500 } : n === 27 ? { status: 503, body: { error: "indisponivel" } } : null) });
  h.start();
  await flush();
  assert.deepEqual([h.c.queries.length, h.ns()?.length, h.calls.at(-1)?.meta.error?.code], [21, 40, "RATE_LIMITED"]);
  push(msg({ kind: "whole", number: 1 }));
  push(sampleMsg(60, 2, 60)); // live meanwhile: no hole is judged before the end
  await advance(1000);
  assert.equal(h.c.queries.length, 21);
  await advance(500);
  assert.deepEqual([h.c.queries.length, h.c.queries[21]?.["cursor"], h.c.queries[21]?.["last_ms"]], [27, "40", 8 * 3_600_000], "the same request, from there");
  await advance(9500);
  assert.equal(h.c.queries.length, 27);
  await advance(500);
  assert.deepEqual([h.c.queries.length, h.c.queries[27]?.["cursor"]], [32, "50"]);
  assert.deepEqual([h.ns(), h.calls.at(-1)?.meta], [many(61).map((p) => p.n), { live: false, gap: null, error: null }]);
  await advance(30_000);
  assert.equal(h.c.queries.length, 32);
});

test("history(): 40 páginas com o limite da nuvem (rajada de 20, 2 por segundo) se completam", async () => {
  const h = await historyOf(many(80));
  let [room, at] = [20, T0];
  h.c.set({ page: 2, refuse: () => {
    room = Math.min(20, room + (Date.now() - at) / 500);
    at = Date.now();
    if (room < 1) return { status: 429, body: { error: "limite" }, retry_after_ms: Math.ceil((1 - room) * 500) };
    room--;
    return null;
  } });
  h.start("temperature", { from: T0 - 300_000, to: T0 });
  await advance(30_000);
  assert.deepEqual([h.ns()?.length, h.calls.at(-1)?.meta.error], [80, null]);
});

test("history(): o cursor guardado que a nuvem recusa é deixado, e a leitura recomeça; o da mesma leitura é erro definitivo", async () => {
  const bad = { status: 400, body: { error: "invalido", field: "cursor", why: "cursor inválido" } };
  let h = await historyOf(many(6));
  h.c.set({ page: 2, refuse: (n) => (n === 2 ? { status: 503, body: { error: "indisponivel" } } : n === 3 ? bad : null) });
  h.start();
  await advance(40_000);
  assert.deepEqual(h.c.queries.map((q) => q["cursor"]), [undefined, "2", "2", undefined, "2", "4"]);
  assert.deepEqual([h.ns(), h.calls.at(-1)?.meta.error], [[0, 1, 2, 3, 4, 5], null]);
  h.d.close();
  h = await historyOf(many(6));
  h.c.set({ page: 2, refuse: (n) => (n === 2 ? bad : null) });
  h.start();
  await advance(130_000, 5000);
  assert.deepEqual([h.c.queries.length, h.calls.map((c) => c.meta.error?.code)], [2, ["INVALID"]]);
});

test("history(): mais de 50 páginas: a leitura segue na próxima rodada, também com o intervalo fechado", async () => {
  for (const to of [T0, undefined]) {
    const h = await historyOf(many(102).map((p) => ({ ...p, t: p.t + T0 - Date.now() })));
    h.c.set({ page: 2 });
    h.start("temperature", { from: T0 - 300_000, ...(to && { to }) });
    await flush();
    assert.deepEqual([h.c.queries.length, h.ns()?.length], [50, 100]);
    await advance(10_000);
    assert.deepEqual([h.c.queries.length, h.c.queries[50]?.["cursor"], h.ns()?.length], [51, "100", 102]);
    await advance(50_000);
    assert.equal(h.c.queries.length, 51);
    h.d.close();
  }
});

test("history(): o buraco só é julgado quando a leitura chega ao fim", async () => {
  const h = await historyOf(many(102));
  h.c.set({ page: 1, refuse: (n) => (n === 11 ? { status: 503, body: { error: "indisponivel" }, retry_after_ms: 72_000 } : null) });
  h.start("temperature", { from: T0 - 300_000 });
  await flush();
  push(msg({ kind: "whole", number: 1 }));
  push(sampleMsg(102, 2, 102));
  await advance(72_000);
  assert.deepEqual([h.c.queries.length, h.ns()?.length, h.calls.at(-1)?.meta.gap], [61, 61, null], "50 pages more, and more to come");
  await advance(10_000);
  assert.deepEqual([h.ns(), h.calls.at(-1)?.meta.gap], [many(103).map((p) => p.n), null]);
});

test("history(): a leitura que terminou sozinha não segura os pontos", async () => {
  setFlagsFromString("--expose_gc");
  const run = runInNewContext("gc") as () => void;
  const gc = async (): Promise<void> => {
    for (let i = 0; i < 3; i++) {
      await flush();
      run();
    }
  };
  for (const fail of [null, { status: 403, body: { error: "proibido" } }]) {
    const h = await historyOf(many(6));
    h.c.set({ page: 2, refuse: (n) => (n === 3 ? fail : null) });
    let ref: WeakRef<HistoryPoint> | undefined;
    let seen = 0;
    const read = (): (() => void) => h.d.history("temperature", { from: T0 - 300_000, to: T0 }, (points) => {
      seen = points.length;
      ref = new WeakRef(points[0] as HistoryPoint);
    });
    const off = read();
    await flush();
    assert.equal(seen, fail ? 4 : 6);
    await gc();
    assert.equal(ref?.deref(), undefined);
    off(); // of what is over already: nothing
    // nor the page's function, with what it holds
    const fn = (() => {
      const f = (): void => {};
      h.d.history("temperature", { from: T0 - 300_000, to: T0 }, f);
      return new WeakRef(f);
    })();
    await flush();
    await gc();
    assert.equal(fn.deref(), undefined);
    h.d.close();
  }
});

test("history(): sem contrato, campo sem histórico ou intervalo torto: INVALID; página local e de aplicação: UNAVAILABLE", async () => {
  const h = await historyOf([past(1)]);
  for (const [f, o] of [["note", { last: "8h" }], ["nada", { last: "8h" }], [[], { last: "8h" }], ["temperature", {}], ["temperature", { last: "8 h" }],
    ["temperature", { last: "8h", from: 1 }], ["temperature", { from: 5, points: 1 }], ["temperature", { from: 5, points: 2001 }], ["temperature", { from: 9e15 }], ["temperature", { from: new Date(NaN) }]] as const) {
    h.start(f, o);
    await flush();
    assert.equal(h.calls.at(-1)?.meta.error?.code, "INVALID", JSON.stringify([f, o]));
  }
  (h.d as { transport: string }).transport = "local";
  h.start();
  await flush();
  assert.equal(h.calls.at(-1)?.meta.error?.code, "UNAVAILABLE");
  assert.equal(h.c.queries.length, 0);

  // an app's page (§13d): its device has the contract, and no history
  const alias = utf8("bomba");
  FakeWS.greet = (ws) => {
    ws.push(0x70, 0, 1, tlvs([0x60, u8(1)], [0x61, new Uint8Array(8)], [0x83, new Uint8Array([0, alias.length, ...alias])]));
    ws.push(0x70, 0, 2, tlvs([0x60, u8(3)], [0x77, u8(0)], [0x61, new Uint8Array(8)], [0x78, u8(1)]), 1);
    id = 2;
  };
  const app = await open({ storagePort: async () => h.c.port });
  const kid = app.device("bomba") as Device;
  const s = kid.contract(FULL);
  await flush();
  last().push(0x20, 0, ++id, msg({ kind: "whole", number: 1 }), 1);
  assert.equal(s.current?.["note"], "a");
  last().push(0x20, 0, ++id, msg({ kind: "same", number: 9 }), 1);
  await advance(1500);
  assert.deepEqual([...(last().sent.at(-1) as Uint8Array)], [0x76, 0, 1, 0, 0, 0, 0, 0], "the question is of that device");
  let code = "";
  kid.history("temperature", { last: "8h" }, (_p, m) => (code = String(m.error?.code)));
  await flush();
  assert.equal(code, "UNAVAILABLE");
});

test("history(): depois de reconectar, o que se perdeu é lido na hora; fechou, acabou", async () => {
  const h = await historyOf([past(1), past(2)]);
  push(msg({ kind: "whole", number: 1 }));
  h.start();
  await flush();
  last().drop(1006);
  h.c.store.push({ series: 7, n: 3, t: T0 + 500, v: 3 });
  await advance(3000);
  assert.deepEqual([h.ns(), h.c.queries.length], [[1, 2, 3], 2]);
  h.d.close();
  await advance(600_000, 5000);
  assert.equal(h.c.queries.length, 2);
});

