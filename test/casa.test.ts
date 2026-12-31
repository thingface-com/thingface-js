// The whole example of the proposal's §2 (casa.json, casa.ino, index.html, front.js), against the simulator, over its HTTP and
// its WebSocket, with the very thing.js, bind.js and contract.js it serves.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { startSimulator, type SimDevice, type Simulator } from "../sim/server.ts";
import type { SimCall, SimThing } from "../sim/schema.ts";
import { createPortal } from "../sim/portal-core.js";
import { connect, type Device, type HistoryPoint, type ThingOptions, type WindowLike } from "../src/v1.ts";
import { CASA, schemaOf, type Json } from "./canon.ts";
import { FRONT, INDEX } from "./casa.ts";
import { Doc, type El } from "./dom.ts";

const tmp = mkdtempSync(join(tmpdir(), "devui-casa-"));
writeFileSync(join(tmp, "index.html"), INDEX);
writeFileSync(join(tmp, "front.js"), FRONT);
writeFileSync(join(tmp, "casa.mjs"), `export default ${JSON.stringify(CASA)};\n`);
const until = async (ok: () => boolean, what: string, ms = 5000): Promise<void> => {
  for (const end = Date.now() + ms; !ok(); await new Promise((r) => setTimeout(r, 10))) if (Date.now() > end) assert.fail(`esperou ${ms} ms: ${what}`);
};
const closing: (() => unknown)[] = [];
after(async () => {
  for (const f of closing.reverse()) await f();
  rmSync(tmp, { recursive: true, force: true });
});

/** What a page in the simulator's portal takes to connect. */
async function inside(sim: Simulator, doc: Doc): Promise<ThingOptions> {
  const listeners = new Set<(ev: never) => void>();
  const win = {
    parent: null as unknown,
    addEventListener: (_t: string, f: (ev: never) => void) => listeners.add(f),
    removeEventListener: (_t: string, f: (ev: never) => void) => listeners.delete(f),
    postMessage: (data: unknown, _o: string, ports: unknown[] = []) => setTimeout(() => {
      for (const f of [...listeners]) f({ source: win.parent, origin: new URL(sim.portal).origin, data, ports } as never);
    }, 0),
  };
  const portal = createPortal({
    labelOrigin: sim.label,
    store: { get: () => undefined, set() {}, delete() {}, keys: () => [] },
    token: () => fetch(`${sim.portal}_sim/token`, { method: "POST" }).then((r) => r.json() as Promise<{ token: string }>),
    log: () => {},
    db: async (q) => {
      const r = await fetch(`${sim.portal}_sim/history`, { method: "POST", body: JSON.stringify(q) });
      return { status: r.status, body: await r.json() };
    },
  });
  closing.push(() => portal.reset());
  win.parent = { postMessage: (data: unknown) => setTimeout(() => portal.onMessage({ source: win, origin: "null", data }, win), 0) };
  const served = async (name: string): Promise<never> => {
    const r = await fetch(`${sim.label}/_devui/${name}.js`);
    assert.equal(r.status, 200, name);
    const file = join(tmp, `${name}-${new URL(sim.label).port}.mjs`);
    writeFileSync(file, await r.text());
    return (await import(pathToFileURL(file).href)) as never;
  };
  return {
    url: `${sim.label.replace("http", "ws")}/_devui/ws`,
    window: win as unknown as WindowLike,
    document: doc,
    fetch: ((u: string, init: RequestInit) => fetch(new URL(u, sim.label), init)) as never,
    thingModule: () => served("thing"), bindModule: () => served("bind"), contractModule: () => served("contract"),
  } as ThingOptions;
}

test("a casa inteira: casa.ino e a página do §2, no simulador", async () => {
  let thing!: SimThing;
  let button = false;
  const opened: unknown[] = [];
  const lamp: unknown[] = [];
  const program = (device: SimDevice): void => {
    thing = device.thing(CASA);
    // setup()
    const { on, ui, state } = thing as unknown as { on: { portao: { abrir: unknown } }; ui: { portao: { abrir(p: Json): void } }; state: { temperatura: number; lampada: Json; portao: Json } };
    on.portao.abrir = (p: SimCall) => void opened.push(p.tempo);
    // loop()
    const timer = setInterval(() => {
      if (lamp.at(-1) !== state.lampada.intensidade) lamp.push(state.lampada.intensidade);
      state.temperatura = 27.4;
      state.portao.aberto = opened.length > 0;
      if (button) {
        button = false;
        opened.push(5);
        ui.portao.abrir({ tempo: 5 });
      }
    }, 10);
    closing.push(() => clearInterval(timer));
  };
  const sim = await startSimulator({ bundle: tmp, port: 0, quiet: true, reload: false, device: program });
  closing.push(() => sim.close());
  const doc = new Doc(INDEX);
  const o = await inside(sim, doc);
  let page!: { tf: Device; history(f: string, o: object, fn: (p: HistoryPoint[]) => void): () => void };
  // front.js as the browser runs it: the imports are these arguments, and an element with an id is a global
  const front = FRONT.replace(/^import .*$/gm, "");
  assert.notEqual(front, FRONT);
  const Async = (async () => {}).constructor as new (...a: string[]) => (...a: unknown[]) => Promise<void>;
  await new Async("connect", "casa", "aviso", front)(async (s: object) => (page = await connect(s as { __thing?: typeof page }, o)), CASA, doc.getElementById("aviso"));
  closing.push(() => page.tf.close());

  const [temp, slider, gate, open] = doc.querySelectorAll("[tf],[tf-action]") as [El, El, El, El];
  await until(() => temp.textContent !== "" && !open.disabled, "o estado");
  assert.deepEqual([temp.textContent, slider.value, gate.textContent], ["27,4\u00a0°C", "0", "Fechado"]);
  slider.set("125");
  await until(() => lamp.at(-1) === 125, "a lâmpada");
  await until(() => slider.value === "125" && !slider.disabled, "o controle");
  open.click();
  await until(() => gate.textContent === "Aberto", "o portão", 1500);
  assert.deepEqual(opened, [5]);
  const aviso = doc.getElementById("aviso") as El;
  assert.equal(aviso.textContent, "");
  button = true;
  await until(() => aviso.textContent !== "", "o botão do portão");
  assert.equal(aviso.textContent, "Portão aberto pelo botão, por 5 s");
  let points: HistoryPoint[] = [];
  page.history("temperatura", { last: "1h" }, (p) => (points = p));
  await until(() => points.length > 0, "o histórico");
  assert.deepEqual([points[0]?.values, points[0]?.series], [{ temperatura: 27.4 }, thing.boot]);
  sim.device.setOnline(false);
  await until(() => !!slider.disabled && !!open.disabled, "a placa desligada");
  assert.equal(temp.textContent, "27,4\u00a0°C");
  assert.deepEqual(sim.log.filter((e) => e.kind === "refused"), []);
});

test("sem script de dispositivo: --schema dá uma placa pelo casa.js; e o leitor só chama o que o aceita", async () => {
  const sim = await startSimulator({ bundle: tmp, port: 0, quiet: true, reload: false, schema: join(tmp, "casa.mjs") });
  closing.push(() => sim.close());
  type Page = { tf: Device; state: { lampada: Json; temperatura: number | null }; set(c: Json): Promise<void>; portao: { abrir(p: Json): Promise<Json> } };
  const t = await connect(CASA as { __thing?: Page }, await inside(sim, new Doc()));
  await t.set({ lampada: { intensidade: 40 } });
  assert.equal(t.state.lampada.intensidade, 40);
  assert.deepEqual(await t.portao.abrir({ tempo: 5 }), {});
  await assert.rejects(t.portao.abrir({ tempo: 500 }), { code: "invalid", field: "tempo" });
  await until(() => t.state.temperatura !== null, "a temperatura do faz de conta");
  t.tf.close();
  await assert.rejects(startSimulator({ bundle: tmp, port: 0, quiet: true, schema: pathToFileURL(join(tmp, "nada.mjs")).pathname }));

  const { module } = schemaOf("lampadas");
  const two = await startSimulator({
    bundle: tmp, port: 0, quiet: true, reload: false, role: "reader",
    device: (d) => {
      d.thing(module).on.ler = (p: SimCall) => ((p.reply.nota = "oi"), p.ok);
    },
  });
  closing.push(() => two.close());
  const r = await connect(module as { __thing?: { tf: Device; ler(): Promise<Json> } }, await inside(two, new Doc()));
  assert.equal(r.tf.user.canSend, true);
  assert.deepEqual(await r.ler(), { nota: "oi" });
  await assert.rejects(r.tf.send("oi", { ack: "device" }), { code: "FORBIDDEN" });
  r.tf.close();
});
