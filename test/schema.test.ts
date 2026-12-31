// The codec of the schema of `format` 2 (contrato-2.md): every record of esquema-2.vec. The page reads states, answers and the
// board's actions, and writes requests; what is the generator's (the schemas refused, the compatibility between versions) and
// the board's (what it hands to the program) is only counted here, so that a record never goes by unseen.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Reader, SchemaError, Version, type Answer } from "../src/schema.ts";
import { blocks, hex, need, of, schemaOf, schemas, unhex, WORDS, type Canon, type CanonValue, type Json, type Rec } from "./canon.ts";

/** `bytes` is hex in the vectors, and a Uint8Array in the page: into the page's, and out of it. */
function page(fs: CanonValue[], vals: Json): Json {
  return Object.fromEntries(Object.entries(vals).map(([k, v]) => {
    const f = fs.find((x) => x.name === k);
    if (f?.type === "bytes" && v !== null) return [k, unhex(v as string)];
    if (f?.type !== "list") return [k, v];
    return [k, Array.isArray(v) ? v.map((x) => page(f.fields ?? [], x as Json)) : Object.fromEntries(Object.entries(v as Json).map(([p, x]) => [p, page(f.fields ?? [], x as Json)]))];
  }));
}
const vec = (v: unknown): unknown =>
  v instanceof Uint8Array ? hex(v) : Array.isArray(v) ? v.map(vec) : typeof v === "object" && v !== null ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, vec(x)])) : v;
/** The reader's state as the vectors write it: `group.field`, and bytes in hex. */
const flat = (state: Json | null): Json =>
  Object.fromEntries(Object.entries(state ?? {}).flatMap(([k, v]) => (typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Uint8Array) ? Object.entries(v).map(([g, x]) => [`${k}.${g}`, vec(x)]) : [[k, vec(v)]])));
/** `{"a.b": 1}` as the page writes it: `{a: {b: 1}}`. */
function grouped(o: Json): Json {
  const out: Json = {};
  for (const [k, v] of Object.entries(o)) {
    const [a, b] = k.split(".") as [string, string?];
    if (b === undefined) out[a] = v;
    else out[a] = { ...(out[a] as Json | undefined), [b]: v };
  }
  return out;
}

test("esquema: todo registro dos vetores é de um tipo conhecido, com linhas conhecidas, e o hash é o do JSON canônico", () => {
  for (const b of blocks) {
    const words = WORDS[b[0]?.[0] as string];
    assert.ok(words, `registro desconhecido: ${b[0]?.join(" ")}`);
    for (const [w] of b.slice(1)) assert.ok(words.includes(w), `${b[0]?.join(" ")}: linha desconhecida: ${w}`);
  }
  assert.deepEqual(Object.keys(WORDS).map((k) => [k, of(k).length]), [["schema", 43], ["reader", 5], ["request", 39], ["emit", 2], ["reply", 3], ["compat", 5]]);
  // the generator's: 35 schemas refused, and the 5 of compat
  assert.deepEqual([schemas.size, of("schema").filter((s) => s.get("refuse")).length], [8, 35]);
  assert.equal(blocks.length, 97);
  for (const [name, { text, hash }] of schemas) assert.equal(createHash("sha256").update(text).digest("hex"), hash, name);
});

test("esquema: a forma do módulo gerado, na casa e nas listas", () => {
  const { module } = schemaOf("casa");
  assert.deepEqual(module, {
    format: 2,
    name: "casa",
    versions: {
      1: {
        hash: "71a87f414f90d060e28bdb2e463f19a3d430395851a8020f589f63783ce9b652",
        fields: [["temperatura", "decimal", 3, 10], ["lampada.intensidade", "uint8", 1, null, { set: 2 }], ["portao.aberto", "bool", 1, null]],
        refuse: [],
        actions: [["portao.abrir", 3, [["tempo", "uint16", 0, null, { min: 1, max: 120 }]], { refuse: ["sem_energia"] }]],
        historyOnly: false,
        screen: { alive: 30000, every: 2000, idle: 0, whole: 60000 },
        history: { buffer: 512, every: 60000, guest: "none", keep: 2592000000, live: true, send: null },
      },
    },
  });
  const v = schemaOf("lampadas").module.versions[1];
  assert.deepEqual(v?.fields, [
    ["lampadas", "list", 1, [64, 1, [["intensidade", "uint8", 0, null, { max: 200 }], ["cor", "bytes", 0, 3]]], { set: 2 }],
    ["alarmes", "list", 1, [4, 0, [["id", "uint16", 0, null], ["nome", "text", 0, 10], ["volume", "uint8", 1, null]]]],
    ["alvo", "float", 1, null, { set: 1, from: 1, min: -10, max: 50.5 }],
    ["limite", "decimal", 1, 10, { set: 2, null: true }],
  ]);
  assert.deepEqual(v?.actions?.[1], ["ler", 1, [], { role: 3, returns: [["nota", "text", 0, 600]], reads: true }]);
});

test("esquema: cada leitor dos vetores, com o esquema do módulo e com a versão que veio da nuvem", () => {
  let steps = 0;
  for (const x of of("reader")) {
    const { c, module } = schemaOf(need(x, "schema"));
    const cloud = new Reader({ format: 2, name: c.name, versions: {} });
    assert.ok(cloud.add(c.version, module.versions[c.version]));
    for (const r of [new Reader(module), cloud]) {
      const at = Date.now();
      for (const [i, [word, rest]] of x.lines.entries()) {
        if (word !== "read") continue;
        const [is, want] = x.lines[i + 1] as readonly [string, string];
        assert.equal(is, "expect", x.name);
        const sp = want.indexOf(" ");
        const before = flat(r.state(at));
        const kind = r.read(unhex(rest), at);
        assert.equal(kind, sp < 0 ? want : want.slice(0, sp), `${x.name}, ${++steps}`);
        assert.deepEqual(flat(r.state(at)), sp < 0 ? before : JSON.parse(want.slice(sp + 1)), `${x.name}, ${steps}`);
        if (kind === "whole") assert.equal(r.boot, Buffer.from(rest, "hex").readUInt32LE(9), "the start of the board");
      }
    }
  }
  assert.equal(steps, 2 * 19);
});

/** The table "Os resultados" (§9 of the proposal), by the number on the wire. */
const RESULTS = ["", "refused", "invalid", "outdated", "unsupported", "busy", "role", "timeout", "unsupported", "pending", "restarted"];

test("esquema: cada pedido dos vetores, escrito, e cada resposta da placa, lida", () => {
  let written = 0, answered = 0, handed = 0;
  for (const q of of("request")) {
    const { c, version } = schemaOf(need(q, "schema"));
    const bytes = need(q, "bytes");
    const w = q.get("write");
    if (w !== undefined) {
      written++;
      const p = JSON.parse(w) as { set?: Json; action?: string; params?: Json; id?: string; boot?: number };
      if (p.set) {
        const change = page(c.fields, p.set);
        assert.equal(hex(version.set(change)), bytes, q.name);
        assert.equal(hex(version.set(grouped(change))), bytes, `${q.name}, com os grupos`);
      } else {
        const a = c.actions.find((x) => x.name === p.action);
        assert.ok(a, q.name);
        const once = p.id === undefined ? undefined : { id: unhex(p.id), boot: p.boot as number };
        assert.equal(hex(version.action(a.name, page(a.params, p.params ?? {}), once)), bytes, q.name);
      }
    }
    const reply = q.get("reply");
    if (reply === undefined) {
      assert.ok(q.get("handler"), q.name);
      handed++;
      continue;
    }
    answered++;
    const b = unhex(reply);
    const action = bytes.startsWith("e1") ? c.actions[parseInt(bytes.slice(10, 12), 16)] : undefined;
    const want: Answer = { ok: false, code: RESULTS[b[1] as number] as "refused" };
    if (b[1] === 2 && b[2] !== 255) want.field = (action ? action.params : c.fields.filter((f) => f.set))[b[2] as number]?.name as string;
    if (b[1] === 3) Object.assign(want, { version: c.version, hash: schemas.get(need(q, "schema"))?.hash.slice(0, 8) });
    if (b[1] === 10) want.boot = 7;
    assert.deepEqual(version.reply(b, action?.name), want, q.name);
  }
  assert.deepEqual([written, answered, handed], [26, 27, 12]);
});

test("esquema: cada action da placa e cada resposta com valores; cortadas ou com um byte a mais, não valem", () => {
  for (const e of of("emit")) {
    const { c, module, version } = schemaOf(need(e, "schema"));
    const { action, params } = JSON.parse(need(e, "write")) as { action: string; params: Json };
    const b = unhex(need(e, "bytes"));
    assert.deepEqual(vec(new Reader(module).emitted(b)), { name: action, params }, e.name);
    for (let n = 0; n < b.length; n++) assert.equal(version.emitted(b.subarray(0, n)), null, `${e.name}, ${n} B`);
    assert.equal(version.emitted(Uint8Array.from([...b, 0])), null);
    const other = b.slice();
    (other[1] as number) ^= 1;
    assert.equal(new Reader(module).emitted(other), null, `${c.name}: a schema the page does not have`);
  }
  for (const a of of("reply")) {
    const { version } = schemaOf(need(a, "schema"));
    const name = need(a, "action");
    const b = unhex(need(a, "bytes"));
    assert.deepEqual(vec(version.reply(b, name)), { ok: true, values: JSON.parse(need(a, "values")), repeated: false }, a.name);
    for (let n = 0; n < b.length; n++) assert.equal(version.reply(b.subarray(0, n), name), null, `${a.name}, ${n} B`);
    assert.equal(version.reply(Uint8Array.from([...b, 0]), name), null);
  }
});

const invalid = (field?: string) => (e: unknown): boolean => e instanceof SchemaError && e.code === "invalid" && e.field === field;

test("esquema: os resultados que os vetores não trazem", () => {
  const casa = schemaOf("casa").version, heat = schemaOf("heatlatch").version, gate = schemaOf("gatepulse").version;
  const is = (v: Version, b: string, name?: string): Answer | null => v.reply(unhex(b), name);
  assert.deepEqual(is(casa, "e200"), { ok: true, values: {}, repeated: false });
  assert.deepEqual(is(casa, "e20100", "portao.abrir"), { ok: false, code: "refused", reason: "sem_energia" });
  assert.deepEqual(is(heat, "e20104"), { ok: false, code: "refused", reason: "overlap" });
  assert.deepEqual(is(casa, "e201ff", "portao.abrir"), { ok: false, code: "refused" });
  assert.deepEqual(is(casa, "e20109", "portao.abrir"), { ok: false, code: "refused" }, "a reason the page does not have");
  for (const [n, code] of [["05", "busy"], ["06", "role"], ["07", "timeout"], ["08", "unsupported"], ["09", "pending"]]) assert.deepEqual(is(gate, `e2${n}`, "gate.open"), { ok: false, code });
  assert.deepEqual(is(gate, "e20b", "gate.open"), { ok: true, values: {}, repeated: true });
  for (const b of ["e263", "e2630102"]) assert.deepEqual(is(casa, b), { ok: false, code: "refused" }, "a result of after this lib");
  assert.deepEqual(is(casa, "e2030200a1b2c3d4"), { ok: false, code: "outdated", version: 2, hash: "a1b2c3d4" });
  assert.deepEqual(is(gate, "e20a07000000", "gate.open"), { ok: false, code: "restarted", boot: 7 });
  // the detail of a wrong size: the answer is not read
  const wrong = ["e20000", "e201", "e2010000", "e202", "e202ff00", "e203", "e2030200a1b2c3", "e2030200a1b2c3d400", "e20400", "e20500", "e20600", "e20700", "e20800", "e20900", "e20a", "e20a070000", "e20a0700000000", "e20b00"];
  for (const b of wrong) for (const [v, name] of [[casa, undefined], [gate, "gate.open"]] as const) assert.equal(is(v, b, name), null, b);
  assert.equal(is(casa, "7b7d"), null, "no answer of a schema");
});

test("esquema: o que o tipo não comporta não sai da página, com o campo dito, e nada se corta; o arredondamento é o do contrato-1", () => {
  const { version: v } = schemaOf("lampadas");
  const { version: casa } = schemaOf("casa");
  const { version: meet } = schemaOf("meetings");
  const lamp = (x: unknown) => () => v.set({ lampadas: x as Json });
  assert.throws(() => casa.set({}), invalid());
  assert.throws(() => casa.set({ lampada: {} }), invalid());
  assert.throws(() => casa.set({ temperatura: 1 }), invalid("temperatura"), "not one the page may change");
  assert.throws(() => casa.set({ lampada: { cor: 1 } }), invalid("lampada.cor"));
  for (const x of [256, -1, 1.5, "125", null, undefined, true]) assert.throws(() => casa.set({ lampada: { intensidade: x } }), invalid("lampada.intensidade"), String(x));
  for (const x of [{}, { 64: { intensidade: 1 } }, { a: { intensidade: 1 } }, { 1: {} }, { 1: { x: 1 } }, { 1: { intensidade: 256 } }, { 1: { cor: new Uint8Array(4) } }, null, { 1: { intensidade: 1 }, "01": { intensidade: 2 } }]) {
    assert.throws(lamp(x), invalid("lampadas"), JSON.stringify(x));
  }
  assert.equal(hex(v.set({ lampadas: { 10: { intensidade: 1 }, 9: { cor: unhex("ff") } } })), "e0967b621c01" + "02" + "09020100ff" + "0a0101", "in the order of the positions");
  for (const x of [NaN, Infinity, "1"]) assert.throws(() => v.set({ limite: x }), invalid("limite"));
  for (const x of [1e39, NaN, Infinity, -Infinity]) assert.throws(() => v.set({ alvo: x }), invalid("alvo"), "the empty one is null");
  assert.equal(hex(v.set({ limite: -0.25 })), "e0967b621c04fdff", "half goes away from zero");
  assert.deepEqual([3276.7, 3276.74, -3276.7].map((x) => hex(v.set({ limite: x })).slice(12)), ["ff7f", "ff7f", "0180"], "the ends of the type");
  for (const x of [3276.75, -3276.75, 99999, 1e308]) assert.throws(() => v.set({ limite: x }), invalid("limite"), `${x}: never to the end of the type`);
  assert.throws(() => casa.action("portao.fechar"), (e) => e instanceof SchemaError && e.code === "unsupported");
  assert.throws(() => v.action("avisar", { texto: "x" }), (e) => e instanceof SchemaError && e.code === "unsupported", "only the front has it");
  assert.throws(() => casa.action("portao.abrir"), invalid("tempo"));
  assert.throws(() => casa.action("portao.abrir", { tempo: 1, forca: 2 }), invalid("forca"));
  assert.throws(() => v.action("ordenar", { ids: Array(9).fill({ id: 1 }) }), invalid("ids"));
  assert.throws(() => schemaOf("gatepulse").version.action("gate.open"), invalid(), "who calls, and in which start");
  assert.equal(hex(meet.action("som.testar", { som: "sino" })), hex(meet.action("som.testar", { som: "sino", volume: null })), "not given is null");
  const full = meet.action("alarme.testar", { texto: "é".repeat(90) });
  assert.deepEqual([full[7], full.length], [180, 8 + 180]);
  const long = meet.action("agenda.salvar", { link: "é".repeat(500) });
  assert.deepEqual([(long[7] as number) + 256 * (long[8] as number), long.length], [1000, 9 + 1000]);
  for (const x of ["é".repeat(90) + "a", "a\0b", "\0", "a\ud83d", "\ude00"]) assert.throws(() => meet.action("alarme.testar", { texto: x }), invalid("texto"), JSON.stringify(x));
  assert.throws(() => meet.action("agenda.salvar", { link: "a" + "é".repeat(500) }), invalid("link"));
  assert.ok(meet.action("alarme.testar", { texto: "\u{1f600}\u0001" }), "a whole pair, and another control character");
});

test("esquema: o caractere zero num texto é malformado em toda mensagem lida, e o formato 1 segue como era", () => {
  const text = ["t", "text", 1, 300], item = ["t", "text", 0, 9], hash = "00".repeat(32);
  const d = { hash, fields: [text, ["l", "list", 1, [2, 0, [item]]], ["s", "text", 3, 9]], refuse: [], actions: [["a", 3, [["t", "text", 1, 9]], { returns: [item] }]] };
  const r = new Reader({ format: 2, name: "x", versions: { 1: d } });
  const whole = (t: string, l: string, s: string): string => "d5" + "0100" + "0000" + WHOLE_HEAD + t + l + s;
  const good = unhex(whole("020041" + "42", "010143", "0144"));
  assert.equal(r.read(good), "whole");
  const state = { t: "AB", l: [{ t: "C" }], s: "D" };
  assert.deepEqual(r.state(), state);
  for (const b of [whole("02004100", "010143", "0144"), whole("01" + "0041", "010100", "0144"), whole("010041", "010143", "0100"),
    "d1" + "0100" + "0100" + "01" + "010000", "d1" + "0100" + "0100" + "02" + "01" + "01" + "000100", "d3" + "00".repeat(8) + "0200" + "0100" + "0100" + "0100"]) {
    assert.equal(r.read(unhex(b)), "refused", b);
    assert.deepEqual([r.state(), r.behind], [state, false], b);
    // the very bytes, in a version of format 1: it is the zero that is refused, and only here
    const one = new Reader({ format: 2, name: "x", versions: { 1: { hash, fields: d.fields } } });
    assert.deepEqual([one.read(good), one.read(unhex(b))], ["whole", b.startsWith("d5") ? "whole" : "changed"], b);
    assert.ok(JSON.stringify(one.state()).includes("\\u0000"), b);
  }
  const v = r.cur as Version;
  assert.deepEqual([v.emitted(unhex("e30000000000" + "01" + "0141")), v.emitted(unhex("e30000000000" + "01" + "0100"))], [{ name: "a", params: { t: "A" } }, null]);
  assert.deepEqual([v.reply(unhex("e200" + "0141"), "a"), v.reply(unhex("e200" + "0100"), "a")], [{ ok: true, values: { t: "A" }, repeated: false }, null]);
});

test("esquema: a página mexe no estado que recebeu, e a mudança seguinte vale sobre o da placa", () => {
  const x = of("reader").find((r) => r.get("schema") === "lampadas") as Rec;
  const [first, second] = x.lines.filter(([w]) => w === "read").map(([, b]) => unhex(b)) as [Uint8Array, Uint8Array];
  const r = new Reader(schemaOf("lampadas").module);
  assert.equal(r.state(), null);
  assert.equal(r.read(second), "missed", "no whole state before");
  assert.equal(r.read(first), "whole");
  const s = r.state() as { lampadas: { intensidade: number }[] };
  (s.lampadas[0] as { intensidade: number }).intensidade = 99;
  s.lampadas.length = 1;
  assert.equal(r.read(second), "changed");
  const now = r.state() as { lampadas: { intensidade: number }[] };
  assert.deepEqual([now.lampadas.length, now.lampadas[0]?.intensidade, now.lampadas[56]?.intensidade], [64, 0, 125]);
  r.reset();
  assert.equal(r.read(unhex("d101000100")), "missed", "another connection: a whole state first");
  assert.ok(r.state());
});

test("esquema: módulo com uma versão do formato 1 e outra do 2; tipo que a lib não conhece; versão que ela não tem", () => {
  const old = JSON.parse(need(of("compat")[0] as Rec, "old")) as Canon;
  const { module, c } = schemaOf("heatlatch");
  const hash = "ab".repeat(32);
  const v1 = { hash, fields: old.fields.map((f) => [f.name, f.type, f.to, f.scale ?? f.values ?? f.max ?? null]), historyOnly: false, screen: old.screen, history: old.history };
  const r = new Reader({ ...module, versions: { ...module.versions, [old.version]: v1 } });
  assert.deepEqual([...r.versions.keys()].sort(), [`a6ddb020-${c.version}`, `abababab-${old.version}`]);
  const before = r.versions.get(`abababab-${old.version}`) as Version;
  assert.throws(() => before.set({ cool: { on_at: 1 } }), invalid("cool.on_at"), "a device of format 1 takes no change");
  assert.equal(r.add(9, { hash, fields: [["x", "int64", 1, null]] }), false);
  assert.equal(r.add(9, { hash, fields: [["x", "list", 1, null]] }), false);
  assert.equal(r.add(9, null), false);
  assert.equal(r.read(unhex("d5" + "0900" + "0100" + "01020304" + "07000000" + "1e00")), "outdated");
  assert.deepEqual(r.unknown, { v: 9, hash: "01020304" });
});

test("esquema: na placa de format 1, a mudança que está toda na amostra vem com os bits em zero, e vale; no format 2, não", () => {
  const fields = [["t", "uint8", 3, null], ["l", "uint8", 1, null]];
  const whole = unhex("d5" + "0100" + "0000" + "00000000" + "01000000" + "1e00" + "01" + "02"), changed = unhex("d3" + "00000000" + "00000000" + "0100" + "09" + "0100" + "0100" + "00");
  for (const [d, kind, t] of [[{}, "changed", 9], [{ refuse: [], actions: [] }, "refused", 1]] as const) {
    const r = new Reader({ format: 2, name: "x", versions: { 1: { hash: "00".repeat(32), fields, ...d } } });
    assert.deepEqual([r.read(whole), r.read(changed), r.state()], ["whole", kind, { t, l: 2 }]);
    // with no bits, both take it
    if (kind === "refused") assert.equal(r.read(changed.slice(0, -1)), "changed");
  }
});

test("esquema: a contagem anda sozinha", () => {
  const list = { format: 2, name: "x", versions: { 1: { hash: "00".repeat(32), fields: [["falta", "countdown", 1, null], ["desde", "countup", 1, null]] } } };
  const r = new Reader(list);
  assert.equal(r.read(unhex("d5" + "0100" + "0000" + "00000000" + "01000000" + "1e00" + "0300" + "05000000"), 1000), "whole");
  assert.deepEqual([r.state(1000), r.state(3500), r.state(9000)], [{ falta: 3, desde: 5 }, { falta: 1, desde: 7 }, { falta: 0, desde: 13 }]);
});

/** One schema of the tests below: a list of up to 255, and a float. */
const LIST = { format: 2, name: "x", versions: { 1: { hash: "00".repeat(32), fields: [["l", "list", 1, [255, 0, [["x", "uint8", 0, null]]]], ["f", "float", 1, null]], refuse: [], actions: [] } } };
const WHOLE_HEAD = "0000000007000000" + "1e00";
const byte = (n: number): string => n.toString(16).padStart(2, "0");

test("esquema: lista de 0 a 255 itens; a mensagem recusada não muda nada, e a seguinte ainda vale", () => {
  const r = new Reader(LIST);
  const xs = (): unknown => (r.state() as { l: { x: number }[] }).l.map((i) => i.x);
  assert.equal(r.read(unhex("d5" + "0100" + "ffff" + WHOLE_HEAD + "00" + "0000c07f")), "whole");
  assert.deepEqual(r.state(), { l: [], f: null });
  const all = Array.from({ length: 255 }, (_, i) => i);
  assert.equal(r.read(unhex("d1" + "0100" + "0000" + "01" + "ffff" + all.map(byte).join(""))), "changed", "all of them, and the number goes round");
  assert.deepEqual(xs(), all);
  assert.equal(r.read(unhex("d1" + "0100" + "0100" + "01" + "fffe" + all.slice(0, 254).map((i) => byte(i) + "07").join(""))), "changed", "254 by position");
  assert.deepEqual(xs(), [...Array(254).fill(7), 254]);
  assert.equal(r.read(unhex("d1" + "0100" + "0200" + "03" + "0200" + "0000807f")), "changed", "only shorter");
  const state = { l: [{ x: 7 }, { x: 7 }], f: Infinity };
  assert.deepEqual(r.state(), state);
  for (const [why, b] of [
    ["a position twice", "01" + "0202" + "0101" + "0102"], ["out of order", "01" + "0202" + "0101" + "0002"], ["past the quantity", "01" + "0201" + "0201"],
    ["a hole", "01" + "0401" + "0301"], ["an item of an empty list", "01" + "0001" + "0001"], ["fewer than it says", "01" + "0300"], ["cut in the last item", "01" + "0202" + "0009" + "01"],
    ["all, and one is missing", "01" + "02ff" + "09"], ["the list, and the float cut short", "03" + "0201" + "0009" + "0000"], ["a byte more", "01" + "0201" + "0009" + "00"],
    ["a bit of no field", "05" + "0200"], ["no bit", "00"],
  ] as const) {
    assert.equal(r.read(unhex("d1" + "0100" + "0300" + b)), "refused", why);
    assert.deepEqual([r.state(), r.behind], [state, false], why);
  }
  assert.equal(r.read(unhex("d1" + "0100" + "0300" + "01" + "0301" + "0209")), "changed");
  assert.deepEqual(xs(), [7, 7, 9]);
});

test("esquema: nove opcionais, em 2 bytes de bits; um bit de nenhum é recusado", () => {
  const params = Array.from({ length: 9 }, (_, i) => [`p${i}`, "uint8", 1, null]);
  const v = new Version(1, { hash: "00".repeat(32), fields: [], actions: [["a", 3, params]] });
  assert.equal(hex(v.action("a", { p0: 1, p8: 0 })), "e100000000" + "00" + "0101" + "0100");
  assert.deepEqual(v.emitted(unhex("e300000000" + "00" + "0001" + "05"))?.params, { ...Object.fromEntries(params.map(([k]) => [k, null])), p8: 5 });
  assert.equal(v.emitted(unhex("e300000000" + "00" + "0002" + "05")), null);
});

test("esquema: tela sem campo nenhum não aceita bytes, e o leitor não se perde por isso", () => {
  const r = new Reader({ format: 2, name: "x", versions: { 1: { hash: "00".repeat(32), fields: [] } } });
  assert.equal(r.read(unhex("d5" + "0100" + "0000" + WHOLE_HEAD)), "whole");
  assert.equal(r.read(unhex("d1" + "0100" + "0500" + "01")), "refused");
  assert.equal(r.behind, false);
});

test("esquema: a posição numa lista só vale escrita como número", () => {
  const { version: v } = schemaOf("lampadas");
  for (const k of ["", " 1", "01", "1e1", "0x5", "-0", "1.0"]) assert.throws(() => v.set({ lampadas: { [k]: { intensidade: 1 } } }), invalid("lampadas"), JSON.stringify(k));
});

test("esquema: os bytes do estado não são os da mensagem nem os que a página recebeu", () => {
  const item = ["cor", "bytes", 0, 3];
  const r = new Reader({ format: 2, name: "x", versions: { 1: { hash: "00".repeat(32), fields: [["l", "list", 1, [1, 1, [item]]], ["cor", "bytes", 1, 3], ["f", "float", 1, null]] } } });
  // a Buffer of node: its slice() shares the memory, and its `buffer` is the one of many
  const b = Buffer.concat([Buffer.from("ff", "hex"), Buffer.from("d5" + "0100" + "0000" + WHOLE_HEAD + "0100aa" + "0100bb" + "0000a040", "hex")]).subarray(1);
  assert.equal(r.read(b), "whole");
  b.fill(0);
  const s = r.state() as { l: { cor: Uint8Array }[]; cor: Uint8Array };
  assert.deepEqual(vec(s), { l: [{ cor: "aa" }], cor: "bb", f: 5 });
  (s.l[0] as { cor: Uint8Array }).cor[0] = 0;
  s.cor[0] = 0;
  assert.deepEqual(vec(r.state()), { l: [{ cor: "aa" }], cor: "bb", f: 5 });
});
