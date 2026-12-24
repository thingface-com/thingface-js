// The simulator of the lib (F3 T14.6). Acceptance: the example bundle (sim/example/app.js, the page's own code) runs
// against the simulator with no board, through the portal's whole contract (env, port, token, ticket, WebSocket),
// with the lib the simulator serves. Control: a message out of the protocol's format is refused by the simulator,
// with the relay's code and a sentence saying why; and a valid one, in the same connection, is taken.

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as tcp, type Socket } from "node:net";
import { pathToFileURL } from "node:url";
import { libFile, startSimulator, type Simulator } from "../sim/server.ts";
import { createPortal, type Portal } from "../sim/portal-core.js";
import { decodeHeader, encodeHeader, encodeTlv } from "../src/protocol.ts";

const root = new URL("..", import.meta.url);
const tmp = mkdtempSync(join(tmpdir(), "devui-sim-"));
let sim: Simulator;
let libUrl = "";

const until = async (ok: () => boolean, what: string, ms = 4000): Promise<void> => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) assert.fail(`esperou ${ms} ms: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};

before(async () => {
  sim = await startSimulator({
    bundle: new URL("sim/example", root).pathname.replace(/^\/([A-Za-z]:)/, "$1"),
    device: new URL("sim/example/device.mjs", root).pathname.replace(/^\/([A-Za-z]:)/, "$1"),
    port: 0,
    quiet: true,
    reload: false,
  });
  // the lib as the simulator serves it, imported by the page as /_devui/v1.js
  const r = await fetch(`${sim.label}/_devui/v1.js`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("access-control-allow-origin"), "*", "a module script of an opaque origin needs CORS");
  const file = join(tmp, "v1.mjs");
  writeFileSync(file, await r.text());
  // the page imports it through a shim that keeps each Device, so that a failed test still closes them
  const shim = join(tmp, "shim.mjs");
  const lib = JSON.stringify(pathToFileURL(file).href);
  writeFileSync(shim, [
    `import { connect as c } from ${lib};`,
    `export * from ${lib};`,
    "export async function connect(o) { const d = await c(o); (globalThis.__devs ??= []).push(d); return d; }",
    "",
  ].join("\n"));
  libUrl = pathToFileURL(shim).href;
  registerHooks({
    resolve: (spec, ctx, next) => (spec === "/_devui/v1.js" ? { url: libUrl, shortCircuit: true } : next(spec, ctx)),
  });
});

const portals: Portal[] = [];
const ports: MessagePort[] = [];
after(async () => {
  for (const d of (globalThis as { __devs?: { close(): void }[] }).__devs ?? []) d.close();
  for (const p of portals) p.reset();
  for (const p of ports) p.close();
  await sim.close();
  rmSync(tmp, { recursive: true, force: true });
});

// The browser around the page: the frame's window, whose parent is the portal's (portal-core.js, the code of the
// simulator's portal page), and the document's few elements the example uses.

interface El {
  textContent: string;
  disabled: boolean;
  onclick: (() => Promise<void>) | null;
}

function browser(): { els: Map<string, El>; portal: Portal; portalLog: { text: string; refused: boolean }[]; store: Map<string, string> } {
  const els = new Map<string, El>();
  const portalLog: { text: string; refused: boolean }[] = [];
  const store = new Map<string, string>();
  const listeners = new Set<(ev: unknown) => void>();
  const portalOrigin = new URL(sim.portal).origin;
  const frameWin = {
    parent: null as unknown,
    addEventListener: (_t: string, f: (ev: unknown) => void) => listeners.add(f),
    removeEventListener: (_t: string, f: (ev: unknown) => void) => listeners.delete(f),
    // the portal → the frame: as the browser, later, from the parent, with the portal's origin
    postMessage(data: unknown, target: string, transfer: unknown[] = []) {
      assert.ok(target === "*" || target === sim.label, `destino ${target}`);
      setTimeout(() => {
        for (const f of [...listeners]) f({ source: frameWin.parent, origin: portalOrigin, data, ports: transfer });
      }, 0);
    },
  };
  const portal = createPortal({
    labelOrigin: sim.label,
    store: { get: (k) => store.get(k), set: (k, v) => store.set(k, v), delete: (k) => store.delete(k), keys: () => [...store.keys()].sort() },
    token: () => fetch(`${sim.portal}_sim/token`, { method: "POST" }).then((r) => r.json() as Promise<{ token: string }>),
    log: (text, refused) => portalLog.push({ text, refused }),
  });
  portals.push(portal);
  // the frame → the portal: the hello, only to a listed portal's origin; the page runs in an opaque origin ("null")
  frameWin.parent = {
    postMessage(data: unknown, target: string) {
      assert.equal(target, portalOrigin, "the lib says hello only to the env's portals");
      setTimeout(() => portal.onMessage({ source: frameWin, origin: "null", data }, frameWin), 0);
    },
  };
  const loc = new URL(sim.frameUrl);
  const realFetch = globalThis.fetch;
  Object.assign(globalThis, {
    location: loc,
    window: frameWin,
    fetch: (u: string | URL, init?: RequestInit) => realFetch(new URL(String(u), loc), init),
    document: {
      hidden: false,
      addEventListener() {},
      removeEventListener() {},
      getElementById(id: string) {
        let e = els.get(id);
        if (!e) els.set(id, (e = { textContent: "", disabled: false, onclick: null }));
        return e;
      },
    },
  });
  return { els, portal, portalLog, store };
}

let loads = 0;
/** Loads the example's page (a fresh module each time, as a reload of the frame). */
const page = () => import(`${new URL("sim/example/app.js", root).href}?carga=${++loads}`);

test("aceite: o bundle de exemplo roda contra o simulador, sem placa, pelo contrato do portal", async () => {
  const b = browser();
  const el = (id: string) => b.els.get(id) as El;
  await page(); // its top level awaits connect(): env, port, token, ticket, WebSocket, WELCOME
  assert.equal(el("estado").textContent, "online");
  assert.equal(el("papel").textContent, "owner");
  assert.equal(el("botao").disabled, false);
  // the device's state as the session opens (device.mjs), as a message to the page
  await until(() => el("led").textContent === "apagado", "o estado inicial do dispositivo");
  // the button: send with ack from the device; the device changes and sends the state to every tab
  await el("botao").onclick?.();
  await until(() => el("led").textContent === "aceso", "o LED aceso pelo dispositivo");
  assert.equal(el("vezes").textContent, "1");
  assert.equal(b.store.get("vezes"), "1", "s.storage through the portal's port");
  // a request, and the device's answer
  await el("ler").onclick?.();
  assert.match(el("resposta").textContent, /o dispositivo respondeu: \{"led":true,"uptime_s":\d+\}/);
  // the device goes offline: the page sees it; a send fails with OFFLINE
  sim.device.setOnline(false);
  await until(() => el("estado").textContent === "offline", "offline na página");
  assert.equal(el("botao").disabled, true);
  sim.device.setOnline(true);
  await until(() => el("estado").textContent === "online", "online de novo");
  assert.deepEqual(sim.log.filter((e) => e.kind === "refused"), [], "nothing out of the protocol in the example");
  await until(() => b.portalLog.filter((e) => /presença do dispositivo mudou/.test(e.text)).length === 2, "os dois avisos de presença no portal");
  assert.deepEqual(b.portalLog.filter((e) => e.refused), []);
  assert.ok(sim.log.some((e) => e.kind === "in" && e.text.includes('{"led":true}')), "the device got the page's send");

  // the role changes to reader: the tab closes with 4403 (revoked); the frame mounted again opens as a reader and
  // cannot send. With the device offline (no session, so no message of it), the LED comes only from the last state
  // the cloud kept, in the WELCOME (lastKnown, D20)
  sim.setRole("reader");
  await until(() => el("estado").textContent === "closed", "a aba fechada com 4403");
  sim.device.setOnline(false);
  const c = browser();
  const el2 = (id: string) => c.els.get(id) as El;
  await page();
  assert.equal(el2("papel").textContent, "reader");
  assert.equal(el2("estado").textContent, "offline");
  assert.equal(el2("led").textContent, "aceso", "lastKnown from the WELCOME");
  sim.device.setOnline(true);
  await until(() => el2("estado").textContent === "online", "online de novo, como leitor");
  assert.equal(el2("botao").disabled, true);
  sim.setRole("owner");
  await until(() => el2("estado").textContent === "closed", "a segunda aba fechada");
});

// T22.4: the simulator's token brings the time zone, and a change of the user's preferences (the panel, or
// POST /_sim/control {"op":"user",…}) reaches the page as a devui:user through the frame's port, as the portal does.
test("T22.4: o simulador dá o fuso com o token e manda devui:user à moldura quando as preferências mudam", async () => {
  const b = browser();
  const el = (id: string) => b.els.get(id) as El;
  await page();
  assert.equal(el("fuso").textContent, "America/Sao_Paulo", "the token's time_zone, in the example's Intl.DateTimeFormat");
  // the portal's page hears the server's events (/_sim/events) and gives each `user` to the portal (sim/portal.js)
  const ac = new AbortController();
  const events = await fetch(`${sim.portal}_sim/events`, { signal: ac.signal });
  const reader = (events.body as ReadableStream<Uint8Array>).getReader();
  let buf = "";
  const nextUser = async (): Promise<Record<string, string>> => {
    for (;;) {
      const m = /event: user\ndata: (.*)\n\n/.exec(buf);
      if (m) {
        buf = buf.slice((m.index ?? 0) + m[0].length);
        return JSON.parse(m[1] as string);
      }
      const { value, done } = await reader.read();
      assert.ok(!done, "the events' stream ended");
      buf += new TextDecoder().decode(value);
    }
  };
  try {
    const r = await fetch(`${sim.portal}_sim/control`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ op: "user", time_zone: "Europe/Lisbon", locale: "en" }) });
    assert.equal(r.status, 200);
    const u = await nextUser();
    assert.deepEqual(u, { locale: "en", theme: "dark", time_zone: "Europe/Lisbon" }, "always the three");
    assert.equal(b.portal.user(u), true, "the frame has its port");
    await until(() => el("fuso").textContent === "Europe/Lisbon", "on('user') in the page");
    // the next token brings them too
    const t = (await (await fetch(`${sim.portal}_sim/token`, { method: "POST" })).json()) as Record<string, unknown>;
    assert.equal(t["time_zone"], "Europe/Lisbon");
    // a value out of shape goes as it is: the page's lib keeps the one before
    sim.setUser({ time_zone: "Nowhere/Land" });
    b.portal.user(await nextUser());
    await new Promise((res) => setTimeout(res, 50));
    assert.equal(el("fuso").textContent, "Europe/Lisbon");
  } finally {
    ac.abort();
    sim.setUser({ locale: "pt-BR", theme: "dark", time_zone: "America/Sao_Paulo" });
  }
  assert.deepEqual(b.portalLog.filter((e) => e.refused), []);
});

// The control: frames of a tab built by hand, through the same ticket the lib takes.

const T = { DATA: 0x20, ACK: 0x21, WELCOME: 0x70, TOKEN: 0x72, PING: 0x73, PONG: 0x74, ERROR: 0x7f };
const F = { MORE: 0x01, TEXT: 0x04, STATE: 0x10, REQUEST: 0x20, REPLY: 0x40 };

const raw = (type: number, flags: number, id: number, payload: Uint8Array = new Uint8Array(0), device = 0): Uint8Array<ArrayBuffer> => {
  const f = new Uint8Array(8 + payload.length);
  f.set(encodeHeader({ type, flags, session: device, id }), 0);
  f.set(payload, 8);
  return f;
};

async function tab(): Promise<{ ws: WebSocket; got: { type: number; id: number; code?: number; level?: number }[]; closed: () => number | null }> {
  const { token } = (await (await fetch(`${sim.portal}_sim/token`, { method: "POST" })).json()) as { token: string };
  const r = await fetch(`${sim.label}/_devui/ticket`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) });
  const { ticket } = (await r.json()) as { ticket: string };
  const ws = new WebSocket(`${sim.label.replace("http", "ws")}/_devui/ws?t=${encodeURIComponent(ticket)}`, "devui-web.1");
  ws.binaryType = "arraybuffer";
  const got: { type: number; id: number; code?: number; level?: number }[] = [];
  let closed: number | null = null;
  ws.onmessage = (ev) => {
    const f = decodeHeader(new Uint8Array(ev.data as ArrayBuffer));
    assert.ok(f);
    if (f.header.type === T.DATA) return; // the device's own (device.mjs sends its state as the session opens)
    const p = f.payload;
    got.push({
      type: f.header.type,
      id: f.header.id,
      ...(f.header.type === T.ERROR ? { code: (p[3] as number) | ((p[4] as number) << 8) } : {}),
      ...(f.header.type === T.ACK ? { level: p[3] as number } : {}),
    });
  };
  ws.onclose = (ev) => (closed = ev.code);
  await until(() => got.length > 0, "o WELCOME");
  assert.equal(got[0]?.type, T.WELCOME);
  return { ws, got, closed: () => closed };
}

const lastRefusal = () => [...sim.log].reverse().find((e) => e.kind === "refused");

test("controle: o simulador recusa o que está fora do formato do protocolo, com o código e o porquê", async () => {
  const { ws, got, closed } = await tab();
  const next = async (what: string) => {
    const n = got.length;
    await until(() => got.length > n, what);
    return got[got.length - 1] as (typeof got)[number];
  };
  const json = new TextEncoder().encode('{"led":true}');

  // positive control: a valid DATA is taken (ACK of the relay), so the refusals below are the frames' own
  ws.send(raw(T.DATA, F.TEXT, 1, json));
  assert.deepEqual(await next("ACK do DATA válido"), { type: T.ACK, id: 1, level: 1 });

  // STATE comes only from the device
  ws.send(raw(T.DATA, F.TEXT | F.STATE, 2, json));
  assert.deepEqual(await next("ERROR do STATE"), { type: T.ERROR, id: 2, code: 4400 });
  assert.match(lastRefusal()?.text ?? "", /flag STATE \(0x10\), que só vem do dispositivo/);

  // shorter than the header
  ws.send(new Uint8Array([0x20, 0, 0, 0, 1]));
  assert.deepEqual(await next("ERROR do quadro curto"), { type: T.ERROR, id: 0, code: 4400 });
  assert.match(lastRefusal()?.text ?? "", /quadro de 5 B: o cabeçalho do devui-web.1 tem 8 B/);

  // an id that does not grow
  ws.send(raw(T.DATA, F.TEXT, 2, json));
  assert.deepEqual(await next("ERROR do id repetido"), { type: T.ERROR, id: 2, code: 4400 });
  assert.match(lastRefusal()?.text ?? "", /id 2 de DATA não é maior que o último \(2\)/);

  // a frame of the relay's, from the tab
  ws.send(raw(T.WELCOME, 0, 3));
  assert.deepEqual(await next("ERROR do WELCOME da aba"), { type: T.ERROR, id: 3, code: 4400 });
  assert.match(lastRefusal()?.text ?? "", /WELCOME \(0x70\) só vai do relay para a aba/);

  // the device field on a device's page
  ws.send(raw(T.DATA, F.TEXT, 4, json, 2));
  assert.deepEqual(await next("ERROR do device 2"), { type: T.ERROR, id: 4, code: 4400 });

  // a TOKEN whose TLV is cut
  ws.send(raw(T.TOKEN, 0, 5, new Uint8Array([0x7c, 10, 0, 1, 2])));
  assert.deepEqual(await next("ERROR do TLV cortado"), { type: T.ERROR, id: 5, code: 4400 });
  assert.match(lastRefusal()?.text ?? "", /TLV cortado/);

  // a frame above the device's MAX_RX_FRAME (1,024 B)
  ws.send(raw(T.DATA, 0, 6, new Uint8Array(1100)));
  assert.deepEqual(await next("ERROR do quadro grande"), { type: T.ERROR, id: 6, code: 4413 });

  // a message in pieces above its MAX_RX_MSG (4,096 B): 4413 at the piece that passes it, the rest dropped silently
  for (let i = 0; i < 4; i++) ws.send(raw(T.DATA, F.MORE, 7, new Uint8Array(1000)));
  ws.send(raw(T.DATA, F.MORE, 7, new Uint8Array(1000)));
  assert.deepEqual(await next("ERROR da mensagem grande"), { type: T.ERROR, id: 7, code: 4413 });
  const n = got.length;
  ws.send(raw(T.DATA, 0, 7, new Uint8Array(10)));
  ws.send(raw(T.PING, 0, 0));
  await until(() => got.some((g, i) => i >= n && g.type === T.PONG), "PONG");
  assert.deepEqual(got.slice(n), [{ type: T.PONG, id: 0 }], "the last piece is dropped: no ERROR, no ACK");

  // the connection is still up: a valid DATA after all that is taken
  ws.send(raw(T.DATA, F.TEXT, 8, json));
  assert.deepEqual(await next("ACK depois das recusas"), { type: T.ACK, id: 8, level: 1 });

  // a text message: the protocol is binary; the relay closes with 1003
  ws.send("oi");
  await until(() => closed() !== null, "o fechamento");
  assert.equal(closed(), 1003);
  assert.match(lastRefusal()?.text ?? "", /mensagem de texto no WebSocket/);
});

test("controle: o portal do simulador recusa a mensagem da porta fora da forma, e responde a que está nela", async () => {
  const log: { text: string; refused: boolean }[] = [];
  const portal = createPortal({
    labelOrigin: sim.label,
    store: { get: () => undefined, set() {}, delete() {}, keys: () => [] },
    token: async () => ({ token: "a.b.c" }),
    log: (text, refused) => log.push({ text, refused }),
  });
  portals.push(portal); // its port closes in after(), even when an assertion fails here
  let port: MessagePort | null = null;
  const frame = { postMessage: (_d: unknown, _t: string, tr: unknown[] = []) => (port = tr[0] as MessagePort) };
  portal.onMessage({ source: frame, origin: "null", data: { type: "devui:hello", v: 1, extra: 1 } }, frame);
  assert.equal(port, null, "a hello with a field more gets no port");
  assert.match(log.at(-1)?.text ?? "", /devui:hello fora da forma \(campo a mais: extra\)/);
  portal.onMessage({ source: frame, origin: "null", data: { type: "devui:hello", v: 1 } }, frame);
  assert.ok(port, "the hello in shape gets the port");
  const p = port as MessagePort;
  ports.push(p);
  const answers: unknown[] = [];
  p.addEventListener("message", (e) => answers.push((e as MessageEvent).data));
  p.start();
  p.postMessage({ type: "devui:presence", on: false });
  p.postMessage({ type: "devui:token", id: 7, extra: true });
  p.postMessage({ type: "devui:token", id: 8 });
  await until(() => answers.length > 0, "a resposta do token");
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(answers, [{ type: "devui:token", id: 8, token: "a.b.c", locale: null, theme: null, time_zone: null }], "only the one in shape is answered");
  assert.ok(log.some((e) => e.refused && /devui:token fora da forma \(campo a mais: extra\)/.test(e.text)));
  assert.ok(log.some((e) => e.refused && /devui:presence fora da forma \(campo a mais: on\)/.test(e.text)));
  p.close();
  portal.reset();
});

test("T20.2 da P82: o portal do simulador responde o devui:db na hora com indisponivel (o banco é da nuvem)", async () => {
  const log: { text: string; refused: boolean }[] = [];
  const portal = createPortal({
    labelOrigin: sim.label,
    store: { get: () => undefined, set() {}, delete() {}, keys: () => [] },
    token: async () => ({ token: "a.b.c" }),
    log: (text, refused) => log.push({ text, refused }),
  });
  portals.push(portal);
  let port: MessagePort | null = null;
  const frame = { postMessage: (_d: unknown, _t: string, tr: unknown[] = []) => (port = tr[0] as MessagePort) };
  portal.onMessage({ source: frame, origin: "null", data: { type: "devui:hello", v: 1 } }, frame);
  const p = port as unknown as MessagePort;
  ports.push(p);
  const answers: unknown[] = [];
  p.addEventListener("message", (e) => answers.push((e as MessageEvent).data));
  p.start();
  p.postMessage({ type: "devui:db", v: 1, id: 5, scope: "device", query: { op: "find", table: "creditos" } });
  await until(() => answers.length > 0, "a resposta do banco");
  assert.deepEqual(answers, [
    { type: "devui:db", id: 5, status: 503, body: { error: "indisponivel", why: "o simulador não tem o banco simples: ele é da nuvem (portal de verdade)" } },
  ]);
  // os arquivos do dispositivo (spec §13n) também são da nuvem: a mesma resposta na hora
  p.postMessage({ type: "devui:files", v: 1, id: 6, op: "list" });
  await until(() => answers.length > 1, "a resposta dos arquivos");
  assert.deepEqual(answers[1], {
    type: "devui:files", id: 6, status: 503,
    body: { error: "indisponivel", why: "o simulador não tem os arquivos do dispositivo: eles são da nuvem (portal de verdade)" },
  });
  p.close();
  portal.reset();
});

// F3 T14.7 (Q8, decision of 30/10): the frame opens no window of its own, as in the cloud; the lib asks the portal
// (`devui:link`), and the simulator's portal checks it as the portal does and shows a confirmation.
test("o sandbox do simulador é o da nuvem desde a Q8: sem allow-popups no bundle nem na moldura", async () => {
  const r = await fetch(sim.frameUrl);
  await r.arrayBuffer();
  const csp = r.headers.get("content-security-policy") ?? "";
  assert.match(csp, /^sandbox allow-scripts/);
  assert.doesNotMatch(csp, /allow-popups|allow-same-origin|allow-top-navigation/, csp);
  const html = await (await fetch(sim.portal)).text();
  const attr = /<iframe id="moldura"[^>]*sandbox="([^"]*)"/.exec(html)?.[1];
  assert.ok(attr, "the frame's sandbox attribute");
  assert.equal(`sandbox ${attr}`, csp, "the frame's attribute and the bundle's CSP are the same sandbox");
});

test("o portal do simulador: devui:link na forma exata vai à confirmação, um por vez, só com gesto, e com pausa", async () => {
  const log: { text: string; refused: boolean }[] = [];
  const asked: string[] = [];
  let answer: ((open: boolean) => void) | null = null;
  let active: boolean | undefined = true;
  let now = 100_000;
  const portal = createPortal({
    labelOrigin: "http://localhost:8787",
    store: { get: () => undefined, set() {}, delete() {}, keys: () => [] },
    token: async () => ({ token: "a.b.c" }),
    log: (text, refused) => log.push({ text, refused }),
    link: (url, done) => {
      asked.push(url);
      answer = done;
    },
    active: () => active,
    now: () => now,
  });
  portals.push(portal);
  let port: MessagePort | null = null;
  const frame = { postMessage: (_d: unknown, _t: string, tr: unknown[] = []) => (port = tr[0] as MessagePort) };
  portal.onMessage({ source: frame, origin: "null", data: { type: "devui:hello", v: 1 } }, frame);
  const p = port as unknown as MessagePort;
  ports.push(p);
  const send = async (m: unknown) => {
    const n = log.length;
    p.postMessage(m);
    await until(() => log.length > n, "o registro do portal");
    return log.at(-1) as { text: string; refused: boolean };
  };
  // out of shape or of the rule: refused, nothing asked
  for (const [m, why] of [
    [{ type: "devui:link", v: 1, url: "https://exemplo.com/", x: 1 }, /campo a mais: x/],
    [{ type: "devui:link", v: 2, url: "https://exemplo.com/" }, /v = 2/],
    [{ type: "devui:link", v: 1, url: "javascript:alert(1)" }, /http/],
    [{ type: "devui:link", v: 1, url: "blob:null/1" }, /http/],
    [{ type: "devui:link", v: 1, url: "https://u:s@exemplo.com/" }, /usuário/],
    [{ type: "devui:link", v: 1, url: `https://exemplo.com/${"x".repeat(2048)}` }, /2048/],
    [{ type: "devui:link", v: 1, url: "http://localhost:8787/_t/x/" }, /host da UI/],
    [{ type: "devui:link", v: 1, url: "http://localhost.:9/" }, /host da UI/],
    [{ type: "devui:link", v: 1, url: 7 }, /url/],
  ] as const) {
    const l = await send(m);
    assert.ok(l.refused && why.test(l.text), `${JSON.stringify(m).slice(0, 60)}: ${l.text}`);
  }
  assert.deepEqual(asked, []);
  // in shape, with the user's gesture: the confirmation; another while it is shown is dropped
  assert.equal((await send({ type: "devui:link", v: 1, url: "https://exemplo.com/manual" })).refused, false);
  assert.deepEqual(asked, ["https://exemplo.com/manual"]);
  assert.match((await send({ type: "devui:link", v: 1, url: "https://exemplo.com/outro" })).text, /já há uma confirmação/);
  (answer as unknown as (o: boolean) => void)(false);
  // asked again at once, in the pause after the answer: dropped
  assert.match((await send({ type: "devui:link", v: 1, url: "https://exemplo.com/de-novo" })).text, /pausa/);
  now += 5_000;
  // with no gesture of the user (a timer): dropped
  active = false;
  assert.match((await send({ type: "devui:link", v: 1, url: "https://exemplo.com/sozinho" })).text, /gesto/);
  active = undefined; // an engine without navigator.userActivation: only the pause
  await send({ type: "devui:link", v: 1, url: "https://exemplo.com/ajuda" });
  assert.deepEqual(asked, ["https://exemplo.com/manual", "https://exemplo.com/ajuda"]);
  p.close();
  portal.reset();
});

// The simulator's own HTTP and WebSocket server (sim/ws.ts, sim/server.ts), with raw sockets: what a browser never
// sends, but a hostile page, another site or a broken client may.

/** A raw TCP client of the simulator: `out` holds every byte the server sent, `ended` once it closed. */
function rawClient(): Promise<{ s: Socket; out: () => Buffer; ended: () => boolean }> {
  const { port } = new URL(sim.portal);
  return new Promise((ok) => {
    const parts: Buffer[] = [];
    let ended = false;
    const s = tcp({ host: "127.0.0.1", port: Number(port) }, () => ok({ s, out: () => Buffer.concat(parts), ended: () => ended }));
    s.on("data", (d) => parts.push(d));
    s.on("close", () => (ended = true));
    s.on("error", () => (ended = true));
  });
}

/** A client's WebSocket frame, masked unless `masked` is false, with `fin` and `op` as given. */
function wsFrame(op: number, payload: Uint8Array, fin = true, masked = true): Buffer {
  const n = payload.length;
  const head = n < 126 ? [n] : n < 65536 ? [126, n >> 8, n & 0xff] : [127, 0, 0, 0, 0, (n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
  const mask = masked ? [0x12, 0x34, 0x56, 0x78] : [];
  const body = Buffer.from(payload.map((b, i) => (masked ? b ^ (mask[i & 3] as number) : b)));
  return Buffer.concat([Buffer.from([(fin ? 0x80 : 0) | op, (masked ? 0x80 : 0) | (head[0] as number), ...head.slice(1), ...mask]), body]);
}

const UPGRADE = "Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n" +
  "Sec-WebSocket-Protocol: devui-web.1\r\n";

/** A WebSocket opened by hand on the label's origin, with a ticket; resolves after the 101 and the WELCOME. */
async function rawTab() {
  const { token } = (await (await fetch(`${sim.portal}_sim/token`, { method: "POST" })).json()) as { token: string };
  const r = await fetch(`${sim.label}/_devui/ticket`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) });
  const { ticket } = (await r.json()) as { ticket: string };
  const c = await rawClient();
  c.s.write(`GET /_devui/ws?t=${encodeURIComponent(ticket)} HTTP/1.1\r\nHost: ${new URL(sim.label).host}\r\n${UPGRADE}\r\n`);
  const start = (): number => c.out().indexOf("\r\n\r\n") + 4;
  /** The server's frames after the 101: [op, payload]. */
  const frames = (): [number, Buffer][] => {
    const b = c.out().subarray(start());
    const fs: [number, Buffer][] = [];
    for (let at = 0; at + 2 <= b.length;) {
      let len = (b[at + 1] as number) & 0x7f;
      let h = 2;
      if (len === 126) [len, h] = [b.readUInt16BE(at + 2), 4];
      else if (len === 127) [len, h] = [Number(b.readBigUInt64BE(at + 2)), 10];
      if (at + h + len > b.length) break;
      fs.push([(b[at] as number) & 0x0f, b.subarray(at + h, at + h + len)]);
      at += h + len;
    }
    return fs;
  };
  await until(() => start() > 3 && frames().length > 0, "o 101 e o WELCOME");
  assert.match(c.out().toString("latin1"), /^HTTP\/1\.1 101 /);
  const closeCode = (): number | null => {
    const f = frames().find(([op]) => op === 8);
    return f ? f[1].readUInt16BE(0) : null;
  };
  return { ...c, frames, closeCode };
}

const devuiIds = (fs: [number, Buffer][], type: number): number[] =>
  fs.filter(([op, p]) => op === 2 && p[0] === type).map(([, p]) => p.readUInt32LE(4));

test("ws: uma mensagem binária em fragmentos é remontada; máscara e tamanhos de 7, 16 e 64 bits", async () => {
  const c = await rawTab();
  const msg = raw(T.DATA, F.TEXT, 1, new TextEncoder().encode('{"led":false}'));
  c.s.write(Buffer.concat([wsFrame(2, msg.subarray(0, 5), false), wsFrame(9, new Uint8Array([1, 2])), wsFrame(0, msg.subarray(5), true)]));
  await until(() => devuiIds(c.frames(), T.ACK).includes(1), "o ACK do DATA em fragmentos (com um PING no meio)");
  assert.ok(c.frames().some(([op, p]) => op === 10 && p.equals(Buffer.from([1, 2]))), "PONG com o payload do PING");
  // the 16-bit length (1,100 B: above MAX_RX_FRAME, 4413) and the 64-bit one (80,000 B: above the server's cap, 1009)
  c.s.write(wsFrame(2, raw(T.DATA, 0, 2, new Uint8Array(1092))));
  await until(() => devuiIds(c.frames(), T.ERROR).includes(2), "o ERROR 4413");
  c.s.write(wsFrame(2, new Uint8Array(80_000)));
  await until(() => c.closeCode() !== null, "o fechamento");
  assert.equal(c.closeCode(), 1009);
  c.s.destroy();
});

test("ws: o que a RFC 6455 proíbe fecha com 1002, sem derrubar o simulador", async () => {
  // a client's frame without the mask
  let c = await rawTab();
  c.s.write(wsFrame(2, raw(T.PING, 0, 0), true, false));
  await until(() => c.closeCode() !== null, "1002 do quadro sem máscara");
  assert.equal(c.closeCode(), 1002);
  c.s.destroy();
  // a new data message in the middle of a fragmented one
  c = await rawTab();
  const m = raw(T.DATA, 0, 1, new Uint8Array(4));
  c.s.write(Buffer.concat([wsFrame(2, m.subarray(0, 4), false), wsFrame(2, raw(T.DATA, 0, 2, new Uint8Array(4)))]));
  await until(() => c.closeCode() !== null, "1002 da mensagem nova no meio de uma fragmentada");
  assert.equal(c.closeCode(), 1002);
  assert.deepEqual(devuiIds(c.frames(), T.ACK), [], "nothing of it reaches the device");
  c.s.destroy();
  // a fragmented control frame, and one above 125 B
  for (const f of [wsFrame(9, new Uint8Array(2), false), wsFrame(9, new Uint8Array(126))]) {
    c = await rawTab();
    c.s.write(f);
    await until(() => c.closeCode() !== null, "1002 do quadro de controle fora da forma");
    assert.equal(c.closeCode(), 1002);
    c.s.destroy();
  }
  // a close with a code that never goes on the wire (1005), and one with a 1-byte payload: 1002
  for (const p of [[0x03, 0xed], [0x03]]) {
    c = await rawTab();
    c.s.write(wsFrame(8, new Uint8Array(p)));
    await until(() => c.closeCode() !== null, "1002 do close fora da forma");
    assert.equal(c.closeCode(), 1002);
    c.s.destroy();
  }
  assert.equal((await fetch(sim.portal)).status, 200, "the simulator is still up");
});

test("ws: depois do close, nada mais da aba chega ao dispositivo", async () => {
  const c = await rawTab();
  const before = sim.log.length;
  // the close and a DATA in the same TCP segment, and another DATA after the close came back
  c.s.write(Buffer.concat([wsFrame(8, new Uint8Array([0x03, 0xe8])), wsFrame(2, raw(T.DATA, F.TEXT, 1, new TextEncoder().encode('"depois-do-close"')))]));
  await until(() => c.closeCode() !== null, "o close de volta");
  c.s.write(wsFrame(2, raw(T.DATA, F.TEXT, 2, new TextEncoder().encode('"depois-do-close"'))));
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(!sim.log.slice(before).some((e) => e.text.includes("depois-do-close")), "a DATA after the close was taken");
  c.s.destroy();
});

test("http: o servidor só atende os nomes do loopback, e o painel só aceita JSON (rebinding de DNS, CSRF)", async () => {
  const get = async (head: string): Promise<string> => {
    const c = await rawClient();
    c.s.write(head);
    await until(() => c.ended() || c.out().includes("\r\n\r\n"), "a resposta");
    c.s.destroy();
    return c.out().toString("latin1");
  };
  // positive control: the portal's name answers
  assert.match(await get(`GET / HTTP/1.1\r\nHost: ${new URL(sim.portal).host}\r\n\r\n`), /^HTTP\/1\.1 200 /);
  // another name pointed at 127.0.0.1 (DNS rebinding) reads neither the portal nor its events, nor opens the channel
  assert.match(await get("GET /_sim/events HTTP/1.1\r\nHost: evil.test\r\n\r\n"), /^HTTP\/1\.1 403 /);
  assert.match(await get("GET / HTTP/1.1\r\nHost: evil.test:8787\r\n\r\n"), /^HTTP\/1\.1 403 /);
  assert.match(await get("GET /_devui/env HTTP/1.1\r\nHost: localhost.evil.test\r\n\r\n"), /^HTTP\/1\.1 403 /);
  assert.match(await get(`GET /_devui/ws?d=x&t=sim HTTP/1.1\r\nHost: evil.test\r\n${UPGRADE}\r\n`), /^HTTP\/1\.1 403 /);
  // an upgrade whose target does not parse as a URL: refused, and the simulator stays up
  assert.match(await get(`GET http://[ HTTP/1.1\r\nHost: localhost\r\n${UPGRADE}\r\n`), /^HTTP\/1\.1 4\d\d /);
  assert.equal((await fetch(sim.portal)).status, 200, "the simulator is still up");
  // a form of another site posts text/plain with no preflight: the panel takes only application/json
  const before = sim.device.online;
  const r = await fetch(`${sim.portal}_sim/control`, { method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify({ op: "online", on: !before }) });
  assert.equal(r.status, 415);
  await r.body?.cancel();
  assert.equal(sim.device.online, before);
});

test("http: o servidor de arquivos do bundle não sai da pasta do bundle", async () => {
  for (const p of ["..%2f..%2fpackage.json", "..%2F..%2Fpackage.json", "..%5c..%5cpackage.json", "%2e%2e/%2e%2e/package.json", "..%2fserver.ts"]) {
    const r = await fetch(`${sim.frameUrl}${p}`);
    assert.equal(r.status, 404, p);
    await r.body?.cancel();
  }
  // positive control: a file of the bundle opens
  const ok = await fetch(`${sim.frameUrl}app.js`);
  assert.equal(ok.status, 200);
  await ok.body?.cancel();
});

test("controle: a cauda de uma mensagem recusada acaba no último pedaço; o mesmo id depois dela é 4400", async () => {
  const { ws, got } = await tab();
  const next = async (what: string) => {
    const n = got.length;
    await until(() => got.length > n, what);
    return got[got.length - 1] as (typeof got)[number];
  };
  for (let i = 0; i < 4; i++) ws.send(raw(T.DATA, F.MORE, 1, new Uint8Array(1000)));
  ws.send(raw(T.DATA, 0, 1, new Uint8Array(1000))); // the last piece passes MAX_RX_MSG: 4413, and the message is over
  assert.deepEqual(await next("4413 no último pedaço"), { type: T.ERROR, id: 1, code: 4413 });
  ws.send(raw(T.DATA, 0, 1, new Uint8Array(10))); // the same id again, out of any message: §3.3
  assert.deepEqual(await next("4400 do id repetido"), { type: T.ERROR, id: 1, code: 4400 });
  ws.close();
});

test("o pacote thingface-ui abre pela versão exata e pelo @1, com os bytes do pacote e o tipo da nuvem; o resto é 404", async () => {
  const get = (p: string) => fetch(`${sim.label}/_devui/lib/${p}`);
  const exact = await get("thingface-ui@1.0.0/thingface-tokens.css");
  assert.equal(exact.status, 200);
  assert.equal(exact.headers.get("content-type"), "text/css; charset=utf-8");
  assert.equal(exact.headers.get("access-control-allow-origin"), "*"); // a font of an opaque origin is asked with CORS
  const css = await exact.text();
  assert.match(css, /--tf-accent: #f2a93b/);
  assert.equal(await (await get("thingface-ui@1/thingface-tokens.css")).text(), css);
  const ui = async (v: string) => (await get(`thingface-ui@${v}/thingface-ui.css`)).text();
  assert.equal(await ui("1"), await ui("1.0.1"), "o @1 é a versão mais nova");
  assert.notEqual(await ui("1.0.0"), await ui("1.0.1"), "a 1.0.0 fica como saiu");
  const fonts = await (await get("thingface-ui@1/thingface-fonts.css")).text();
  const files = [...fonts.matchAll(/url\("([^"]+)"\)/g)].map((m) => m[1] as string);
  assert.equal(files.length, 4);
  for (const f of files) {
    const r = await get(`thingface-ui@1/${f}`);
    assert.deepEqual([r.status, r.headers.get("content-type"), Buffer.from(await r.arrayBuffer()).subarray(0, 4).toString()], [200, "font/woff2", "wOF2"], f);
  }
  for (const p of ["thingface-ui@2/thingface-tokens.css", "thingface-ui@1.0/thingface-tokens.css", "thingface-ui@1/nada.css", "thingface-ui@1/THINGFACE-tokens.css", "thingface-ui/x.css",
    "thingface-ui@1/..%2f..%2fserver.ts", "uplot@1.6.32/uPlot.min.css"]) {
    const r = await get(p);
    assert.equal(r.status, 404, p);
    await r.body?.cancel();
  }
});

test("o @1 é a versão 1 mais nova, em número e não em texto", () => {
  const dir = mkdtempSync(join(tmpdir(), "devui-lib-"));
  for (const v of ["1.9.0", "1.10.0", "1.10.2", "10.0.0"]) {
    mkdirSync(join(dir, `a@${v}`));
    writeFileSync(join(dir, `a@${v}`, "x.css"), v);
  }
  assert.equal(libFile("/_devui/lib/a@1/x.css", dir), join(dir, "a@1.10.2", "x.css"));
  assert.equal(libFile("/_devui/lib/a@10/x.css", dir), join(dir, "a@10.0.0", "x.css"));
  assert.equal(libFile("/_devui/lib/a@2/x.css", dir), null);
  rmSync(dir, { recursive: true });
});
