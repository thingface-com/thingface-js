// `connect(casa)` (src/thing.ts; the proposal's §8.1 and §13): the page's object against the simulator's board, with the clock
// of the test. The bytes are of schema.test.ts; here, what the page gets, what goes out and when, and what each failure says.

import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { connect, type Device, type HistoryMeta, type HistoryPoint, type ThingAdapter } from "../src/v1.ts";
import type { Schema } from "../src/schema.ts";
import { CASA, hex, schemaOf, unhex, type Json } from "./canon.ts";
import { advance, flush, Rig, type Sent } from "./board.ts";
import { FakeWS, last, tlvs, u16, u8, utf8 } from "./fake.ts";

type Call = (p?: Json) => Promise<Json>;
interface Thing {
  state: { temperatura: number | null; lampada: { intensidade: number | null }; portao: { aberto: boolean | null } };
  set(c: Json): Promise<void>;
  can(n: string): boolean;
  history(f: string, o: object, fn: (p: HistoryPoint[], m: HistoryMeta) => void): () => void;
  tf: Device;
  on: { state: unknown; online: unknown; outdated: unknown; portao: { abrir: unknown } };
  portao: { abrir: Call };
}
interface Failure extends Error { code: string; reason?: string; field?: string; retry?: () => Promise<Json> }
const failure = async (p: Promise<unknown>): Promise<Failure> => {
  const e: unknown = await p.then(() => assert.fail("não falhou"), (x: unknown) => x);
  assert.ok(e instanceof Error, String(e));
  assert.ok(e.message.length > 20 && e.message !== (e as Failure).code, `a mensagem diz o que fazer: ${e.message}`);
  return e as Failure;
};
/** A promise that did not end yet is `pending`. */
const now = async (p: Promise<unknown>): Promise<unknown> => {
  let is: unknown = "pending";
  p.then((v) => (is = ["ok", v]), (e: Failure) => (is = ["no", e.code]));
  await flush();
  return is;
};

let rig: Rig;
test.beforeEach(() => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_800_000_000_000 });
  rig = new Rig();
});
test.afterEach(async () => {
  rig.close();
  await flush();
  mock.timers.reset();
});
const program = (schema: Schema = CASA, version?: number) => rig.firmware(schema, version);
const requests = (): Sent[] => rig.sent.filter((m) => m.request);

test("connect(casa): o objeto do escopo, o estado nunca nulo, e o Device de hoje em thing.tf", async () => {
  const t = await rig.page<Thing>(CASA);
  assert.deepEqual(t.state, { temperatura: null, lampada: { intensidade: null }, portao: { aberto: null } });
  assert.deepEqual(Object.keys(t).sort(), ["can", "history", "on", "portao", "set", "state", "tf"]);
  assert.deepEqual([t.tf.state, t.tf.user.role, "then" in t], ["online", "owner", false]);
  const b = program();
  b.state.temperatura = 27.4;
  b.loop();
  await flush();
  assert.deepEqual(t.state, { temperatura: 27.4, lampada: { intensidade: 0 }, portao: { aberto: false } });
  assert.throws(() => ((t.on.portao as Json).abri = () => {}), TypeError, "a name that is not in the schema");
  assert.throws(() => ((t as unknown as Json).temperatura = 5), TypeError, "the state changes by set()");
  const seen: unknown[] = [];
  t.tf.on("message", (m) => seen.push(m));
  await flush();
  assert.ok(seen.length > 0, "the messages of before the first on('message') are still the page's");
});

test("connect() de hoje: sem esquema, o módulo novo nem é pedido", async () => {
  const o = rig.options({ thingModule: () => assert.fail("pedido") });
  for (const x of [o, { ...o, device: "abc" }]) {
    const p = connect(x);
    mock.timers.tick(0);
    await flush();
    const d = await p;
    assert.equal(typeof d.request, "function");
    d.close();
  }
});

test("thing.set() e a action: os bytes, o estado novo antes do ok, e o que a placa devolve", async () => {
  const b = program();
  const got: Json[] = [];
  (b.on.portao as Json).abrir = (p: Json) => void got.push({ tempo: p.tempo, from: p.from, role: p.role });
  const t = await rig.page<Thing>(CASA);
  const order: unknown[] = [];
  t.on.state = (s: Thing["state"]) => order.push(s.lampada.intensidade);
  await flush();
  assert.deepEqual(order.splice(0), [0], "who comes later hears the state there is");
  await t.set({ lampada: { intensidade: 125 } }).then((x) => order.push(["ok", x]));
  assert.deepEqual(order, [125, ["ok", undefined]]);
  assert.deepEqual(await t.portao.abrir({ tempo: 5 }), {});
  assert.deepEqual(got, [{ tempo: 5, from: "people", role: "owner" }]);
  assert.deepEqual(requests().map((m) => hex(m.bytes)), ["e071a87f41017d", "e171a87f41000500"]);
  const { module } = schemaOf("lampadas");
  rig.close();
  rig = new Rig();
  const l = rig.firmware(module);
  l.on.ler = (p: { reply: Json; ok: unknown }) => ((p.reply.nota = "ç".repeat(150)), p.ok);
  const u = await rig.page<Thing & { ler: Call; avisar?: unknown }>(module);
  assert.deepEqual(await u.ler(), { nota: "ç".repeat(150) });
  assert.equal(u.avisar, undefined, "an action to the front alone is no method");
  await u.set({ lampadas: { 56: { intensidade: 125 } } });
  assert.equal((u.state as unknown as { lampadas: Json[] }).lampadas[56]?.intensidade, 125);
});

test("a action da placa: thing.on.<grupo>.<action>, com os parâmetros; a de outro esquema não chega; o erro da página não derruba", async () => {
  const b = program();
  const t = await rig.page<Thing>(CASA);
  const got: unknown[] = [];
  t.on.portao.abrir = (p: unknown) => got.push(p);
  (b.ui.portao as { abrir(p: Json): void }).abrir({ tempo: 7 });
  rig.push(unhex("e3000000000005" + "00"));
  assert.deepEqual(got, [{ tempo: 7 }]);
  const errors = mock.method(console, "error", () => {});
  t.on.portao.abrir = () => {
    throw new Error("da página");
  };
  (b.ui.portao as { abrir(p: Json): void }).abrir({ tempo: 8 });
  t.on.portao.abrir = null;
  (b.ui.portao as { abrir(p: Json): void }).abrir({ tempo: 9 });
  assert.equal(errors.mock.callCount(), 1);
  errors.mock.restore();
  assert.equal(got.length, 1);
});

test("os erros: code, reason, field e o que fazer", async () => {
  const b = program();
  const t = await rig.page<Thing>(CASA);
  let e = await failure(t.portao.abrir({ tempo: 5 }));
  assert.deepEqual([e.code, e.name, e.retry], ["unsupported", "ThingError", undefined], "no function in the program");
  (b.on.portao as Json).abrir = (p: Json) => p.sem_energia;
  e = await failure(t.portao.abrir({ tempo: 5 }));
  assert.deepEqual([e.code, e.reason, e.field], ["refused", "sem_energia", undefined]);
  assert.match(e.message, /portao\.abrir: sem_energia/);
  e = await failure(t.portao.abrir({ tempo: 500 }));
  assert.deepEqual([e.code, e.field], ["invalid", "tempo"], "by the board");
  assert.match(e.message, /tempo aceita uint16, de 1 até 120/);
  const n = requests().length;
  for (const [p, field, says] of [
    [t.portao.abrir(), "tempo", /tempo aceita uint16/],
    [t.portao.abrir({ tempo: 5, forca: 1 }), "forca", /forca não está no esquema/],
    [t.set({ temperatura: 1 }), "temperatura", /não pode mudá-lo/],
    [t.set({}), undefined, /falta dizer o que mudar/],
    [t.set({ lampada: { intensidade: 300 } }), "lampada.intensidade", /aceita uint8/],
  ] as const) {
    e = await failure(p);
    assert.deepEqual([e.code, e.field], ["invalid", field]);
    assert.match(e.message, says);
  }
  assert.equal(requests().length, n, "those do not leave the page");
  (b.on.portao as Json).abrir = (p: Json) => p.later;
  const first = t.portao.abrir({ tempo: 5 });
  assert.equal(await now(first), "pending");
  assert.equal((await failure(t.portao.abrir({ tempo: 5 }))).code, "busy");
  ((b.done.portao as Json).abrir as { ok(): void }).ok();
  assert.deepEqual(await now(first), ["ok", {}]);
  // an answer out of shape says nothing of what was done
  rig.got = (m) => rig.reply(m.id, unhex("e20000"));
  assert.equal((await failure(t.set({ lampada: { intensidade: 1 } }))).code, "timeout");
});

test("os códigos da nuvem viram os do escopo", async () => {
  program();
  const t = await rig.page<Thing>(CASA);
  for (const [code, name] of [[4405, "role"], [4408, "timeout"], [4413, "busy"], [4429, "busy"], [4400, "offline"], [4503, "offline"]] as const) {
    rig.got = (m) => last().push(0x7f, 0, m.id, tlvs([0x72, u16(code)]));
    assert.equal((await failure(t.set({ lampada: { intensidade: 1 } }))).code, name, String(code));
  }
});

test("4413: sem memória para os pedaços é \"ocupado\"; o que não cabe na placa, e o comando de antes do esquema, é grande demais", async () => {
  const once = structuredClone(CASA);
  (once.versions[1]?.actions?.[0] as unknown[])[3] = { once: 1 };
  const b = program(once);
  const opened: unknown[] = [];
  (b.on.portao as Json).abrir = (p: Json) => void opened.push(p.tempo);
  const t = await rig.page<Thing>(once);
  const large = (m: Sent): void => last().push(0x7f, 0, m.id, tlvs([0x72, u16(4413)]));
  rig.got = large;
  let e = await failure(t.set({ lampada: { intensidade: 1 } }));
  assert.equal(e.code, "busy");
  assert.match(e.message, /ocupada e não fez a mudança: tente de novo/);
  e = await failure(t.portao.abrir({ tempo: 5 }));
  assert.deepEqual([e.code, opened], ["busy", []]);
  rig.got = null;
  await e.retry?.();
  assert.deepEqual(opened, [5], "with memory again, the same call");

  // over what this board takes: nothing leaves the page, and to try again would never do
  const small = await rig.page<Thing>(CASA, { maxMsg: 5 } as object);
  program().loop();
  await flush();
  const n = requests().length;
  e = await failure(small.set({ lampada: { intensidade: 1 } }));
  assert.deepEqual([e.code, (e.cause as { code?: string }).code, requests().length], ["invalid", "TOO_LARGE", n]);
  assert.match(e.message, /maior do que esta placa recebe/);

  // nobody said how large a command of the adapter may be
  rig.board?.stop();
  const old = await rig.page<Thing>(CASA, { adapter: { state: (m: Json) => ({ temperatura: m.t }), set: () => ({ luz: 1 }) } } as object);
  rig.json({ t: 20 });
  await flush();
  rig.got = large;
  e = await failure(old.set({ lampada: { intensidade: 1 } }));
  assert.deepEqual([e.code, (e.cause as { code?: string }).code], ["invalid", "TOO_LARGE"]);
});

test("o prazo: 10 s na mudança, o timeout do esquema na action; sem conexão, falha na hora", async () => {
  const slow = structuredClone(CASA);
  (slow.versions[1]?.actions?.[0] as unknown[])[3] = { timeout: 30_000 };
  program(slow);
  const t = await rig.page<Thing>(slow);
  rig.deaf = true;
  const set = t.set({ lampada: { intensidade: 1 } });
  const act = t.portao.abrir({ tempo: 5 });
  await advance(9_900);
  assert.equal(await now(set), "pending");
  await advance(200);
  assert.deepEqual([await now(set), await now(act)], [["no", "timeout"], "pending"]);
  await advance(20_000);
  assert.deepEqual(await now(act), ["no", "timeout"]);
  rig.power(false);
  const n = rig.sent.length;
  const e = await failure(t.set({ lampada: { intensidade: 2 } }));
  assert.deepEqual([e.code, rig.sent.length], ["offline", n]);
  assert.match(e.message, /desligada/);
  assert.equal(t.state.lampada.intensidade, 0, "the last state stays");
});

test("antes do primeiro estado, o pedido espera por até 10 s, e só depois conta o prazo dele", async () => {
  const t = await rig.page<Thing>(CASA);
  const set = t.set({ lampada: { intensidade: 9 } });
  await advance(9_000);
  assert.equal(rig.sent.length, 0);
  rig.deaf = true;
  program().loop();
  await flush();
  assert.equal(requests().length, 1);
  await advance(9_900);
  assert.equal(await now(set), "pending");
  await advance(200);
  assert.deepEqual(await now(set), ["no", "timeout"]);
  rig.board?.stop();
  // and with no state at all
  rig.close();
  rig = new Rig();
  const u = await rig.page<Thing>(CASA);
  const none = u.portao.abrir({ tempo: 1 });
  none.catch(() => {});
  await advance(10_100);
  const e = await failure(none);
  assert.deepEqual([e.code, rig.sent.length], ["timeout", 0]);
  assert.match(e.message, /Nada foi enviado/);
  const gone = u.portao.abrir({ tempo: 1 });
  gone.catch(() => {});
  rig.power(false);
  assert.deepEqual(await now(gone), ["no", "offline"], "it does not wait for a board that left");
});

test("on.online e on.outdated: o de agora para quem chega, e cada troca", async () => {
  program();
  const t = await rig.page<Thing>(CASA);
  const seen: unknown[] = [];
  t.on.online = (x: boolean) => seen.push(x);
  t.on.outdated = () => seen.push("outdated");
  await flush();
  rig.power(false);
  rig.power(true);
  assert.deepEqual(seen, [true, false, true]);
  last().drop(1006);
  await flush();
  assert.deepEqual(seen.splice(0), [true, false, true, false]);
  assert.equal(typeof t.on.online, "function");
  t.on.online = null;
  await advance(100);
  assert.deepEqual([t.tf.state, seen], ["online", []]);
});

test("once: o mesmo identificador e a mesma partida ao repetir; não executa duas vezes, e a placa que reiniciou recusa", async () => {
  const { module } = schemaOf("gatepulse");
  const b = program(module);
  let done = 0;
  (b.on.gate as Json).open = () => void done++;
  type Gate = Thing & { gate: { open: Call } };
  const t = await rig.page<Gate>(module);
  assert.deepEqual(await t.gate.open(), {});
  rig.mute = true;
  const lost = t.gate.open();
  lost.catch(() => {});
  await advance(10_100);
  const e = await failure(lost);
  assert.deepEqual([e.code, done, typeof e.retry], ["timeout", 2, "function"]);
  rig.mute = false;
  assert.deepEqual(await e.retry?.(), { repeated: true });
  assert.equal(done, 2);
  const [first, second, third] = requests().map((m) => hex(m.bytes.slice(6)));
  assert.equal(second, third, "the same identifier and the same start");
  assert.notEqual(first, second);
  // still being done
  (b.on.gate as Json).close = (p: Json) => p.later;
  rig.mute = true;
  const slow = (t as unknown as { gate: { close: Call } }).gate.close();
  slow.catch(() => {});
  await advance(10_100);
  rig.mute = false;
  const p = await failure((await failure(slow)).retry?.() as Promise<unknown>);
  assert.deepEqual([p.code, typeof p.retry], ["pending", "function"]);
  // the board started again meanwhile
  rig.power(false);
  rig.power(true);
  await flush();
  const r = await failure(p.retry?.() as Promise<unknown>);
  assert.equal(r.code, "restarted");
  assert.deepEqual([await t.gate.open(), done], [{}, 3], "a new call is of the start of now");
});

test("a placa cai com o pedido a caminho: offline na hora, sem dizer que nada foi feito, e o once repete sem risco", async () => {
  const { module } = schemaOf("gatepulse");
  const b = rig.firmware(module);
  let done = 0;
  (b.on.gate as Json).open = () => void done++;
  const t = await rig.page<Thing & { gate: { open: Call } }>(module);
  await flush();
  rig.mute = true;
  const lost = failure(t.gate.open());
  await flush();
  assert.equal(done, 1);
  rig.power(false);
  const e = await lost;
  assert.deepEqual([e.code, e.message], ["offline", "A conexão caiu durante gate.open: não se sabe se foi feito."]);
  rig.mute = false;
  rig.power(true);
  await flush();
  assert.deepEqual([(await failure(e.retry?.() as Promise<unknown>)).code, done], ["restarted", 1]);
  assert.deepEqual([await t.gate.open(), done], [{}, 2]);
});

test("um esquema só com actions: o completo sem valores dá a partida, e o once funciona", async () => {
  const { module } = schemaOf("só actions");
  const d = module.versions[1] as Schema["versions"][string];
  const once: Schema = { ...module, versions: { 1: { ...d, actions: [["tocar", 1, [], { once: true }]] } } };
  const b = rig.firmware(once);
  let done = 0;
  b.on.tocar = () => void done++;
  const t = await rig.page<Thing & { tocar: Call }>(once);
  const seen: Json[] = [];
  t.on.state = (s: Json) => seen.push(s);
  await flush();
  assert.deepEqual([t.state, seen, t.can("tocar")], [{}, [{}], true]);
  assert.deepEqual(await t.tocar(), {});
  rig.mute = true;
  const lost = t.tocar();
  lost.catch(() => {});
  await advance(10_100);
  rig.mute = false;
  const e = await failure(lost);
  assert.deepEqual([e.code, await e.retry?.(), done], ["timeout", { repeated: true }, 2]);
  assert.ok(requests().every((m) => new DataView(m.bytes.buffer).getUint32(14, true) === b.boot));
  // the board keeps talking, with nothing to say, and starts again
  await advance(65_000);
  assert.deepEqual([t.tf.state, rig.wants], ["online", 0]);
  const before = b.boot;
  rig.power(false);
  rig.power(true);
  await flush();
  assert.notEqual(b.boot, before);
  assert.deepEqual([await t.tocar(), done], [{}, 3]);
  assert.equal((await failure(e.retry?.() as Promise<unknown>)).code, "restarted");
});

/** The house with one version more: another order, a field and an action more, and one action less. */
const TWO: Schema = {
  ...CASA,
  versions: {
    ...CASA.versions,
    2: {
      ...(CASA.versions[1] as Schema["versions"][string]), hash: "22".repeat(32),
      fields: [["portao.aberto", "bool", 1, null], ["lampada.intensidade", "uint8", 1, null, { set: 2 }], ["sirene.volume", "uint8", 1, null, { set: 1 }]],
      actions: [["sirene.tocar", 1, [], { role: 1 }], ["avisar", 2, []]],
    },
  },
};

test("a página fala com cada placa na versão dela; can() e a action que a placa não tem, sem gastar dados", async () => {
  const t0 = await rig.page<Thing>(TWO);
  assert.deepEqual([t0.can("portao.abrir"), t0.can("sirene.tocar"), t0.can("nada")], [false, true, false], "the newest, while the board's is not known");
  rig.close();
  rig = new Rig();
  program(TWO, 1);
  const t = await rig.page<Thing & { sirene: { tocar: Call } }>(TWO);
  assert.deepEqual(t.state, { temperatura: null, lampada: { intensidade: 0 }, portao: { aberto: false }, sirene: { volume: null } }, "every field of every version");
  assert.deepEqual(["portao.abrir", "sirene.tocar", "lampada.intensidade", "sirene.volume", "temperatura"].map((n) => t.can(n)), [true, false, true, false, false]);
  const n = rig.sent.length;
  assert.equal((await failure(t.sirene.tocar())).code, "unsupported");
  assert.equal(rig.sent.length, n);
  await t.set({ lampada: { intensidade: 3 } });
  assert.equal(t.state.lampada.intensidade, 3);
});

test("papéis: can() e a recusa antes de enviar; o leitor chama a action que o aceita, e nada mais", async () => {
  rig.role = "operator";
  program(TWO, 2);
  const t = await rig.page<Thing & { sirene: { tocar: Call } }>(TWO);
  assert.deepEqual(["sirene.tocar", "sirene.volume", "lampada.intensidade"].map((n) => t.can(n)), [false, false, true]);
  const n = rig.sent.length;
  for (const p of [t.sirene.tocar(), t.set({ sirene: { volume: 1 } })]) {
    const e = await failure(p);
    assert.equal(e.code, "role");
    assert.match(e.message, /pede owner, e esta pessoa é operator/);
  }
  assert.equal(rig.sent.length, n);
  rig.close();
  rig = new Rig();
  rig.role = "reader";
  const { module } = schemaOf("lampadas");
  rig.firmware(module).on.ler = () => undefined;
  const u = await rig.page<Thing & { ler: Call }>(module);
  assert.deepEqual([u.can("ler"), u.can("lampadas"), u.can("ordenar")], [true, false, false]);
  await assert.rejects(u.set({ limite: 1 }), { code: "role" });
  rig.canSend = false;
});

test("esquema diferente: refaz uma vez, na versão da placa, se a página a tem e o pedido existe nela", async () => {
  program(TWO, 1);
  const t = await rig.page<Thing>(TWO);
  // the board is of the version 2 already, and its state is still to come
  const v2 = "2222" + "2222";
  const answers = [unhex("e203" + "0200" + v2), unhex("e200")];
  rig.got = (m) => rig.reply(m.id, answers.shift() as Uint8Array);
  await t.set({ lampada: { intensidade: 7 } });
  assert.deepEqual(requests().map((m) => hex(m.bytes)), ["e071a87f410107", "e0" + v2 + "01" + "07"]);
  answers.push(unhex("e203" + "0200" + v2));
  assert.equal((await failure(t.portao.abrir({ tempo: 5 }))).code, "outdated", "the version 2 has no such action");
  answers.push(unhex("e203" + "0300" + "33333333"));
  const e = await failure(t.set({ lampada: { intensidade: 7 } }));
  assert.equal(e.code, "outdated");
  assert.match(e.message, /devui schema gen/);
  answers.push(unhex("e203" + "0200" + v2), unhex("e203" + "0100" + "71a87f41"));
  assert.equal((await failure(t.set({ lampada: { intensidade: 7 } }))).code, "outdated", "once, and no more");
  assert.equal(answers.length, 0);
});

test("thing.tf.schema: a versão com que a placa fala, nula enquanto não se sabe (a página Testar da plataforma)", async () => {
  const t = await rig.page<Thing>(TWO);
  const schema = (): unknown => {
    const s = (t.tf as unknown as { schema: { v: number; hash: string } | null }).schema;
    return s && [s.v, s.hash];
  };
  assert.equal(schema(), null);
  program(TWO, 1).loop();
  await flush();
  assert.deepEqual(schema(), [1, "71a87f41"]);
  program(TWO, 2).loop();
  await flush();
  assert.deepEqual(schema(), [2, "22222222"]);
});

test("versão que a página não tem: pergunta à nuvem; se ela não tem, outdated; se tem, segue", async () => {
  for (const has of [true, false]) {
    rig.close();
    rig = new Rig();
    program(TWO, 2);
    const asked: string[] = [];
    let fail = 1;
    const fetch = async (url: string) => {
      asked.push(url);
      if (fail-- > 0) throw new Error("rede");
      return { ok: has, status: has ? 200 : 404, headers: { get: () => null }, json: async () => ({ name: "casa", version: 2, ...TWO.versions[2] }) };
    };
    const t = await rig.page<Thing>(CASA, { fetch } as object);
    const seen: string[] = [];
    t.on.outdated = () => seen.push("outdated");
    const set = t.set({ lampada: { intensidade: 5 } });
    set.catch(() => {});
    assert.equal(await now(set), "pending");
    assert.deepEqual([asked, seen], [["/_devui/contract/22222222-2.json"], []], "with no answer, nothing is said");
    await advance(2_100);
    assert.equal(asked.length, 2);
    if (has) {
      assert.deepEqual([await now(set), t.state.lampada.intensidade, seen], [["ok", undefined], 5, []]);
    } else {
      assert.deepEqual([await now(set), seen, t.state.portao], [["no", "outdated"], ["outdated"], { aberto: null }]);
      assert.equal((await failure(t.set({ lampada: { intensidade: 5 } }))).code, "outdated");
      const late: string[] = [];
      t.on.outdated = () => late.push("x");
      await flush();
      assert.deepEqual(late, ["x"]);
      program(CASA).loop(); // the board was written with the page's own schema
      await flush();
      await t.set({ lampada: { intensidade: 6 } });
    }
    assert.equal(asked.length, 2, "once for each version");
  }
});

test("a versão procurada chega depois de um completo mais novo: o velho não volta", async () => {
  let answer!: () => void;
  const body = { name: "casa", version: 2, ...TWO.versions[2] };
  const fetch = () => new Promise((r) => (answer = () => r({ ok: true, status: 200, headers: { get: () => null }, json: async () => body })));
  const t = await rig.page<Thing>(CASA, { fetch } as object);
  rig.push(unhex("d50200" + "0000" + "22222222" + "07000000" + "1e00" + "01" + "09" + "00"));
  rig.push(unhex("d50100" + "0000" + "71a87f41" + "07000000" + "1e00" + "1201" + "05" + "00"));
  answer();
  await flush();
  assert.deepEqual([t.state.lampada.intensidade, t.can("portao.abrir")], [5, true]);
});

test("mensagem perdida: a página pede o completo, e o leitor o pede ao relay, também quando pode enviar", async () => {
  for (const role of ["owner", "reader"] as const) {
    rig.close();
    rig = new Rig();
    rig.role = role;
    rig.canSend = true;
    const b = program();
    const t = await rig.page<Thing>(CASA);
    b.state.temperatura = 1;
    const push = rig.push;
    rig.push = () => {}; // lost
    await advance(2_100);
    rig.push = push;
    b.state.temperatura = 2;
    await advance(2_100);
    assert.equal(t.state.temperatura, null, "the number says that one is missing");
    await advance(1_600);
    assert.equal(t.state.temperatura, 2);
    assert.deepEqual([rig.sent.filter((m) => hex(m.bytes) === "df").length, rig.wants], role === "owner" ? [1, 0] : [0, 1]);
  }
});

test("o estado que a nuvem guardou aparece com a placa desligada, e nenhum pedido vai por ele", async () => {
  const b = program();
  b.state.temperatura = 19.5;
  let whole = new Uint8Array(0);
  const push = rig.push;
  rig.push = (x) => void (whole = x as Uint8Array<ArrayBuffer>);
  FakeWS.all.push({ readyState: 1 } as unknown as FakeWS);
  b.loop();
  rig.push = push;
  assert.equal(whole[0], 0xd7, "a whole state, with its first sample");
  rig.board?.stop();
  rig.board = null;
  rig.kept = { data: whole, flags: 0, at: Date.now() - 60_000 };
  rig.online = false;
  const t = await rig.page<Thing>(CASA);
  assert.equal(t.state.temperatura, 19.5);
  assert.equal((await failure(t.portao.abrir({ tempo: 1 }))).code, "offline");
  rig.power(true);
  const p = t.portao.abrir({ tempo: 1 });
  p.catch(() => {});
  await advance(1_000);
  assert.deepEqual([await now(p), rig.sent.length], ["pending", 0]);
});

test("a contagem anda sozinha no estado; o infinito é sem valor", async () => {
  const s: Schema = { format: 2, name: "x", versions: { 1: { hash: "ab".repeat(32), fields: [["falta", "countdown", 1, null], ["f", "float", 1, null]], refuse: [], actions: [] } } };
  const t = await rig.page<{ state: Json }>(s);
  rig.push(unhex("d5" + "0100" + "0000" + "abababab" + "01000000" + "1e00" + "1e00" + "0000807f"));
  assert.deepEqual(t.state, { falta: 30, f: null });
  await advance(10_000);
  assert.deepEqual(t.state, { falta: 20, f: null });
  const f = ["f", "float", 0, null];
  const l: Schema = { format: 2, name: "l", versions: { 1: { hash: "cd".repeat(32), fields: [["l", "list", 1, [1, 1, [f]]]], refuse: [], actions: [["ler", 3, [], { returns: [f] }], ["diz", 2, [f]]] } } };
  const u = await rig.page<{ state: Json; ler: Call; on: Json }>(l);
  rig.push(unhex("d5" + "0100" + "0000" + "cdcdcdcd" + "01000000" + "1e00" + "0000807f"));
  assert.deepEqual(u.state, { l: [{ f: null }] });
  rig.got = (m) => rig.reply(m.id, unhex("e200" + "000080ff"));
  assert.deepEqual(await u.ler(), { f: null });
  const got: unknown[] = [];
  u.on.diz = (p: unknown) => got.push(p);
  rig.push(unhex("e3" + "cdcdcdcd" + "01" + "0000807f"));
  assert.deepEqual(got, [{ f: null }]);
});

// The boards of before (§13).

const ADAPTER: ThingAdapter = {
  state: (m) => {
    const x = m as { temp?: number; luz?: number; portao?: string };
    if (x.temp === undefined && x.luz === undefined) return undefined;
    return { ...(x.temp === undefined ? {} : { temperatura: x.temp }), ...(x.luz === undefined ? {} : { "lampada.intensidade": x.luz }), ...(x.portao ? { portao: { aberto: x.portao === "aberto" } } : {}) };
  },
  set: (c: Thing["state"]) => ({ cmd: "luz", valor: c.lampada.intensidade }),
  actions: { "portao.abrir": ({ tempo }: { tempo: number }) => ({ cmd: "abrir", s: tempo }) },
  reply: (r) => (r as { r: string; motivo?: string }).r === "ok" || ((r as { motivo?: string }).motivo ?? false),
  event: (m) => ((m as { evento?: string }).evento === "abriu" ? ["portao.abrir", { tempo: (m as { s: number }).s }] : null),
};

test("placa em JSON, com o adaptador: o mesmo estado, os mesmos métodos, as mesmas actions e os mesmos erros", async () => {
  const t = await rig.page<Thing>(CASA, { adapter: ADAPTER });
  const got: unknown[] = [];
  t.on.portao.abrir = (p: unknown) => got.push(p);
  rig.json({ temp: 21.5, luz: 10, portao: "aberto" }, true);
  assert.deepEqual(t.state, { temperatura: 21.5, lampada: { intensidade: 10 }, portao: { aberto: true } });
  rig.json({ luz: 20 });
  rig.json({ outra: 1 });
  assert.deepEqual(t.state, { temperatura: 21.5, lampada: { intensidade: 20 }, portao: { aberto: true } }, "only what came changes");
  rig.json({ evento: "abriu", s: 3 });
  assert.deepEqual(got, [{ tempo: 3 }]);
  const answers: unknown[] = [{ r: "ok" }, { r: "ok" }, { r: "nao", motivo: "sem_energia" }];
  rig.got = (m) => rig.reply(m.id, answers.shift());
  await t.set({ "lampada.intensidade": 125 });
  assert.deepEqual(await t.portao.abrir({ tempo: 5 }), {});
  assert.deepEqual(requests().map((m) => m.json), [{ cmd: "luz", valor: 125 }, { cmd: "abrir", s: 5 }]);
  const e = await failure(t.portao.abrir({ tempo: 5 }));
  assert.deepEqual([e.code, e.reason], ["refused", "sem_energia"]);
  const n = rig.sent.length;
  assert.deepEqual([(await failure(t.portao.abrir({}))).field, (await failure(t.set({ temperatura: 1 }))).field, rig.sent.length], ["tempo", "temperatura", n], "the checks of the schema");
  assert.ok(t.can("portao.abrir") && t.can("lampada.intensidade"));
});

test("placa em JSON: o reply que não diz se foi feito é erro do adaptador, nunca um sucesso", async () => {
  let reply: ThingAdapter["reply"] = (r) => (r as { r: string }).r === "ok" || (r as { motivo?: string }).motivo;
  const t = await rig.page<Thing>(CASA, { adapter: { ...ADAPTER, reply: (r, name) => reply?.(r, name) } });
  rig.json({ temp: 1, luz: 1 });
  rig.got = (m) => rig.reply(m.id, { r: "nao" });
  for (const call of [() => t.portao.abrir({ tempo: 5 }), () => t.set({ lampada: { intensidade: 5 } })]) {
    const e = await failure(call());
    assert.deepEqual([e.code, e.reason, e.field, e.retry], ["adapter", undefined, undefined, undefined]);
    assert.match(e.message, /"reply" do adapter devolveu undefined.*true.*false/);
  }
  assert.equal(t.state.lampada.intensidade, 1);
  for (const [x, said] of [[null, "null"], [0, "0"], [1, "1"], [Promise.resolve(undefined), "undefined"], [["sem_energia"], "uma lista"], [[], "uma lista"]] as const) {
    reply = () => x;
    const e = await failure(t.portao.abrir({ tempo: 5 }));
    assert.equal(e.code, "adapter", said);
    assert.ok(e.message.includes(`devolveu ${said} para portao.abrir:`), e.message);
  }
  for (const x of [false, "", Promise.resolve(false)]) {
    reply = () => x;
    const e = await failure(t.portao.abrir({ tempo: 5 }));
    assert.deepEqual([e.code, e.reason], ["refused", undefined]);
  }
  reply = () => true;
  assert.deepEqual(await t.portao.abrir({ tempo: 5 }), {});
  reply = () => ({ id: 3 });
  assert.deepEqual(await t.portao.abrir({ tempo: 5 }), { id: 3 });
});

test("placa em JSON sem reply no adaptador: basta a placa receber; sem o comando, unsupported; um erro do adaptador é o da página", async () => {
  const { reply: _r, ...rest } = ADAPTER;
  const t = await rig.page<Thing>(CASA, { adapter: { ...rest, actions: {} } });
  rig.json({ temp: 1, luz: 1 });
  const p = t.set({ lampada: { intensidade: 5 } });
  await flush();
  const m = rig.sent.at(-1) as Sent;
  assert.deepEqual([m.request, m.json, await now(p)], [false, { cmd: "luz", valor: 5 }, "pending"]);
  last().push(0x21, 0, m.id, tlvs([0x71, u8(2)]));
  assert.deepEqual(await now(p), ["ok", undefined]);
  assert.equal(t.can("portao.abrir"), false);
  const e = await failure(t.portao.abrir({ tempo: 5 }));
  assert.equal(e.code, "unsupported");
  assert.match(e.message, /adapter/);
  rig.close();
  rig = new Rig();
  const u = await rig.page<Thing>(CASA, { adapter: { ...ADAPTER, set: (c: Json) => (c.nada as Json).x } });
  rig.json({ temp: 1 });
  await assert.rejects(u.set({ lampada: { intensidade: 5 } }), TypeError);
});

test("placa em JSON que só diz o estado quando perguntam, ou de que só há o guardado", async () => {
  rig.got = (m) => rig.reply(m.id, (m.json as { ler?: string }).ler ? { temp: 9, luz: 1 } : { r: "ok" });
  const t = await rig.page<Thing>(CASA, { adapter: { ...ADAPTER, ask: { ler: "estado" } } });
  const p = t.set({ lampada: { intensidade: 2 } });
  await advance(1_600);
  assert.deepEqual([await now(p), t.state.temperatura, rig.sent.map((m) => m.json)], [["ok", undefined], 9, [{ ler: "estado" }, { cmd: "luz", valor: 2 }]]);
  rig.close();
  rig = new Rig();
  rig.got = (m) => rig.reply(m.id, { r: "ok" });
  rig.kept = { data: utf8('{"temp":7,"luz":3}'), flags: 4, at: Date.now() - 5_000 };
  const u = await rig.page<Thing>(CASA, { adapter: ADAPTER });
  assert.equal(u.state.temperatura, 7);
  const q = u.set({ lampada: { intensidade: 2 } });
  assert.equal(await now(q), "pending", "a board of the schema would tell its state by itself");
  await advance(1_600);
  assert.deepEqual(await now(q), ["ok", undefined]);
});

test("placa de format 1: o estado pelo contrato, os comandos pelo adaptador; e a placa que passa ao esquema com a página aberta", async () => {
  const both: Schema = { ...CASA, versions: { 1: { ...(CASA.versions[1] as Schema["versions"][string]), hash: "11".repeat(32) }, 2: CASA.versions[1] as Schema["versions"][string] } };
  const { refuse: _a, actions: _b, ...one } = both.versions[1] as Schema["versions"][string];
  both.versions[1] = one;
  const t = await rig.page<Thing>(both, { adapter: ADAPTER });
  const whole = (v: number, hash: string, light: number): Uint8Array => unhex(`d50${v}00` + "0000" + hash + "07000000" + "1e00" + "1201" + light.toString(16).padStart(2, "0") + "00");
  rig.push(whole(1, "11111111", 5));
  assert.deepEqual(t.state, { temperatura: 27.4, lampada: { intensidade: 5 }, portao: { aberto: false } });
  rig.json({ temp: 99 });
  assert.equal(t.state.temperatura, 27.4, "the state is the contract's");
  const got: unknown[] = [];
  t.on.portao.abrir = (p: unknown) => got.push(p);
  rig.json({ evento: "abriu", s: 3 });
  assert.deepEqual(got, [{ tempo: 3 }]);
  rig.got = (m) => rig.reply(m.id, { r: "ok" });
  await t.set({ lampada: { intensidade: 6 } });
  assert.deepEqual(requests().at(-1)?.json, { cmd: "luz", valor: 6 });
  rig.push(whole(2, "71a87f41", 6));
  rig.got = (m) => rig.reply(m.id, unhex("e200"));
  await t.set({ lampada: { intensidade: 7 } });
  assert.equal(hex(requests().at(-1)?.bytes as Uint8Array), "e071a87f410107");
  rig.json({ evento: "abriu", s: 4 });
  assert.equal(got.length, 1, "what it still says in JSON, for the pages of before, is not heard twice");
});

test("placa de format 1 sem adaptador: o estado aparece, e o comando diz o que falta", async () => {
  const { refuse: _a, actions: _b, ...one } = CASA.versions[1] as Schema["versions"][string];
  const both: Schema = { ...CASA, versions: { 1: { ...one, hash: "11".repeat(32) }, 2: CASA.versions[1] as Schema["versions"][string] } };
  const t = await rig.page<Thing>(both);
  rig.push(unhex("d50100" + "0000" + "11111111" + "07000000" + "1e00" + "1201" + "05" + "00"));
  assert.equal(t.state.lampada.intensidade, 5);
  assert.equal(t.can("portao.abrir"), false);
  assert.equal((await failure(t.portao.abrir({ tempo: 1 }))).code, "unsupported");
});

// The history (§11), by the engine of the contract.

test("thing.history(): o guardado e as amostras ao vivo, também com lista na tela; tf.contract() segue para quem o usa", async () => {
  const s = structuredClone(CASA);
  const v = s.versions[1] as Schema["versions"][string];
  v.fields = [...v.fields, ["luzes", "list", 1, [2, 1, [["x", "uint8", 0, null]]]]];
  v.history = { every: 1000 };
  const b = program(s);
  b.state.temperatura = 20;
  const asked: unknown[] = [];
  const port = {
    fns: new Set<(e: { data: unknown }) => void>(),
    addEventListener(_t: string, f: (e: { data: unknown }) => void) {
      this.fns.add(f);
    },
    removeEventListener(_t: string, f: (e: { data: unknown }) => void) {
      this.fns.delete(f);
    },
    postMessage(m: { id: number; query: unknown }) {
      asked.push(m.query);
      const body = { series: [{ series: 1, first: 0, version: 1, t: [1000], n: [0], v: { temperatura: [18] } }], next: null };
      queueMicrotask(() => [...this.fns].forEach((f) => f({ data: { type: "devui:db", id: m.id, status: 200, body } })));
    },
  };
  const t = await rig.page<Thing>(s, { storagePort: async () => port } as object);
  let last_: [HistoryPoint[], HistoryMeta] | null = null;
  const off = t.history("temperatura", { from: 1 }, (p, m) => (last_ = [p, m]));
  await flush();
  assert.deepEqual(asked[0], { op: "history", contract: "casa", fields: ["temperatura"], from: new Date(1).toISOString() });
  b.state.temperatura = 21;
  await advance(2_100);
  const [points, meta] = last_ as unknown as [HistoryPoint[], HistoryMeta];
  assert.deepEqual([points[0]?.values, points.at(-1)?.values, points.at(-1)?.series, meta.live, meta.error], [{ temperatura: 18 }, { temperatura: 21 }, b.boot, true, null]);
  off();
  const c = t.tf.contract(CASA);
  await flush();
  b.restart();
  await flush();
  assert.equal(c.current, null, "the list is not of the contract: only that it goes on by itself");
  let said: HistoryMeta | null = null;
  t.history("lampada.intensidade", { last: "1h" }, (_p, m) => (said = m));
  await flush();
  assert.equal((said as unknown as HistoryMeta).error?.code, "INVALID", "a field with no history");
});

test("o módulo do histórico que não veio: quatro tentativas, UNAVAILABLE, e quem pede depois tenta de novo", async () => {
  program();
  const { Engine } = await import("../src/contract.ts");
  let fails = 4;
  const contractModule = async () => {
    if (fails-- > 0) throw new Error("rede");
    return { Engine };
  };
  const errors = mock.method(console, "error", () => {});
  const t = await rig.page<Thing>(CASA, { contractModule } as object);
  const said: (string | undefined)[] = [];
  t.history("temperatura", { last: "1h" }, (_p, m) => said.push(m.error?.code));
  await advance(6_900);
  assert.deepEqual([...said], []);
  await advance(200);
  assert.deepEqual([said, errors.mock.callCount()], [["UNAVAILABLE"], 1]);
  errors.mock.restore();
  t.history("nada", { last: "1h" }, (_p, m) => said.push(m.error?.code));
  await flush();
  assert.deepEqual(said, ["UNAVAILABLE", "INVALID"], "the module is here: it is the field that has no history");
});

test("vários dispositivos: um thing para cada apelido, e null no que não está ligado; o adaptador é de cada um", async () => {
  const kid = (role: number): [number, Uint8Array][] => [[0x60, u8(role)], [0x77, u8(1)], [0x61, new Uint8Array(8)], [0x78, u8(1)]];
  const list = (...all: string[]): Uint8Array => new Uint8Array(all.flatMap((a) => [0, a.length, ...utf8(a)]));
  FakeWS.greet = (ws) => {
    ws.push(0x70, 0, 1, tlvs([0x60, u8(1)], [0x61, new Uint8Array(8)], [0x83, list("portao", "caixa")]));
    ws.push(0x70, 0, 2, tlvs(...kid(1)), 1);
    ws.push(0x70, 0, 3, tlvs(...kid(3)), 2);
  };
  const { module: gate } = schemaOf("gatepulse");
  const all = await rig.page<{ portao: Thing; caixa: Thing; fora: unknown }>({ portao: CASA, caixa: CASA, fora: gate }, { adapter: { caixa: ADAPTER } });
  assert.deepEqual(Object.keys(all), ["portao", "caixa", "fora"]);
  assert.equal(all.fora, null);
  last().push(0x20, 0, 10, unhex("d50100" + "0000" + "71a87f41" + "07000000" + "1e00" + "1201" + "05" + "00"), 1);
  last().push(0x20, 4, 11, utf8('{"temp":3,"luz":9}'), 2);
  assert.deepEqual([all.portao.state.lampada.intensidade, all.caixa.state.lampada.intensidade], [5, 9]);
  assert.deepEqual([all.portao.can("portao.abrir"), all.caixa.can("portao.abrir")], [true, false], "a reader of the second");
  const p = all.portao.set({ lampada: { intensidade: 1 } });
  await flush();
  const f = last().sent.at(-1) as Uint8Array;
  assert.deepEqual([f[2], hex(f.slice(8))], [1, "e071a87f410101"]);
  last().push(0x20, 0x40, new DataView(f.buffer).getUint32(4, true), unhex("e200"), 1);
  await p;
  all.portao.tf.close();
  await assert.rejects(rig.page(CASA), /vários dispositivos \(portao, caixa\).*connect\(\{ portao: esquema \}\)/, "one schema alone");
});

// What the review found.

test("once com a placa de esquema novo: a recusa não executou nada, e o pedido refeito leva a partida nova; repetido, leva a de antes", async () => {
  const one = CASA.versions[1] as Schema["versions"][string];
  const [name, to, params, more] = one.actions?.[0] as [string, number, unknown[], Json];
  const actions = [[name, to, params, { ...more, once: true }]];
  const s: Schema = { ...CASA, versions: { 1: { ...one, hash: "11".repeat(32), actions }, 2: { ...one, hash: "22".repeat(32), actions } } };
  const whole = (v: number, boot: string): Uint8Array => unhex(`d50${v}00` + "0000" + `${v}${v}`.repeat(4) + boot + "1e00" + "1201" + "05" + "00");
  const boots = (): string[] => requests().map((m) => hex(m.bytes.slice(1, 5)) + ":" + hex(m.bytes.slice(14, 18)));
  const t = await rig.page<Thing>(s);
  rig.push(whole(1, "07000000"));
  const answers = [unhex("e203" + "0200" + "22222222"), unhex("e200")];
  rig.got = (m) => m.request && rig.reply(m.id, answers.shift() as Uint8Array);
  const p = t.portao.abrir({ tempo: 5 });
  assert.equal(await now(p), "pending", "the start of the board comes with its state");
  rig.push(whole(2, "09000000"));
  assert.deepEqual(await now(p), ["ok", {}]);
  assert.deepEqual(boots(), ["11111111:07000000", "22222222:09000000"]);
  // an attempt that may have been done goes on being of the start it was for: the board says that it started again
  rig.got = () => {};
  const lost = t.portao.abrir({ tempo: 5 });
  lost.catch(() => {});
  await advance(10_100);
  const e = await failure(lost);
  rig.push(whole(1, "0a000000"));
  rig.got = (m) => rig.reply(m.id, unhex("e20a" + "0a000000"));
  assert.equal((await failure(e.retry?.() as Promise<unknown>)).code, "restarted");
  assert.equal(boots().at(-1), "11111111:09000000");
});

test("once que ficou sem resposta não vira comando do adaptador se a placa voltou a ser a de antes", async () => {
  const { module } = schemaOf("gatepulse");
  let sent = 0;
  const b = program(module);
  (b.on.gate as Json).open = () => {};
  const adapter: ThingAdapter = { state: (m) => ((m as Json).x ? {} : null), actions: { "gate.open": () => (sent++, { cmd: "abrir" }) } };
  const t = await rig.page<{ gate: { open: Call } }>(module, { adapter });
  rig.mute = true;
  const lost = t.gate.open();
  lost.catch(() => {});
  await advance(10_100);
  const e = await failure(lost);
  rig.power(false);
  b.stop();
  rig.board = null;
  rig.power(true);
  rig.json({ x: 1 });
  assert.equal((await failure(e.retry?.() as Promise<unknown>)).code, "restarted");
  assert.equal(sent, 0);
});

test("o pedido é o de quando foi feito: mudar o objeto depois não muda o que vai, nem o que se repete", async () => {
  const t = await rig.page<Thing>(CASA);
  const p = { tempo: 5 };
  const c = { lampada: { intensidade: 1 } };
  const all = [t.portao.abrir(p), t.set(c)];
  p.tempo = 99;
  c.lampada.intensidade = 99;
  (program().on.portao as Json).abrir = () => {};
  rig.board?.loop();
  await Promise.all(all);
  assert.deepEqual(requests().map((m) => hex(m.bytes)), ["e171a87f41000500", "e071a87f410101"]);
  assert.equal((await failure(t.set(undefined as unknown as Json))).code, "invalid");
});

test("placa de antes do esquema: o papel, a origem e a faixa são conferidos aqui, que ela não os conhece", async () => {
  const s: Schema = { ...TWO, versions: { 2: { ...(TWO.versions[2] as Schema["versions"][string]), actions: [["sirene.tocar", 1, [["s", "uint8", 0, null, { min: 1, max: 9 }]], { role: 1 }], ["luz", 1, [["x", "decimal", 0, 10]]]] } } };
  const adapter: ThingAdapter = { state: (m) => ((m as Json).x ? {} : null), set: () => ({ cmd: "set" }), actions: { "sirene.tocar": () => ({ cmd: "tocar" }), luz: () => ({ cmd: "luz" }) } };
  for (const role of ["operator", "owner"] as const) {
    rig.close();
    rig = new Rig();
    rig.role = role;
    const t = await rig.page<Thing & { sirene: { tocar: Call }; luz: Call }>(s, { adapter });
    rig.json({ x: 1 });
    if (role === "operator") {
      assert.equal((await failure(t.sirene.tocar({ s: 5 }))).code, "role");
      assert.equal((await failure(t.set({ sirene: { volume: 1 } }))).code, "role");
    } else {
      const e = await failure(t.sirene.tocar({ s: 10 }));
      assert.deepEqual([e.code, e.field], ["invalid", "s"]);
      assert.match(e.message, /de 1 até 9/);
      assert.deepEqual([(await failure(t.luz({ x: null }))).field], ["x"], "empty, only with null");
    }
    assert.equal(rig.sent.length, 0);
  }
});

test("o simulador: on.set sabe quem pediu e o erro dele não derruba; com 16 once em andamento, ocupado", async () => {
  rig.role = "operator";
  const b = program();
  const who: unknown[] = [];
  b.on.set = (n: Json) => {
    who.push(n.role);
    throw new Error("do programa");
  };
  const t = await rig.page<Thing>(CASA);
  assert.equal(await now(t.set({ lampada: { intensidade: 5 } })), "pending");
  assert.deepEqual([who, (b.state.lampada as Json).intensidade], [["operator"], 0]);
  await advance(10_100);
  rig.close();
  rig = new Rig();
  const { module } = schemaOf("gatepulse");
  let n = 0;
  (program(module).on.gate as Json).open = () => (n++, new Promise(() => {}));
  const u = await rig.page<{ gate: { open: Call } }>(module);
  const all = Array.from({ length: 17 }, () => u.gate.open());
  for (const p of all) p.catch(() => {});
  assert.deepEqual([await now(all[15] as Promise<Json>), await now(all[16] as Promise<Json>), n], ["pending", ["no", "busy"], 16]);
});

test("a pergunta do adaptador que se perdeu é feita de novo", async () => {
  let n = 0;
  rig.got = (m) => n++ && rig.reply(m.id, { temp: 9, luz: 1 });
  const t = await rig.page<Thing>(CASA, { adapter: { ...ADAPTER, ask: { ler: "estado" } } });
  await advance(16_000);
  assert.deepEqual([t.state.temperatura, n], [9, 2]);
  await advance(30_000);
  assert.equal(n, 2, "and no more, once it answered");
});

test("um nome que é action numa versão e grupo em outra não derruba a página: vale o da mais nova", async () => {
  const one = CASA.versions[1] as Schema["versions"][string];
  for (const [a, b] of [["portao", "portao.abrir"], ["portao.abrir", "portao"]] as const) {
    const s: Schema = { ...CASA, versions: { 1: { ...one, hash: "11".repeat(32), actions: [[a, 3, []]] }, 2: { ...one, hash: "22".repeat(32), actions: [[b, 3, []]] } } };
    const t = await rig.page<Json>(s);
    assert.equal(typeof (b === "portao" ? t.portao : (t.portao as Json).abrir), "function");
    (t.tf as Device).close();
  }
});

test("esquema que a página não lê: o erro diz para gerar de novo", async () => {
  await assert.rejects(rig.page({ format: 2, name: "x", versions: { 1: { hash: "00", fields: [["a", "int64", 1, null]] } } }), /devui schema gen/);
});
