// Whether the person sees the page (src/visible.ts; proposal of 26/12/2026; spec §13r): the lib's side alone, through
// connect(), and the simulator's portal.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createVisible } from "../src/visible.ts";
import { connect, visible as pageVisible, type DocLike, type PortLike, type Visible, type WindowLike } from "../src/v1.ts";
import { createPortal } from "../sim/portal-core.js";
import { FakeWS, tick, tlvs, u8 } from "./fake.ts";

/** A port whose other end is the test: `host(m)` is the host talking. */
function fakePort() {
  const fns = new Set<(ev: { data: unknown }) => void>();
  const port: PortLike = {
    postMessage: () => assert.fail("the lib never talks of it"),
    addEventListener: (_t, f) => void fns.add(f),
    removeEventListener: (_t, f) => void fns.delete(f),
  };
  const host = (m: unknown): void => [...fns].forEach((f) => f({ data: m }));
  return { port, host, say: (visible: boolean) => host({ type: "devui:visible", v: 1, visible }) };
}

/** The page's document: `set` changes `hidden` and fires `visibilitychange`. */
function page(hidden = false) {
  const fns = new Set<() => void>();
  const doc: DocLike = { hidden, addEventListener: (t, f) => void (t === "visibilitychange" && fns.add(f)), removeEventListener() {} };
  return { doc, set: (h: boolean) => ((doc.hidden = h), fns.forEach((f) => f())) };
}

function made(doc?: DocLike): { v: Visible; attach: (p: PortLike) => void; heard: boolean[] } {
  const [v, attach] = createVisible(doc, (fn, on) => fn(on));
  const heard: boolean[] = [];
  v.on((on) => heard.push(on));
  return { v, attach, heard };
}

test("visível: sem mensagem, segue só o document.hidden, desde antes do connect()", () => {
  const pg = page();
  const { v, attach, heard } = made(pg.doc);
  assert.equal(v.current, true);
  pg.set(true);
  assert.equal(v.current, false);
  attach(fakePort().port);
  assert.equal(v.current, false, "the port says nothing of the browser's tab");
  pg.set(false);
  assert.deepEqual([v.current, heard], [true, [false, true]]);
  assert.equal(made(page(true).doc).v.current, false, "a page that opens in a hidden tab");
});

test("visível: um valor só, do hospedeiro e do navegador, e o aviso só quando ele muda", () => {
  const pg = page();
  const { v, attach, heard } = made(pg.doc);
  const p = fakePort();
  attach(p.port);
  p.say(true);
  assert.deepEqual(heard, [], "it already was");
  p.say(false);
  p.say(false);
  pg.set(true);
  p.say(true);
  assert.deepEqual([v.current, heard], [false, [false]], "in sight for the host, in a hidden tab");
  pg.set(false);
  assert.deepEqual([v.current, heard], [true, [false, true]]);
});

test("visível: quem se desligou não ouve mais", () => {
  const { v, attach } = made();
  const p = fakePort();
  attach(p.port);
  const heard: boolean[] = [];
  const off = v.on((on) => heard.push(on));
  p.say(false);
  off();
  p.say(true);
  assert.deepEqual([v.current, heard], [true, [false]]);
});

test("visível: a mensagem fora da forma é ignorada", () => {
  const { v, attach, heard } = made();
  const p = fakePort();
  attach(p.port);
  const ok = { type: "devui:visible", v: 1, visible: false };
  for (const m of [null, "devui:visible", 1, { ...ok, type: "devui:route" }, { ...ok, v: 2 }, { ...ok, v: "1" }, { ...ok, visible: 0 }, { ...ok, visible: null },
    { ...ok, extra: 1 }, { type: "devui:visible", v: 1 }, { type: "devui:visible", visible: false }]) p.host(m);
  assert.deepEqual([v.current, heard], [true, []]);
  p.host(ok);
  assert.deepEqual([v.current, heard], [false, [false]]);
});

test("visível: a porta nova começa à vista, e a anterior não manda mais", () => {
  const { v, attach, heard } = made();
  const a = fakePort();
  attach(a.port);
  a.say(false);
  const b = fakePort();
  attach(b.port);
  assert.deepEqual([v.current, heard], [true, [false, true]], "a host that says nothing never leaves the page paused");
  a.say(false);
  assert.equal(v.current, true, "the port before");
  b.say(false);
  assert.equal(v.current, false);
});

test("visível: o módulo usa o document da página, e um ouvinte que lança não cala o seguinte", async () => {
  assert.equal(pageVisible.current, true, "no document in Node: it loads, and is in sight");
  const g = globalThis as { document?: DocLike; reportError?: (e: unknown) => void };
  const had = g.reportError;
  const pg = page(true);
  const errors: unknown[] = [];
  g.document = pg.doc;
  g.reportError = (e) => void errors.push(e);
  try {
    const url = "../src/v1.ts?visible";
    const { visible } = (await import(url)) as typeof import("../src/v1.ts");
    assert.equal(visible.current, false);
    const heard: boolean[] = [];
    visible.on(() => { throw new Error("the page's"); });
    visible.on((on) => heard.push(on));
    pg.set(false);
    assert.deepEqual([heard, errors.length], [[true], 1]);
  } finally {
    delete g.document;
    if (had) g.reportError = had;
    else delete g.reportError;
  }
});

test("visível: pelo connect(), na ponte do aplicativo com o canal pronto, a página já sabe antes do canal; o toque a mostra", async () => {
  const win = { addEventListener() {}, removeEventListener() {} } as unknown as WindowLike;
  win.parent = win;
  const host = (m: unknown): void => win.devuiHost?.(JSON.stringify(m));
  let atOpen: boolean | undefined;
  win.ReactNativeWebView = {
    postMessage(t) {
      const m = JSON.parse(t) as Record<string, unknown>;
      if (m.type === "devui:hello") {
        host({ type: "devui:port" });
        host({ type: "devui:vault", v: 1 });
        host({ type: "devui:user", locale: "pt-BR", theme: "dark", time_zone: "UTC" });
        host({ type: "devui:route", v: 1, seen: 0, route: "/" });
        host({ type: "devui:visible", v: 1, visible: false });
      } else if (m.type === "devui:open") {
        atOpen = pageVisible.current;
        const body = tlvs([0x60, u8(1)], [0x77, u8(1)], [0x61, new Uint8Array(8)], [0x78, u8(1)]);
        const frame = new Uint8Array(8 + body.length);
        frame[0] = 0x70;
        frame[4] = 1;
        frame.set(body, 8);
        setTimeout(() => {
          host({ type: "devui:opened" });
          host({ type: "devui:frame", b64: Buffer.from(frame).toString("base64") });
        }, 0);
      }
    },
  };
  const heard: boolean[] = [];
  const off = pageVisible.on((on) => heard.push(on));
  const d = await connect({
    url: "wss://x.test/_devui/ws",
    WebSocket: FakeWS,
    window: win,
    welcomeMs: 1000,
    fetch: async () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ mode: "cloud", portalOrigins: [] }) }),
  });
  try {
    assert.deepEqual([atOpen, d.state], [false, "online"], "out of sight, the channel opens as ever");
    host({ type: "devui:visible", v: 1, visible: true });
    assert.deepEqual([pageVisible.current, heard], [true, [false, true]]);
  } finally {
    off();
    d.close();
  }
});

test("visível: o portal do simulador só fala depois do primeiro uso, e então a cada troca e a cada hello, depois da rota", async () => {
  const portal = createPortal({
    labelOrigin: "http://localhost:1",
    store: { get: () => undefined, set() {}, delete() {}, keys: () => [] },
    token: async () => ({ token: "a.b.c" }),
    log() {},
    routes: { open: (post) => post({ type: "devui:route", v: 1, seen: 0, route: "/a" }), receive() {} },
  });
  const ports: MessagePort[] = [];
  const heard: unknown[][] = [];
  const frame = {
    postMessage(_d: unknown, _t: string, tr: unknown[] = []) {
      const p = tr[0] as MessagePort;
      const mine: unknown[] = [];
      ports.push(p);
      heard.push(mine);
      p.addEventListener("message", (e) => {
        const m = (e as MessageEvent).data as { type: string; visible?: boolean };
        mine.push(m.type === "devui:visible" ? m : m.type);
      });
      p.start();
    },
  };
  const hello = (): void => portal.onMessage({ source: frame, origin: "null", data: { type: "devui:hello", v: 1 } }, frame);
  const says = (visible: boolean) => ({ type: "devui:visible", v: 1, visible });
  try {
    hello();
    await tick(20);
    assert.deepEqual(heard, [["devui:route"]]);
    portal.visible(false);
    await tick(20);
    assert.deepEqual(heard, [["devui:route", says(false)]]);
    hello();
    portal.visible(true);
    await tick(20);
    assert.deepEqual(heard[1], ["devui:route", says(false), says(true)]);
  } finally {
    for (const p of ports) p.close();
    portal.reset();
  }
});
