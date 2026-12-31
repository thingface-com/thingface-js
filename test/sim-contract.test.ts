// The binary contract in the simulator (P95): a page of the lib against a device that calls `publish()`, through the
// portal's whole contract, with the module the simulator serves: state, loss, both questions, history, a version the page
// lacks.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { startSimulator, type SimDevice } from "../sim/server.ts";
import { createPortal } from "../sim/portal-core.js";
import { Publisher, type SimContract } from "../sim/contract.ts";
import { connect, type Contract, type Device, type HistoryMeta, type HistoryPoint, type WindowLike } from "../src/v1.ts";

const contract: Contract = {
  name: "thermostat",
  versions: {
    "2": {
      hash: "6faecd8be0555ae72f6ba48dd9b9dc8c52f8ee35103f1798779f785377d109db",
      fields: [["temperature", "decimal", 3, 100], ["heat.relay", "bool", 3, null], ["note", "text", 1, null]],
      historyOnly: false,
      screen: { every: 200, alive: 5000, whole: 60_000, idle: 0 },
      history: { every: 1000 },
    },
  },
};
const tmp = mkdtempSync(join(tmpdir(), "devui-simc-"));
writeFileSync(join(tmp, "index.html"), "<!doctype html>");
const until = async (ok: () => boolean, what: string, ms = 5000): Promise<void> => {
  for (const end = Date.now() + ms; !ok(); await new Promise((r) => setTimeout(r, 10))) if (Date.now() > end) assert.fail(`esperou ${ms} ms: ${what}`);
};
let board!: SimContract;
const heard: unknown[] = [];
const sim = await startSimulator({
  bundle: tmp, port: 0, quiet: true, reload: false,
  device: (d: SimDevice) => {
    board = d.contract(contract);
    d.on("message", (m) => void heard.push(m));
  },
});
const devices: Device[] = [];
const portals: { reset(): void }[] = [];
after(async () => {
  for (const d of devices) d.close();
  for (const p of portals) p.reset();
  await sim.close();
  rmSync(tmp, { recursive: true, force: true });
});

/** The next messages of the relay to the tab that never arrive. */
let lose = 0;
class LossyWS extends WebSocket {
  override set onmessage(fn: ((ev: MessageEvent) => void) | null) {
    super.onmessage = fn && ((ev) => {
      if (lose > 0 && new Uint8Array(ev.data as ArrayBuffer)[0] === 0x20) lose--;
      else fn(ev);
    });
  }
}

async function page(): Promise<Device> {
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
  portals.push(portal);
  win.parent = { postMessage: (data: unknown) => setTimeout(() => portal.onMessage({ source: win, origin: "null", data }, win), 0) };
  const file = join(tmp, "contract.mjs");
  writeFileSync(file, await (await fetch(`${sim.label}/_devui/contract.js`)).text());
  const d = await connect({
    url: `${sim.label.replace("http", "ws")}/_devui/ws`,
    window: win as unknown as WindowLike,
    fetch: ((u: string, init: RequestInit) => fetch(new URL(u, sim.label), init)) as never,
    WebSocket: LossyWS as never,
    contractModule: () => import(pathToFileURL(file).href),
  });
  devices.push(d);
  return d;
}

test("simulador: publish() chega como objeto; perda, 0xDF do dono e WANT_STATE do leitor; o aplicativo não vê o 0xDF", async () => {
  for (const role of ["owner", "reader"] as const) {
    sim.setRole(role);
    board.publish({ temperature: 27.38, heat: { relay: false }, note: "ação" });
    const d = await page();
    const s = d.contract(contract);
    await until(() => s.current?.["note"] === "ação", "o completo da abertura (antes dele, o guardado)");
    assert.deepEqual(s.current, { temperature: 27.38, heat: { relay: false }, note: "ação" });
    board.publish({ temperature: 28, "heat.relay": true, note: "b" });
    await until(() => s.current?.["note"] === "b", "a mudança");
    assert.equal(s.behind, false);
    lose = 1;
    board.publish({ temperature: 28, "heat.relay": true, note: "perdida" });
    await until(() => lose === 0, "a perda");
    board.publish({ temperature: 28, "heat.relay": true, note: "c" });
    await until(() => s.behind, "o buraco no número");
    await until(() => !s.behind && s.current?.["note"] === "c", "o completo pedido");
    assert.ok(sim.log.some((e) => (role === "owner" ? /0xDF/ : /WANT_STATE/).test(e.text)), role);
    d.close();
  }
  assert.deepEqual(heard, []);
  assert.deepEqual(sim.log.filter((e) => e.kind === "refused"), []);
});

test("simulador: history() emenda o guardado com o vivo; e a versão que a página não tem vem da nuvem", async () => {
  sim.setRole("owner");
  let v = 0;
  const pub = setInterval(() => board.publish({ temperature: v++ / 100, "heat.relay": true, note: "x" }), 50);
  try {
    const d = await page();
    const s = d.contract({ name: "thermostat", versions: { "1": { hash: "00".repeat(32), fields: [["temperature", "decimal", 3, 10]] } } });
    await until(() => s.current?.["note"] === "x", "a versão 2, pela nuvem");
    d.contract(contract);
    let got: { points: HistoryPoint[]; meta: HistoryMeta } | null = null;
    let live = 0;
    const off = d.history(["temperature"], { last: "1h" }, (points, meta) => {
      got = { points, meta };
      if (meta.live) live++;
    });
    await until(() => live >= 2, "duas amostras ao vivo");
    off();
    const g = got as unknown as { points: HistoryPoint[]; meta: HistoryMeta };
    const n = g.points.map((p) => p.n);
    assert.deepEqual(n, n.map((_x, i) => i), "from the first sample, one by one");
    assert.ok(n.length > live && g.points.every((p) => p.series === board.series));
    assert.deepEqual([g.meta.gap, g.meta.error], [null, null]);
    assert.equal((await fetch(`${sim.label}/_devui/contract/00000000-2.json`)).status, 404);
  } finally {
    clearInterval(pub);
  }
});

test("a count that restarts, stops or jumps comes in the next message, and one that just goes on does not", async () => {
  const v = { hash: "0".repeat(64), fields: [["up", "countup", 1, null], ["left", "countdown", 1, null], ["on", "bool", 1, null]], historyOnly: false, screen: { every: 200, alive: 60_000, whole: 60_000, idle: 0 } };
  const c = { name: "watch", versions: { "1": v } } as unknown as Contract;
  const sizes: number[] = [];
  const p = new Publisher(c, 1, (b) => sizes.push(b.length) > 0);
  const at = Date.now();
  let [up, left] = [at - 100_000, at + 50_000];
  const publish = (): void => p.publish({ up: Math.floor((Date.now() - up) / 1000), left: Math.max(0, Math.ceil((left - Date.now()) / 1000)), on: true });
  const run = async (ms: number): Promise<void> => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) publish();
  };
  try {
    await run(2600);
    assert.equal(sizes.length, 1, "só o completo: os dois contadores andam sozinhos");
    up = Date.now();
    await run(400);
    assert.equal(sizes.length, 2, "o que recomeçou");
    left = Date.now();
    await run(400);
    assert.equal(sizes.length, 3, "a contagem que acabou antes");
    await run(1500);
    assert.equal(sizes.length, 3, "e nada mais");
  } finally {
    p.stop();
  }
});
