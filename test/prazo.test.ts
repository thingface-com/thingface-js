// The deadlines of the page and the time it did not run (proposal of 21/12/2026, ramo prazo-escondida): the app's
// process frozen by Android, a page the browser froze (Page Lifecycle), the device asleep. Nothing runs while frozen,
// neither the page nor the app; at the thaw, the overdue timers fire together, before or after the answers already on
// their way. The frozen time does not count against a request: a timer that comes more than STALL_MS late gives the
// request GRACE_MS more, and the page shown again (or resumed) gives each deadline at least GRACE_MS. The frozen
// process is the mocked clock moving without running the timers (`setTime`); the thaw, a `tick(0)`.

import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { connect, type ConnectOptions, type Device, DevuiError, type DocLike, type PortalMessage, type PortLike, type WindowLike } from "../src/v1.ts";
import { FakeWS, last, opts, tlvs, u8 } from "./fake.ts";

const GRACE_MS = 3_000;
const TIMEOUT = (e: DevuiError) => e.code === "TIMEOUT";

const flush = () => new Promise((r) => setImmediate(r));

/** The page's document, with its listeners by type: `show`/`hide` fire `visibilitychange`, `resume` the Page
 * Lifecycle's `resume` (a page the browser froze runs again). */
function page(hidden = false) {
  const fns = new Map<string, Set<() => void>>();
  const doc: DocLike = {
    hidden,
    addEventListener: (t, f) => void (fns.get(t) ?? fns.set(t, new Set()).get(t))?.add(f),
    removeEventListener: (t, f) => void fns.get(t)?.delete(f),
  };
  const fire = (t: string) => {
    for (const f of [...(fns.get(t) ?? [])]) f();
  };
  const set = (h: boolean) => {
    doc.hidden = h;
    fire("visibilitychange");
  };
  const count = () => [...fns.values()].reduce((n, s) => n + s.size, 0);
  return { doc, hide: () => set(true), show: () => set(false), resume: () => fire("resume"), count };
}

/** The process frozen for `ms`: the clock moves, no timer runs; then the thaw, where the overdue ones fire. */
async function freeze(ms: number): Promise<void> {
  mock.timers.setTime(Date.now() + ms);
  await thaw();
}

async function thaw(): Promise<void> {
  mock.timers.tick(0);
  await flush();
}

/** Moves the mocked clock in steps of 100 ms, running the promises between them: no step is late. */
async function advance(ms: number): Promise<void> {
  for (let t = 0; t < ms; t += 100) {
    mock.timers.tick(Math.min(100, ms - t));
    await flush();
  }
}

/** The lib on a relay of the F0 (online at once), with the page's document and, when given, the portal's port. */
async function online(o: Partial<ConnectOptions> = {}): Promise<Device> {
  const p = connect(opts(o));
  await thaw();
  await thaw();
  const d = await p;
  assert.equal(d.state, "online");
  return d;
}

/** Records how a promise settled, without awaiting it. */
function watch<T>(p: Promise<T>) {
  const s: { value?: T; error?: DevuiError; done: boolean } = { done: false };
  p.then(
    (v) => Object.assign(s, { value: v, done: true }),
    (e: DevuiError) => Object.assign(s, { error: e, done: true }),
  );
  return s;
}

/** The device's REPLY (DATA with REPLY and TEXT) to the request `id`. */
const reply = (ws: FakeWS, id: number, text: string) => ws.push(0x20, 0x40 | 0x04, id, new TextEncoder().encode(text));

test.beforeEach(() => mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000_000 }));
test.afterEach(() => {
  FakeWS.greet = null;
  mock.timers.reset();
});

test("frozen with a request on its way: the overdue timer does not fail it; the answer that comes after the thaw resolves it", async () => {
  const pg = page();
  const d = await online({ document: pg.doc });
  const ws = last();
  const r = watch(d.request("x"));
  pg.hide(); // the app goes to the background
  await freeze(60_000); // Android freezes the process; at the thaw, the 10 s timer is 50 s late
  assert.equal(r.done, false, "the frozen time does not count: no TIMEOUT at the thaw");
  reply(ws, 1, '{"ok":1}'); // the answer that was in the socket
  await flush();
  assert.deepEqual(r.value, { ok: 1 });
  d.close();
});

test("frozen: the request still ends, with TIMEOUT, GRACE_MS after the thaw when no answer comes; and again after a second freeze", async () => {
  const pg = page();
  const d = await online({ document: pg.doc });
  const r = watch(d.request("x"));
  await freeze(60_000);
  await advance(GRACE_MS - 100);
  assert.equal(r.done, false, "inside the grace");
  await advance(100);
  assert.ok(r.error && TIMEOUT(r.error), "TIMEOUT at the end of the grace");
  // the grace itself frozen: another grace, counted from the next thaw, then TIMEOUT; never waiting for good
  const s = watch(d.send("y", { ack: "device" }));
  await freeze(30_000);
  await advance(1_000);
  await freeze(30_000);
  assert.equal(s.done, false);
  await advance(GRACE_MS);
  assert.ok(s.error && TIMEOUT(s.error));
  assert.equal(pg.count(), 1, "only the lib's own visibilitychange is left: the deadlines let go of the document");
  d.close();
  assert.equal(pg.count(), 0);
});

test("a page that runs: TIMEOUT in 10 s as before, shown or hidden (a hidden tab of the portal, whose timers the browser throttles to 1 s)", async () => {
  const pg = page();
  const d = await online({ document: pg.doc });
  const r = watch(d.request("x"));
  await advance(9_900);
  assert.equal(r.done, false);
  await advance(100);
  assert.ok(r.error && TIMEOUT(r.error), "10 s, no grace");
  // hidden and not frozen (the bridge of the app delivers in the background; a tab of the portal): the same deadline;
  // hiding gives no grace, only the return does
  const h = watch(d.request("x", { timeout: 5_000 }));
  for (let t = 0; t < 4; t++) {
    mock.timers.tick(1_000);
    await flush();
  }
  pg.hide(); // 1 s left
  // the throttled timer, 1.5 s late: below STALL_MS, still a timeout
  mock.timers.setTime(Date.now() + 2_500);
  await thaw();
  assert.ok(h.error && TIMEOUT(h.error), "a timer late by less than STALL_MS fails as before");
  d.close();
});

test("the border of STALL_MS: a timer exactly STALL_MS late fails as before; 1 ms later, it is a stop and gives the grace", async () => {
  const STALL_MS = 2_000;
  const pg = page();
  const d = await online({ document: pg.doc });
  const r = watch(d.request("x")); // the 10 s timer, armed now
  mock.timers.setTime(Date.now() + 10_000 + STALL_MS);
  await thaw();
  assert.ok(r.error && TIMEOUT(r.error), "exactly STALL_MS late: not a stop, TIMEOUT as before");
  const q = watch(d.request("x"));
  mock.timers.setTime(Date.now() + 10_000 + STALL_MS + 1);
  await thaw();
  assert.equal(q.done, false, "STALL_MS + 1 ms late: a stop, the grace");
  await advance(GRACE_MS - 100);
  assert.equal(q.done, false);
  await advance(100);
  assert.ok(q.error && TIMEOUT(q.error), "and then it ends");
  d.close();
});

test("shown again or resumed with more than GRACE_MS left: the deadline keeps its own end, not cut to GRACE_MS", async () => {
  const pg = page();
  const d = await online({ document: pg.doc });
  const r = watch(d.request("x"));
  await advance(1_000);
  pg.hide();
  pg.show(); // 9 s left
  pg.resume();
  await advance(8_900);
  assert.equal(r.done, false, "the 10 s still count, not 3 s from the return");
  await advance(100);
  assert.ok(r.error && TIMEOUT(r.error));
  d.close();
});

test("a hidden tab whose browser keeps every timer a minute late (intensive throttling): the request still ends, after 3 graces", async () => {
  const got: Record<string, unknown>[] = [];
  const port: PortLike = { postMessage: (m) => void got.push(m as Record<string, unknown>), addEventListener: () => {}, removeEventListener: () => {} };
  const pg = page();
  const d = await online({ document: pg.doc, storagePort: () => Promise.resolve(port) });
  pg.hide();
  const r = watch(d.storage.get("k")); // a portal that never answers
  await flush();
  for (let i = 0; i < 3; i++) {
    await freeze(60_000); // each timer, the first and each grace, a minute late
    assert.equal(r.done, false, `grace ${i + 1}`);
  }
  await freeze(60_000);
  assert.ok(r.error && TIMEOUT(r.error), "the fourth late timer fails it: never waiting for good");
  d.close();
});

test("a freeze shorter than the deadline: shown again, the request gets at least GRACE_MS (the time frozen does not eat its answer)", async () => {
  const pg = page();
  const d = await online({ document: pg.doc });
  const ws = last();
  const r = watch(d.request("x"));
  await advance(1_000);
  pg.hide();
  mock.timers.setTime(Date.now() + 8_500); // frozen 8.5 s: the 10 s timer is not due yet, 0.5 s are left
  pg.show();
  await thaw();
  await advance(2_500);
  assert.equal(r.done, false, "without the grace, TIMEOUT 0.5 s after the return");
  reply(ws, 1, "ok");
  await flush();
  assert.equal(r.value, "ok");
  // the Page Lifecycle's `resume` (a tab the browser froze, still hidden) gives the same grace
  const q = watch(d.request("x"));
  await advance(1_000);
  mock.timers.setTime(Date.now() + 8_500);
  pg.resume();
  await thaw();
  await advance(GRACE_MS - 100);
  assert.equal(q.done, false);
  await advance(100);
  assert.ok(q.error && TIMEOUT(q.error), "and then it ends");
  d.close();
});

test("the host's requests (s.storage, s.db) count the same way: frozen, the answer of the app after the thaw resolves them", async () => {
  // the host's side of the port: records what came; the test answers
  const got: Record<string, unknown>[] = [];
  const fns = new Set<(ev: { data: unknown }) => void>();
  const port: PortLike = {
    postMessage: (m) => void got.push(m as Record<string, unknown>),
    addEventListener: (_t, f) => void fns.add(f),
    removeEventListener: (_t, f) => void fns.delete(f),
  };
  const answer = (m: unknown) => {
    for (const f of [...fns]) f({ data: m });
  };
  const pg = page();
  const d = await online({ document: pg.doc, storagePort: () => Promise.resolve(port) });
  const r = watch(d.storage.get("k"));
  await flush();
  assert.equal(got.length, 1);
  pg.hide();
  await freeze(60_000);
  assert.equal(r.done, false, "storage: not TIMEOUT at the thaw");
  answer({ type: "devui:storage", id: got[0]?.id, ok: true, value: "7" });
  await flush();
  assert.equal(r.value, 7);
  pg.show();
  const q = watch(d.db.table("t").find());
  await flush();
  await freeze(60_000);
  assert.equal(q.done, false, "db: not TIMEOUT at the thaw");
  answer({ type: "devui:db", id: got[1]?.id, status: 200, body: { records: [], cursor: null } });
  await flush();
  assert.deepEqual(q.value, { records: [], cursor: null });
  // and still a deadline: no answer, TIMEOUT GRACE_MS after the thaw
  const z = watch(d.storage.keys());
  await flush();
  await freeze(60_000);
  await advance(GRACE_MS);
  assert.ok(z.error && TIMEOUT(z.error));
  assert.equal(fns.size, 0, "the port's listeners went with the answers");
  d.close();
});

test("frozen while the token is asked (a reconnection right before the background): no `logout`; the token after the thaw opens", async () => {
  const PORTAL = "https://app.thingface.test";
  FakeWS.greet = (ws) => ws.push(0x70, 0, 1, tlvs([0x60, u8(1)], [0x77, u8(1)], [0x61, new Uint8Array(8)], [0x78, u8(1)]));
  // the page's fetch: the env and the ticket
  const fetch: NonNullable<ConnectOptions["fetch"]> = async (url) => {
    const body = url === "/_devui/env" ? { mode: "cloud", portalOrigins: [PORTAL] } : { ticket: "T-1" };
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => body };
  };
  // the frame's window and the portal's port, whose messages the test delivers
  const listeners = new Set<(ev: PortalMessage) => void>();
  const parent = { postMessage: () => {} };
  const win: WindowLike = { parent, addEventListener: (_t, f) => listeners.add(f), removeEventListener: (_t, f) => listeners.delete(f) };
  const asked: { id?: unknown }[] = [];
  const fns = new Set<(ev: { data: unknown }) => void>();
  const port: PortLike = {
    postMessage: (m) => void asked.push(m as { id?: unknown }),
    addEventListener: (_t, f) => void fns.add(f),
    removeEventListener: (_t, f) => void fns.delete(f),
  };
  const pg = page();
  const p = connect({ url: "wss://rotulo.conteudo.test/_devui/ws", WebSocket: FakeWS, random: () => 0, welcomeMs: 1000, fetch, window: win, document: pg.doc });
  for (let i = 0; i < 5; i++) await flush();
  for (const f of [...listeners]) f({ source: parent, origin: PORTAL, data: { type: "devui:port" }, ports: [port] });
  for (let i = 0; i < 5 && asked.length === 0; i++) await flush();
  assert.equal((asked[0] as { type?: string })?.type, "devui:token");
  pg.hide();
  await freeze(60_000); // the token's 10 s timer, 50 s late
  for (const f of [...fns]) f({ data: { type: "devui:token", id: asked[0]?.id, token: "eyJh.eyJi.c2ln", locale: null, theme: null, time_zone: null } });
  for (let i = 0; i < 5; i++) await thaw();
  const d = await p;
  assert.equal(d.closeReason, null, "not `logout`: the token came after the thaw");
  assert.equal(d.state, "online");
  d.close();
});

test("frozen while the app's port is awaited (the WebView's bridge): the wait goes on; the port after the thaw opens", async () => {
  FakeWS.greet = (ws) => ws.push(0x70, 0, 1, tlvs([0x60, u8(1)], [0x77, u8(1)], [0x61, new Uint8Array(8)], [0x78, u8(1)]));
  const fetch: NonNullable<ConnectOptions["fetch"]> = async (url) => {
    const body = url === "/_devui/env" ? { mode: "cloud", portalOrigins: ["https://app.thingface.test"] } : { ticket: "T-1" };
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => body };
  };
  // the main document of the app's WebView: its own parent, and the bridge records the texts the lib posts
  const posted: string[] = [];
  const win = { addEventListener: () => undefined, removeEventListener: () => undefined } as unknown as WindowLike;
  win.parent = win;
  win.ReactNativeWebView = { postMessage: (text: string) => void posted.push(text) };
  const host = (m: unknown) => win.devuiHost?.(JSON.stringify(m));
  const pg = page();
  const p = connect({ url: "wss://rotulo.conteudo.test/_devui/ws", WebSocket: FakeWS, random: () => 0, welcomeMs: 1000, fetch, window: win, document: pg.doc });
  for (let i = 0; i < 5 && posted.length === 0; i++) await flush();
  assert.equal(posted[0], JSON.stringify({ type: "devui:hello", v: 1 }));
  pg.hide();
  await freeze(60_000); // the port's 10 s timer, 50 s late
  assert.equal(typeof win.devuiHost, "function", "the frozen time does not count: the wait for the port goes on");
  host({ type: "devui:port" });
  const ask = () => posted.map((t) => JSON.parse(t) as { type: string; id?: number }).find((m) => m.type === "devui:token");
  for (let i = 0; i < 5 && !ask(); i++) await flush();
  host({ type: "devui:token", id: ask()?.id, token: "eyJh.eyJi.c2ln" });
  for (let i = 0; i < 5; i++) await thaw();
  const d = await p;
  assert.equal(d.closeReason, null);
  assert.equal(d.state, "online");
  d.close();
});

test("frozen right after the interface opened, before the app saw the hello: the page thaws first, the port 50 ms later; no `logout`", async () => {
  FakeWS.greet = (ws) => ws.push(0x70, 0, 1, tlvs([0x60, u8(1)], [0x77, u8(1)], [0x61, new Uint8Array(8)], [0x78, u8(1)]));
  for (const before of ["the env", "the hello"] as const) {
    // the env held until the test lets it go: "the env" freezes before the lib said any hello
    let envGo: (() => void) | null = null;
    const fetch: NonNullable<ConnectOptions["fetch"]> = async (url) => {
      if (url === "/_devui/env" && before === "the env") await new Promise<void>((r) => (envGo = r));
      const body = url === "/_devui/env" ? { mode: "cloud", portalOrigins: ["https://app.thingface.test"] } : { ticket: "T-1" };
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => body };
    };
    // the main document of the app's WebView; the app, frozen with the page, sees nothing the lib posts until it thaws
    const posted: string[] = [];
    const win = { addEventListener: () => undefined, removeEventListener: () => undefined } as unknown as WindowLike;
    win.parent = win;
    win.ReactNativeWebView = { postMessage: (text: string) => void posted.push(text) };
    const host = (m: unknown) => win.devuiHost?.(JSON.stringify(m));
    const pg = page();
    const p = connect({ url: "wss://rotulo.conteudo.test/_devui/ws", WebSocket: FakeWS, random: () => 0, welcomeMs: 1000, fetch, window: win, document: pg.doc });
    let stopped: string | null = null;
    void p.then((d) => d.on("state", () => (stopped = d.closeReason)));
    for (let i = 0; i < 5; i++) await flush();
    assert.equal(posted.length, before === "the env" ? 0 : 1, `${before}: what the lib said before the freeze`);
    pg.hide(); // home
    mock.timers.setTime(Date.now() + 90_000); // frozen 90 s, the page and the app
    // the page thaws first: its overdue timers run (the hello's interval, the port's 10 s), and the env comes
    mock.timers.tick(0);
    await flush();
    (envGo as (() => void) | null)?.();
    for (let i = 0; i < 5; i++) await flush();
    mock.timers.tick(27);
    await flush();
    pg.show(); // the app comes back to the front
    mock.timers.tick(23);
    await flush();
    assert.equal(typeof win.devuiHost, "function", `${before}: still waiting for the port 50 ms after the thaw`);
    assert.ok(posted.some((t) => JSON.parse(t).type === "devui:hello"), `${before}: the hello`);
    host({ type: "devui:port" }); // the app thawed: it opens the port
    const ask = () => posted.map((t) => JSON.parse(t) as { type: string; id?: number }).find((m) => m.type === "devui:token");
    for (let i = 0; i < 5 && !ask(); i++) await flush();
    mock.timers.tick(50);
    await flush();
    host({ type: "devui:token", id: ask()?.id, token: "eyJh.eyJi.c2ln" });
    for (let i = 0; i < 5; i++) await thaw();
    const d = await p;
    assert.equal(d.closeReason, null, `${before}: not \`logout\``);
    assert.equal(stopped, null);
    assert.equal(d.state, "online", before);
    d.close();
  }
});

test("frozen 7 ms after the token was asked, its answer 3.76 s after the thaw (the emulator, 22/12): no `logout`; the next attempt asks again and opens", async () => {
  // the app thawed with the page: its request for the token only left then (1.9 s), and the bridge took 1.8 s more;
  // GRACE_MS (3 s) ran out first. The lib's deadline is no token for now: the backoff, and a token asked again
  FakeWS.greet = (ws) => ws.push(0x70, 0, 1, tlvs([0x60, u8(1)], [0x77, u8(1)], [0x61, new Uint8Array(8)], [0x78, u8(1)]));
  const fetch: NonNullable<ConnectOptions["fetch"]> = async (url) => {
    const body = url === "/_devui/env" ? { mode: "cloud", portalOrigins: ["https://app.thingface.test"] } : { ticket: "T-1" };
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => body };
  };
  const posted: string[] = [];
  const win = { addEventListener: () => undefined, removeEventListener: () => undefined } as unknown as WindowLike;
  win.parent = win;
  win.ReactNativeWebView = { postMessage: (text: string) => void posted.push(text) };
  const host = (m: unknown) => win.devuiHost?.(JSON.stringify(m));
  const asks = () => posted.map((t) => JSON.parse(t) as { type: string; id?: number }).filter((m) => m.type === "devui:token");
  const pg = page();
  const p = connect({ url: "wss://rotulo.conteudo.test/_devui/ws", WebSocket: FakeWS, random: () => 0, welcomeMs: 1000, fetch, window: win, document: pg.doc });
  let stopped: string | null = null;
  void p.then((d) => d.on("state", (s) => s === "closed" && (stopped = d.closeReason)));
  for (let i = 0; i < 5 && posted.length === 0; i++) await flush();
  host({ type: "devui:port" });
  for (let i = 0; i < 5 && asks().length === 0; i++) await flush();
  assert.equal(asks().length, 1);
  mock.timers.tick(7);
  await freeze(15_000); // the token's 10 s timer, 5 s late: GRACE_MS from the thaw
  await advance(2_900);
  assert.equal(asks().length, 1, "still the first token, inside the grace");
  await advance(200); // the grace ran out: the attempt fails, the backoff (random 0: at once) asks again
  for (let i = 0; i < 5; i++) await thaw();
  assert.equal(asks().length, 2, "a token asked again");
  assert.equal(stopped, null, "not `logout`");
  await advance(700); // 3.76 s after the thaw: the first answer, late, is the first request's, and goes nowhere
  host({ type: "devui:token", id: asks()[0]?.id, token: "eyJh.eyJi.c2ln" });
  host({ type: "devui:token", id: asks()[1]?.id, token: "eyJh.eyJi.c2ln" });
  for (let i = 0; i < 5; i++) await thaw();
  const d = await p;
  assert.equal(d.closeReason, null);
  assert.equal(d.state, "online");
  d.close();
});
