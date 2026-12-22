// The browser leg of the F1 (spec §12.1) against a fake relay: WELCOME, EVENT, TOKEN, PING/PONG, GOAWAY and the
// tab's close codes; and the compatibility with the relay of the F0, which sends no WELCOME.

import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { connect, DevuiError, type ConnectOptions, type Device, type DocLike } from "../src/v1.ts";
import { ack, err, FakeWS, last, opts, tick, tlvs, u16, u32, u64, u8, utf8 } from "./fake.ts";

const HASH_A = new Uint8Array(32).fill(0xaa);
const HASH_B = new Uint8Array(32).fill(0xbb);

/** The WELCOME's TLVs: an operator, online, with the bundle A of range "1"; `extra` adds or replaces. */
function welcome(extra: [number, Uint8Array][] = []): Uint8Array {
  const base = new Map<number, Uint8Array>([
    [0x60, u8(2)], // ROLE: operator
    [0x77, u8(1)], // CAN_SEND
    [0x61, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])], // USER_PSEUDONYM
    [0x78, u8(1)], // PRESENCE: online
    [0x30, HASH_A], // BUNDLE_HASH
    [0x7b, utf8("1")], // PROTO_RANGE
  ]);
  for (const [t, v] of extra) base.set(t, v);
  return tlvs(...base);
}

/** A relay of the F1: the WELCOME is the first frame, id 1. */
function f1(extra: [number, Uint8Array][] = []): void {
  FakeWS.greet = (ws) => ws.push(0x70, 0, 1, welcome(extra));
}

const event = (ws: FakeWS, id: number, ...ts: [number, Uint8Array][]) => ws.push(0x71, 0, id, tlvs(...ts));
const flush = () => new Promise((r) => setImmediate(r));

/** Moves the mocked clock in steps of 1 s, running the promises between them. */
async function advance(ms: number): Promise<void> {
  for (let t = 0; t < ms; t += 1000) {
    mock.timers.tick(Math.min(1000, ms - t));
    await flush();
  }
}

/** connect() under mocked timers: opens the fake socket and settles. */
async function connectMocked(o = {}): Promise<Device> {
  const p = connect(opts({ welcomeMs: 1000, ...o }));
  mock.timers.tick(0);
  await flush();
  return p;
}

test.afterEach(() => {
  FakeWS.greet = null;
  mock.timers.reset();
});

test("WELCOME: online only after it, with the role, canSend, pseudonym and the device's limits", async () => {
  FakeWS.greet = (ws) => setTimeout(() => ws.push(0x70, 0, 1, welcome([
    [0x20, u16(8 + 4)], // MAX_RX_FRAME
    [0x21, u32(10)], // MAX_RX_MSG
  ])), 30);
  let resolved = false;
  const p = connect(opts({ welcomeMs: 1000 })).then((d) => ((resolved = true), d));
  await tick(10);
  assert.equal(resolved, false, "open, but no WELCOME yet");
  const d = await p;
  assert.equal(d.state, "online");
  assert.deepEqual(d.user, { id: "0102030405060708", role: "operator", canSend: true, locale: null, theme: null, timeZone: null });
  const ws = last();
  const s = d.send(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));
  assert.deepEqual(ws.frames().map((f) => [f.id, f.flags, f.payload.length]), [[1, 1, 4], [1, 1, 4], [1, 0, 2]]);
  ack(ws, 1, 1);
  await s;
  await assert.rejects(d.send(new Uint8Array(11)), (e: DevuiError) => e.code === "TOO_LARGE");
  d.close();
});

test("between the open and the WELCOME of a reconnection the page cannot send: OFFLINE, and nothing goes out", async () => {
  f1();
  const d = await connect(opts({ welcomeMs: 60_000 }));
  FakeWS.greet = null; // the relay of the reconnection holds its WELCOME until the test pushes it
  last().drop(1006);
  for (let i = 0; i < 100 && last().readyState !== 1; i++) await tick(2);
  const ws = last();
  assert.equal(ws.readyState, 1, "the new socket is open");
  assert.equal(d.state, "reconnecting");
  await assert.rejects(d.send("x"), (e: DevuiError) => e.code === "OFFLINE");
  assert.equal(ws.sent.length, 0);
  ws.push(0x70, 0, 1, welcome());
  assert.equal(d.state, "online");
  d.close();
});

test("WELCOME with the device away: offline, with since; a reader gets FORBIDDEN without sending", async () => {
  f1([[0x78, u8(0)], [0x79, u64(1_760_000_000_000)], [0x60, u8(3)], [0x77, u8(0)]]);
  const d = await connect(opts({ welcomeMs: 1000 }));
  assert.equal(d.state, "offline");
  assert.deepEqual(d.presence, { since: 1_760_000_000_000, reason: null });
  assert.equal(d.user.role, "reader");
  assert.equal(d.user.canSend, false);
  await assert.rejects(d.send("x"), (e: DevuiError) => e.code === "FORBIDDEN");
  assert.equal(last().sent.length, 0);
  d.close();
});

test("a relay of the F0 (no WELCOME): online after the short wait, with the F0's defaults", async () => {
  const p = connect(opts({ welcomeMs: 40 }));
  await tick(15);
  const ws = last();
  assert.equal(ws.readyState, 1);
  const d = await p;
  assert.equal(d.state, "online");
  assert.deepEqual(d.user, { id: null, role: "owner", canSend: true, locale: null, theme: null, timeZone: null });
  const big = new Uint8Array(1500);
  const s = d.send(big);
  assert.deepEqual(ws.frames().map((f) => f.payload.length), [1016, 484], "pieces by the default 1,024 B");
  ack(ws, 1, 1);
  await s;
  await assert.rejects(d.send(new Uint8Array(4097)), (e: DevuiError) => e.code === "TOO_LARGE");
  d.close();
});

test("a relay of the F0 whose first frame is the 4503 of id 0: offline at once, without waiting (P28)", async () => {
  FakeWS.greet = (ws) => err(ws, 0, 4503);
  const t0 = Date.now();
  const d = await connect(opts({ welcomeMs: 5000 }));
  assert.ok(Date.now() - t0 < 1000, "it did not wait for the WELCOME");
  assert.equal(d.state, "offline");
  d.close();
});

test("EVENT presence: offline with SINCE_MS and REASON, and online again", async () => {
  f1();
  const d = await connect(opts());
  const ws = last();
  const states: string[] = [];
  d.on("state", (s) => states.push(s));
  event(ws, 2, [0x7a, u8(1)], [0x78, u8(0)], [0x79, u64(1_760_000_123_456)], [0x64, u16(1006)]);
  assert.equal(d.state, "offline");
  assert.deepEqual(d.presence, { since: 1_760_000_123_456, reason: 1006 });
  event(ws, 3, [0x7a, u8(1)], [0x78, u8(1)], [0x79, u64(1_760_000_200_000)]);
  assert.equal(d.state, "online");
  assert.deepEqual(d.presence, { since: 1_760_000_200_000, reason: null });
  assert.deepEqual(states, ["offline", "online"]);
  d.close();
});

test("EVENT update: the page hears it, and reloads by itself only when the new range does not cross its own", async () => {
  const g = globalThis as { location?: unknown };
  let reloads = 0;
  f1([[0x7b, utf8("1-2")]]);
  const d = await connect(opts());
  g.location = { reload: () => reloads++ };
  try {
    const ws = last();
    const got: unknown[] = [];
    d.on("update", (u) => got.push(u));
    event(ws, 2, [0x7a, u8(2)], [0x30, HASH_B], [0x7b, utf8("2")]);
    assert.equal(reloads, 0, "2 crosses 1-2: the bar offers the reload");
    assert.deepEqual(got, [{ hash: "bb".repeat(32), range: "2" }]);
    event(ws, 3, [0x7a, u8(2)], [0x30, HASH_A], [0x7b, utf8("2-3")]);
    assert.equal(reloads, 0);
    event(ws, 4, [0x7a, u8(2)], [0x30, HASH_B], [0x7b, utf8("3")]);
    assert.equal(reloads, 1, "3 does not cross 1-2");
    event(ws, 5, [0x7a, u8(2)], [0x30, HASH_A]);
    assert.equal(reloads, 1, "no range: the lib cannot tell, and does not reload");
    event(ws, 6, [0x7a, u8(2)], [0x30, HASH_B], [0x7b, utf8("x")]);
    assert.equal(reloads, 1, "a range it cannot read: no reload");
    assert.equal(got.length, 5);
  } finally {
    delete g.location;
    d.close();
  }
});

test("a WELCOME with another bundle after a reconnection is an update", async () => {
  f1();
  const d = await connect(opts());
  const got: unknown[] = [];
  d.on("update", (u) => got.push(u));
  f1([[0x30, HASH_B]]);
  last().drop(1006);
  for (let i = 0; i < 100 && got.length === 0; i++) await tick(5);
  assert.deepEqual(got, [{ hash: "bb".repeat(32), range: "1" }]);
  d.close();
});

test("PING with id 0 after PING_INTERVAL_S without sending; a send pushes it back", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  f1([[0x51, u16(20)]]);
  const d = await connectMocked();
  const ws = last();
  await advance(19_000);
  assert.equal(ws.sent.length, 0);
  d.send("x").catch(() => {}); // at 19 s: the next PING waits 20 s from here
  await advance(2_000);
  assert.equal(ws.sent.length, 1, "no PING 20 s after the open: it sent at 19 s");
  await advance(18_000);
  const f = ws.frames();
  assert.deepEqual([f[1]?.type, f[1]?.id, f[1]?.flags, f[1]?.payload], [0x73, 0, 0, ""]);
  ws.push(0x74, 0, 0); // PONG
  d.close();
});

test("PONG_TIMEOUT_S without a frame of the relay: the lib closes and reconnects; the relay's frames keep it", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  f1();
  const d = await connectMocked();
  const ws = last();
  const n = FakeWS.all.length;
  const states: string[] = [];
  d.on("state", (s) => states.push(s));
  // the relay answers each PING: the connection lives past 75 s
  for (let i = 0; i < 10; i++) {
    await advance(30_000);
    ws.push(0x74, 0, 0);
  }
  assert.equal(ws.closedWith, null);
  assert.equal(d.state, "online");
  const pings = ws.frames().filter((f) => f.type === 0x73).length;
  assert.ok(pings >= 9, `pings: ${pings}`);
  // now the relay goes mute
  await advance(74_000);
  assert.equal(ws.closedWith, null);
  await advance(2_000);
  assert.equal(ws.closedWith, 1000);
  await advance(1_000);
  assert.equal(FakeWS.all.length, n + 1, "a new socket");
  assert.deepEqual(states, ["reconnecting", "online"]);
  d.close();
});

test("TOKEN: every ~4 min the getter's token goes in a TOKEN frame, with the next id", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  f1();
  let k = 0;
  const d = await connectMocked({ getToken: () => Promise.resolve(`tok${++k}`) });
  const ws = last();
  ws.push(0x74, 0, 0);
  const s = d.send("x");
  ack(ws, 1, 1);
  await s;
  const tokens = () => ws.frames().filter((f) => f.type === 0x72);
  for (let t = 0; t < 239; t++) {
    await advance(1_000);
    ws.push(0x74, 0, 0); // the relay is alive
  }
  assert.equal(tokens().length, 0);
  await advance(2_000);
  assert.equal(tokens().length, 1);
  const [t1] = tokens();
  assert.equal(t1?.id, 2, "TOKEN consumes the tab's ids");
  // the payload is TOKEN_VALUE (0x7C) with the token
  assert.equal(t1?.payload, "\x7c\x04\x00tok1");
  for (let t = 0; t < 240; t++) {
    await advance(1_000);
    ws.push(0x74, 0, 0);
  }
  assert.deepEqual(tokens().map((f) => f.payload.slice(3)), ["tok1", "tok2"]);
  d.close();
});

test("4401: a fresh token reconnects with it; without one, closed (logout)", async () => {
  f1();
  const d = await connect(opts({ getToken: () => "novo" }));
  const n = FakeWS.all.length;
  last().drop(4401);
  for (let i = 0; i < 100 && FakeWS.all.length === n; i++) await tick(5);
  assert.equal(FakeWS.all.length, n + 1);
  assert.equal(last().url, "ws://x/_devui/ws?d=abc&t=novo");
  for (let i = 0; i < 100 && d.state !== "online"; i++) await tick(5);
  assert.equal(d.state, "online");
  d.close();

  for (const getToken of [() => null, () => Promise.reject(new Error("portal")), undefined]) {
    const e = await connect(opts(getToken ? { getToken } : {}));
    const m = FakeWS.all.length;
    const p = e.request("x");
    last().drop(4401);
    await assert.rejects(p);
    for (let i = 0; i < 100 && e.state !== "closed"; i++) await tick(5);
    assert.equal(e.state, "closed");
    assert.equal(e.closeReason, "logout");
    await tick(20);
    assert.equal(FakeWS.all.length, m, "no reconnection");
  }
});

test("close codes of the tab: 4409 closes without reconnecting; 1000 and 1006 reconnect", async () => {
  f1();
  const d = await connect(opts());
  const n = FakeWS.all.length;
  last().drop(4409);
  await tick(20);
  assert.equal(d.state, "closed");
  assert.equal(d.closeReason, "replaced");
  assert.equal(FakeWS.all.length, n);
  for (const code of [1000, 1006]) {
    const e = await connect(opts());
    const m = FakeWS.all.length;
    last().drop(code);
    assert.equal(e.state, "reconnecting");
    for (let i = 0; i < 100 && (e.state as string) !== "online"; i++) await tick(5);
    assert.equal(FakeWS.all.length, m + 1, `reconnected after ${code}`);
    assert.equal(e.closeReason, null);
    e.close();
  }
});

test("GOAWAY: reconnects at the drawn instant, even when the 1012 comes first, without counting a failure", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  f1();
  const d = await connectMocked({ random: () => 0.5 });
  const n = FakeWS.all.length;
  const ws = last();
  ws.push(0x51, 0, 2, tlvs([0x75, u32(40_000)])); // GOAWAY: come back within 40 s; drawn: 20 s
  await advance(5_000);
  ws.drop(1012); // the relay drains before the instant
  assert.equal(d.state, "reconnecting");
  await advance(14_000);
  assert.equal(FakeWS.all.length, n, "it waits for the drawn instant");
  await advance(1_000);
  mock.timers.tick(0);
  await flush();
  assert.equal(FakeWS.all.length, n + 1);
  assert.equal(d.state, "online");
  // a later drop is the first failure: 2 s × 2⁰ × 0.5 = 1 s, not the 2 s of a second failure
  last().drop(1006);
  await advance(1_000);
  mock.timers.tick(0);
  await flush();
  assert.equal(FakeWS.all.length, n + 2);
  d.close();
});

test("GOAWAY without the 1012: at the drawn instant the lib closes the socket itself and reconnects", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  f1();
  const d = await connectMocked({ random: () => 0.25 });
  const n = FakeWS.all.length;
  const ws = last();
  const p = assert.rejects(d.send("x"), (e: DevuiError) => e.code === "OFFLINE");
  ws.push(0x51, 0, 2, tlvs([0x75, u32(8_000)]));
  await advance(1_000);
  assert.equal(ws.closedWith, null);
  await advance(1_000);
  assert.equal(ws.closedWith, 1000);
  await p;
  mock.timers.tick(0);
  await flush();
  assert.equal(FakeWS.all.length, n + 1);
  d.close();
});

test("MAX_TX_MSG of the WELCOME lowers the reassembly limit", async () => {
  f1([[0x23, u32(6)]]);
  const d = await connect(opts());
  const ws = last();
  const got: unknown[] = [];
  d.on("message", (m) => got.push(m));
  ws.push(0x20, 0x04 | 0x01, 5, utf8("abcd"));
  ws.push(0x20, 0x04, 5, utf8("efg")); // 7 B > 6: dropped
  ws.push(0x20, 0x04 | 0x01, 6, utf8("abc"));
  ws.push(0x20, 0x04, 6, utf8("def")); // 6 B: whole
  assert.deepEqual(got, ["abcdef"]);
  d.close();
});

test("DATA with STATE from the relay of the F1 comes with meta.state; a frame of another device is not this page's", async () => {
  f1();
  const d = await connect(opts());
  const ws = last();
  const got: unknown[] = [];
  d.on("message", (m, meta) => got.push([m, meta.state]));
  ws.push(0x20, 0x04 | 0x10, 2, utf8('{"led":true}'));
  ws.push(0x20, 0x04, 3, utf8("outro"), 3); // device 3: the F3's multi-device application
  ws.push(0x20, 0x04, 4, utf8("plain"));
  assert.deepEqual(got, [[{ led: true }, true], ["plain", false]]);
  d.close();
});

test("a WELCOME without a mandatory TLV is ignored: the lib falls back to the F0", async () => {
  FakeWS.greet = (ws) => ws.push(0x70, 0, 1, tlvs([0x60, u8(2)], [0x77, u8(0)])); // no pseudonym, no presence
  const d = await connect(opts({ welcomeMs: 20 }));
  assert.equal(d.state, "online");
  assert.equal(d.user.canSend, true, "the F0's owner");
  d.close();
});

test("a reply past the limit fails its request with TOO_LARGE, and its tail never answers it", async () => {
  f1([[0x23, u32(6)]]);
  const d = await connect(opts());
  const ws = last();
  const r = d.request("big?");
  const settled: unknown[] = [];
  r.then((v) => settled.push(["ok", v]), (e: DevuiError) => settled.push(["err", e.code]));
  ws.push(0x20, 0x04 | 0x40 | 0x01, 1, utf8("abcd"));
  ws.push(0x20, 0x04 | 0x40 | 0x01, 1, utf8("efgh")); // 8 B > 6: refused
  ws.push(0x20, 0x04 | 0x40, 1, utf8("ij")); // the tail, alone, would fit
  await tick();
  assert.deepEqual(settled, [["err", "TOO_LARGE"]]);
  d.close();
});

// ---- F2 T5.2: the last state (spec §13b.3, P56; scope §7.5, D20, DP23) ----

const DAY = 86_400_000;
/** lastKnown, read again (an assertion before narrows the property for the compiler). */
const lk = (d: Device) => d.lastKnown as { data: unknown; at: number } | null;
/** The three TLVs of the last state, and the cloud's time. */
const lastState = (data: Uint8Array, at: number, flags: number, server?: number): [number, Uint8Array][] => {
  const t: [number, Uint8Array][] = [[0x7e, data], [0x7d, u64(at)], [0x7f, u8(flags)]];
  if (server !== undefined) t.push([0x03, u64(server)]);
  return t;
};

test("T5.2: the WELCOME's last state fills lastKnown at the open, offline, with the cloud's time; text and binary", async () => {
  f1([[0x78, u8(0)], ...lastState(utf8('{"temp":21.5}'), 1_791_900_000_000, 0x04, Date.now())]);
  const d = await connect(opts({ welcomeMs: 1000 }));
  assert.equal(d.state, "offline");
  assert.deepEqual(d.lastKnown, { data: { temp: 21.5 }, at: 1_791_900_000_000 });
  d.close();
  f1(lastState(new Uint8Array([1, 2, 3]), 1_791_900_000_001, 0x00));
  const b = await connect(opts({ welcomeMs: 1000 }));
  const k = b.lastKnown as { data: ArrayBuffer; at: number };
  assert.ok(k.data instanceof ArrayBuffer, "binary: an ArrayBuffer");
  assert.deepEqual([...new Uint8Array(k.data)], [1, 2, 3]);
  assert.equal(k.at, 1_791_900_000_001);
  b.close();
});

test("T5.2: without the three (no opt-in) lastKnown is null; with one or two, null too, and registered", async () => {
  f1();
  const d = await connect(opts({ welcomeMs: 1000 }));
  assert.equal(d.lastKnown, null);
  d.close();
  const warn = mock.method(console, "warn", () => {});
  try {
    f1([[0x7e, utf8("st")], [0x7d, u64(1)]]); // no LAST_STATE_FLAGS
    const p = await connect(opts({ welcomeMs: 1000 }));
    assert.equal(p.state, "online", "the WELCOME still counts (P48)");
    assert.equal(p.user.role, "operator");
    assert.equal(p.lastKnown, null);
    assert.equal(warn.mock.callCount(), 1);
    p.close();
  } finally {
    warn.mock.restore();
  }
});

test("T5.2 (DP23): a state that comes live replaces lastKnown with the cloud's time, also without the opt-in", async () => {
  // the cloud's clock a day ahead of the browser's on purpose: the time shown is the cloud's
  f1([[0x03, u64(Date.now() + DAY)]]);
  const d = await connect(opts({ welcomeMs: 1000 }));
  assert.equal(d.lastKnown, null, "no opt-in: nothing at the open");
  const ws = last();
  ws.push(0x20, 0x04, 2, utf8("not state"));
  assert.equal(d.lastKnown, null, "a message without STATE is not a state");
  ws.push(0x20, 0x04 | 0x10, 3, utf8('{"led":true}'));
  const k = lk(d);
  assert.deepEqual(k?.data, { led: true });
  assert.ok(k && Math.abs(k.at - (Date.now() + DAY)) < 1000, `the cloud's time: ${k?.at}`);
  // a reply with STATE answers its request and is not a state the cloud keeps
  const r = d.request("q");
  ws.push(0x20, 0x04 | 0x10 | 0x40, 1, utf8("reply"));
  assert.equal(await r, "reply");
  assert.deepEqual(lk(d)?.data, { led: true });
  d.close();
});

test("T5.2: without SERVER_TIME_MS (a relay of the F1), the live state takes the browser's time", async () => {
  f1();
  const d = await connect(opts({ welcomeMs: 1000 }));
  last().push(0x20, 0x10, 2, new Uint8Array([9]));
  const k = d.lastKnown as { data: ArrayBuffer; at: number };
  assert.deepEqual([...new Uint8Array(k.data)], [9]);
  assert.ok(Math.abs(k.at - Date.now()) < 1000);
  d.close();
});

test("T5.2: a reconnection's WELCOME brings a newer state in, never an older one over a newer live one", async () => {
  const now = Date.now();
  f1([...lastState(utf8("a"), now - 10_000, 0x04, now)]);
  const d = await connect(opts({ welcomeMs: 60_000 }));
  assert.deepEqual(d.lastKnown, { data: "a", at: now - 10_000 });
  last().push(0x20, 0x04 | 0x10, 2, utf8("live"));
  const live = lk(d)?.at as number;
  // the relay comes back with an older one (a unicast state the cloud never kept was newer): the live one stays
  f1([...lastState(utf8("old"), now - 5_000, 0x04, Date.now())]);
  last().drop(1006);
  for (let i = 0; i < 200 && d.state !== "online"; i++) await tick(5);
  assert.equal(d.state, "online");
  assert.deepEqual(lk(d), { data: "live", at: live });
  // and with a newer one: in
  f1([...lastState(utf8("new"), live + 1, 0x04, Date.now())]);
  last().drop(1006);
  for (let i = 0; i < 200 && (d.state !== "online" || lk(d)?.data !== "new"); i++) await tick(5);
  assert.deepEqual(lk(d), { data: "new", at: live + 1 });
  d.close();
});

// ---- T10.2: a tab hidden for 5 min (scope §7.5, proposal) closes, and opens again as it is shown ----

/** The page's document: `set` changes its visibility and fires `visibilitychange`; `fire` fires it without a change. */
function page(hidden = false) {
  const fns = new Set<() => void>();
  const doc: DocLike = {
    hidden,
    addEventListener: (_t, f) => fns.add(f),
    removeEventListener: (_t, f) => fns.delete(f),
  };
  const fire = () => {
    for (const f of [...fns]) f();
  };
  const set = (h: boolean) => {
    doc.hidden = h;
    fire();
  };
  return { doc, set, fire, fns };
}

/** Moves the mocked clock in steps of 1 s, the relay answering on `ws` each second (its PONG): only the hidden-tab
 * rule may close it. */
async function alive(ws: FakeWS, ms: number): Promise<void> {
  for (let t = 0; t < ms; t += 1000) {
    mock.timers.tick(Math.min(1000, ms - t));
    await flush();
    ws.push(0x74, 0, 0);
  }
}

/** Runs what the open of a new socket scheduled (its open and the relay's WELCOME). */
async function opened(): Promise<void> {
  await flush();
  mock.timers.tick(0);
  await flush();
}

const OFFLINE = (e: DevuiError) => e.code === "OFFLINE";

test("T10.2: a tab hidden for 5 min closes and stops dialing (reconnecting, no reason); shown, it opens at once", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  f1();
  const pg = page();
  const d = await connectMocked({ document: pg.doc, random: () => 0.5 });
  const ws = last();
  const n = FakeWS.all.length;
  const states: string[] = [];
  d.on("state", (s) => states.push(s));
  // shown again before the 5 min: the count starts over
  pg.set(true);
  await alive(ws, 240_000);
  pg.set(false);
  pg.set(true);
  await alive(ws, 240_000);
  assert.equal(ws.closedWith, null, "8 min hidden, never 5 in a row");
  // another `visibilitychange` while hidden does not start the count over
  pg.fire();
  await alive(ws, 59_000);
  assert.equal(ws.closedWith, null, "4:59 hidden");
  const p = assert.rejects(d.send("x"), OFFLINE); // the relay never takes it: pending at the close
  await alive(ws, 1_000);
  assert.equal(ws.closedWith, 1000, "5 min hidden: closed");
  await p;
  assert.equal(d.state, "reconnecting");
  assert.equal(d.closeReason, null, "not for good");
  await assert.rejects(d.send("y"), OFFLINE);
  // hidden, it never dials
  await advance(600_000);
  assert.equal(FakeWS.all.length, n, "no socket while hidden");
  assert.deepEqual(states, ["reconnecting"]);
  // shown: at once, not after a backoff (random 0.5 would wait 1 s)
  pg.set(false);
  await opened();
  assert.equal(FakeWS.all.length, n + 1, "opened at once");
  assert.equal(d.state, "online");
  assert.deepEqual(states, ["reconnecting", "online"]);
  // another `visibilitychange` while shown opens nothing
  pg.fire();
  await opened();
  assert.equal(FakeWS.all.length, n + 1);
  d.close();
  assert.equal(pg.fns.size, 0, "close() lets go of the document");
});

test("T10.2: a page opened hidden counts from the open; a timer the browser held back counts as run when shown", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  f1();
  const pg = page(true);
  const d = await connectMocked({ document: pg.doc });
  const ws = last();
  await alive(ws, 299_000);
  assert.equal(ws.closedWith, null);
  await alive(ws, 1_000);
  assert.equal(ws.closedWith, 1000, "opened hidden: closed 5 min later");
  pg.set(false);
  await opened();
  assert.equal(d.state, "online");
  d.close();

  // the browser held the timer back (an intensive throttling, a frozen page): the clock moves, the timer does not run
  const pg2 = page();
  const e = await connectMocked({ document: pg2.doc });
  const ws2 = last();
  const m = FakeWS.all.length;
  pg2.set(true);
  mock.timers.setTime(Date.now() + 240_000);
  pg2.set(false);
  assert.equal(ws2.closedWith, null, "4 min: kept");
  pg2.set(true);
  mock.timers.setTime(Date.now() + 300_000);
  pg2.set(false);
  assert.equal(ws2.closedWith, 1000, "5 min: closed as it is shown");
  await opened();
  assert.equal(FakeWS.all.length, m + 1, "and opened again");
  assert.equal(e.state, "online");
  e.close();

  // close() while hidden, before the 5 min: the timer finds it closed for good
  const pg3 = page();
  const g = await connectMocked({ document: pg3.doc });
  pg3.set(true);
  await alive(last(), 60_000);
  g.close();
  await advance(300_000);
  assert.equal(g.state, "closed");
  assert.equal(g.closeReason, "closed");
});

test("T10.2: hidden, neither the pending reconnection nor a dial in flight opens a socket; close() while hidden is for good", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  f1();
  // the relay refuses from 4:50 on: the backoff's next attempt is still pending at 5:00
  const pg = page();
  const d = await connectMocked({ document: pg.doc, random: () => 0.5 });
  try {
    pg.set(true);
    await alive(last(), 290_000);
    FakeWS.refuse = true;
    last().drop(1006);
    await advance(10_000);
    const n = FakeWS.all.length;
    assert.ok(d.state === "reconnecting" && n >= 3, "it was dialing");
    await advance(600_000);
    assert.equal(FakeWS.all.length, n, "no attempt while hidden");
    FakeWS.refuse = false;
    pg.set(false);
    await opened();
    assert.equal(FakeWS.all.length, n + 1);
    assert.equal(d.state, "online");
  } finally {
    FakeWS.refuse = false;
    d.close();
  }

  // the channel of the F1: a ticket asked at 3:59 comes after the close of 5:00; a 4401's token too
  let hold = false;
  let posts = 0;
  let release: (() => void) | null = null;
  const fetch: NonNullable<ConnectOptions["fetch"]> = async () => {
    posts++;
    if (hold) await new Promise<void>((r) => (release = r));
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ ticket: "T" }) };
  };
  let slow = false;
  let late: ((t: string) => void) | null = null;
  const getToken = () => (slow ? new Promise<string>((r) => (late = r)) : "a.b.c");
  const pg2 = page();
  const { token: _, ...f1opts } = opts({ welcomeMs: 1000, document: pg2.doc, fetch, getToken });
  const pe = connect(f1opts);
  await opened();
  const e = await pe;
  assert.equal(e.state, "online");
  pg2.set(true);
  await alive(last(), 238_000);
  hold = true;
  last().drop(1006);
  await advance(1_000); // the dial is waiting for its ticket
  assert.ok(release, "a ticket asked");
  const n = FakeWS.all.length;
  await advance(62_000); // 5:00: closed while the ticket is on its way
  assert.equal(e.state, "reconnecting");
  (release as unknown as () => void)();
  hold = false;
  await opened();
  await advance(60_000);
  assert.equal(FakeWS.all.length, n, "the late ticket opened nothing");
  pg2.set(false);
  await opened();
  await opened();
  assert.equal(FakeWS.all.length, n + 1);
  assert.equal(e.state, "online");
  // a 4401 at 4:59, its token after the close of 5:00
  pg2.set(true);
  await alive(last(), 299_000);
  slow = true;
  last().drop(4401);
  await advance(1_000);
  assert.ok(late, "a token asked");
  (late as unknown as (t: string) => void)("d.e.f");
  slow = false;
  await advance(60_000);
  assert.equal(FakeWS.all.length, n + 1, "the late token opened nothing");
  assert.equal(e.state, "reconnecting");
  // close() while hidden is for good: shown, it stays closed, and asks for nothing
  e.close();
  const asked = posts;
  pg2.set(false);
  await opened();
  assert.equal(posts, asked, "no ticket asked");
  assert.equal(FakeWS.all.length, n + 1);
  assert.equal(e.state, "closed");
  assert.equal(e.closeReason, "closed");
});

test("T10.2: a token is reused only while younger than 4 min; a renewed one counts from its renewal", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  f1();
  const bodies: string[] = [];
  const fetch: NonNullable<ConnectOptions["fetch"]> = async (_url, init) => {
    bodies.push(JSON.parse(init.body ?? "{}").token);
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ ticket: `T-${bodies.length}` }) };
  };
  let k = 0;
  const pg = page();
  const { token: _, ...f1opts } = opts({ welcomeMs: 1000, document: pg.doc, fetch, getToken: () => `t${++k}.x.y` });
  const pd = connect(f1opts);
  await opened();
  const d = await pd;
  await alive(last(), 241_000); // the renewal at 4:00: t2
  assert.equal(k, 2);
  last().drop(1006);
  await advance(1_000);
  await opened();
  assert.deepEqual(bodies, ["t1.x.y", "t2.x.y"], "the renewed token, 1 s old, is reused");
  assert.equal(k, 2);
  // hidden at 4:01, closed at 9:01 (the new connection renewed at 8:01: t3); shown 10 min later
  pg.set(true);
  await alive(last(), 300_000);
  await advance(600_000);
  assert.equal(k, 3);
  pg.set(false);
  await opened();
  await opened();
  assert.deepEqual(bodies.slice(2), ["t4.x.y"], "a token 12 min old is not reused: a fresh one, no 401 first");
  assert.equal(d.state, "online");
  d.close();
});

test("T10.2: shown before the attempt the server pushed back (RETRY_AFTER_MS), the lib waits for it; after it, at once", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  f1();
  for (const [shownAt, opensAt] of [
    [600_000, 898_000], // shown at 10:00: the server said 10 min at 4:58, so not before 14:58
    [960_000, 960_000], // shown at 16:00: at once
  ] as const) {
    const pg = page();
    const d = await connectMocked({ document: pg.doc });
    pg.set(true);
    await alive(last(), 298_000);
    const n = FakeWS.all.length;
    err(last(), 0, 1013, 600_000); // overload: come back in 10 min
    last().drop(1013);
    await advance(shownAt - 298_000);
    assert.equal(d.state, "reconnecting");
    pg.set(false);
    await opened();
    if (opensAt > shownAt) {
      assert.equal(FakeWS.all.length, n, `shown at ${shownAt / 1000} s: it waits`);
      await advance(opensAt - shownAt - 1_000);
      assert.equal(FakeWS.all.length, n, "not yet");
      await advance(1_000);
      await opened();
    }
    assert.equal(FakeWS.all.length, n + 1, `open at ${opensAt / 1000} s`);
    assert.equal(d.state, "online");
    d.close();
  }
});

// ---- T10.2, review of 15/10: the races of the hidden tab, the token and close() ----

/** The F1's channel under mocked timers: each ticket asked and the token it carried; `getToken` decides the tokens. */
async function channel(getToken: () => string | null | Promise<string | null>, o: Partial<ConnectOptions> = {}) {
  const bodies: string[] = [];
  let hang = false;
  const fetch: NonNullable<ConnectOptions["fetch"]> = async (_url, init) => {
    bodies.push(JSON.parse(init.body ?? "{}").token);
    if (hang) await new Promise(() => {});
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ ticket: `T-${bodies.length}` }) };
  };
  const { token: _, ...f1opts } = opts({ welcomeMs: 1000, fetch, getToken, ...o });
  return { bodies, f1opts, hang: (h: boolean) => (hang = h) };
}

/** The lib's live timers (those set and neither run nor cleared), under the mocked clock. */
function liveTimers() {
  const live = new Set<unknown>();
  const st = globalThis.setTimeout;
  const ct = globalThis.clearTimeout;
  globalThis.setTimeout = ((fn: (...a: unknown[]) => void, ms?: number, ...a: unknown[]) => {
    const id = st(() => {
      live.delete(id);
      fn(...a);
    }, ms);
    live.add(id);
    return id;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: unknown) => {
    live.delete(id);
    ct(id as ReturnType<typeof setTimeout>);
  }) as typeof clearTimeout;
  return {
    live,
    restore: () => {
      globalThis.setTimeout = st;
      globalThis.clearTimeout = ct;
    },
  };
}

test("T10.2 review: a token renewed as the connection drops is the one the next ticket carries, not the old one", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  f1();
  let k = 0;
  let late: ((t: string) => void) | null = null;
  // the renewal at 4:00 (the 2nd token) takes its time: the connection drops before it comes
  const ch = await channel(() => (++k === 2 ? new Promise<string>((r) => (late = r)) : `t${k}.x.y`));
  const pd = connect(ch.f1opts);
  await opened();
  const d = await pd;
  await alive(last(), 240_000);
  assert.ok(late, "the renewal asked its token");
  last().drop(1006);
  (late as unknown as (t: string) => void)("t2.x.y");
  await flush(); // it comes before the attempt
  await advance(3_000);
  await opened();
  assert.equal(d.state, "online");
  assert.deepEqual(ch.bodies, ["t1.x.y", "t2.x.y"], "the token of 4:00, not the one of 0:00 that ends at 5:00");
  assert.equal(k, 2, "and no token asked for nothing");
  d.close();
});

test("T10.2 review: a 4401's token that comes after the tab was hidden 5 min and shown again opens no second socket", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  f1();
  let slow = false;
  let late: ((t: string) => void) | null = null;
  const ch = await channel(() => (slow ? new Promise<string>((r) => (late = r)) : "a.b.c"));
  const pg = page();
  const pd = connect({ ...ch.f1opts, document: pg.doc });
  await opened();
  const d = await pd;
  pg.set(true);
  await alive(last(), 299_000);
  slow = true;
  last().drop(4401); // its token is on its way when the 5 min close it; the page is shown before it comes
  await advance(1_000);
  assert.ok(late, "a token asked");
  slow = false;
  pg.set(false);
  await opened();
  await opened();
  assert.equal(d.state, "online");
  const n = FakeWS.all.length;
  const ws = last();
  (late as unknown as (t: string) => void)("d.e.f");
  await advance(10_000);
  await opened();
  assert.equal(FakeWS.all.length, n, "the late token opened nothing");
  assert.equal(ws.closedWith, null, "the socket of the shown page stays");
  d.close();
});

test("T10.2 review: close() from the app's 'reconnecting' listener stops for good: no ticket, no socket, no timer", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  f1();
  const t = liveTimers();
  try {
    // a drop: the listener closes as the lib turns to reconnecting
    const ch = await channel(() => "a.b.c");
    const pd = connect(ch.f1opts);
    await opened();
    const d = await pd;
    d.on("state", (s) => s === "reconnecting" && d.close());
    const asked = ch.bodies.length;
    last().drop(1006);
    assert.equal(d.closeReason, "closed");
    assert.equal(t.live.size, 0, "no timer left");
    await advance(130_000);
    assert.equal(ch.bodies.length, asked, "no ticket after close()");

    // shown after a timer the browser held back past the 5 min: the listener closes as the lib parks
    const pg = page();
    const pe = connect({ ...ch.f1opts, document: pg.doc });
    await opened();
    const e = await pe;
    e.on("state", (s) => s === "reconnecting" && e.close());
    pg.set(true);
    mock.timers.setTime(Date.now() + 300_000);
    const asked2 = ch.bodies.length;
    const n = FakeWS.all.length;
    pg.set(false);
    await opened();
    await advance(5_000);
    assert.equal(e.closeReason, "closed");
    assert.equal(ch.bodies.length, asked2, "no ticket after close()");
    assert.equal(FakeWS.all.length, n, "no socket after close()");

    // close() while hidden lets go of the 5 min's timer
    const pg3 = page();
    const pf = connect({ ...ch.f1opts, document: pg3.doc });
    await opened();
    const f = await pf;
    pg3.set(true);
    f.close();
    assert.equal(t.live.size, 0, "the 5 min's timer is gone");
  } finally {
    t.restore();
  }
});

test("T10.2 review: connect() settles when a page opened hidden parks with its first dial still on its way", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  f1();
  const ch = await channel(() => "a.b.c");
  ch.hang(true); // the first ticket never comes
  const pg = page(true);
  let d: Device | null = null;
  void connect({ ...ch.f1opts, document: pg.doc }).then((x) => (d = x));
  await advance(299_000);
  assert.equal(d, null, "still dialing");
  await advance(1_000);
  assert.ok(d, "settled at the 5 min");
  const dev = d as Device;
  assert.equal(dev.state, "reconnecting");
  ch.hang(false);
  pg.set(false);
  await opened();
  await opened();
  assert.equal(dev.state, "online");
  dev.close();
});

// ---- 22/12: the first renewal after a reconnection counts from the token's age, not from the open ----

/** A relay of the F1 that keeps the token's deadline (spec §12.1): the ticket carries the token, the connection lives
 * until its `exp` (its issue + 300 s) + 60 s, a TOKEN moves that to the new token's, and past it the relay closes with
 * 4401. Each token comes out when the lib asks for it; `hold` keeps the next answer until `release`; the asks in
 * `refuse` (counted from 1) get none. */
function tokenRelay(refuse: number[] = []) {
  const issued = new Map<string, number>();
  const asked: number[] = [];
  const closed4401: number[] = [];
  let held: (() => void) | null = null;
  let hold = false;
  const getToken = (): Promise<string | null> => {
    const t = `t${asked.length + 1}.x.y`;
    issued.set(t, Date.now());
    asked.push(Date.now());
    if (refuse.includes(asked.length)) return Promise.resolve(null);
    if (!hold) return Promise.resolve(t);
    hold = false;
    return new Promise((r) => (held = () => r(t)));
  };
  const fetch: NonNullable<ConnectOptions["fetch"]> = async (_url, init) => {
    const token = JSON.parse(init.body ?? "{}").token as string;
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ ticket: `T-${token}` }) };
  };
  const deadline = (ws: FakeWS): number => {
    const first = decodeURIComponent(ws.url.split("?t=")[1] ?? "").slice(2);
    const renewed = ws.frames().filter((f) => f.type === 0x72).map((f) => f.payload.slice(3));
    return (issued.get(renewed.at(-1) ?? first) ?? 0) + 360_000;
  };
  /** The relay, second by second: its PONG on the open socket, and 4401 past the deadline. */
  const run = async (ms: number): Promise<void> => {
    for (let t = 0; t < ms; t += 1000) {
      await advance(1000);
      await opened();
      const ws = last();
      if (ws.readyState !== 1) continue;
      if (Date.now() >= deadline(ws)) {
        closed4401.push(Date.now());
        ws.drop(4401);
      } else ws.push(0x74, 0, 0);
    }
  };
  const { token: _, ...o } = opts({ welcomeMs: 1000, fetch, getToken });
  return { o, asked, closed4401, run, holdNext: () => (hold = true), release: () => held?.() };
}

test("22/12: a reconnection that reuses a token of 190 s renews it at its 4 min, before the relay's exp + 60 s", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  f1();
  const r = tokenRelay();
  const t0 = Date.now();
  const pd = connect(r.o);
  await opened();
  await opened();
  const d = await pd;
  assert.equal(d.state, "online");
  await r.run(190_000);
  // the channel drops at 3:10 and comes back at once with the same token (younger than 4 min: reused, §12.1)
  last().drop(1006);
  await r.run(2_000);
  assert.equal(r.asked.length, 1, "the token of 0:00 reused");
  const ws2 = last();
  assert.equal(ws2.readyState, 1);
  // the relay closes it at 6:00 (exp 5:00 + 60 s) unless a TOKEN comes first; the open (3:12) + 4 min is 7:12
  await r.run(250_000);
  assert.deepEqual(r.closed4401, [], "no 4401: the frame is not reloaded");
  assert.equal(ws2.readyState, 1, "the same socket");
  const renewals = ws2.frames().filter((f) => f.type === 0x72);
  assert.ok(renewals.length >= 1, "renewed on the new socket");
  assert.equal(r.asked[1], t0 + 240_000, "at the token's 4 min, not 4 min after the open");
  d.close();
});

test("22/12: a token asked before the page froze counts from the ask, not from the answer the page saw late", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  f1();
  const r = tokenRelay();
  const pd = connect(r.o);
  await opened();
  await opened();
  const d = await pd;
  await r.run(10_000);
  // a 4401 (the key that cut the tokens, T7.4): the lib asks for a token; the portal gives it at once, and the page
  // freezes before it sees the answer, for 150 s (the clock moves, no timer runs)
  r.holdNext();
  last().drop(4401);
  await flush();
  const asked = r.asked[1] as number;
  mock.timers.setTime(Date.now() + 150_000);
  r.release();
  await r.run(2_000);
  assert.equal(r.asked.length, 2, "the token of the 4401 reused at the dial");
  const ws2 = last();
  assert.equal(ws2.readyState, 1);
  // its relay closes at asked + 360 s; the answer seen at asked + 150 s + 4 min would be at asked + 390 s
  await r.run(260_000);
  assert.deepEqual(r.closed4401, [], "no 4401 after the freeze");
  assert.equal(ws2.readyState, 1, "the same socket");
  assert.ok((r.asked[2] as number) <= asked + 240_000 + 1_000, `renewed at the token's 4 min: ${(r.asked[2] as number) - asked}`);
  d.close();
});

test("22/12: a failed renewal waits 4 min more; a token older than 4 min at the open is renewed 5 s after it", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  f1();
  // the 2nd ask (the renewal at 4:00) gets no token: the next comes 4 min later, not at once nor every 5 s
  const r = tokenRelay([2]);
  const t0 = Date.now();
  const pd = connect(r.o);
  await opened();
  await opened();
  const d = await pd;
  await r.run(250_000);
  assert.deepEqual(r.asked.map((t) => t - t0), [0, 240_000], "one failed renewal, nothing after it yet");
  assert.deepEqual(r.closed4401, [], "the token of 0:00 holds until 6:00");
  // the channel drops at 4:10: the token of 0:00 is not reused, the dial asks for one, and the page freezes before it
  // sees the answer, for 245 s; the token is older than 4 min at the open: renewed 5 s after it, not at once
  r.holdNext();
  last().drop(1006);
  await opened();
  assert.equal(r.asked.length, 3, "a fresh token asked at the dial");
  const asked = r.asked[2] as number;
  mock.timers.setTime(asked + 245_000);
  r.release();
  await r.run(3_000);
  const ws = last();
  assert.equal(ws.readyState, 1);
  assert.ok(ws.url.endsWith("T-t3.x.y"), "the token of the dial");
  assert.equal(r.asked.length, 3, "not at the open itself");
  await r.run(5_000);
  assert.equal(r.asked.length, 4, "renewed 5 s after the open");
  assert.equal(ws.frames().filter((f) => f.type === 0x72).length, 1);
  assert.deepEqual(r.closed4401, []);
  d.close();
});
