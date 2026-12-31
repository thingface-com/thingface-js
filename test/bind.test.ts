// The page's attributes (src/bind.ts; the proposal's §8.2) against the simulator's board, in the least of a document
// (test/dom.ts), with the clock of the test.

import { mock, test } from "node:test";
import assert from "node:assert/strict";
import type { Device } from "../src/v1.ts";
import type { Schema } from "../src/schema.ts";
import { CASA, hex, schemaOf, titled, unhex, type Json } from "./canon.ts";
import { advance, flush, Rig } from "./board.ts";
import { HOLD, INDEX } from "./casa.ts";
import { Doc, type El } from "./dom.ts";
import { FakeWS, last, tlvs, u8, utf8 } from "./fake.ts";

let rig: Rig;
let warned: string[];
test.beforeEach(() => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_800_000_000_000 });
  rig = new Rig();
  warned = [];
  mock.method(console, "warn", (m: string) => warned.push(m));
});
test.afterEach(async () => {
  rig.close();
  await flush();
  mock.timers.reset();
  mock.restoreAll();
});
type Page = { tf: Device; set(c: Json): Promise<void>; on: Json; state: Json };
async function page(html: string, schema: object = CASA, o: object = {}): Promise<{ doc: Doc; t: Page; $: (tag: string) => El }> {
  const doc = new Doc(html);
  const t = await rig.page<Page>(schema, { document: doc, ...o } as object);
  await flush();
  return { doc, t, $: (s) => (/^\[/.test(s) ? doc.querySelector(s) : doc.getElementById(s)) as El };
}
const requests = (): string[] => rig.sent.filter((m) => m.request).map((m) => hex(m.bytes));

test("a casa do escopo: o HTML do §2, sem JavaScript: mostra, muda e chama", async () => {
  const b = rig.firmware(CASA);
  Object.assign(b.state, { temperatura: 27.44 });
  const opened: unknown[] = [];
  (b.on.portao as Json).abrir = (p: Json) => void opened.push(p.tempo);
  const { doc, t } = await page(INDEX);
  const [temp, slider, gate, button] = doc.querySelectorAll("[tf],[tf-action]") as [El, El, El, El];
  (t.tf as { user: object }).user = { ...t.tf.user, locale: "pt-BR" };
  b.state.temperatura = 27.4;
  (b.state.lampada as Json).intensidade = 200;
  (b.state.portao as Json).aberto = true;
  b.loop();
  assert.deepEqual([temp.textContent, slider.value, gate.textContent], ["27,4\u00a0°C", "200", "Aberto"]);
  assert.deepEqual(["min", "max", "step"].map((k) => slider.getAttribute(k)), ["0", "255", "1"], "the range of the type");
  assert.deepEqual([slider.disabled, button.disabled, button.hidden], [false, false, false]);
  slider.set("125");
  assert.equal(slider.value, "125");
  await flush();
  assert.deepEqual([(b.state.lampada as Json).intensidade, slider.value], [125, "125"]);
  assert.equal(button.click(), false, "the page is not loaded again");
  assert.equal(button.disabled, true, "until the answer");
  await flush();
  assert.deepEqual([opened, button.disabled], [[5], false]);
  assert.deepEqual([requests(), warned], [["e071a87f41017d", "e171a87f41000500"], []]);
});

test("antes do estado e sem conexão, os controles ficam travados; o texto de antes fica até haver valor", async () => {
  const { t, $ } = await page('<b id="a" tf="temperatura">--</b><input id="b" type="range" tf="lampada.intensidade"><button id="c" tf-action="portao.abrir" tf-param-tempo="5">Abrir</button>');
  const look = (): unknown[] => [$("a").textContent, $("b").disabled, $("c").disabled, $("c").hidden];
  assert.deepEqual(look(), ["--", true, true, false]);
  const b = rig.firmware(CASA);
  b.loop();
  assert.deepEqual(look(), ["--", false, false, false], "a decimal with no value yet");
  b.state.temperatura = 5;
  await advance(2_000);
  rig.power(false);
  assert.deepEqual(look().slice(1), [true, true, false]);
  assert.match(String(look()[0]), /^5[.,]0/, "the last value stays");
  $("c").disabled = false; // whoever takes the lock off
  $("c").click();
  assert.equal(rig.sent.length, 0);
  t.tf.close();
  assert.deepEqual(look().slice(1), [true, true, false]);
});

test("enquanto a pessoa mexe, o valor da placa não puxa o controle; ao soltar, envia; até a resposta fica no pedido", async () => {
  const b = rig.firmware(CASA);
  const { $ } = await page('<input id="b" type="range" tf="lampada.intensidade">');
  const el = $("b");
  const lamp = async (x: number): Promise<void> => {
    (b.state.lampada as Json).intensidade = x;
    await advance(2_100);
  };
  el.fire("pointerdown");
  await lamp(10);
  assert.equal(el.value, "0", "held");
  el.move("70");
  await lamp(20);
  assert.deepEqual([el.value, requests()], ["70", []]);
  rig.deaf = true;
  el.fire("change");
  el.fire("pointerup");
  await lamp(30);
  assert.deepEqual([el.value, requests().length], ["70", 1], "on its way");
  await advance(8_000);
  assert.equal(el.value, "30", "no answer: the board's");
  assert.match(warned[0] ?? "", /^tf="lampada\.intensidade": Sem resposta/);
  // moved, and let go where it was: there is no change
  el.fire("pointerdown");
  el.move("90");
  el.fire("pointerup");
  await advance(50);
  assert.deepEqual([el.value, requests().length], ["30", 1]);
  // typed, and left
  el.move("91");
  el.fire("focusout");
  await advance(50);
  assert.equal(el.value, "30");
});

/** What a page hears of `tf-error`, in the document: the element, its value then, and the detail. */
function errors(doc: Doc): unknown[][] {
  const out: unknown[][] = [];
  doc.addEventListener("tf-error", (e) => {
    const { target, detail } = e as unknown as { target: El; detail: { code: string; reason?: string; field?: string } };
    out.push([target.id, target.value, detail.code, detail.reason, detail.field]);
  });
  return out;
}

test("tf-error: o que não foi feito sobe do campo e do botão, com code, reason e field, e o valor da placa já de volta", async () => {
  const { module } = schemaOf("heatlatch");
  const b = rig.firmware(module);
  Object.assign(b.state.cool as Json, { on_at: 25, off_at: 20 });
  b.on.set = (n: Json) => ((n.cool as { on_at: number }).on_at <= 20 ? n.cool_order : n.ok);
  const { doc, $ } = await page('<div><input id="n" type="number" tf="cool.on_at"></div>', module);
  const heard = errors(doc);
  $("n").set("30");
  await flush();
  assert.deepEqual(heard, [], "done");
  $("n").set("19.5");
  await flush();
  $("n").set("");
  await flush();
  assert.deepEqual(heard, [["n", "30", "refused", "cool_order", undefined], ["n", "30", "invalid", undefined, "cool.on_at"]]);

  const casa = rig.firmware(CASA);
  (casa.on.portao as Json).abrir = (p: Json) => p.sem_energia;
  const two = await page('<button id="ok" tf-action="portao.abrir" tf-param-tempo="5">Abrir</button><button id="no" tf-action="portao.abrir" tf-param-tempo="500">Abrir</button>');
  const said = errors(two.doc);
  let more: Json = {};
  two.doc.addEventListener("tf-error", (e) => (more = { message: (e as CustomEvent<Error>).detail.message, disabled: (e.target as unknown as El).disabled }));
  two.$("ok").click();
  await flush();
  assert.deepEqual(more, { message: "A placa recusou portao.abrir: sem_energia.", disabled: false });
  two.$("no").click();
  await flush();
  assert.deepEqual(said, [["ok", "", "refused", "sem_energia", undefined], ["no", "", "invalid", undefined, "tempo"]]);
});

test("tf-error: a placa caiu com o controle na mão, uma vez, e só no que estava na mão", async () => {
  rig.firmware(CASA);
  const { doc, $ } = await page('<input id="a" type="range" tf="lampada.intensidade"><input id="b" type="range" tf="lampada.intensidade"><button id="c" tf-action="portao.abrir" tf-param-tempo="5">Abrir</button>');
  const heard = errors(doc);
  $("a").fire("pointerdown", { pointerId: 1 });
  $("a").move("80");
  rig.power(false);
  assert.deepEqual(heard, [["a", "0", "offline", undefined, undefined]]);
  $("a").fire("pointerup", { pointerId: 1 });
  rig.power(true);
  await advance(3_000);
  assert.deepEqual([heard.length, requests()], [1, []]);
});

test("a placa cai com o pedido a caminho e volta: tf-error na hora, e o controle e o botão não esperam o prazo", async () => {
  const b = rig.firmware(CASA);
  const { doc, $ } = await page('<input id="a" type="range" tf="lampada.intensidade"><button id="c" tf-action="portao.abrir" tf-param-tempo="5">Abrir</button>');
  const heard = errors(doc);
  rig.deaf = true;
  $("a").set("80");
  $("c").click();
  await flush();
  assert.deepEqual([requests().length, heard], [2, []]);
  rig.power(false);
  await flush();
  assert.deepEqual(heard.sort(), [["a", "0", "offline", undefined, undefined], ["c", "", "offline", undefined, undefined]]);
  rig.deaf = false;
  (b.state.lampada as Json).intensidade = 9;
  rig.power(true);
  await flush();
  assert.deepEqual([$("a").value, $("a").disabled, $("c").disabled], ["9", false, false]);
  await advance(11_000);
  assert.deepEqual([heard.length, requests().length], [2, 2], "once each, and nothing goes again");
});

test("tocar num controle travado não é mexer nele: nenhum tf-error, de quem só lê e com a placa voltando", async () => {
  rig.role = "reader";
  const b = rig.firmware(CASA);
  const { doc, $ } = await page('<input id="a" type="range" tf="lampada.intensidade">');
  const heard = errors(doc);
  assert.equal($("a").disabled, true);
  $("a").fire("pointerdown", { pointerId: 1 });
  (b.state.lampada as Json).intensidade = 9;
  await advance(2_100);
  assert.equal($("a").value, "9");
  rig.power(false);
  $("a").fire("pointerdown", { pointerId: 1 });
  rig.power(true);
  await flush();
  assert.deepEqual(heard, []);
});

test("recusado, o controle volta ao valor da placa, e o motivo vai ao console", async () => {
  const { module } = schemaOf("heatlatch");
  const b = rig.firmware(module);
  Object.assign(b.state.cool as Json, { on_at: 25, off_at: 20 });
  b.on.set = (n: Json) => ((n.cool as { on_at: number }).on_at <= 20 ? n.cool_order : n.ok);
  const { $ } = await page('<input id="n" type="number" tf="cool.on_at"><input id="c" type="checkbox" tf="cool.enabled">', module);
  const el = $("n");
  assert.deepEqual([el.value, ...["min", "max", "step"].map((k) => el.getAttribute(k))], ["25", "-50", "120", "0.1"]);
  el.set("19.5");
  assert.equal(el.value, "19.5");
  await flush();
  assert.equal(el.value, "25");
  assert.match(warned[0] ?? "", /cool_order/);
  el.set("26,5".replace(",", "."));
  $("c").click();
  await flush();
  assert.deepEqual([el.value, $("c").checked, (b.state.cool as Json).on_at, (b.state.cool as Json).enabled], ["26.5", true, 26.5, true]);
  el.set("");
  await flush();
  assert.equal(el.value, "26.5", "the empty one is refused");
});

test("tf-live: durante o movimento, no máximo 3 por segundo, e o último valor sempre chega", async () => {
  rig.firmware(CASA);
  const { $ } = await page('<input id="b" type="range" tf="lampada.intensidade" tf-live>');
  const el = $("b");
  el.fire("pointerdown");
  for (let i = 1; i <= 40; i++) {
    el.move(String(i));
    await advance(50);
  }
  const n = requests().length;
  assert.ok(n >= 5 && n <= 7, `${n} em 2 s`);
  el.move("99");
  el.fire("change");
  el.fire("pointerup");
  await advance(400);
  assert.deepEqual([requests().at(-1), el.value], ["e071a87f410163", "99"]);
  const total = requests().length;
  await advance(1_000);
  el.fire("pointerdown");
  el.move("98");
  await advance(400);
  el.fire("change");
  await advance(400);
  assert.equal(requests().length, total + 1, "the value that went already does not go again");
});

test("um pedido de cada vez em cada controle, com o último valor", async () => {
  rig.firmware(CASA);
  const { $ } = await page('<input id="b" type="number" tf="lampada.intensidade">');
  rig.deaf = true;
  for (const v of ["1", "2", "3"]) $("b").set(v);
  await flush();
  assert.equal(requests().length, 1);
  rig.deaf = false;
  await advance(10_100);
  assert.deepEqual(requests().map((x) => x.slice(-2)), ["01", "03"]);
  assert.equal($("b").value, "3");
});

test("papel: o que a pessoa não pode mudar fica travado; a action que a placa não tem some", async () => {
  const two: Schema = {
    ...CASA,
    versions: { ...CASA.versions, 2: { ...(CASA.versions[1] as Schema["versions"][string]), hash: "22".repeat(32), actions: [...(CASA.versions[1]?.actions ?? []), ["sirene.tocar", 1, [], { role: 1 }]] } },
  };
  const html = '<button id="s" tf-action="sirene.tocar">Sirene</button><button id="g" tf-action="portao.abrir" tf-param-tempo="1">Abrir</button><input id="l" type="range" tf="lampada.intensidade"><button id="h" hidden tf-action="portao.abrir">x</button>';
  const { $ } = await page(html, two);
  assert.deepEqual([$("s").hidden, $("s").disabled], [false, true], "the board's version is not known yet");
  rig.firmware(two, 1).loop();
  assert.deepEqual([$("s").hidden, $("g").hidden, $("g").disabled, $("h").hidden], [true, false, false, true]);
  rig.close();
  rig = new Rig();
  rig.role = "operator";
  rig.firmware(two);
  let p = await page(html, two);
  assert.deepEqual([p.$("s").hidden, p.$("s").disabled, p.$("g").disabled, p.$("l").disabled], [false, true, false, false]);
  rig.close();
  rig = new Rig();
  rig.role = "reader";
  rig.firmware(two);
  p = await page(html, two);
  assert.deepEqual([p.$("g").disabled, p.$("l").disabled], [true, true]);
});

test("parâmetros: fixos, ou de outro campo da página, no tipo do esquema", async () => {
  const { module } = schemaOf("meetings");
  const b = rig.firmware(module);
  const got: Json[] = [];
  (b.on.alarme as Json).salvar = (p: Json & { reply: Json }) => {
    got.push(p);
    p.reply.id = 3;
  };
  const { $ } = await page(`<input id="min" type="number"><input id="texto" type="text"><input id="on" type="checkbox"><select id="som"></select>
    <button id="ok" tf-action="alarme.salvar" tf-param-id="" tf-param-min="#min" tf-param-dias="127" tf-param-on="#on" tf-param-texto="#texto" tf-param-som="sino">Salvar</button>`, module);
  $("min").value = "600";
  $("texto").value = "<b>oi</b>";
  $("on").checked = true;
  $("ok").click();
  await flush();
  assert.deepEqual(["id", "min", "dias", "on", "texto", "som", "volume"].map((k) => got[0]?.[k]), [null, 600, 127, true, "<b>oi</b>", "sino", null]);
  $("min").value = "";
  $("ok").click();
  await flush();
  assert.equal(got.length, 1);
  assert.match(warned[0] ?? "", /tf-action="alarme\.salvar": Valor inválido em alarme\.salvar: min aceita uint16/);
  assert.equal($("ok").disabled, false);
});

test("os tipos na tela: enum, contagem que anda, texto como texto, lista por posição; a unidade, as casas e o idioma da pessoa", async () => {
  const module = titled("heatlatch", { "cool.min_off_s": { unit: "s" } });
  const b = rig.firmware(module);
  Object.assign(b.state.cool as Json, { wait_s: 90, min_off_s: 1500 });
  Object.assign(b.state, { reset_reason: "<img src=x onerror=alert(1)>", ip: "10.0.0.1" });
  const doc = new Doc('<i tf="cool.state"></i><i tf="cool.wait_s"></i><i tf="cool.min_off_s"></i><i tf="reset_reason"></i><i tf="ip"></i><i tf="cool.relay"></i><i tf="cool.relay" tf-true="Ligado"></i>');
  const t = await rig.page<Page>(module, { document: doc } as object);
  (t.tf as { user: object }).user = { ...t.tf.user, locale: "de" };
  rig.board?.restart();
  await flush();
  const texts = (): string[] => doc.querySelectorAll("[tf]").map((e) => e.textContent);
  assert.deepEqual(texts(), ["disabled", "90", "1.500\u00a0s", "<img src=x onerror=alert(1)>", "10.0.0.1", "false", ""]);
  await advance(3_000);
  assert.equal(texts()[1], "87");
  const el = doc.querySelectorAll("[tf]")[0] as El;
  const writes = el.writes;
  await advance(5_000);
  assert.equal(el.writes, writes, "what did not change is not written again");
  rig.close();
  rig = new Rig();
  const { module: lamps } = schemaOf("lampadas");
  const l = rig.firmware(lamps);
  const p = await page('<select id="x" tf="nada"></select><input id="i" type="range" tf="lampadas.56.intensidade"><i id="n" tf="alarmes"></i><i id="v" tf="alarmes.0.nome">-</i>', lamps);
  assert.equal(p.$("i").getAttribute("max"), "200");
  p.$("i").set("125");
  await flush();
  assert.deepEqual([(l.state.lampadas as Json[])[56]?.intensidade, (l.state.lampadas as Json[])[55]?.intensidade, p.$("n").textContent, p.$("v").textContent], [125, 0, "0", "-"]);
  assert.match(warned[0] ?? "", /^tf="nada": o esquema lampadas não tem esse campo\. Tem: lampadas, alarmes/);
  assert.equal(p.$("x").disabled, true);
});

test("select e radio de um enum: as opções vêm do esquema", async () => {
  const { module } = schemaOf("meetings");
  const b = rig.firmware(module);
  const { $ } = await page('<select id="s" tf="ajustes.som"></select><input id="r" type="radio" value="sino" tf="ajustes.som_alarme"><input id="q" type="radio" value="bipe" tf="ajustes.som_alarme">', module);
  assert.deepEqual($("s").children.map((o) => [o.value, o.textContent])[4], ["sino", "sino"]);
  $("s").set("bipe");
  $("r").checked = true;
  $("r").fire("change");
  await flush();
  const { som, som_alarme } = b.state.ajustes as Json;
  assert.deepEqual([som, som_alarme, $("r").checked, $("q").checked], ["bipe", "sino", true, false]);
});

test("radio: um grupo é um controle só; o que chega não desmarca a escolha a caminho, e o recusado volta à da placa", async () => {
  const { module } = schemaOf("meetings");
  const b = rig.firmware(module);
  const { $ } = await page(["sino", "bipe"].map((s) => `<input id="${s}" name="s" type="radio" value="${s}" tf="ajustes.som_alarme">`).join(""), module);
  const now = b.state.ajustes as Json;
  const pick = (id: string): void => {
    $(id).checked = true;
    $(id).fire("input");
    $(id).fire("change");
  };
  const marked = (): string[] => ["sino", "bipe"].filter((id) => $(id).checked);
  now.som_alarme = "bipe";
  b.loop();
  await flush();
  assert.deepEqual(marked(), ["bipe"]);
  rig.deaf = true;
  pick("sino");
  now.volume = Number(now.volume) + 1;
  await advance(2_100);
  assert.deepEqual(marked(), ["sino"], "a state came, and the answer did not");
  await advance(9_000);
  assert.deepEqual(marked(), ["bipe"], "no answer: the board's");
  rig.deaf = false;
  b.on.set = (n: Json) => Object.values(n).find((x) => (x as Json)?.result === "refused");
  pick("sino");
  await flush();
  assert.deepEqual([marked(), now.som_alarme], [["bipe"], "bipe"]);
  // by the arrows of the keyboard: one request at a time, and then the last choice alone
  b.on.set = undefined;
  rig.deaf = true;
  const n = requests().length;
  for (const id of ["sino", "bipe", "sino", "bipe", "sino"]) pick(id);
  await flush();
  assert.equal(requests().length, n + 1);
  rig.deaf = false;
  await advance(10_100);
  assert.deepEqual([requests().length, marked(), now.som_alarme], [n + 2, ["sino"], "sino"]);
  // the one that asked leaves the page before its answer
  rig.deaf = true;
  pick("bipe");
  pick("sino");
  $("bipe").remove();
  await flush();
  rig.deaf = false;
  await advance(10_100);
  assert.deepEqual([requests().length, now.som_alarme], [n + 4, "sino"]);
});

test("o que entra e sai da página depois do connect() acompanha; o módulo só vem quando há um atributo", async () => {
  const b = rig.firmware(CASA);
  b.state.temperatura = 3;
  let loads = 0;
  const { bind } = await import("../src/bind.ts");
  const { doc, t } = await page("<p>nada</p>", CASA, { bindModule: async () => (loads++, { bind }) });
  assert.deepEqual([loads, doc.listeners > 0], [0, false]);
  const [box] = doc.parse('<div><b tf="temperatura"></b><button tf-action="portao.abrir" tf-param-tempo="2">x</button></div>') as [El];
  doc.body.append(...doc.parse("<p>ainda nada</p>"));
  await flush();
  assert.equal(loads, 0);
  doc.body.append(box);
  await flush();
  assert.equal(loads, 1);
  const [temp, button] = box.children as [El, El];
  assert.match(temp.textContent, /^3/);
  temp.setAttribute("tf", "portao.aberto");
  temp.setAttribute("tf-false", "Fechado");
  await flush();
  assert.equal(temp.textContent, "Fechado");
  box.remove();
  await flush();
  (b.state.portao as Json).aberto = true;
  await advance(100);
  assert.equal(temp.textContent, "Fechado", "out of the page");
  button.fire("click");
  assert.equal(rig.sent.length, 0);
  doc.body.append(box);
  await flush();
  assert.equal(temp.textContent, "", "tf-false alone: nothing to say of true");
  assert.ok(doc.listeners > 0);
  t.tf.close();
  assert.deepEqual([doc.listeners, doc.watching], [0, 0]);
  // nor does it go on looking for an attribute in a page that never had one
  const none = await page("<p>nada</p>");
  assert.equal(none.doc.watching, 1);
  none.t.tf.close();
  assert.equal(none.doc.watching, 0);
});

test("connect() de novo na mesma página: só o último responde ao clique", async () => {
  const b = rig.firmware(CASA);
  let n = 0;
  (b.on.portao as Json).abrir = () => void n++;
  const { doc, $ } = await page('<button id="g" tf-action="portao.abrir" tf-param-tempo="2">x</button>');
  const listeners = doc.listeners;
  await rig.page(CASA, { document: doc } as object);
  await flush();
  assert.equal(doc.listeners, listeners);
  await advance(1_100);
  $("g").click();
  await flush();
  assert.equal(n, 1);
});

test("tf-device: de qual dispositivo, na página com vários", async () => {
  const kid: [number, Uint8Array][] = [[0x60, u8(1)], [0x77, u8(1)], [0x61, new Uint8Array(8)], [0x78, u8(1)]];
  FakeWS.greet = (ws) => {
    ws.push(0x70, 0, 1, tlvs([0x60, u8(1)], [0x61, new Uint8Array(8)], [0x83, new Uint8Array([0, 4, ...utf8("sala"), 0, 6, ...utf8("quarto")])]));
    ws.push(0x70, 0, 2, tlvs(...kid), 1);
    ws.push(0x70, 0, 3, tlvs(...kid), 2);
  };
  const { $ } = await page(`<div tf-device="sala"><b id="s" tf="lampada.intensidade"></b><input id="c" type="range" tf="lampada.intensidade"></div>
    <div id="d" tf-device="quarto"><b id="q" tf="lampada.intensidade"></b></div>
    <button id="f" tf-device="fora" tf-action="portao.abrir">x</button><b id="n" tf="temperatura">?</b>`, { sala: CASA, quarto: CASA, fora: CASA });
  const whole = (x: string): Uint8Array => unhex("d50100" + "0000" + "71a87f41" + "07000000" + "1e00" + "1201" + x + "00");
  last().push(0x20, 0, 10, whole("05"), 1);
  last().push(0x20, 0, 11, whole("09"), 2);
  assert.deepEqual([$("s").textContent, $("q").textContent, $("f").disabled, $("n").textContent], ["5", "9", true, "?"]);
  assert.match(warned[0] ?? "", /tf-device="sala" ou "quarto" ou "fora"/);
  $("c").set("7");
  await flush();
  assert.deepEqual([last().sent.at(-1)?.[2], hex((last().sent.at(-1) as Uint8Array).slice(8))], [1, "e071a87f410107"]);
  $("d").setAttribute("tf-device", "sala");
  await flush();
  assert.equal($("q").textContent, "5");
});

test("placa em JSON com o adaptador: a mesma página, sem mudar o HTML", async () => {
  const doc = new Doc(INDEX);
  await rig.page<Page>(CASA, { document: doc, adapter: { state: (m: Json) => (m.t === undefined ? null : { temperatura: m.t, lampada: { intensidade: m.l } }), set: (c: { lampada: Json }) => ({ luz: c.lampada.intensidade }) } } as object);
  rig.json({ t: 20, l: 80 });
  await flush();
  const [temp, slider, , button] = doc.querySelectorAll("[tf],[tf-action]") as [El, El, El, El];
  assert.match(temp.textContent, /^20/);
  assert.deepEqual([slider.value, slider.disabled, button.hidden], ["80", false, true], "no command for the gate");
  slider.set("10");
  await flush();
  assert.deepEqual(rig.sent.at(-1)?.json, { luz: 10 });
});

// What the review found.

test("a placa caiu com o controle na mão: ele volta ao valor dela, e volta a acompanhá-la", async () => {
  const b = rig.firmware(CASA);
  const { $ } = await page('<input id="b" type="number" tf="lampada.intensidade"><input id="l" type="range" tf="lampada.intensidade" tf-live>');
  $("b").move("91"); // a locked field loses the focus with no event of it
  rig.deaf = true;
  $("l").move("40");
  $("l").move("41");
  rig.power(false);
  assert.deepEqual([$("b").disabled, $("b").value, $("l").value], [true, "0", "0"]);
  rig.deaf = false;
  rig.power(true);
  await advance(12_000);
  assert.equal(requests().length, 1, "what was still to go does not go later");
  (b.state.lampada as Json).intensidade = 7;
  await advance(2_100);
  assert.deepEqual([$("b").value, $("l").value], ["7", "7"]);
});

test("dois dedos em dois controles: soltar um não prende o outro", async () => {
  const b = rig.firmware(CASA);
  const { $ } = await page('<input id="a" type="range" tf="lampada.intensidade"><input id="b" type="range" tf="lampada.intensidade">');
  $("a").fire("pointerdown", { pointerId: 1 });
  $("b").fire("pointerdown", { pointerId: 2 });
  $("a").fire("pointerup", { pointerId: 1 });
  $("b").fire("pointerup", { pointerId: 2 });
  await advance(50);
  (b.state.lampada as Json).intensidade = 7;
  await advance(2_100);
  assert.deepEqual([$("a").value, $("b").value], ["7", "7"]);
});

test("o botão que a página escondeu continua escondido; o que a placa não tinha volta quando ela o tem", async () => {
  const one = CASA.versions[1] as Schema["versions"][string];
  const two: Schema = { ...CASA, versions: { 1: one, 2: { ...one, hash: "22".repeat(32), actions: [...(one.actions ?? []), ["sirene.tocar", 1, []]] } } };
  rig.firmware(two, 1);
  const { doc, $ } = await page('<div id="d"><button id="s" tf-action="sirene.tocar">x</button></div><button id="g" tf-action="portao.abrir" tf-param-tempo="1">x</button>', two);
  $("g").hidden = true; // another tab of the page
  assert.equal($("s").hidden, true);
  // the same element out and in again, and the page tied again
  const s = $("s");
  s.remove();
  await flush();
  $("d").append(s);
  await flush();
  await rig.page(two, { document: doc } as object);
  assert.equal($("s").hidden, false, "the board's version is not known yet to the new connection");
  await advance(1_100);
  assert.equal($("s").hidden, true);
  rig.firmware(two, 2).loop();
  await flush();
  assert.deepEqual([$("s").hidden, $("g").hidden], [false, true]);
});

test("parâmetro que não se entende é recusado, e não vira outro valor; o campo que falta é dito", async () => {
  const { module } = schemaOf("meetings");
  const b = rig.firmware(module);
  const got: Json[] = [];
  (b.on.alarme as Json).salvar = (p: Json & { reply: Json }) => {
    got.push(p);
    p.reply.id = 3;
  };
  const html = (more: string): string => `<span id="txt">600</span><button id="ok" tf-action="alarme.salvar" tf-param-id="" tf-param-min="#txt" tf-param-dias="127" tf-param-texto="oi" ${more}>x</button>`;
  let p = await page(html('tf-param-on="1" tf-param-som="sino"'), module);
  p.$("ok").click();
  await flush();
  assert.equal(got.length, 0, "1 is neither true nor false");
  assert.match(warned.at(-1) ?? "", /on aceita bool/);
  p = await page(html('tf-param-on="false" tf-param-som="sino" tf-param-volume="#nada"'), module);
  await advance(1_100); // a whole state a second, at most
  p.$("ok").click();
  await flush();
  assert.ok(warned.some((w) => /tf-param-volume="#nada": não há elemento com esse id/.test(w)), warned.join());
  p = await page(html('tf-param-on="false" tf-param-som="sino"'), module);
  await advance(1_100); // a whole state a second, at most
  p.$("ok").click();
  await flush();
  assert.deepEqual([got.length, got[0]?.on, got[0]?.min], [1, false, 600], "also from an element that is no field");
});

test("o idioma da pessoa vale também na página com vários dispositivos, e a troca dele", async () => {
  const kid: [number, Uint8Array][] = [[0x60, u8(1)], [0x77, u8(1)], [0x61, new Uint8Array(8)], [0x78, u8(1)]];
  FakeWS.greet = (ws) => {
    ws.push(0x70, 0, 1, tlvs([0x60, u8(1)], [0x61, new Uint8Array(8)], [0x83, new Uint8Array([0, 4, ...utf8("sala")])]));
    ws.push(0x70, 0, 2, tlvs(...kid), 1);
  };
  let app!: Device;
  const { open } = await import("../src/thing.ts");
  const told = new Set<() => void>();
  const thingModule = async () => ({
    open: ((w, o, c) => open(w, o, async (x) => {
      app = await c(x);
      const on = app.on.bind(app) as (ev: string, fn: () => void) => () => void;
      (app as { on: typeof on }).on = (ev, fn) => (ev === "user" && told.add(fn), on(ev, fn));
      return app;
    })) as typeof open,
  });
  const { $ } = await page('<b id="t" tf="temperatura"></b>', { sala: CASA }, { thingModule });
  last().push(0x20, 0, 10, unhex("d50100" + "0000" + "71a87f41" + "07000000" + "1e00" + "1201" + "05" + "00"), 1);
  for (const [locale, text] of [["pt-BR", "27,4"], ["en-US", "27.4"]] as const) {
    (app as unknown as { user: object }).user = { ...app.user, locale };
    for (const fn of told) fn(); // as the portal's `devui:user` does, on the app alone
    assert.equal($("t").textContent, `${text}\u00a0°C`);
  }
});

// While bind.js is still to come.

type Module = { bind: typeof import("../src/bind.ts").bind };
const HAND = `<b id="t" tf="temperatura">--</b><input id="s" type="range" tf="lampada.intensidade"><button id="g" tf-action="portao.abrir" tf-param-tempo="5">Abrir</button><a id="a" tf-action="portao.abrir" tf-param-tempo="7">Abrir</a>
  <form><input id="name" type="text" value="Ana"><button id="send">Enviar</button><input id="off" type="text" disabled></form>`;

test("antes de o bind.js chegar, o que tem tf fica travado desde o connect(), e nenhum gesto se perde calado", async () => {
  const b = rig.firmware(CASA);
  const opened: unknown[] = [];
  (b.on.portao as Json).abrir = (p: Json) => void opened.push(p.tempo);
  (b.state.lampada as Json).intensidade = 40;
  b.state.temperatura = 3;
  const { bind } = await import("../src/bind.ts");
  let come!: (m: Module) => void;
  const doc = new Doc(HAND);
  const $ = (id: string): El => doc.getElementById(id) as El;
  $("off").disabled = true;
  const locked = (): unknown[] => ["s", "g", "name", "send"].map((id) => $(id).disabled);
  const opening = rig.page<Page>(CASA, { document: doc, bindModule: () => new Promise<Module>((r) => (come = r)) } as object);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual([locked(), $("a").getAttribute("aria-disabled")], [[true, true, false, false], "true"], "before the connection");
  const t = await opening;
  await flush();
  assert.equal((t.state.lampada as Json).intensidade, 40, "the state is here, and bind.js is not");
  assert.deepEqual([locked(), $("t").textContent, $("t").hasAttribute("aria-disabled"), $("name").value], [[true, true, false, false], "--", false, "Ana"]);
  assert.equal($("g").click(), false);
  // what the page draws meanwhile
  const [late] = doc.parse('<div><input id="late" type="number" tf="lampada.intensidade"></div>') as [El];
  doc.body.append(late);
  await flush();
  assert.equal($("late").disabled, true);
  come({ bind });
  await flush();
  assert.deepEqual([locked(), $("a").getAttribute("aria-disabled"), $("late").disabled], [[false, false, false, false], "false", false]);
  assert.deepEqual([$("t").textContent[0], $("s").value, $("late").value, $("off").disabled, doc.watching], ["3", "40", "40", true, 1]);
  assert.deepEqual([requests(), opened], [[], []]);
  $("s").set("125");
  $("g").click();
  await flush();
  assert.deepEqual([(b.state.lampada as Json).intensidade, opened], [125, [5]]);
});

test("o bind.js que falha, ou não responde, é pedido de novo até vir; fechada a página, não", async () => {
  const b = rig.firmware(CASA);
  b.state.temperatura = 3;
  const { bind } = await import("../src/bind.ts");
  const said = mock.method(console, "error", () => {});
  let asked = 0;
  const from = (fn: (n: number) => Promise<Module>) => ({ bindModule: () => ((asked = asked + 1), fn(asked)) });
  // six in a row: the four of a module, and more
  let p = await page(HAND, CASA, from(async (n) => (n > 6 ? { bind } : Promise.reject(new Error("rede")))));
  await advance(34_000);
  assert.deepEqual([asked, p.$("s").disabled, p.$("t").textContent, said.mock.callCount()], [6, true, "--", 1]);
  await advance(1_500);
  assert.deepEqual([asked, p.$("s").disabled, p.$("t").textContent[0]], [7, false, "3"]);
  // the first says nothing, neither comes nor fails; and when it comes, late, the page is tied already
  asked = 0;
  let first!: (m: Module) => void;
  p = await page(HAND, CASA, from((n) => (n === 1 ? new Promise((r) => (first = r)) : Promise.resolve({ bind }))));
  await advance(9_000);
  assert.deepEqual([asked, p.$("t").textContent], [1, "--"]);
  await advance(1_100);
  assert.deepEqual([asked, p.$("t").textContent[0], p.$("s").disabled], [2, "3", false]);
  const { listeners } = p.doc;
  first({ bind: () => assert.fail("tied twice") });
  await advance(60_000);
  assert.deepEqual([asked, p.doc.listeners], [2, listeners]);
  // closed meanwhile: locked for good, and nobody asks for it any more
  asked = 0;
  p = await page(HAND, CASA, from(() => Promise.reject(new Error("rede"))));
  p.t.tf.close();
  await advance(120_000);
  assert.deepEqual([asked, p.$("s").disabled, p.doc.watching], [1, true, 0]);
});

test("o que falha ao ligar os atributos não é falha do connect()", async () => {
  rig.firmware(CASA);
  const lost: unknown[] = [];
  const old = process.listeners("uncaughtException");
  process.removeAllListeners("uncaughtException");
  process.on("uncaughtException", (e) => lost.push(e.message));
  try {
    const { t } = await page(HAND, CASA, { bindModule: async () => ({ bind: () => { throw new Error("quebrou"); } }) });
    assert.deepEqual([t.tf.state, lost], ["online", ["quebrou"]]);
  } finally {
    process.removeAllListeners("uncaughtException");
    for (const fn of old) process.on("uncaughtException", fn);
  }
});

test("um connect() que falha não deixa ninguém travando a página", async () => {
  rig.firmware(CASA);
  const doc = new Doc(HAND);
  await assert.rejects(rig.page({ ...CASA, versions: {} }, { document: doc } as object), /não tem versão/);
  assert.equal(doc.watching, 0);
  await rig.page(CASA, { document: doc } as object);
  await advance(1_100);
  assert.equal((doc.getElementById("s") as El).disabled, false);
});

// Before thing.js: the lock at the end of the schema's module.

type Held = Doc & { __tfHold?: (() => unknown) | null; activeElement?: El };
/** The module of the schema comes to the page. */
const evaluated = (doc: Doc | undefined, language = "en-US"): void =>
  void (new Function("globalThis", "MutationObserver", "navigator", HOLD) as (...a: unknown[]) => void)({ document: doc }, doc?.defaultView.MutationObserver, { language });

test("o casa.js trava os controles ao chegar, e o bind.js os recebe sem que nada os solte antes", async () => {
  const b = rig.firmware(CASA);
  (b.state.lampada as Json).intensidade = 40;
  const { bind } = await import("../src/bind.ts");
  const doc = new Doc(HAND) as Held;
  const $ = (id: string): El => doc.getElementById(id) as El;
  $("off").disabled = true;
  doc.activeElement = $("s");
  evaluated(doc);
  evaluated(doc); // the module of another device
  const locked = (): unknown[] => ["s", "g", "name", "send", "off"].map((id) => $(id).disabled);
  assert.deepEqual([locked(), $("a").getAttribute("aria-disabled"), $("t").hasAttribute("aria-disabled")], [[true, true, false, false, true], "true", false]);
  assert.deepEqual([$("a").click(), $("send").click(), doc.watching, doc.listeners], [false, true, 1, 1], "a link goes nowhere");
  const [late] = doc.parse('<div><select id="late" tf="lampada.intensidade"></select></div>') as [El];
  doc.body.append(late);
  await flush();
  assert.equal($("late").disabled, true, "what the page draws meanwhile");
  let come!: (m: Module) => void;
  await rig.page<Page>(CASA, { document: doc, bindModule: () => new Promise<Module>((r) => (come = r)) } as object);
  await flush();
  assert.deepEqual([locked().slice(0, 2), $("late").disabled, typeof doc.__tfHold], [[true, true], true, "function"], "connected, with no bind.js");
  const back = mock.fn();
  Object.assign($("s"), { focus: back });
  doc.activeElement = doc.body;
  come({ bind });
  await flush();
  assert.deepEqual([locked(), $("a").getAttribute("aria-disabled"), $("late").disabled, $("s").value], [[false, false, false, false, true], "false", false, "40"]);
  assert.deepEqual([doc.watching, doc.listeners, doc.__tfHold, back.mock.callCount()], [1, 1, null, 1], "bind.ts alone, and the focus is back");
  evaluated(doc); // another screen brings its own
  $("s").set("125");
  await flush();
  await advance(60_000);
  assert.deepEqual([(b.state.lampada as Json).intensidade, $("s").disabled, doc.watching, doc.querySelector("p")], [125, false, 1, null]);
});

test("travado há 15 s, a pessoa lê o motivo, na língua da página; e o aviso sai quando ela se liga", async () => {
  rig.firmware(CASA);
  const { bind } = await import("../src/bind.ts");
  for (const [lang, language, text] of [["pt-BR", "en-US", /^Os controles estão travados/], ["", "pt-BR", /^Os controles/], ["en", "pt-BR", /^The controls are locked/]] as const) {
    const doc = new Doc(HAND) as Held;
    doc.documentElement.lang = lang;
    evaluated(doc, language);
    await advance(14_900);
    assert.equal(doc.querySelector("p"), null);
    // a connect() that fails leaves the lock, and the reason
    await assert.rejects(rig.page({ ...CASA, versions: {} }, { document: doc } as object), /não tem versão/);
    await advance(100);
    await advance(45_000);
    assert.equal(doc.querySelectorAll("p").length, 1, "told once");
    const p = doc.querySelector("p") as El;
    assert.deepEqual([p.getAttribute("role"), (doc.getElementById("s") as El).disabled], ["alert", true]);
    assert.match(p.textContent, text);
    await rig.page(CASA, { document: doc, bindModule: async () => ({ bind }) } as object);
    await advance(1_600);
    assert.deepEqual([doc.querySelector("p"), (doc.getElementById("s") as El).disabled], [null, false]);
  }
  // nothing to lock, nothing to tell; and with no document (node, a worker), nothing at all
  const doc = new Doc('<b tf="temperatura">--</b>');
  evaluated(doc);
  evaluated(undefined);
  await advance(60_000);
  assert.equal(doc.querySelector("p"), null);
});
