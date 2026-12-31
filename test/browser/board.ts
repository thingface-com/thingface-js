// The boards and the pages of `npm run browser` (run.py, which starts this file): the house of the proposal's §2, a panel with
// every kind of control, and a page of two devices, each in a simulator of its own. A line that comes in is a line of a board's
// program, with `casa`, `painel`, `log` and `slow` at hand; its value goes back as a line of JSON.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { startSimulator, type SimDevice, type Simulator } from "../../sim/server.ts";
import { Board, type SimCall, type SimThing } from "../../sim/schema.ts";
import type { Schema } from "../../src/schema.ts";
import { CASA, type Json } from "../canon.ts";
import { FRONT, HOLD, INDEX } from "../casa.ts";

const PAINEL: Schema = {
  format: 2,
  name: "painel",
  versions: {
    1: {
      hash: "5c".repeat(32),
      fields: [
        ["modo", "enum", 1, ["frio", "quente", "auto"], { set: 2 }], ["nome", "text", 1, 20, { set: 2 }], ["brilho", "uint8", 1, null, { set: 2 }],
        ["alvo", "decimal", 1, 10, { set: 2, min: 10, max: 35, unit: "°C" }], ["ligado", "bool", 1, null, { set: 2 }], ["voltas", "uint16", 1, null],
      ],
      refuse: ["travado"],
      actions: [["piscar", 1, [["vezes", "uint8", 0, null, { min: 1, max: 5 }]]]],
      historyOnly: false,
      screen: { alive: 30_000, every: 300, idle: 0, whole: 60_000 },
    },
  },
};
const HEAD = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>input[type=range]{width:240px}</style>';
const PANEL = `${HEAD}
<p>Voltas: <span id="voltas" tf="voltas"></span></p>
${["frio", "quente", "auto"].map((m) => `<label><input type="radio" name="modo" id="${m}" value="${m}" tf="modo"> ${m}</label>`).join("\n")}
<p><input id="nome" tf="nome"> <input id="alvo" type="range" tf="alvo"> <output id="alvo-agora" tf="alvo"></output></p>
<p><input id="brilho" type="range" tf="brilho" tf-live> <input id="ligado" type="checkbox" tf="ligado"> <select id="modos" tf="modo"></select></p>
<form><input id="vezes" type="number" value="2"><button id="piscar" tf-action="piscar" tf-param-vezes="#vezes">Piscar</button></form>
<div style="height:1500px"></div>
<script type="module" src="front.js"></script>`;
const PANEL_JS = `import { connect } from '/_devui/v1.js';
import painel from './painel.js';
globalThis.thing = await connect(painel);
`;
const APP = `${HEAD}
<section tf-device="portao"><span id="aberto" tf="portao.aberto" tf-true="Aberto" tf-false="Fechado"></span>
<input id="luz" type="range" tf="lampada.intensidade"><button id="abrir" tf-action="portao.abrir" tf-param-tempo="5">Abrir</button></section>
<section tf-device="painel"><input id="brilho" type="range" tf="brilho"><button id="piscar" tf-action="piscar" tf-param-vezes="3">Piscar</button></section>
<section tf-device="caixa"><button id="nada" tf-action="piscar" tf-param-vezes="3">Piscar</button></section>
<script type="module" src="front.js"></script>`;
/** The simulator has one device: here the page joins the two by itself, as the relay does for an app (spec §13d), each frame with
 * its `device`. */
const APP_JS = `import { connect } from '/_devui/v1.js';
import casa from './casa.js';
import painel from './painel.js';
import urls from './urls.js';

const tlv = (t, ...v) => [t, v.length, 0, ...v];
const name = (s) => [0, s.length, ...new TextEncoder().encode(s)];
class Both {
  readyState = 0;
  #ws = urls.map((u) => new WebSocket(u, 'devui-web.1'));
  #first = [];
  constructor() {
    this.#ws.forEach((ws, i) => {
      ws.binaryType = 'arraybuffer';
      ws.onclose = (e) => this.readyState !== 3 && ((this.readyState = 3), this.onclose?.(e));
      ws.onmessage = ({ data }) => {
        const b = new Uint8Array(data);
        if (b[0] !== 0x74) b[2] = i + 1; // a PONG is of the connection
        if (this.readyState === 1) return this.#give(b);
        this.#first.push(b);
        if (this.#first.filter(([type]) => type === 0x70).length < 2) return;
        this.readyState = 1;
        this.onopen?.({});
        const all = [...tlv(0x60, 1), ...tlv(0x61, ...Array(8).fill(9)), ...tlv(0x83, ...name('portao'), ...name('painel'))];
        this.#give(Uint8Array.from([0x70, 0, 0, 0, 0, 0, 0, 0, ...all]));
        for (const b of this.#first) this.#give(b);
      };
    });
  }
  #id = 0;
  /** The ids of the relay are of the connection; an answer, an ACK, an ERROR and a PONG have the page's. */
  #give(b) {
    if (b[0] === 0x70 || b[0] === 0x71 || (b[0] === 0x20 && !(b[1] & 0x40))) new DataView(b.buffer).setUint32(4, ++this.#id, true);
    this.onmessage({ data: b.buffer });
  }
  send(d) {
    const b = d.slice();
    const to = b[2] ? [this.#ws[b[2] - 1]] : this.#ws;
    b[2] = 0;
    for (const ws of to) ws.send(b);
  }
  close(c) {
    for (const ws of this.#ws) ws.close(c);
  }
}
globalThis.thing = await connect({ portao: casa, painel, caixa: painel }, { token: 'sim', url: 'ws://app', WebSocket: Both });
`;

const tmp = mkdtempSync(join(tmpdir(), "esquema-pagina-"));
const bundle = (name: string, files: Record<string, string>): string => {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(tmp, name, f)), { recursive: true });
    writeFileSync(join(tmp, name, f), text);
  }
  return join(tmp, name);
};
const js = (x: unknown): string => `export default ${JSON.stringify(x)};\n`;
/** The module of a schema, as `devui schema gen` makes it. */
const made = (x: Schema): string => js(x) + HOLD;

/** What each board was asked, in order. */
const log: unknown[][] = [];
const sims: Simulator[] = [];
async function board(folder: string, schema: Schema, program: (t: SimThing) => void): Promise<SimThing & { sim: Simulator }> {
  let t!: SimThing;
  const sim = await startSimulator({
    bundle: folder, port: 0, quiet: true, reload: false,
    device: (d: SimDevice) => {
      t = d.thing(schema);
      t.on.changed = (s: Json) => void log.push([schema.name, structuredClone(s)]);
      program(t);
    },
  });
  sims.push(sim);
  return Object.assign(t, { sim });
}
const house = (t: SimThing): void => {
  const { state, on } = t as unknown as { state: { temperatura: number; portao: Json }; on: { portao: Json } };
  state.temperatura = 27.4;
  on.portao.abrir = (p: SimCall) => {
    log.push(["portao.abrir", p.tempo]);
    state.portao.aberto = true;
    return p.ok;
  };
};
const panel = (t: SimThing): void => {
  t.on.piscar = (p: SimCall) => void log.push(["piscar", p.vezes]);
};

try {
  const casa = await board(bundle("casa", { "index.html": INDEX, "front.js": FRONT, "casa.js": made(CASA) }), CASA, house);
  const painel = await board(bundle("painel", { "index.html": PANEL, "front.js": PANEL_JS, "painel.js": made(PAINEL) }), PAINEL, panel);
  const app = bundle("app", { "index.html": APP, "front.js": APP_JS, "casa.js": made(CASA), "painel.js": made(PAINEL), "urls.js": js([]) });
  const appCasa = await board(app, CASA, house);
  const appPainel = await board(app, PAINEL, panel);
  bundle("app", { "urls.js": js([appCasa, appPainel].map(({ sim }) => `${sim.label.replace("http", "ws")}/_devui/ws?d=sim&t=sim`)) });
  /** The board attends each request only after `ms`: a program busy with something else. */
  const slow = (t: SimThing, ms: number): void => {
    const b = t as Board;
    const take = Board.prototype.take;
    b.take = (...a) => ms ? (setTimeout(() => take.apply(b, a), ms), true) : take.apply(b, a);
  };
  const at = { casa, painel, appCasa, appPainel, log, slow };
  console.log(JSON.stringify({ casa: casa.sim.portal, painel: painel.sim.portal, app: appCasa.sim.portal }));
  for await (const line of createInterface({ input: process.stdin })) {
    let out: unknown;
    try {
      out = { ok: (new Function(...Object.keys(at), `return (${line})`)(...Object.values(at)) as unknown) ?? null };
    } catch (e) {
      out = { error: String(e) };
    }
    console.log(JSON.stringify(out));
  }
} finally {
  for (const s of sims) await s.close();
  rmSync(tmp, { recursive: true, force: true });
}
