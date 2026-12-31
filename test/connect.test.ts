// The connection of the F1 (T10.1; scope §7.3): /_devui/env, devui:hello to window.parent, the MessageChannel port
// taken only from a listed portal and only from window.parent, the token through the port, the ticket and the
// WebSocket with it; the ticket's refusals as the close reasons.

import { test } from "node:test";
import assert from "node:assert/strict";
import { connect, type ConnectOptions, DbError, type DbFindOptions, DevuiError, nextPortId, type PortalMessage, type PortLike, type WindowLike } from "../src/v1.ts";
import { FakeWS, last, tick, tlvs, u8 } from "./fake.ts";

const PORTAL = "https://app.thingface.test";
const TOKEN = "eyJh.eyJi.c2ln";

type Answer = { status: number; body: unknown; retryAfter?: string };

/** The page's fetch: /_devui/env and /_devui/ticket, answered by `ticket` and recorded. */
function http(ticket: (token: string, n: number) => Answer, env: unknown = { mode: "cloud", portalOrigins: [PORTAL] }) {
  const calls: { url: string; body: string | undefined }[] = [];
  let n = 0;
  const fetch: NonNullable<ConnectOptions["fetch"]> = async (url, init) => {
    calls.push({ url, body: init.body });
    const a: Answer = url === "/_devui/env" ? { status: 200, body: env } : ticket(JSON.parse(init.body ?? "{}").token, n++);
    return {
      ok: a.status >= 200 && a.status < 300,
      status: a.status,
      headers: { get: (h: string) => (h === "retry-after" ? (a.retryAfter ?? null) : null) },
      json: async () => a.body,
    };
  };
  return { fetch, calls };
}

/** The page's window inside the portal's frame: the parent records what it gets; `send` delivers a message. */
function frame() {
  const posted: [unknown, string][] = [];
  const parent = { postMessage: (m: unknown, origin: string) => posted.push([m, origin]) };
  const listeners = new Set<(ev: PortalMessage) => void>();
  const win: WindowLike = {
    parent,
    addEventListener: (_t, f) => listeners.add(f),
    removeEventListener: (_t, f) => listeners.delete(f),
  };
  const send = (ev: PortalMessage) => {
    for (const f of [...listeners]) f(ev);
  };
  return { win, parent, posted, send, listeners };
}

/** A port of a MessageChannel, as the browser's: each message arrives later, as a copy, to the other side's listeners. */
class Porta implements PortLike {
  outra: Porta | null = null;
  ouvintes = new Set<(ev: { data: unknown }) => void>();
  fechada = false;
  postMessage(m: unknown): void {
    const o = this.outra;
    if (this.fechada || !o) return;
    const copia = structuredClone(m);
    setTimeout(() => {
      if (!o.fechada) for (const f of [...o.ouvintes]) f({ data: copia });
    }, 0);
  }
  addEventListener(_t: "message", f: (ev: { data: unknown }) => void): void {
    this.ouvintes.add(f);
  }
  removeEventListener(_t: "message", f: (ev: { data: unknown }) => void): void {
    this.ouvintes.delete(f);
  }
  start(): void {}
  close(): void {
    this.fechada = true;
    if (this.outra) this.outra.fechada = true;
  }
}

function canal(): { port1: Porta; port2: Porta } {
  const port1 = new Porta();
  const port2 = new Porta();
  port1.outra = port2;
  port2.outra = port1;
  return { port1, port2 };
}

/** The portal's side of a port: answers each devui:token with `answer(id)`, recording what came. */
function portalSide(port: Porta, answer: (id: unknown) => unknown) {
  const got: unknown[] = [];
  port.addEventListener("message", (ev) => {
    const m = ev.data;
    got.push(m);
    const r = answer((m as { id?: unknown }).id);
    if (r !== undefined) port.postMessage(r);
  });
  return got;
}

const welcome = () => tlvs([0x60, u8(1)], [0x77, u8(1)], [0x61, new Uint8Array(8)], [0x78, u8(1)]);

function opts(o: Partial<ConnectOptions>): ConnectOptions {
  return { url: "wss://rotulo.conteudo.test/_devui/ws", WebSocket: FakeWS, random: () => 0, welcomeMs: 1000, ...o };
}

async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i++) await tick(5);
  assert.ok(cond(), what);
}

test.afterEach(() => {
  FakeWS.greet = null;
});

test("T10.1: env, hello to the listed portal, the port from the parent, the token, the ticket, the WebSocket", async () => {
  FakeWS.greet = (ws) => ws.push(0x70, 0, 1, welcome());
  const f = frame();
  const h = http((token) => (token === TOKEN ? { status: 200, body: { ticket: "T-1", expires_in_s: 30 } } : { status: 401, body: { error: "token_invalid" } }));
  const before = FakeWS.all.length;
  const p = connect(opts({ fetch: h.fetch, window: f.win }));
  await until(() => f.posted.length > 0, "devui:hello");
  // only to the portal the env lists, never to "*"
  assert.deepEqual(f.posted[0], [{ type: "devui:hello", v: 1 }, PORTAL]);
  const ch = canal();
  // the portal answers with the wrong id first (ignored), then with the right one, with its locale and theme
  const got = portalSide(ch.port2, (id) => {
    ch.port2.postMessage({ type: "devui:token", id: -1, token: "x.y.z" });
    return { type: "devui:token", id, token: TOKEN, locale: "pt-BR", theme: "dark" };
  });
  f.send({ source: f.parent, origin: PORTAL, data: { type: "devui:port" }, ports: [ch.port1] });
  const d = await p;
  assert.deepEqual(got.map((m) => (m as { type: string }).type), ["devui:token"]);
  assert.equal(FakeWS.all.length, before + 1);
  assert.equal(last().url, "wss://rotulo.conteudo.test/_devui/ws?t=T-1");
  assert.deepEqual(h.calls.map((c) => c.url), ["/_devui/env", "/_devui/ticket"]);
  assert.equal(h.calls[1]?.body, JSON.stringify({ token: TOKEN }));
  assert.equal(d.state, "online");
  assert.equal(d.user.locale, "pt-BR");
  assert.equal(d.user.theme, "dark");
  assert.equal(f.listeners.size, 0, "the window's listener is gone once the port came");

  // a reconnection takes a ticket of its own (it is spent at the upgrade), with the same token while it is fresh
  last().drop(1006);
  await until(() => FakeWS.all.length === before + 2, "reconnected");
  assert.equal(last().url, "wss://rotulo.conteudo.test/_devui/ws?t=T-1");
  assert.equal(h.calls.filter((c) => c.url === "/_devui/ticket").length, 2);
  assert.equal(got.length, 1, "the portal was asked for one token only");
  d.close();
  ch.port1.close();
});

test("T10.1, control: a port from another origin or from another window is ignored", async () => {
  FakeWS.greet = (ws) => ws.push(0x70, 0, 1, welcome());
  const f = frame();
  const h = http(() => ({ status: 200, body: { ticket: "T-2" } }));
  const p = connect(opts({ fetch: h.fetch, window: f.win }));
  await until(() => f.posted.length > 0, "devui:hello");
  const evil = [canal(), canal(), canal()];
  const extra = canal();
  const asked = evil.map((c) => portalSide(c.port2, (id) => ({ type: "devui:token", id, token: "ev.il.tk" })));
  // another origin, as the parent; the listed origin from another window; two ports at once
  f.send({ source: f.parent, origin: "https://evil.test", data: { type: "devui:port" }, ports: [evil[0]!.port1] });
  f.send({ source: {}, origin: PORTAL, data: { type: "devui:port" }, ports: [evil[1]!.port1] });
  f.send({ source: f.parent, origin: PORTAL, data: { type: "devui:port" }, ports: [evil[2]!.port1, extra.port1] });
  await tick(30);
  assert.deepEqual(asked, [[], [], []], "no token asked through them");
  assert.equal(h.calls.filter((c) => c.url === "/_devui/ticket").length, 0);
  // the portal's own port is taken
  const ch = canal();
  portalSide(ch.port2, (id) => ({ type: "devui:token", id, token: TOKEN }));
  f.send({ source: f.parent, origin: PORTAL, data: { type: "devui:port" }, ports: [ch.port1] });
  const d = await p;
  assert.equal(last().url, "wss://rotulo.conteudo.test/_devui/ws?t=T-2");
  d.close();
  for (const c of [...evil, extra, ch]) c.port1.close();
});

test("T10.1: the ticket's refusals are the close reasons; a 401 asks one fresh token", async () => {
  for (const [status, reason] of [
    [403, "revoked"],
    [410, "unlinked"],
    [451, "blocked"],
  ] as const) {
    const h = http(() => ({ status, body: { error: "x" } }));
    const n = FakeWS.all.length;
    const d = await connect(opts({ fetch: h.fetch, getToken: () => TOKEN }));
    assert.equal(d.state, "closed", `${status}`);
    assert.equal(d.closeReason, reason);
    assert.equal(FakeWS.all.length, n, "no WebSocket");
  }
  // 401: one fresh token, and with it the ticket comes
  let asked = 0;
  const h = http((token) => (token === "b.b.b" ? { status: 200, body: { ticket: "T-3" } } : { status: 401, body: { error: "token_expired" } }));
  FakeWS.greet = (ws) => ws.push(0x70, 0, 1, welcome());
  const tokens = ["a.a.a", "b.b.b"];
  const d = await connect(opts({ fetch: h.fetch, getToken: () => tokens[asked++] ?? null }));
  assert.equal(asked, 2);
  assert.equal(last().url, "wss://rotulo.conteudo.test/_devui/ws?t=T-3");
  d.close();
  // 401 twice: logout
  const h2 = http(() => ({ status: 401, body: { error: "token_expired" } }));
  const e = await connect(opts({ fetch: h2.fetch, getToken: () => TOKEN }));
  assert.equal(e.closeReason, "logout");
  assert.equal(h2.calls.filter((c) => c.url === "/_devui/ticket").length, 2);
  // a 503 with Retry-After: reconnecting, and not before the wait
  const h3 = http((_t, n) => (n === 0 ? { status: 503, body: { error: "unavailable" }, retryAfter: "1" } : { status: 200, body: { ticket: "T-4" } }));
  const at = Date.now();
  const g = await connect(opts({ fetch: h3.fetch, getToken: () => TOKEN }));
  assert.equal(g.state, "reconnecting");
  for (let i = 0; i < 300 && !last().url.endsWith("?t=T-4"); i++) await tick(5);
  assert.ok(last().url.endsWith("?t=T-4"));
  assert.ok(Date.now() - at >= 950, "Retry-After obeyed");
  g.close();
});

test("T10.1: outside a frame, with no listed portal, or with a token of another form, no channel (logout)", async () => {
  // top level: no parent but itself
  const top: WindowLike = { parent: null, addEventListener() {}, removeEventListener() {} };
  (top as { parent: unknown }).parent = top;
  const h = http(() => ({ status: 200, body: { ticket: "T" } }));
  const n = FakeWS.all.length;
  const d = await connect(opts({ fetch: h.fetch, window: top }));
  assert.equal(d.closeReason, "logout");
  // an env whose portals are not https origins: no hello at all, not even to "*"
  const f = frame();
  // (http only on the loopback, the simulator's portal, T14.6: not another host, nor a host that starts like it)
  const e = await connect(opts({ fetch: http(() => ({ status: 200, body: {} }), { mode: "cloud", portalOrigins: ["*", "http://x.test", "https://a.test/x", "http://localhost.x.test", "http://127.0.0.1.x.test:80", "http://[::1]:8787"] }).fetch, window: f.win }));
  assert.equal(e.closeReason, "logout");
  assert.deepEqual(f.posted, []);
  // a token of another form from the port is no token
  const f2 = frame();
  const p = connect(opts({ fetch: h.fetch, window: f2.win }));
  await until(() => f2.posted.length > 0, "devui:hello");
  const ch = canal();
  portalSide(ch.port2, (id) => ({ type: "devui:token", id, token: "<img src=x>" }));
  f2.send({ source: f2.parent, origin: PORTAL, data: { type: "devui:port" }, ports: [ch.port1] });
  const g = await p;
  assert.equal(g.closeReason, "logout");
  assert.equal(FakeWS.all.length, n, "no WebSocket in any of them");
  ch.port1.close();
});

test("a socket the lib already left (close() before its WELCOME) never brings the session back", async () => {
  FakeWS.greet = (ws) => ws.push(0x70, 0, 1, welcome());
  const h = http(() => ({ status: 200, body: { ticket: "T-5" } }));
  const d = await connect(opts({ fetch: h.fetch, getToken: () => TOKEN }));
  assert.equal(d.state, "online");
  // the next socket gets its WELCOME 50 ms after it opens; the page closes in between
  FakeWS.greet = (ws) => setTimeout(() => ws.push(0x70, 0, 1, welcome()), 50);
  const n = FakeWS.all.length;
  last().drop(1006);
  await until(() => FakeWS.all.length === n + 1, "the new socket");
  const late = last();
  d.close();
  await tick(120);
  assert.equal(d.state, "closed", "the late WELCOME did not bring it back");
  assert.equal(d.closeReason, "closed");
  assert.equal(late.sent.length, 0, "nothing sent on the left socket");

  // a left socket that opens and stays quiet: its WELCOME deadline never runs either (it would take it for the F0's).
  // The new socket opens 40 ms after it is made, so the page closes before its open, however busy the machine
  FakeWS.greet = (ws) => ws.push(0x70, 0, 1, welcome());
  const e = await connect(opts({ fetch: h.fetch, getToken: () => TOKEN, welcomeMs: 30 }));
  FakeWS.greet = null;
  const m = FakeWS.all.length;
  FakeWS.openDelay = 40;
  try {
    last().drop(1006);
    await until(() => FakeWS.all.length === m + 1, "the new socket");
    const left = last();
    e.close();
    assert.equal(left.readyState, 0, "closed before the new socket opened");
    await until(() => left.readyState === 1, "the left socket opened");
    await tick(120);
    assert.equal(e.state, "closed", "the WELCOME deadline of the left socket did not run");
  } finally {
    FakeWS.openDelay = 0;
  }
});

test("a socket the lib already left for a newer attempt opens late: it never takes the page online for the new one", async () => {
  // the other half of the guard in onopen (mutation of the lib's test/mutations.txt, which survived the night run of
  // 21/12): after a close() the deadline refuses by itself (#at), but while the lib dials again nothing else stops it.
  // The old socket drops before it opens, the new one never opens here; the old one's late open must not arm the
  // WELCOME deadline, whose F0 would say "online" with no socket open.
  FakeWS.greet = (ws) => ws.push(0x70, 0, 1, welcome());
  const h = http(() => ({ status: 200, body: { ticket: "T-6" } }));
  const d = await connect(opts({ fetch: h.fetch, getToken: () => TOKEN, welcomeMs: 30 }));
  assert.equal(d.state, "online");
  FakeWS.greet = null;
  const n = FakeWS.all.length;
  FakeWS.openDelay = 60;
  try {
    last().drop(1006);
    await until(() => FakeWS.all.length === n + 1, "the next socket");
    const old = last();
    FakeWS.openDelay = 600; // the newer attempt stays connecting for the rest of the test
    old.drop(1006); // left before it opened: the lib dials again
    await until(() => FakeWS.all.length === n + 2, "the newer socket");
    const newer = last();
    await until(() => old.readyState === 1, "the old socket opened late");
    await tick(120);
    assert.equal(newer.readyState, 0, "the newer socket is still connecting");
    assert.notEqual(d.state, "online", "the late open of the old socket did not take the page online");
  } finally {
    FakeWS.openDelay = 0;
    d.close();
  }
});

test("what the device sends before the page listens reaches the first listener, in order, the newest up to 64 KiB", async () => {
  // a relay of the F0 (no WELCOME): the state the device sends as the session opens comes during the lib's wait
  let id = 1;
  const data = (ws: FakeWS, text: string, state = true) =>
    ws.push(0x20, 0x04 | (state ? 0x10 : 0), id++, new TextEncoder().encode(text));
  FakeWS.greet = (ws) => {
    data(ws, '{"led":true}');
    data(ws, "segunda", false);
  };
  const d = await connect({ device: "abc", token: "dev", url: "ws://x/_devui/ws", WebSocket: FakeWS, random: () => 0, welcomeMs: 30 });
  const got: [unknown, boolean][] = [];
  d.on("message", (m, meta) => got.push([m, meta.state]));
  await tick(0);
  assert.deepEqual(got, [
    [{ led: true }, true],
    ["segunda", false],
  ]);
  // after it, each message once, as it comes; a second listener gets only the new ones
  const second: unknown[] = [];
  d.on("message", (m) => second.push(m));
  data(last(), "terceira", false);
  await tick(0);
  assert.deepEqual(got.map(([m]) => m), [{ led: true }, "segunda", "terceira"]);
  assert.deepEqual(second, ["terceira"]);
  d.close();

  // the ceiling: 20 messages of 4 KiB before the listener; the newest 16 (64 KiB) come, in order
  id = 1;
  FakeWS.greet = (ws) => {
    for (let i = 0; i < 20; i++) data(ws, String(i % 10).repeat(4096), false);
  };
  const e = await connect({ device: "abc", token: "dev", url: "ws://x/_devui/ws", WebSocket: FakeWS, random: () => 0, welcomeMs: 30, maxMsg: 65536 });
  const many: string[] = [];
  e.on("message", (m) => many.push((m as string)[0] as string));
  await tick(0);
  assert.equal(many.length, 16);
  assert.deepEqual(many, Array.from({ length: 16 }, (_, i) => String((i + 4) % 10)));
  e.close();
});

// ---- decision of 16/10: the page keeps what it wants through the portal (`s.storage`, `devui:storage`) ----

/** The portal's side of `devui:storage`: a Map, answering as the portal does (the exact shape, the errors). */
function portalStorage(port: Porta, o: { error?: string; silent?: boolean } = {}) {
  const kept = new Map<string, string>();
  const got: Record<string, unknown>[] = [];
  port.addEventListener("message", (ev) => {
    const m = ev.data as Record<string, unknown>;
    if (m?.type !== "devui:storage") return;
    got.push(m);
    if (o.silent) return;
    const r = (x: Record<string, unknown>) => port.postMessage({ type: "devui:storage", id: m.id, ...x });
    if (o.error) return r({ ok: false, error: o.error });
    const key = String(m.key);
    if (m.op === "set") (kept.set(key, String(m.value)), r({ ok: true }));
    else if (m.op === "get") r({ ok: true, value: kept.get(key) ?? null });
    else if (m.op === "delete") (kept.delete(key), r({ ok: true }));
    else if (m.op === "keys") r({ ok: true, keys: [...kept.keys()].sort() });
  });
  return { kept, got };
}

test("16/10: s.storage keeps, reads, lists and deletes through the portal's port, as JSON, with the exact messages", async () => {
  const { d, ch } = await framed({});
  const p = portalStorage(ch.port2);
  assert.equal(await d.storage.get("tema"), undefined, "nothing kept yet");
  await d.storage.set("tema", { cor: "escuro", n: [1, 2] });
  await d.storage.set("contagem", 3);
  assert.deepEqual(await d.storage.get("tema"), { cor: "escuro", n: [1, 2] });
  assert.equal(await d.storage.get("contagem"), 3);
  assert.deepEqual(await d.storage.keys(), ["contagem", "tema"]);
  await d.storage.delete("tema");
  assert.equal(await d.storage.get("tema"), undefined);
  // what went through the port: the version, an id, the operation and only its fields; the value as JSON text
  const shapes = p.got.map((m) => Object.keys(m).sort().join(","));
  assert.deepEqual(shapes, [
    "id,key,op,type,v",
    "id,key,op,type,v,value",
    "id,key,op,type,v,value",
    "id,key,op,type,v",
    "id,key,op,type,v",
    "id,op,type,v",
    "id,key,op,type,v",
    "id,key,op,type,v",
  ]);
  assert.ok(p.got.every((m) => m.v === 1 && Number.isInteger(m.id)));
  assert.equal(p.kept.get("contagem"), "3");
  d.close();
  ch.port1.close();
});

test("16/10: an answer with another id or type is not this one's; the portal's errors are the page's codes", async () => {
  const { d, ch } = await framed({});
  // a portal that answers first with the wrong id, then the right one
  ch.port2.addEventListener("message", (ev) => {
    const m = ev.data as { type?: string; id?: number };
    if (m?.type !== "devui:storage") return;
    ch.port2.postMessage({ type: "devui:storage", id: (m.id ?? 0) + 1, ok: true, value: '"outro"' });
    ch.port2.postMessage({ type: "devui:token", id: m.id, ok: true, value: '"outro"' });
    ch.port2.postMessage({ type: "devui:storage", id: m.id, ok: true, value: '"certo"' });
  });
  assert.equal(await d.storage.get("k"), "certo");
  d.close();
  ch.port1.close();
  for (const [error, code] of [
    ["QUOTA", "QUOTA"],
    ["INVALID", "INVALID"],
    ["BUSY", "RATE_LIMITED"],
    ["VERSION", "UNAVAILABLE"],
    ["UNAVAILABLE", "UNAVAILABLE"],
    ["<b>texto</b>", "UNAVAILABLE"],
  ] as const) {
    const o = await framed({});
    portalStorage(o.ch.port2, { error });
    await assert.rejects(o.d.storage.set("k", 1), (e: { code?: string }) => e.code === code, error);
    o.d.close();
    o.ch.port1.close();
  }
});

test("16/10: a key or a value out of shape is INVALID before anything goes through the port", async () => {
  const { d, ch } = await framed({});
  const p = portalStorage(ch.port2);
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  for (const [key, value] of [
    ["", 1],
    ["k".repeat(257), 1],
    [7, 1],
    ["k", undefined],
    ["k", () => 1],
    ["k", 10n],
    ["k", cyclic],
  ] as const) {
    await assert.rejects(d.storage.set(key as string, value), (e: { code?: string }) => e.code === "INVALID", String(key));
  }
  await assert.rejects(d.storage.get(""), (e: { code?: string }) => e.code === "INVALID");
  await assert.rejects(d.storage.delete("k".repeat(257)), (e: { code?: string }) => e.code === "INVALID");
  assert.equal(p.got.length, 0, "nothing went to the portal");
  // the longest key goes
  await d.storage.set("k".repeat(256), null);
  assert.equal(p.got.length, 1);
  d.close();
  ch.port1.close();
});

test("16/10: a portal that does not answer: TIMEOUT; no portal's frame (the F0's secret, a getToken of the page): UNAVAILABLE", async () => {
  const { d, ch } = await framed({}, undefined, { storageMs: 30 });
  portalStorage(ch.port2, { silent: true });
  await assert.rejects(d.storage.get("k"), (e: { code?: string }) => e.code === "TIMEOUT");
  d.close();
  ch.port1.close();
  FakeWS.greet = null;
  const f0 = await connect({ device: "abc", token: "dev", url: "ws://x/_devui/ws", WebSocket: FakeWS, random: () => 0, welcomeMs: 30 });
  await assert.rejects(f0.storage.get("k"), (e: { code?: string }) => e.code === "UNAVAILABLE");
  f0.close();
  FakeWS.greet = (ws) => ws.push(0x70, 0, 1, welcome());
  const own = await connect(opts({ getToken: () => TOKEN, fetch: http(() => ({ status: 200, body: { ticket: "T-1" } })).fetch }));
  await assert.rejects(own.storage.keys(), (e: { code?: string }) => e.code === "UNAVAILABLE");
  own.close();
});

// ---- P82 (T17.4): the account's simple database through the portal (`s.db`, `devui:db`) ----

/** The portal's side of `devui:db`: records what came, and answers each with `answer(query, scope)`. */
function portalDb(port: Porta, answer: (q: Record<string, unknown>, scope: unknown) => Record<string, unknown> | null) {
  const got: Record<string, unknown>[] = [];
  port.addEventListener("message", (ev) => {
    const m = ev.data as Record<string, unknown>;
    if (m?.type !== "devui:db") return;
    got.push(m);
    const a = answer(m.query as Record<string, unknown>, m.scope);
    if (a) port.postMessage({ type: "devui:db", id: m.id, ...a });
  });
  return got;
}

test("P82: s.db sends each operation as devui:db with the scope, v 1, an id and the request of §13k.4, and resolves with the body", async (t) => {
  const { d, ch } = await framed({});
  t.after(() => (d.close(), ch.port1.close()));
  const got = portalDb(ch.port2, (q) =>
    q.op === "insert" ? { status: 201, body: { id: "a".repeat(24), ts: "2026-11-10T12:00:00Z" } }
    : q.op === "find" ? { status: 200, body: { records: [], cursor: null } }
    : q.op === "aggregate" ? { status: 200, body: { groups: [{ key: null, total: 165000 }] } }
    : String(q.op).endsWith("_where") ? { status: 200, body: { matched: 2, changed: 2, more: false } }
    : { status: 200, body: { ok: true } });
  const tb = d.db.table("creditos");
  const when = new Date("2026-10-01T03:00:00Z");
  assert.deepEqual(await tb.insert({ valor: 5, quando: when, nota: "x", pago: true }, { opId: "0123456789abcdef" }), { id: "a".repeat(24), ts: "2026-11-10T12:00:00Z" });
  await tb.insert({ valor: 1 });
  assert.deepEqual(await tb.update("b".repeat(24), { nota: null }), { ok: true });
  assert.deepEqual(await tb.updateWhere({ valor: { gt: 3 } }, { pago: false }), { matched: 2, changed: 2, more: false });
  await tb.delete("c".repeat(24));
  await tb.deleteWhere({ or: [{ valor: 1 }, { nota: { exists: false } }] });
  assert.deepEqual(await tb.find({ filter: { ts: { gte: "2026-10-01" } }, sort: { ts: -1 }, limit: 10, cursor: "k", tz: "America/Sao_Paulo" }), { records: [], cursor: null });
  await tb.find();
  assert.deepEqual(
    await d.db.account.table("creditos").aggregate({ filter: { ts: { lt: "2026-11-01" } }, groupBy: "day", tz: "UTC", calc: { total: { sum: "valor" }, n: { count: true } } }),
    { groups: [{ key: null, total: 165000 }] },
  );
  await d.db.account.table("t").aggregate({ calc: { n: { count: true } } });
  assert.ok(got.every((m) => m.v === 1 && Number.isInteger(m.id) && Object.keys(m).sort().join(",") === "id,query,scope,type,v"));
  assert.deepEqual(got.map((m) => m.scope), ["device", "device", "device", "device", "device", "device", "device", "device", "account", "account"]);
  assert.deepEqual(got.map((m) => m.query), [
    { op: "insert", table: "creditos", record: { valor: 5, quando: { $date: "2026-10-01T03:00:00.000Z" }, nota: "x", pago: true }, op_id: "0123456789abcdef" },
    { op: "insert", table: "creditos", record: { valor: 1 } },
    { op: "update", table: "creditos", id: "b".repeat(24), set: { nota: null } },
    { op: "update_where", table: "creditos", filter: { valor: { gt: 3 } }, set: { pago: false } },
    { op: "delete", table: "creditos", id: "c".repeat(24) },
    { op: "delete_where", table: "creditos", filter: { or: [{ valor: 1 }, { nota: { exists: false } }] } },
    { op: "find", table: "creditos", filter: { ts: { gte: "2026-10-01" } }, sort: { ts: -1 }, limit: 10, cursor: "k", tz: "America/Sao_Paulo" },
    { op: "find", table: "creditos" },
    { op: "aggregate", table: "creditos", filter: { ts: { lt: "2026-11-01" } }, group_by: "day", tz: "UTC", calc: { total: { sum: "valor" }, n: { count: true } } },
    { op: "aggregate", table: "t", calc: { n: { count: true } } },
  ]);
  // no scope in the request: the portal's route says it (§13k.4)
  assert.ok(got.every((m) => !Object.hasOwn(m.query as object, "scope")));
});

// ---- the device's files through the portal (`s.files`, `devui:files`, spec §13n.5) ----

test("§13n: s.files sends list, url and delete as devui:files with v 1, an id and the file, and download asks the portal to start it", async (t) => {
  const { d, ch } = await framed({});
  t.after(() => (d.close(), ch.port1.close()));
  const F = "0123456789abcdef01234567";
  const file = { id: F, name: "log.bin", type: "application/octet-stream", size: 7, state: "stored", sha256: null, created_at: "2026-12-06T10:00:00Z", stored_at: "2026-12-06T10:00:05Z", expires_at: "2027-01-05T10:00:05Z" };
  const list = { files: [file], can_delete: true, used_bytes: 7, quota_bytes: 209715200, max_bytes: 104857600, days: 30 };
  const got: Record<string, unknown>[] = [];
  ch.port2.addEventListener("message", (ev) => {
    const m = ev.data as Record<string, unknown>;
    if (m?.type !== "devui:files") return;
    got.push(m);
    const body = m.op === "list" ? list : m.op === "url" ? { url: `https://r2.test/${String(m.file)}?sig=1`, expires_s: 300, name: "log.bin", size: 7, sha256: null } : { ok: true };
    ch.port2.postMessage({ type: "devui:files", id: m.id, status: 200, body });
  });
  assert.deepEqual(await d.files.list(), list);
  assert.equal((await d.files.url(F)).url, `https://r2.test/${F}?sig=1`);
  assert.equal(await d.files.download(F), undefined);
  assert.equal(await d.files.delete(F), undefined);
  assert.deepEqual(got.map((m) => [m.op, m.file, m.v, Object.keys(m).sort().join(",")]), [
    ["list", undefined, 1, "id,op,type,v"],
    ["url", F, 1, "file,id,op,type,v"],
    ["download", F, 1, "file,id,op,type,v"],
    ["delete", F, 1, "file,id,op,type,v"],
  ]);
  assert.ok(got.every((m) => Number.isInteger(m.id)));
  // an id that is not a file's never leaves the page
  for (const bad of ["", "x", F.toUpperCase(), `${F}/url`]) {
    await assert.rejects(d.files.url(bad), (e: DbError) => e instanceof DbError && e.code === "INVALID" && e.field === "file" && e.status === 0);
  }
  assert.equal(got.length, 4);
});

test("§13n: a refusal of s.files is a DbError as s.db's, and a download that was refused rejects", async (t) => {
  const { d, ch } = await framed({});
  t.after(() => (d.close(), ch.port1.close()));
  ch.port2.addEventListener("message", (ev) => {
    const m = ev.data as Record<string, unknown>;
    if (m?.type !== "devui:files") return;
    ch.port2.postMessage(m.op === "delete"
      ? { type: "devui:files", id: m.id, status: 403, body: { error: "proibido", why: "só o dono e o administrador apagam arquivos" } }
      : m.op === "download"
        ? { type: "devui:files", id: m.id, status: 404, body: { error: "nao_existe", field: "file", why: "o arquivo venceu" } }
        : { type: "devui:files", id: m.id, status: 503, body: { error: "indisponivel", why: "x" }, retry_after_ms: 5000 });
  });
  const F = "0123456789abcdef01234567";
  await assert.rejects(d.files.delete(F), (e: DbError) => e instanceof DbError && e.code === "FORBIDDEN" && e.error === "proibido" && e.status === 403);
  await assert.rejects(d.files.download(F), (e: DbError) => e.code === "NOT_FOUND" && e.field === "file" && e.why === "o arquivo venceu");
  await assert.rejects(d.files.list(), (e: DbError) => e.code === "UNAVAILABLE" && e.retryAfterMs === 5000 && e.status === 503);
});

test("P82: a refusal is a DbError with the cloud's error, field, why, status and Retry-After; another id or type is not this one's", async (t) => {
  const { d, ch } = await framed({});
  t.after(() => (d.close(), ch.port1.close()));
  let next: Record<string, unknown> = {};
  ch.port2.addEventListener("message", (ev) => {
    const m = ev.data as { type?: string; id?: number };
    if (m?.type !== "devui:db") return;
    ch.port2.postMessage({ type: "devui:db", id: (m.id ?? 0) + 1, status: 200, body: { ok: true } });
    ch.port2.postMessage({ type: "devui:storage", id: m.id, ok: true });
    ch.port2.postMessage({ type: "devui:db", id: m.id, ...next });
  });
  const tb = d.db.table("creditos");
  const cases: [Record<string, unknown>, Record<string, unknown>][] = [
    [{ status: 400, body: { error: "invalido", field: "record.valor", why: "um número" } },
      { code: "INVALID", error: "invalido", field: "record.valor", why: "um número", status: 400, retryAfterMs: undefined }],
    [{ status: 403, body: { error: "proibido", why: "o convidado não escreve nesta tabela" } },
      { code: "FORBIDDEN", error: "proibido", field: undefined, why: "o convidado não escreve nesta tabela", status: 403 }],
    [{ status: 404, body: { error: "nao_existe", why: "" } }, { code: "NOT_FOUND", error: "nao_existe", status: 404 }],
    [{ status: 402, body: { error: "cota", why: "" } }, { code: "QUOTA", error: "cota", status: 402 }],
    [{ status: 413, body: { error: "grande_demais", why: "" } }, { code: "TOO_LARGE", error: "grande_demais", status: 413 }],
    [{ status: 429, body: { error: "limite", why: "" }, retry_after_ms: 2000 }, { code: "RATE_LIMITED", error: "limite", status: 429, retryAfterMs: 2000 }],
    [{ status: 503, body: { error: "indisponivel", why: "" }, retry_after_ms: 1000 }, { code: "UNAVAILABLE", error: "indisponivel", status: 503, retryAfterMs: 1000 }],
    [{ status: 401, body: { error: "unauthorized" } }, { code: "UNAVAILABLE", error: "unauthorized", why: "", status: 401 }],
    [{ status: 500, body: "<b>texto</b>" }, { code: "UNAVAILABLE", error: "indisponivel", why: "", field: undefined, status: 500 }],
    [{ status: "200", body: { ok: true } }, { code: "UNAVAILABLE", status: 0 }],
  ];
  for (const [answer, want] of cases) {
    next = answer;
    await assert.rejects(tb.insert({ valor: 1 }), (e: Record<string, unknown>) => {
      assert.ok(e instanceof DbError && e instanceof DevuiError, "a DbError, also a DevuiError");
      for (const [k, v] of Object.entries(want)) assert.deepEqual(e[k], v, `${JSON.stringify(answer)}: ${k}`);
      return true;
    });
  }
  next = { status: 201, body: { id: "a".repeat(24), ts: "t" } };
  assert.equal((await tb.insert({ valor: 1 })).id, "a".repeat(24));
});

test("revisão P82: os pedidos pela porta (storage e banco) têm ids crescentes por porta, e o contador volta a 0 depois de 2³¹−1", async (t) => {
  const { d, ch } = await framed({});
  t.after(() => (d.close(), ch.port1.close()));
  const got = portalDb(ch.port2, () => ({ status: 200, body: { records: [], cursor: null } }));
  const kept = portalStorage(ch.port2);
  await d.db.table("t").find();
  await d.storage.keys();
  await d.db.table("t").find();
  const ids = [got[0]?.id, kept.got[0]?.id, got[1]?.id] as number[];
  assert.deepEqual(ids, [ids[0], (ids[0] as number) + 1, (ids[0] as number) + 2], JSON.stringify(ids));
  assert.equal(nextPortId(0), 1);
  assert.equal(nextPortId(2 ** 31 - 2), 2 ** 31 - 1);
  assert.equal(nextPortId(2 ** 31 - 1), 0);
});

test("revisão P82: as opções do find nunca trocam a operação nem a tabela", async (t) => {
  const { d, ch } = await framed({});
  t.after(() => (d.close(), ch.port1.close()));
  const got = portalDb(ch.port2, () => ({ status: 200, body: { records: [], cursor: null } }));
  await d.db.table("certa").find({ op: "delete_where", table: "outra", limit: 5 } as unknown as DbFindOptions);
  assert.equal((got[0]?.query as Record<string, unknown>).op, "find");
  assert.equal((got[0]?.query as Record<string, unknown>).table, "certa");
});

test("P82: what JSON does not take is INVALID before the port; no answer is TIMEOUT; no portal's frame is UNAVAILABLE", async (t) => {
  const { d, ch } = await framed({}, undefined, { dbMs: 30 });
  t.after(() => (d.close(), ch.port1.close()));
  const got = portalDb(ch.port2, () => null);
  await assert.rejects(d.db.table("t").insert({ n: 10n as unknown as number }), (e: DbError) => e.code === "INVALID" && e.status === 0);
  assert.equal(got.length, 0, "nothing went to the portal");
  await assert.rejects(d.db.table("t").find(), (e: DbError) => e instanceof DbError && e.code === "TIMEOUT" && e.error === "indisponivel");
  assert.equal(got.length, 1);
  FakeWS.greet = null;
  const f0 = await connect({ device: "abc", token: "dev", url: "ws://x/_devui/ws", WebSocket: FakeWS, random: () => 0, welcomeMs: 30 });
  t.after(() => f0.close());
  await assert.rejects(f0.db.account.table("t").find(), (e: DbError) => e instanceof DbError && e.code === "UNAVAILABLE" && e.status === 0);
});

/** The lib connected through a frame whose window has `extra`, and the portal's side of its port. */
async function framed(extra: Partial<WindowLike>, ticket: (token: string, n: number) => Answer = () => ({ status: 200, body: { ticket: "T-9" } }), more: Partial<ConnectOptions> = {}, greet = (ws: FakeWS): void => ws.push(0x70, 0, 1, welcome())) {
  FakeWS.greet = greet;
  const f = frame();
  Object.assign(f.win, extra);
  const h = http(ticket);
  const p = connect(opts({ fetch: h.fetch, window: f.win, ...more }));
  await until(() => f.posted.length > 0, "devui:hello");
  const ch = canal();
  const got = portalSide(ch.port2, (id) => (id === undefined ? undefined : { type: "devui:token", id, token: TOKEN }));
  f.send({ source: f.parent, origin: PORTAL, data: { type: "devui:port" }, ports: [ch.port1] });
  const d = await p;
  return { d, port: ch.port2, got, ch };
}

test("15/10: a revocation close tells the frame through the port (devui:closed with the code); and 4409; close() does not", async () => {
  // 4403 revoked, 4410 unlinked, 4451 blocked: the lib posts devui:closed, so the portal re-checks the access at once;
  // 4409 replaced too since 27/11/2026 (the guest link's page says the link was opened elsewhere)
  for (const [code, reason] of [
    [4403, "revoked"],
    [4409, "replaced"],
    [4410, "unlinked"],
    [4451, "blocked"],
  ] as const) {
    const { d, got, ch } = await framed({});
    const before = got.length;
    last().drop(code);
    await until(() => got.slice(before).some((m) => (m as { type?: string }).type === "devui:closed"), `devui:closed ${code}`);
    assert.equal(d.closeReason, reason);
    assert.deepEqual(
      got.slice(before).filter((m) => (m as { type?: string }).type === "devui:closed"),
      [{ type: "devui:closed", code }],
      `devui:closed ${code}`,
    );
    d.close();
    ch.port1.close();
  }
  // the page's own close(): no devui:closed (the frame is not leaving for a revocation)
  for (const act of ["close"] as const) {
    const { d, got, ch } = await framed({});
    const before = got.length;
    d.close();
    await until(() => d.state === "closed", `closed ${act}`);
    await tick(20);
    assert.deepEqual(
      got.slice(before).filter((m) => (m as { type?: string }).type === "devui:closed"),
      [],
      `no devui:closed for ${act}`,
    );
    ch.port1.close();
  }
});

test("15/10: a revocation the ticket finds on reconnecting (403, 410, 451) tells the frame too; a 401 twice tells 4401", async () => {
  // 401 twice (the fresh token refused too, the login expired): devui:closed 4401, for the frame to say the session
  // expired (decision of 15/10, night), and the lib still closes with `logout`
  for (const [status, code] of [
    [403, 4403],
    [410, 4410],
    [451, 4451],
    [401, 4401],
  ] as const) {
    // the first ticket opens the channel; after a drop, the next ones are refused with `status`
    const { d, got, ch } = await framed({}, (_t, n) => (n === 0 ? { status: 200, body: { ticket: "T-9" } } : { status, body: { error: "x" } }));
    const before = got.length;
    last().drop(1006);
    await until(() => d.state === "closed", `closed after ${status}`);
    await tick(20);
    assert.deepEqual(
      got.slice(before).filter((m) => (m as { type?: string }).type === "devui:closed"),
      [{ type: "devui:closed", code }],
      `devui:closed for ${status}`,
    );
    assert.equal(d.closeReason, ({ 403: "revoked", 410: "unlinked", 451: "blocked", 401: "logout" } as const)[status]);
    ch.port1.close();
  }
});

test("control: the page's close() while the ticket refuses the fresh token tells the frame nothing", async () => {
  const page: { d?: { close(): void } } = {};
  // the first ticket opens; after a drop, a 401, and the page closes as the fresh token's ticket is refused again
  const { d, got, ch } = await framed({}, (_t, n) => {
    if (n === 0) return { status: 200, body: { ticket: "T-0" } };
    if (n === 2) page.d?.close();
    return { status: 401, body: { error: "token_invalid" } };
  });
  page.d = d;
  const before = got.length;
  last().drop(1006);
  await until(() => d.state === "closed", "closed");
  await tick(30);
  assert.equal(d.closeReason, "closed");
  assert.deepEqual(got.slice(before).filter((m) => (m as { type?: string }).type === "devui:closed"), []);
  ch.port1.close();
});

test("control: a 401 the fresh token clears (the token only expired) tells the frame nothing, and the channel comes back", async () => {
  // the first ticket opens; after a drop, a 401, then the fresh token's ticket is taken
  const { d, got, ch } = await framed({}, (_t, n) => (n === 1 ? { status: 401, body: { error: "token_expired" } } : { status: 200, body: { ticket: `T-${n}` } }));
  const before = got.length;
  const ws = last();
  ws.drop(1006);
  await until(() => last() !== ws && d.state === "online", "reconnected with the fresh token");
  await tick(20);
  assert.equal(last().url, "wss://rotulo.conteudo.test/_devui/ws?t=T-2");
  assert.deepEqual(got.slice(before).map((m) => (m as { type?: string }).type), ["devui:token"], "only the fresh token, no devui:closed");
  d.close();
  ch.port1.close();
});

test("DP38 (8): a 4401 tells the frame through the port (devui:closed 4401) and still asks a fresh token; a 1006 does not", async () => {
  const { d, got, ch } = await framed({});
  const closed = (from: number) => got.slice(from).filter((m) => (m as { type?: string }).type === "devui:closed");
  // a 1006 is a drop, not the token: nothing to the frame
  let before = got.length;
  let ws = last();
  ws.drop(1006);
  await until(() => last() !== ws && d.state === "online", "reconnected after 1006");
  await tick(20);
  assert.deepEqual(closed(before), [], "no devui:closed for 1006");
  // a 4401: the frame hears it with the exact shape, once, and the lib asks the portal for a fresh token and comes back
  before = got.length;
  ws = last();
  ws.drop(4401);
  await until(() => closed(before).length > 0, "devui:closed 4401");
  await until(() => last() !== ws && d.state === "online", "reconnected after 4401");
  await tick(20);
  assert.deepEqual(closed(before), [{ type: "devui:closed", code: 4401 }]);
  assert.deepEqual(
    got.slice(before).map((m) => (m as { type?: string }).type),
    ["devui:closed", "devui:token"],
    "the notice first, then the fresh token",
  );
  d.close();
  ch.port1.close();
});

test("T2.3: a ticket refused with 429 session_limit closes with that reason, without retrying; another 429 waits and retries", async () => {
  // the first attempt: closed at once, the reason for the page, one ticket, no WebSocket
  const n = FakeWS.all.length;
  const h = http(() => ({ status: 429, body: { error: "session_limit" } }));
  const d = await connect(opts({ fetch: h.fetch, getToken: () => TOKEN }));
  assert.equal(d.state, "closed");
  assert.equal(d.closeReason, "session_limit");
  await tick(50);
  assert.equal(tickets(h), 1, "no retry");
  assert.equal(FakeWS.all.length, n, "no WebSocket");
  await assert.rejects(d.send("x"), (e: { code: string }) => e.code === "CLOSED");

  // control: a 429 of another kind (the edge's rate limit) is a wait, and the next ticket opens the channel
  FakeWS.greet = (ws) => ws.push(0x70, 0, 1, welcome());
  const h2 = http((_t, k) => (k === 0 ? { status: 429, body: { error: "rate" } } : { status: 200, body: { ticket: "T-8" } }));
  const e = await connect(opts({ fetch: h2.fetch, getToken: () => TOKEN }));
  assert.equal(e.state, "reconnecting");
  await until(() => e.state === "online", "the next ticket");
  assert.equal(last().url, "wss://rotulo.conteudo.test/_devui/ws?t=T-8");
  e.close();

  // on a reconnection (another tab took the place meanwhile): the state event says closed, with the reason, and the
  // frame is told, for the portal to say there are too many tabs
  const { d: g, got, ch } = await framed({}, (_t, k) => (k === 0 ? { status: 200, body: { ticket: "T-9" } } : { status: 429, body: { error: "session_limit" } }));
  const states: string[] = [];
  g.on("state", (s) => states.push(`${s}:${g.closeReason}`));
  const before = got.length;
  last().drop(1006);
  await until(() => g.state === "closed", "closed by the ceiling");
  await tick(50);
  assert.deepEqual(states, ["reconnecting:null", "closed:session_limit"]);
  assert.deepEqual(got.slice(before).filter((m) => (m as { type?: string }).type === "devui:closed"), [{ type: "devui:closed", code: 4429 }]);
  ch.port1.close();
});

// ---- T10.2: the states and their reasons through the channel of the F1, and `s.user` ----

const tickets = (h: ReturnType<typeof http>) => h.calls.filter((c) => c.url === "/_devui/ticket").length;

test("T10.2: each state the relay causes reaches the page; 1006 reconnects with a ticket of its own, 4403 never does", async () => {
  let n = 0;
  const h = http(() => ({ status: 200, body: { ticket: `T-${++n}` } }));
  FakeWS.greet = (ws) => ws.push(0x70, 0, 1, welcome());
  const d = await connect(opts({ fetch: h.fetch, getToken: () => TOKEN }));
  const states: string[] = [d.state];
  d.on("state", (s) => states.push(s));
  const ws = last();
  ws.push(0x71, 0, 2, tlvs([0x7a, u8(1)], [0x78, u8(0)])); // EVENT presence: the device left
  ws.push(0x71, 0, 3, tlvs([0x7a, u8(1)], [0x78, u8(1)])); // and came back
  ws.drop(1006);
  await until(() => last() !== ws && d.state === "online", "reconnected");
  assert.equal(last().url, "wss://rotulo.conteudo.test/_devui/ws?t=T-2", "a ticket of its own");
  assert.equal(tickets(h), 2);
  const sockets = FakeWS.all.length;
  last().drop(4403);
  await tick(50);
  assert.deepEqual(states, ["online", "offline", "online", "reconnecting", "online", "closed"]);
  assert.equal(d.closeReason, "revoked");
  assert.equal(tickets(h), 2, "no ticket after 4403");
  assert.equal(FakeWS.all.length, sockets, "no socket after 4403");
});

test("T10.2: through the channel of the F1, 4410, 4451 and 4409 close for good; 4401 without a token is logout", async () => {
  FakeWS.greet = (ws) => ws.push(0x70, 0, 1, welcome());
  for (const [code, reason] of [
    [4410, "unlinked"],
    [4451, "blocked"],
    [4409, "replaced"],
    [4401, "logout"],
  ] as const) {
    let asked = 0;
    const h = http(() => ({ status: 200, body: { ticket: "T" } }));
    // the portal gives the first token only: after a 4401, none
    const d = await connect(opts({ fetch: h.fetch, getToken: () => (asked++ === 0 ? TOKEN : null) }));
    assert.equal(d.state, "online");
    const p = assert.rejects(d.request("x"), (e: { code: string }) => e.code === "CLOSED" || e.code === "OFFLINE");
    const sockets = FakeWS.all.length;
    last().drop(code);
    await until(() => d.state === "closed", `${code}: closed`);
    await p;
    await tick(30);
    assert.equal(d.closeReason, reason, `${code}`);
    assert.equal(tickets(h), 1, `${code}: no ticket after it`);
    assert.equal(FakeWS.all.length, sockets);
  }
});

test("T10.2: s.user takes the locale and the theme of each token the portal gives, and keeps them across a WELCOME", async () => {
  FakeWS.greet = (ws) => ws.push(0x70, 0, 1, tlvs([0x60, u8(2)], [0x77, u8(1)], [0x61, new Uint8Array([0xab, 0, 0, 0, 0, 0, 0, 0xcd])], [0x78, u8(1)]));
  const f = frame();
  const h = http(() => ({ status: 200, body: { ticket: "T-7" } }));
  const p = connect(opts({ fetch: h.fetch, window: f.win }));
  await until(() => f.posted.length > 0, "devui:hello");
  const ch = canal();
  const answers = [
    { locale: "pt-BR", theme: "dark" },
    { locale: "en", theme: "light" },
    { locale: "<b>x</b>", theme: "blue" }, // neither is taken: the last good ones stay
  ];
  let k = 0;
  // only a devui:token takes an answer (a 4401 also brings a devui:closed, which takes none)
  portalSide(ch.port2, (id) => (id === undefined ? undefined : { type: "devui:token", id, token: TOKEN, ...answers[k++] }));
  f.send({ source: f.parent, origin: PORTAL, data: { type: "devui:port" }, ports: [ch.port1] });
  const d = await p;
  assert.deepEqual(d.user, { id: "ab000000000000cd", role: "operator", canSend: true, locale: "pt-BR", theme: "dark", timeZone: null });
  // a 4401 asks the portal again: its locale and theme come with the token, and the WELCOME after keeps them
  for (const want of [
    { locale: "en", theme: "light" },
    { locale: "en", theme: "light" },
  ]) {
    const ws = last();
    ws.drop(4401);
    await until(() => last() !== ws && d.state === "online", "reconnected");
    assert.deepEqual(d.user, { id: "ab000000000000cd", role: "operator", canSend: true, ...want, timeZone: null });
  }
  d.close();
  ch.port1.close();
});

// T22.4 (scope 2026-11-10-fuso-e-preferencias-na-ui §2.4): the time zone comes with the token, and the portal's
// `devui:user` (the three at once) changes the user while the page is open, only through the port the token came by.
test("T22.4: the token's time_zone; devui:user through the port changes the three and fires on('user') only on a change", async (t) => {
  FakeWS.greet = (ws) => ws.push(0x70, 0, 1, welcome());
  const f = frame();
  const h = http(() => ({ status: 200, body: { ticket: "T-9" } }));
  const p = connect(opts({ fetch: h.fetch, window: f.win }));
  await until(() => f.posted.length > 0, "devui:hello");
  const ch = canal();
  portalSide(ch.port2, (id) => (id === undefined ? undefined : { type: "devui:token", id, token: TOKEN, locale: "pt-BR", theme: "dark", time_zone: "America/Sao_Paulo" }));
  f.send({ source: f.parent, origin: PORTAL, data: { type: "devui:port" }, ports: [ch.port1] });
  const d = await p;
  t.after(() => {
    d.close();
    ch.port1.close();
  });
  assert.deepEqual([d.user.locale, d.user.theme, d.user.timeZone], ["pt-BR", "dark", "America/Sao_Paulo"]);
  const seen: unknown[] = [];
  d.on("user", (u) => seen.push({ locale: u.locale, theme: u.theme, timeZone: u.timeZone, same: u === d.user }));
  const user = (m: Record<string, unknown>) => ch.port2.postMessage({ type: "devui:user", ...m });

  // the same three again: no event
  user({ locale: "pt-BR", theme: "dark", time_zone: "America/Sao_Paulo" });
  await tick(20);
  assert.deepEqual(seen, [], "on('user') fires only when one of the three changes");
  // one changed: the event, with d.user already the new one
  user({ locale: "pt-BR", theme: "dark", time_zone: "Europe/Lisbon" });
  await until(() => seen.length === 1, "on('user')");
  assert.deepEqual(seen[0], { locale: "pt-BR", theme: "dark", timeZone: "Europe/Lisbon", same: true });
  // each out of shape keeps the one before: a time zone the browser does not know, one too long, not text
  for (const bad of ["Mars/Olympus", "America/" + "x".repeat(60), "", 3, null]) {
    user({ locale: "<b>", theme: "blue", time_zone: bad });
  }
  user({ locale: "en", theme: "light", time_zone: "Asia/Tokyo" });
  await until(() => seen.length === 2, "the second change");
  assert.deepEqual(seen[1], { locale: "en", theme: "light", timeZone: "Asia/Tokyo", same: true }, "the bad ones fired nothing");
  // a new token with the same three: no event; with another zone: the event
  const ws = last();
  ws.drop(4401);
  await until(() => last() !== ws && d.state === "online", "reconnected with a fresh token");
  await tick(20);
  assert.equal(seen.length, 3, "the fresh token brought pt-BR, dark and America/Sao_Paulo back: one event");
  assert.deepEqual(seen[2], { locale: "pt-BR", theme: "dark", timeZone: "America/Sao_Paulo", same: true });
  // a devui:user with role or id does not touch them: only the three
  user({ locale: "pt-BR", theme: "dark", time_zone: "America/Sao_Paulo", role: "reader", id: "x" });
  await tick(20);
  assert.equal(seen.length, 3);
  assert.equal(d.user.role, "owner");
});

test("T22.4 control: a devui:user from the window, even the parent's with the portal's origin, or from another port, is ignored", async (t) => {
  FakeWS.greet = (ws) => ws.push(0x70, 0, 1, welcome());
  const f = frame();
  const h = http(() => ({ status: 200, body: { ticket: "T-10" } }));
  const p = connect(opts({ fetch: h.fetch, window: f.win }));
  await until(() => f.posted.length > 0, "devui:hello");
  const ch = canal();
  portalSide(ch.port2, (id) => (id === undefined ? undefined : { type: "devui:token", id, token: TOKEN, locale: "pt-BR", theme: "dark", time_zone: "America/Sao_Paulo" }));
  f.send({ source: f.parent, origin: PORTAL, data: { type: "devui:port" }, ports: [ch.port1] });
  const d = await p;
  const ch2 = canal();
  t.after(() => {
    d.close();
    ch.port1.close();
    ch2.port1.close();
  });
  let fired = 0;
  d.on("user", () => fired++);
  const other = { type: "devui:user", locale: "en", theme: "light", time_zone: "Europe/Lisbon" };
  // the window: the parent itself, with the portal's origin (the listener is gone, and it would be the wrong way)
  f.send({ source: f.parent, origin: PORTAL, data: other, ports: [] });
  // another port, handed by the parent after the first: never taken, and what comes through it is not heard
  f.send({ source: f.parent, origin: PORTAL, data: { type: "devui:port" }, ports: [ch2.port1] });
  ch2.port2.postMessage(other);
  await tick(30);
  assert.equal(fired, 0, "nothing but the token's port changes the user");
  assert.deepEqual([d.user.locale, d.user.theme, d.user.timeZone], ["pt-BR", "dark", "America/Sao_Paulo"]);
  // the positive side of the control: the same message through the token's port is taken
  ch.port2.postMessage(other);
  await until(() => fired === 1, "the token's port is heard");
  assert.deepEqual([d.user.locale, d.user.theme, d.user.timeZone], ["en", "light", "Europe/Lisbon"]);
});

// review of T22.4: a token asked before a devui:user and answered after it carries what the portal had when it asked
// the server (its fetch in flight): it never takes the user back to the preferences before the change.
test("T22.4: a token's answer after a devui:user does not take the user back to the preferences before it", async (t) => {
  FakeWS.greet = (ws) => ws.push(0x70, 0, 1, welcome());
  const f = frame();
  const h = http(() => ({ status: 200, body: { ticket: "T-11" } }));
  const p = connect(opts({ fetch: h.fetch, window: f.win }));
  await until(() => f.posted.length > 0, "devui:hello");
  const ch = canal();
  const old = { locale: "pt-BR", theme: "dark", time_zone: "America/Sao_Paulo" };
  let held: unknown;
  let n = 0;
  portalSide(ch.port2, (id) => {
    if (id === undefined) return undefined;
    if (n++ === 0) return { type: "devui:token", id, token: TOKEN, ...old };
    held = id; // the second one: answered by hand, below
    return undefined;
  });
  f.send({ source: f.parent, origin: PORTAL, data: { type: "devui:port" }, ports: [ch.port1] });
  const d = await p;
  t.after(() => {
    d.close();
    ch.port1.close();
  });
  const seen: string[] = [];
  d.on("user", (u) => seen.push(`${u.locale} ${u.theme} ${u.timeZone}`));
  last().drop(4401);
  await until(() => held !== undefined, "the second devui:token");
  // the change, while the portal's answer is in flight; then the answer, with the preferences of before
  ch.port2.postMessage({ type: "devui:user", locale: "en", theme: "light", time_zone: "Europe/Lisbon" });
  await until(() => seen.length === 1, "on('user')");
  ch.port2.postMessage({ type: "devui:token", id: held, token: TOKEN, ...old });
  await until(() => d.state === "online", "reconnected");
  await tick(20);
  assert.deepEqual([d.user.locale, d.user.theme, d.user.timeZone], ["en", "light", "Europe/Lisbon"]);
  assert.deepEqual(seen, ["en light Europe/Lisbon"], "the stale answer fired nothing");
});

test("T22.4 control: a token asked after the devui:user still brings its preferences", async (t) => {
  FakeWS.greet = (ws) => ws.push(0x70, 0, 1, welcome());
  const f = frame();
  const h = http(() => ({ status: 200, body: { ticket: "T-12" } }));
  const p = connect(opts({ fetch: h.fetch, window: f.win }));
  await until(() => f.posted.length > 0, "devui:hello");
  const ch = canal();
  const answers = [
    { locale: "pt-BR", theme: "dark", time_zone: "America/Sao_Paulo" },
    { locale: "es", theme: "light", time_zone: "Asia/Tokyo" },
  ];
  let k = 0;
  portalSide(ch.port2, (id) => (id === undefined ? undefined : { type: "devui:token", id, token: TOKEN, ...answers[k++] }));
  f.send({ source: f.parent, origin: PORTAL, data: { type: "devui:port" }, ports: [ch.port1] });
  const d = await p;
  t.after(() => {
    d.close();
    ch.port1.close();
  });
  ch.port2.postMessage({ type: "devui:user", locale: "en", theme: "light", time_zone: "Europe/Lisbon" });
  await until(() => d.user.timeZone === "Europe/Lisbon", "devui:user");
  const ws = last();
  ws.drop(4401);
  await until(() => last() !== ws && d.state === "online", "reconnected");
  assert.deepEqual([d.user.locale, d.user.theme, d.user.timeZone], ["es", "light", "Asia/Tokyo"]);
});

test("T22.4: after close(), a devui:user neither changes s.user nor fires on('user')", async (t) => {
  FakeWS.greet = (ws) => ws.push(0x70, 0, 1, welcome());
  const f = frame();
  const h = http(() => ({ status: 200, body: { ticket: "T-13" } }));
  const p = connect(opts({ fetch: h.fetch, window: f.win }));
  await until(() => f.posted.length > 0, "devui:hello");
  const ch = canal();
  portalSide(ch.port2, (id) => (id === undefined ? undefined : { type: "devui:token", id, token: TOKEN, locale: "pt-BR", theme: "dark", time_zone: "America/Sao_Paulo" }));
  f.send({ source: f.parent, origin: PORTAL, data: { type: "devui:port" }, ports: [ch.port1] });
  const d = await p;
  t.after(() => ch.port1.close());
  let fired = 0;
  d.on("user", () => fired++);
  d.close();
  ch.port2.postMessage({ type: "devui:user", locale: "en", theme: "light", time_zone: "Europe/Lisbon" });
  await tick(30);
  assert.equal(fired, 0);
  assert.equal(d.user.timeZone, "America/Sao_Paulo");
});

test("T22.4: a time zone the engine takes that is not an IANA name (an offset) keeps the one before", async (t) => {
  FakeWS.greet = (ws) => ws.push(0x70, 0, 1, welcome());
  const f = frame();
  const h = http(() => ({ status: 200, body: { ticket: "T-14" } }));
  const p = connect(opts({ fetch: h.fetch, window: f.win }));
  await until(() => f.posted.length > 0, "devui:hello");
  const ch = canal();
  portalSide(ch.port2, (id) => (id === undefined ? undefined : { type: "devui:token", id, token: TOKEN, time_zone: "America/Sao_Paulo" }));
  f.send({ source: f.parent, origin: PORTAL, data: { type: "devui:port" }, ports: [ch.port1] });
  const d = await p;
  t.after(() => {
    d.close();
    ch.port1.close();
  });
  for (const z of ["+03:00", "-0300"]) ch.port2.postMessage({ type: "devui:user", locale: null, theme: null, time_zone: z });
  ch.port2.postMessage({ type: "devui:user", locale: null, theme: null, time_zone: "Etc/GMT+3" });
  await until(() => d.user.timeZone === "Etc/GMT+3", "the IANA one");
  ch.port2.postMessage({ type: "devui:user", locale: null, theme: null, time_zone: "+03:00" });
  await tick(20);
  assert.equal(d.user.timeZone, "Etc/GMT+3");
});

// ---- 22/12/2026: `devui:presence`, the device's presence changed, through the portal's port ----

/** The `devui:presence` the frame got from `from` on. */
const notices = (got: unknown[], from = 0) => got.slice(from).filter((m) => (m as { type?: string }).type === "devui:presence");
const NOTICE = { type: "devui:presence" };
const welcomeWith = (on: number) => tlvs([0x60, u8(1)], [0x77, u8(1)], [0x61, new Uint8Array(8)], [0x78, u8(on)]);
/** The relay's ids only grow in a connection. */
let relayId = 100;
/** EVENT presence of the relay, on `device`. */
const said = (ws: FakeWS, on: number, device = 0) => ws.push(0x71, 0, relayId++, tlvs([0x7a, u8(1)], [0x78, u8(on)]), device);

test("devui:presence: each change the relay tells goes to the frame, bare; the first WELCOME and a repeated one do not", async (t) => {
  const { d, got, ch } = await framed({});
  t.after(() => (d.close(), ch.port1.close()));
  await tick(20);
  assert.deepEqual(notices(got), [], "the first WELCOME is no change");
  said(last(), 1); // what the WELCOME had said
  last().push(0x71, 0, relayId++, tlvs([0x7a, u8(2)], [0x30, new Uint8Array(32)])); // EVENT update: not the presence
  await tick(20);
  assert.deepEqual(notices(got), [], "nothing changed");
  said(last(), 0);
  await until(() => notices(got).length === 1, "the device left");
  said(last(), 0); // offline again: the same
  await tick(20);
  assert.deepEqual(notices(got), [NOTICE], "exactly the type, once");
  said(last(), 1);
  await until(() => notices(got).length === 2, "the device came back");
  assert.deepEqual(notices(got), [NOTICE, NOTICE]);
});

test("devui:presence: a first WELCOME with the device offline does not tell; the device coming does", async (t) => {
  const { d, got, ch } = await framed({}, undefined, {}, (ws) => ws.push(0x70, 0, 1, welcomeWith(0)));
  t.after(() => (d.close(), ch.port1.close()));
  await tick(20);
  assert.equal(d.state, "offline");
  assert.deepEqual(notices(got), []);
  said(last(), 1);
  await until(() => notices(got).length === 1, "the device came");
});

test("devui:presence: a reconnection tells only when the WELCOME brings another presence; the lib's own drop never does", async (t) => {
  const { d, got, ch } = await framed({});
  t.after(() => (d.close(), ch.port1.close()));
  const back = async (on: number): Promise<void> => {
    const ws = last();
    FakeWS.greet = (w) => w.push(0x70, 0, 1, welcomeWith(on));
    ws.drop(1006);
    assert.equal(d.state, "reconnecting");
    await until(() => last() !== ws && d.state === (on ? "online" : "offline"), "reconnected");
    await tick(20);
  };
  await back(1);
  assert.deepEqual(notices(got), [], "the same presence");
  await back(0);
  assert.deepEqual(notices(got), [NOTICE], "it left while the lib was away");
  await back(0);
  assert.equal(notices(got).length, 1, "still offline");
  await back(1);
  assert.equal(notices(got).length, 2, "it came back while the lib was away");
  last().drop(4403);
  await until(() => got.some((m) => (m as { type?: string }).type === "devui:closed"), "devui:closed");
  await tick(20);
  assert.equal(notices(got).length, 2, "closed is not the presence");
});

test("devui:presence: ERROR OFFLINE and the device's DATA move the state, not the presence; the relay's next word still tells", async (t) => {
  const { d, got, ch } = await framed({});
  t.after(() => (d.close(), ch.port1.close()));
  last().push(0x7f, 0, 0, tlvs([0x72, new Uint8Array([4503 & 0xff, 4503 >> 8])]));
  assert.equal(d.state, "offline");
  await tick(20);
  assert.deepEqual(notices(got), [], "an ERROR is not the presence");
  said(last(), 0); // the state is offline already, and the presence changes now
  await until(() => notices(got).length === 1, "the EVENT after the ERROR");
  last().push(0x20, 0x04, relayId++, new TextEncoder().encode("oi"));
  assert.equal(d.state, "online");
  await tick(20);
  assert.equal(notices(got).length, 1, "a DATA is not the presence");
  said(last(), 1); // the state is online already
  await until(() => notices(got).length === 2, "the EVENT after the DATA");
});

test("devui:presence: on an app's page, a change of any of its devices tells, each against its own last word", async (t) => {
  const app = (bomba: number, caixa: number) => (ws: FakeWS): void => {
    const list = new Uint8Array(["bomba", "caixa"].flatMap((a) => [0, a.length, ...new TextEncoder().encode(a)]));
    ws.push(0x70, 0, 1, tlvs([0x60, u8(1)], [0x61, new Uint8Array(8)], [0x83, list]));
    ws.push(0x70, 0, 2, welcomeWith(bomba), 1);
    ws.push(0x70, 0, 3, welcomeWith(caixa), 2);
  };
  const { d, got, ch } = await framed({}, undefined, {}, app(1, 0));
  t.after(() => (d.close(), ch.port1.close()));
  await tick(20);
  assert.deepEqual([d.device("bomba")?.state, d.device("caixa")?.state], ["online", "offline"]);
  assert.deepEqual(notices(got), [], "the first WELCOME of each, one online and the other not");
  said(last(), 1, 1);
  said(last(), 0, 2);
  await tick(20);
  assert.deepEqual(notices(got), [], "each repeats its own");
  said(last(), 1, 2);
  await until(() => notices(got).length === 1, "the second device came");
  said(last(), 0, 1);
  await until(() => notices(got).length === 2, "the first one left");
  // while the lib was away, only the second changed
  const ws = last();
  FakeWS.greet = app(0, 0);
  ws.drop(1006);
  await until(() => last() !== ws && d.device("caixa")?.state === "offline", "reconnected");
  await tick(20);
  assert.deepEqual(notices(got), [NOTICE, NOTICE, NOTICE]);
});

test("devui:presence: a port that throws is swallowed, and the page still hears the state", async (t) => {
  const { d, ch } = await framed({});
  t.after(() => d.close());
  let tried = 0;
  ch.port1.postMessage = () => {
    tried++;
    throw new Error("the port is gone");
  };
  said(last(), 0);
  assert.equal(tried, 1);
  assert.equal(d.state, "offline");
  said(last(), 1);
  assert.equal(d.state, "online");
});

test("devui:presence: in the local mode there is no port, and nothing is told, to the window nor to the bridge", async (t) => {
  FakeWS.greet = (ws) => ws.push(0x70, 0, 1, welcome());
  const f = frame();
  const bridge: string[] = [];
  Object.assign(f.win, { ReactNativeWebView: { postMessage: (x: string) => bridge.push(x) } });
  const h = http(() => assert.fail("no ticket"), { mode: "local", portalOrigins: [] });
  const d = await connect(opts({ fetch: h.fetch, window: f.win }));
  t.after(() => d.close());
  assert.equal(d.transport, "local");
  said(last(), 0);
  assert.equal(d.state, "offline");
  said(last(), 1);
  await tick(20);
  assert.deepEqual([f.posted, bridge], [[], []]);
});
