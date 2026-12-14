// The local mode (F3 T9.2; spec §13g, P77): the board serves the page, the lib and `/_devui/env` with `mode: "local"`
// on the LAN or its AP. The lib then opens the WebSocket of the same origin with no portal, token nor ticket (the
// board's login is a cookie the browser sends), reads the env again at each attempt (401: the login ended, `logout`,
// and the page reloads for the board's login), and leaves the links to the browser (no frame). The same bundle opens
// in the cloud (connect.test.ts) and here.

import { test } from "node:test";
import assert from "node:assert/strict";
import { connect, type ConnectOptions, type LinkWindow, mediateLinks, type WindowLike } from "../src/v1.ts";
import { FakeWS, last, tick, tlvs, u8 } from "./fake.ts";

type Answer = { status: number; body: unknown };

/** The board's fetch: `/_devui/env` answered by `env(n)` (the n-th ask); anything else is a test failure. */
function board(env: (n: number) => Answer) {
  const calls: { url: string; credentials: string | undefined }[] = [];
  let n = 0;
  const fetch: NonNullable<ConnectOptions["fetch"]> = async (url, init) => {
    calls.push({ url, credentials: init.credentials });
    assert.equal(url, "/_devui/env", "the local mode asks the board nothing but its env");
    const a = env(n++);
    return { ok: a.status >= 200 && a.status < 300, status: a.status, headers: { get: () => null }, json: async () => a.body };
  };
  return { fetch, calls };
}

const LOCAL = { status: 200, body: { mode: "local", portalOrigins: [] } };
/** The board's WELCOME (§13g): operator, can send, its pseudonym, present. */
const welcome = () => tlvs([0x60, u8(2)], [0x77, u8(1)], [0x61, new Uint8Array(8).fill(7)], [0x78, u8(1)]);
/** A page with no parent: the board's page is no frame. */
const top = (): WindowLike => {
  const w: WindowLike = { parent: null, addEventListener() {}, removeEventListener() {} };
  (w as { parent: unknown }).parent = w;
  return w;
};

function opts(o: Partial<ConnectOptions>): ConnectOptions {
  return { url: "ws://192.168.0.7/_devui/ws", WebSocket: FakeWS, random: () => 0, welcomeMs: 1000, window: top(), ...o };
}

async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i++) await tick(5);
  assert.ok(cond(), what);
}

test.afterEach(() => {
  FakeWS.greet = null;
  delete (globalThis as { location?: unknown }).location;
});

test("mode local: the WebSocket of the same origin, no ticket; transport local, the board's role; storage UNAVAILABLE", async () => {
  FakeWS.greet = (ws) => ws.push(0x70, 0, 1, welcome());
  const b = board(() => LOCAL);
  const before = FakeWS.all.length;
  const d = await connect(opts({ fetch: b.fetch }));
  assert.equal(FakeWS.all.length, before + 1);
  assert.equal(last().url, "ws://192.168.0.7/_devui/ws", "no ticket, no query: the login is the cookie");
  assert.equal(last().protocol, "devui-web.1");
  assert.deepEqual(b.calls, [{ url: "/_devui/env", credentials: "same-origin" }], "the env with the board's cookie");
  assert.equal(d.transport, "local");
  assert.equal(d.state, "online");
  assert.equal(d.user.role, "operator");
  assert.equal(d.user.canSend, true);
  assert.equal(d.user.id, "0707070707070707");
  await assert.rejects(d.storage.get("k"), (e: { code: string }) => e.code === "UNAVAILABLE");
  // send, request and on are those of the cloud
  const sent = d.send({ led: true });
  const f = last().frames().at(-1);
  assert.ok(f && f.type === 0x20 && f.session === 0 && f.payload === '{"led":true}');
  last().push(0x21, 0, f.id, tlvs([0x71, u8(1)]));
  await sent;
  const got: unknown[] = [];
  d.on("message", (m) => got.push(m));
  last().push(0x20, 0x04 | 0x10, 2, new TextEncoder().encode('{"led":true}'));
  await tick();
  assert.deepEqual(got, [{ led: true }]);
  d.close();
});

test("mode local: each attempt asks the env again; 401 (the board restarted) closes with logout and reloads the page", async () => {
  FakeWS.greet = (ws) => ws.push(0x70, 0, 1, welcome());
  let reloads = 0;
  (globalThis as { location?: unknown }).location = { hostname: "192.168.0.7", host: "192.168.0.7", protocol: "http:", hash: "", reload: () => reloads++ };
  const b = board((n) => (n < 2 ? LOCAL : { status: 401, body: { error: "login" } }));
  const d = await connect(opts({ fetch: b.fetch }));
  assert.equal(d.state, "online");
  last().drop(1006); // the board went down
  await until(() => b.calls.length === 2, "asked the env again");
  await until(() => FakeWS.all.at(-1) !== undefined && d.state === "online", "reconnected");
  last().drop(1006);
  await until(() => d.state === "closed", "closed");
  assert.equal(d.closeReason, "logout");
  assert.equal(b.calls.length, 3);
  assert.equal(reloads, 1, "the page again: the board shows its login");
});

test("mode local: the board away (restarting, out of the Wi-Fi) is waited with the backoff, never a reload", async () => {
  FakeWS.greet = (ws) => ws.push(0x70, 0, 1, welcome());
  let reloads = 0;
  (globalThis as { location?: unknown }).location = { hostname: "192.168.0.7", host: "192.168.0.7", protocol: "http:", hash: "", reload: () => reloads++ };
  let away = false;
  let asked = 0;
  const fetch: NonNullable<ConnectOptions["fetch"]> = async () => {
    asked++;
    if (away) throw new TypeError("Failed to fetch"); // the board does not answer
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => LOCAL.body };
  };
  const d = await connect(opts({ fetch }));
  assert.equal(d.state, "online");
  away = true;
  last().drop(1006);
  await until(() => asked >= 3, "kept asking the board");
  assert.equal(reloads, 0, "no reload while the board is away: the browser would show its own error page");
  assert.notEqual(d.state, "closed");
  away = false;
  await until(() => d.state === "online", "back online when the board answers");
  assert.equal(reloads, 0);
  d.close();
});

test("control: the env of the cloud keeps the portal's way (no WebSocket without a ticket)", async () => {
  const b = board(() => ({ status: 200, body: { mode: "cloud", portalOrigins: [] } }));
  const before = FakeWS.all.length;
  const d = await connect(opts({ fetch: b.fetch }));
  assert.equal(d.transport, "cloud");
  assert.equal(d.state, "closed");
  assert.equal(d.closeReason, "logout", "no portal, no token: never a WebSocket of its own");
  assert.equal(FakeWS.all.length, before);
});

test("mode local: links and window.open stay the browser's (no frame, no portal)", async () => {
  let local = false;
  let opened: unknown[] = [];
  let listener: ((e: { defaultPrevented: boolean; target: unknown; preventDefault(): void }) => void) | undefined;
  const w: LinkWindow = {
    location: { href: "http://192.168.0.7/", host: "192.168.0.7" },
    open: (...a: unknown[]) => {
      opened = a;
      return "a janela";
    },
    document: { addEventListener: (_t, fn) => (listener = fn) },
  };
  const posted: unknown[] = [];
  mediateLinks(w, () => Promise.resolve({ postMessage: (m) => posted.push(m), addEventListener() {}, removeEventListener() {} }), () => local);
  const click = (): boolean => {
    let prevented = false;
    const a = { href: "https://exemplo.com/", getAttribute: (n: string) => (n === "target" ? "_blank" : null), hasAttribute: () => false };
    listener?.({ defaultPrevented: false, target: { closest: () => a }, preventDefault: () => (prevented = true) });
    return prevented;
  };
  // in the cloud's frame: through the portal
  assert.equal((w.open as (u: string) => unknown)("https://exemplo.com/"), null);
  assert.equal(click(), true);
  await tick();
  assert.equal(posted.length, 2);
  // local: the browser's own
  local = true;
  assert.equal((w.open as (u: string, t: string) => unknown)("https://exemplo.com/", "_blank"), "a janela");
  assert.deepEqual(opened, ["https://exemplo.com/", "_blank"]);
  assert.equal(click(), false);
  await tick();
  assert.equal(posted.length, 2);
});

// T22.4 (scope 2026-11-10-fuso-e-preferencias-na-ui §2.4, question F): the board's env brings the locale and the time
// zone it got from its owner's account; the lib takes them (each only when valid); without them, null (the browser's).
test("mode local: d.user.locale and d.user.timeZone from the board's env; null without them or out of shape; the theme stays the browser's", async (t) => {
  FakeWS.greet = (ws) => ws.push(0x70, 0, 1, welcome());
  const envs = [
    { status: 200, body: { mode: "local", portalOrigins: [], locale: "en", time_zone: "Europe/Lisbon" } },
    // the board's next answer: a time zone out of shape and no locale; in the env both are null then (spec §13l.4)
    { status: 200, body: { mode: "local", portalOrigins: [], time_zone: "Nowhere/Land" } },
    { status: 200, body: { mode: "local", portalOrigins: [], locale: "en", time_zone: "Asia/Tokyo" } },
  ];
  const b = board((n) => envs[Math.min(n, envs.length - 1)] as Answer);
  const d = await connect(opts({ fetch: b.fetch }));
  t.after(() => d.close());
  assert.deepEqual([d.user.locale, d.user.theme, d.user.timeZone], ["en", null, "Europe/Lisbon"]);
  const seen: (string | null)[] = [];
  d.on("user", (u) => seen.push(u.timeZone));
  last().drop(1006);
  await until(() => b.calls.length === 2 && d.state === "online", "the second attempt");
  assert.deepEqual(seen, [null]);
  assert.deepEqual([d.user.locale, d.user.theme, d.user.timeZone], [null, null, null]);
  last().drop(1006);
  await until(() => b.calls.length === 3 && d.state === "online", "the third attempt");
  assert.deepEqual(seen, [null, "Asia/Tokyo"]);

  const bare = board(() => LOCAL);
  const e = await connect(opts({ fetch: bare.fetch }));
  t.after(() => e.close());
  assert.deepEqual([e.user.locale, e.user.theme, e.user.timeZone], [null, null, null], "a board that never got them: null");
});
