// The app's transport (spec §12.1, "O transporte do aplicativo"; the mobile app, M2.2): the page is the main document
// of the app's WebView, so there is no parent window nor MessageChannel. The lib says `devui:hello` through the
// WebView's bridge (`window.ReactNativeWebView.postMessage(text)`), the host answers `devui:port` by calling
// `window.devuiHost(text)`, and from then on the bridge is the port: the same messages, as JSON texts, with the bytes
// of a `devui:frame` (the vault mode) in base64.

import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { connect, type ConnectOptions, type WindowLike } from "../src/v1.ts";
import { FakeWS, last, tick, tlvs, u8 } from "./fake.ts";

const TOKEN = "eyJh.eyJi.c2ln";
const welcome = () => tlvs([0x60, u8(1)], [0x77, u8(1)], [0x61, new Uint8Array(8)], [0x78, u8(1)]);

type Answer = { status: number; body: unknown };

function http(env: unknown = { mode: "cloud", portalOrigins: ["https://app.thingface.test"] }) {
  const calls: { url: string; body: string | undefined }[] = [];
  const fetch: NonNullable<ConnectOptions["fetch"]> = async (url, init) => {
    calls.push({ url, body: init.body });
    const a: Answer = url === "/_devui/env" ? { status: 200, body: env } : { status: 200, body: { ticket: "T-app", expires_in_s: 30 } };
    return { ok: true, status: a.status, headers: { get: () => null }, json: async () => a.body };
  };
  return { fetch, calls };
}

/** The page's window as the main document of the app's WebView: it is its own parent, and the bridge records the texts
 * the lib posts. `host(m)` is the app answering (the JSON text given to `window.devuiHost`). */
function webview(o: { bridge?: boolean; parent?: unknown } = {}) {
  const posted: string[] = [];
  const win = {
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  } as unknown as WindowLike & { devuiHost?: (text: string) => void; ReactNativeWebView?: { postMessage(text: string): void } };
  win.parent = o.parent ?? win;
  if (o.bridge !== false) win.ReactNativeWebView = { postMessage: (text: string) => void posted.push(text) };
  const msgs = () => posted.map((t) => JSON.parse(t) as Record<string, unknown>);
  const host = (m: unknown) => win.devuiHost?.(typeof m === "string" ? m : JSON.stringify(m));
  return { win, posted, msgs, host };
}

function opts(o: Partial<ConnectOptions>): ConnectOptions {
  return { url: "wss://rotulo.conteudo.test/_devui/ws", WebSocket: FakeWS, random: () => 0, welcomeMs: 1000, ...o };
}

async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i++) await tick(5);
  assert.ok(cond(), what);
}

/** The app's side: answers the hello with the port and each `devui:token` with the token. */
async function hosted(w: ReturnType<typeof webview>, extra: Partial<ConnectOptions> = {}) {
  FakeWS.greet = (ws) => ws.push(0x70, 0, 1, welcome());
  const h = http();
  const p = connect(opts({ fetch: h.fetch, window: w.win, ...extra }));
  await until(() => w.posted.length > 0, "devui:hello");
  w.host({ type: "devui:port" });
  await until(() => w.msgs().some((m) => m.type === "devui:token"), "devui:token");
  const ask = w.msgs().find((m) => m.type === "devui:token") as { id: number };
  w.host({ type: "devui:token", id: ask.id, token: TOKEN, locale: "pt-BR", theme: "dark", time_zone: "America/Sao_Paulo" });
  return { d: await p, h };
}

test.afterEach(() => {
  FakeWS.greet = null;
});

test("M2.2: no WebView do app, o hello vai pela ponte, a porta é a ponte, e o token chega por ela", async () => {
  const w = webview();
  const before = FakeWS.all.length;
  const { d, h } = await hosted(w);
  // the first text is the hello, in its exact shape, as JSON
  assert.equal(w.posted[0], JSON.stringify({ type: "devui:hello", v: 1 }));
  assert.equal(FakeWS.all.length, before + 1);
  assert.equal(last().url, "wss://rotulo.conteudo.test/_devui/ws?t=T-app");
  assert.equal(h.calls[1]?.body, JSON.stringify({ token: TOKEN }));
  assert.equal(d.state, "online");
  assert.equal(d.user.locale, "pt-BR");
  assert.equal(d.user.theme, "dark");
  // every text the lib posts is a JSON object
  assert.ok(w.msgs().every((m) => typeof m === "object" && m !== null && typeof m.type === "string"));
  // once the port came, no more hellos
  const hellos = w.msgs().filter((m) => m.type === "devui:hello").length;
  await tick(1100);
  assert.equal(w.msgs().filter((m) => m.type === "devui:hello").length, hellos);
  d.close();
});

test("M2.2: o hello se repete até o app responder, e só o devui:port na forma exata abre a porta", async () => {
  const w = webview();
  FakeWS.greet = (ws) => ws.push(0x70, 0, 1, welcome());
  const h = http();
  const p = connect(opts({ fetch: h.fetch, window: w.win }));
  await until(() => w.posted.length > 0, "devui:hello");
  // what is not the port, in its exact shape, opens nothing: no token is asked
  for (const torto of ["nao e json", "[]", "null", "7", '{"type":"devui:port","extra":1}', '{"type":"devui:token","id":0,"token":"a.b.c"}', '{"type":"devui:user","locale":"en","theme":"dark","time_zone":"UTC"}']) w.host(torto);
  await until(() => w.msgs().filter((m) => m.type === "devui:hello").length >= 2, "the hello again, a second later");
  assert.ok(!w.msgs().some((m) => m.type === "devui:token"), "no token asked before the port");
  w.host({ type: "devui:port" });
  await until(() => w.msgs().some((m) => m.type === "devui:token"), "devui:token");
  const ask = w.msgs().find((m) => m.type === "devui:token") as { id: number };
  w.host({ type: "devui:token", id: ask.id, token: TOKEN });
  const d = await p;
  assert.equal(d.state, "online");
  d.close();
});

test("M2.2: dentro da moldura do portal, a ponte não é usada, mesmo que exista", async () => {
  const posted: [unknown, string][] = [];
  const parent = { postMessage: (m: unknown, origin: string) => posted.push([m, origin]) };
  const w = webview({ parent });
  const h = http();
  const p = connect(opts({ fetch: h.fetch, window: w.win, welcomeMs: 50 }));
  await until(() => posted.length > 0, "the hello to the parent window");
  assert.deepEqual(posted[0], [{ type: "devui:hello", v: 1 }, "https://app.thingface.test"]);
  assert.equal(w.posted.length, 0, "nothing through the bridge");
  p.catch(() => undefined);
});

test("M2.2: sem ponte e sem janela de fora, nada muda: nenhuma porta, nenhum hello", async () => {
  const w = webview({ bridge: false });
  const h = http();
  const p = connect(opts({ fetch: h.fetch, window: w.win, welcomeMs: 50 }));
  p.catch(() => undefined);
  await tick(60);
  assert.equal(w.posted.length, 0);
  assert.equal(w.win.devuiHost, undefined, "the lib installs nothing on a window with no bridge");
});

test("M2.2: o s.storage vai e volta pela ponte, com as mensagens da porta", async () => {
  const w = webview();
  const { d } = await hosted(w);
  const got = d.storage.get("tema");
  await until(() => w.msgs().some((m) => m.type === "devui:storage"), "devui:storage");
  const ask = w.msgs().find((m) => m.type === "devui:storage") as Record<string, unknown>;
  assert.deepEqual(Object.keys(ask).sort(), ["id", "key", "op", "type", "v"]);
  assert.deepEqual([ask.v, ask.op, ask.key], [1, "get", "tema"]);
  w.host({ type: "devui:storage", id: ask.id, ok: true, value: JSON.stringify({ cor: "escuro" }) });
  assert.deepEqual(await got, { cor: "escuro" });
  d.close();
});

test("M2.2: o devui:user e o devui:closed passam pela ponte", async () => {
  const w = webview();
  const { d } = await hosted(w);
  const seen: unknown[] = [];
  d.on("user", (u) => seen.push({ ...u }));
  w.host({ type: "devui:user", locale: "en", theme: "light", time_zone: "UTC" });
  await until(() => seen.length === 1, "on('user')");
  assert.equal(d.user.locale, "en");
  assert.equal(d.user.theme, "light");
  // a text that is not the exact shape changes nothing
  w.host({ type: "devui:user", locale: "pt-BR", theme: "dark", time_zone: "UTC", extra: 1 });
  await tick(20);
  assert.equal(d.user.locale, "en");
  // a revocation's close code goes to the host
  last().drop(4403);
  await until(() => w.msgs().some((m) => m.type === "devui:closed"), "devui:closed");
  assert.deepEqual(w.msgs().find((m) => m.type === "devui:closed"), { type: "devui:closed", code: 4403 });
  d.close();
});

test("22/12: a mudança de presença vai ao app pela ponte (devui:presence, só o type)", async () => {
  const w = webview();
  const { d } = await hosted(w);
  const avisos = () => w.posted.filter((x) => x.includes("devui:presence"));
  assert.deepEqual(avisos(), [], "the first WELCOME is no change");
  last().push(0x71, 0, 2, tlvs([0x7a, u8(1)], [0x78, u8(0)]));
  assert.deepEqual(avisos(), ['{"type":"devui:presence"}']);
  last().push(0x71, 0, 3, tlvs([0x7a, u8(1)], [0x78, u8(1)]));
  assert.equal(avisos().length, 2);
  d.close();
});

test("M2.2: no modo cofre, os quadros cruzam a ponte em base64", async () => {
  const w = webview();
  const h = http();
  const p = connect(opts({ fetch: h.fetch, window: w.win }));
  await until(() => w.posted.length > 0, "devui:hello");
  w.host({ type: "devui:port" });
  // the host says the vault mode first; the port becomes the channel
  w.host({ type: "devui:vault", v: 1 });
  await until(() => w.msgs().some((m) => m.type === "devui:open"), "devui:open");
  assert.deepEqual(w.msgs().find((m) => m.type === "devui:open"), { type: "devui:open", v: 1 });
  w.host({ type: "devui:opened" });
  // the WELCOME, as a frame of devui-web.1, in base64
  const corpo = welcome();
  const quadro = new Uint8Array(8 + corpo.length);
  quadro[0] = 0x70;
  new DataView(quadro.buffer).setUint32(4, 1, true);
  quadro.set(corpo, 8);
  w.host({ type: "devui:frame", b64: Buffer.from(quadro).toString("base64") });
  const d = await p;
  assert.equal(d.state, "online");
  assert.equal(h.calls.filter((c) => c.url === "/_devui/ticket").length, 0, "no ticket in the vault mode");
  // what the page sends goes as a frame in base64, never as bytes the bridge would lose
  void d.send(new Uint8Array([1, 2, 3, 250])).catch(() => undefined);
  await until(() => w.msgs().some((m) => m.type === "devui:frame"), "devui:frame");
  const saiu = w.msgs().find((m) => m.type === "devui:frame") as Record<string, unknown>;
  assert.deepEqual(Object.keys(saiu).sort(), ["b64", "type"]);
  const bytes = Buffer.from(saiu.b64 as string, "base64");
  assert.equal(bytes[0], 0x20, "a DATA frame of devui-web.1");
  assert.deepEqual([...bytes.subarray(bytes.length - 4)], [1, 2, 3, 250]);
  // a frame whose base64 does not decode is dropped, and the channel stays
  w.host({ type: "devui:frame", b64: "***" });
  await tick(20);
  assert.equal(d.state, "online");
  d.close();
});

test("M2.2: um quadro grande cruza a ponte em base64, sem estourar o teto de argumentos de uma chamada", async () => {
  const w = webview();
  const h = http();
  const p = connect(opts({ fetch: h.fetch, window: w.win, maxFrame: 400_000, maxMsg: 400_000 }));
  await until(() => w.posted.length > 0, "devui:hello");
  w.host({ type: "devui:port" });
  w.host({ type: "devui:vault", v: 1 });
  await until(() => w.msgs().some((m) => m.type === "devui:open"), "devui:open");
  w.host({ type: "devui:opened" });
  const corpo = welcome();
  const quadro = new Uint8Array(8 + corpo.length);
  quadro[0] = 0x70;
  new DataView(quadro.buffer).setUint32(4, 1, true);
  quadro.set(corpo, 8);
  w.host({ type: "devui:frame", b64: Buffer.from(quadro).toString("base64") });
  const d = await p;
  const dado = new Uint8Array(300_000).map((_, i) => i % 251);
  void d.send(dado).catch(() => undefined);
  await until(() => w.msgs().some((m) => m.type === "devui:frame"), "devui:frame");
  const saiu = w.msgs().find((m) => m.type === "devui:frame") as { b64: string };
  const bytes = Buffer.from(saiu.b64, "base64");
  assert.equal(bytes.length, 8 + dado.length);
  assert.deepEqual(new Uint8Array(bytes.subarray(8)), dado);
  d.close();
});

test("M2.2: um hospedeiro que responde dentro da chamada da ponte abre a porta do mesmo jeito", async () => {
  const w = webview();
  FakeWS.greet = (ws) => ws.push(0x70, 0, 1, welcome());
  // the host answers each text before the bridge's call returns
  w.win.ReactNativeWebView = {
    postMessage: (text: string) => {
      w.posted.push(text);
      const m = JSON.parse(text) as { type: string; id?: number };
      if (m.type === "devui:hello") w.host({ type: "devui:port" });
      if (m.type === "devui:token") w.host({ type: "devui:token", id: m.id, token: TOKEN });
    },
  };
  const d = await connect(opts({ fetch: http().fetch, window: w.win }));
  assert.equal(d.state, "online");
  assert.equal(w.msgs().filter((m) => m.type === "devui:hello").length, 1);
  d.close();
});

test("M2.2: o prazo de um connect() sem resposta não tira a função de outro connect() da página", async () => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const flush = () => new Promise((r) => setImmediate(r));
  const advance = async (ms: number): Promise<void> => {
    for (let t = 0; t < ms; t += 1000) {
      mock.timers.tick(1000);
      await flush();
    }
  };
  try {
    const w = webview();
    FakeWS.greet = (ws) => ws.push(0x70, 0, 1, welcome());
    const a = connect(opts({ fetch: http().fetch, window: w.win }));
    await flush();
    const deA = w.win.devuiHost;
    assert.equal(typeof deA, "function");
    await advance(5000);
    const b = connect(opts({ fetch: http().fetch, window: w.win }));
    await flush();
    const deB = w.win.devuiHost;
    assert.notEqual(deB, deA);
    // the first one's 10 s pass: the second one's function stays
    await advance(6000);
    assert.equal(w.win.devuiHost, deB);
    assert.equal((await a).state, "closed");
    w.host({ type: "devui:port" });
    await flush();
    const ask = w.msgs().find((m) => m.type === "devui:token") as { id: number };
    w.host({ type: "devui:token", id: ask.id, token: TOKEN });
    await flush();
    mock.timers.tick(0);
    await flush();
    const d = await b;
    assert.equal(d.state, "online");
    d.close();
    // and its own wait, with no answer, takes its own function away
    const w2 = webview();
    const c = connect(opts({ fetch: http().fetch, window: w2.win }));
    await flush();
    assert.equal(typeof w2.win.devuiHost, "function");
    await advance(10_000);
    assert.equal(w2.win.devuiHost, undefined);
    (await c).close();
  } finally {
    mock.timers.reset();
  }
});

test("abertura imediata: o bilhete que vem com o token abre o canal sem pedir outro, uma vez só", async () => {
  const w = webview();
  FakeWS.greet = (ws) => ws.push(0x70, 0, 1, welcome());
  const h = http();
  const p = connect(opts({ fetch: h.fetch, window: w.win }));
  await until(() => w.posted.length > 0, "devui:hello");
  w.host({ type: "devui:port" });
  await until(() => w.msgs().some((m) => m.type === "devui:token"), "devui:token");
  const ask = w.msgs().find((m) => m.type === "devui:token") as { id: number };
  w.host({ type: "devui:token", id: ask.id, token: TOKEN, ticket: "T/dado", locale: "pt-BR", theme: "dark", time_zone: "America/Sao_Paulo" });
  const d = await p;
  assert.equal(last().url, "wss://rotulo.conteudo.test/_devui/ws?t=T%2Fdado");
  assert.deepEqual(h.calls.map((c) => c.url), ["/_devui/env"]);
  // the connection drops: the next one is with a ticket of the page's own
  const before = FakeWS.all.length;
  last().onclose?.({ code: 1006 } as never);
  await until(() => FakeWS.all.length > before, "a reconexão");
  assert.equal(last().url, "wss://rotulo.conteudo.test/_devui/ws?t=T-app");
  d.close();
});
