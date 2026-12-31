// The phone's features (src/phone-port.ts and src/phone.ts; spec recursos-1.md §5): the page's `phone` through connect(),
// on the app's bridge, with the calls loaded as the page loads them (`phone.js`, beside the lib).

import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { connect, DevuiError, phone, type BleTarget, type Device, type PhoneAlarm, type PhoneFeature, type PhoneStatus, type PortLike, type WindowLike } from "../src/v1.ts";
import { createPhone } from "../src/phone-port.ts";
import { encodeHeader } from "../src/protocol.ts";
import { FakeWS, tick, tlvs, u8 } from "./fake.ts";

/** The addresses the lib loaded the calls from. */
const loaded: string[] = [];
registerHooks({
  resolve(spec, ctx, next) {
    if (!/\/phone\.js\?/.test(spec)) return next(spec, ctx);
    loaded.push(spec);
    return next(spec.replace("/src/phone.js", "/src/phone.ts"), ctx);
  },
});

type Msg = Record<string, unknown>;
const ALL: PhoneStatus = { notice: "unavailable", alarm: "unavailable", alert: "unavailable", location: "unavailable", sos: "unavailable", ble: "unavailable" };
const says = (features: unknown): Msg => ({ type: "devui:phone", v: 1, features });

const open: Device[] = [];
afterEach(() => {
  mock.timers.reset(); // first: the device's own timers are the real ones
  for (const d of open.splice(0)) d.close();
});

/** The app around the page: the port, the vault's channel, and the announcement of `features` (none: an app of before).
 * `answer` gives the value or the error of each request; none, no answer. `devices`: the page is of an application with these
 * (devui-1 §13d), and each one says its WELCOME after the application's. */
async function app(features?: unknown, answer?: (m: Msg) => Msg | undefined, devices: string[] = []) {
  const win = { addEventListener() {}, removeEventListener() {} } as unknown as WindowLike;
  win.parent = win;
  const host = (m: unknown): void => win.devuiHost?.(JSON.stringify(m));
  const asked: Msg[] = [];
  win.ReactNativeWebView = {
    postMessage(t) {
      const m = JSON.parse(t) as Msg;
      if (m.type === "devui:hello") {
        host({ type: "devui:port" });
        host({ type: "devui:vault", v: 1 });
        host({ type: "devui:route", v: 1, seen: 0, route: "/" });
        if (features !== undefined) host(says(features));
      } else if (m.type === "devui:open") {
        const names = new Uint8Array(devices.flatMap((a) => [0, a.length, ...Buffer.from(a)]));
        const own = tlvs([0x60, u8(1)], [0x77, u8(1)], [0x61, new Uint8Array(8)], [0x78, u8(1)]);
        const bodies = devices.length ? [tlvs([0x60, u8(1)], [0x61, new Uint8Array(8)], [0x83, names]), ...devices.map(() => own)] : [own];
        setTimeout(() => {
          host({ type: "devui:opened" });
          bodies.forEach((body, i) => {
            const frame = new Uint8Array(8 + body.length);
            frame.set(encodeHeader({ type: 0x70, flags: 0, session: i, id: i + 1 }), 0);
            frame.set(body, 8);
            host({ type: "devui:frame", b64: Buffer.from(frame).toString("base64") });
          });
        }, 0);
      } else if (m.type === "devui:phone") {
        asked.push(m);
        const r = answer?.(m);
        if (r) queueMicrotask(() => host({ type: "devui:phone", v: 1, id: m.id, ...r }));
      }
    },
  };
  const d = await connect({
    url: "wss://x.test/_devui/ws",
    WebSocket: FakeWS,
    window: win,
    welcomeMs: 1000,
    fetch: async () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ mode: "cloud", portalOrigins: [] }) }),
  });
  open.push(d);
  return { host, asked, d };
}

const code = (c: string) => (e: unknown): boolean => e instanceof DevuiError && e.code === c;
const at: BleTarget = { device: "d1", service: "181d", char: "2a9d" };
const alarm: PhoneAlarm = { id: "a", text: "Remédio", at: 1_800_000_000 };

/** Every call there is, but request(). */
const calls = (): Promise<unknown>[] => [
  phone.alarms.set([alarm]), phone.location.once(), phone.sos.open(), phone.ble.pick(), phone.ble.connect("d1"), phone.ble.read(at),
  phone.ble.write(at, new Uint8Array(1)), phone.ble.listen(at, () => undefined), phone.ble.close("d1"),
];

test("celular: antes do connect() e sem anúncio, tudo responde unavailable, sem mandar nem carregar nada", async () => {
  const n = loaded.length;
  assert.deepEqual(phone.status(), ALL);
  for (const p of calls()) await assert.rejects(p, code("UNAVAILABLE"));
  const { asked } = await app();
  assert.deepEqual(phone.status(), ALL);
  assert.equal(await phone.request("alarm"), "unavailable");
  for (const p of calls()) await assert.rejects(p, code("UNAVAILABLE"));
  assert.deepEqual([asked, loaded.length], [[], n]);
});

test("celular: ao fim do connect() a página já tem o estado; o aviso só vem quando ele muda", async () => {
  const heard: PhoneStatus[] = [];
  const off = phone.on((s) => heard.push(s));
  const { host } = await app({ alarm: "granted", location: "ask" });
  const first = { ...ALL, alarm: "granted", location: "ask" };
  assert.deepEqual([phone.status(), heard], [first, [first]]);
  host(says({ alarm: "granted", location: "ask" }));
  assert.equal(heard.length, 1, "said again, nothing new");
  host(says({ alarm: "denied", ble: "suspended" }));
  assert.deepEqual(heard[1], { ...ALL, alarm: "denied", ble: "suspended" }, "what is no longer declared is unavailable");
  assert.deepEqual(phone.status(), heard[1]);
  off();
  host(says({}));
  assert.deepEqual([phone.status(), heard.length], [ALL, 2]);
});

test("celular: quem ouve o primeiro anúncio já pode pedir, de dentro do on()", async () => {
  const fns = new Set<(ev: { data: unknown }) => void>();
  const p: PortLike = { postMessage() {}, addEventListener: (_t, f) => void fns.add(f), removeEventListener: (_t, f) => void fns.delete(f) };
  const ran: unknown[][] = [];
  let loads = 0;
  // its own, never announced to: the module's `phone` has its calls loaded by the tests before
  const [ph, attach] = createPhone((fn, s) => fn(s), async () => (loads++, async (...a) => (ran.push(a), { n: 1 })), () => Promise.reject(new DevuiError("UNAVAILABLE")));
  const sent: Promise<unknown>[] = [];
  ph.on((s) => { if (s.alarm === "granted") sent.push(ph.alarms.set([alarm])); });
  attach(p);
  for (const f of [...fns]) f({ data: says({ alarm: "granted" }) });
  assert.deepEqual(await Promise.all(sent), [{ n: 1 }]);
  assert.deepEqual([ran, loads], [[[p, [[alarm]], "alarm", undefined]], 1]);
});

test("celular: na página de uma aplicação com vários dispositivos, é da página, e não de cada um", async () => {
  const { asked, d } = await app({ alarm: "granted", location: "ask", ble: "ask" }, () => ({ value: { n: 1 } }), ["bomba", "caixa"]);
  assert.deepEqual(d.devices, ["bomba", "caixa"]);
  assert.equal(d.device("caixa")?.state, "online");
  assert.deepEqual(phone.status(), { ...ALL, alarm: "granted", location: "ask", ble: "ask" });
  assert.deepEqual(await phone.alarms.set([alarm]), { n: 1 });
  assert.deepEqual(asked, [{ type: "devui:phone", v: 1, id: asked[0]?.id, op: "alarms", alarms: [alarm] }]);
  await assert.rejects(phone.sos.open(), code("UNAVAILABLE"));
  assert.equal(asked.length, 1, "what an application does not have is not asked");
});

test("celular: o anúncio fora da forma é ignorado", async () => {
  const { host } = await app({ alarm: "granted" });
  const ok = says({ alarm: "ask" });
  for (const m of [{ ...ok, v: 2 }, { ...ok, extra: 1 }, { type: "devui:phone", v: 1 }, { type: "devui:phone", features: {} }, { ...ok, features: null },
    { ...ok, features: "ask" }, { ...ok, type: "devui:route" }]) host(m);
  assert.equal(phone.status().alarm, "granted");
  host(ok);
  assert.equal(phone.status().alarm, "ask");
});

test("celular: a porta nova começa sem nada, e a anterior não manda mais", () => {
  const port = () => {
    const fns = new Set<(ev: { data: unknown }) => void>();
    const p: PortLike = { postMessage() {}, addEventListener: (_t, f) => void fns.add(f), removeEventListener: (_t, f) => void fns.delete(f) };
    return { p, say: (f: unknown) => [...fns].forEach((g) => g({ data: says(f) })) };
  };
  const [ph, attach] = createPhone((fn, s) => fn(s), async () => async () => undefined, () => Promise.reject(new DevuiError("UNAVAILABLE")));
  const [a, b] = [port(), port()];
  attach(a.p);
  a.say({ sos: "granted" });
  assert.equal(ph.status().sos, "granted");
  attach(b.p);
  assert.equal(ph.status().sos, "unavailable");
  a.say({ sos: "granted" });
  assert.equal(ph.status().sos, "unavailable", "the port before");
  b.say({ sos: "ask" });
  assert.equal(ph.status().sos, "ask");
});

test("celular: cada pedido vai com os campos da operação e nada mais, e a resposta volta à página", async () => {
  const pos = { lat: -23.5, lon: -46.6, accuracy_m: 12, at: 1_800_000_000 };
  const values: Record<string, unknown> = { request: "granted", alarms: { n: 1 }, locate: pos, sos: { opened: true }, ble_pick: { device: "d1", name: "Balança" }, ble_connect: {}, ble_read: { b64: "AQL/" }, ble_write: {}, ble_listen: {}, ble_close: {} };
  const { asked } = await app({ alarm: "granted", location: "granted", sos: "granted", ble: "granted" }, (m) => ({ value: values[m.op as string] }));
  assert.equal(await phone.request("location"), "granted");
  assert.deepEqual(await phone.alarms.set([alarm]), { n: 1 });
  assert.deepEqual(await phone.location.once(), pos);
  assert.equal(await phone.sos.open(), undefined);
  assert.deepEqual(await phone.ble.pick(), { device: "d1", name: "Balança" });
  await phone.ble.connect("d1");
  assert.deepEqual(new Uint8Array(await phone.ble.read(at)), Uint8Array.of(1, 2, 255));
  await phone.ble.write(at, Uint8Array.of(0, 1, 2, 255, 9).subarray(1, 4));
  await phone.ble.write(at, Uint8Array.of(7).buffer);
  await phone.ble.listen(at, () => undefined);
  await phone.ble.close("d1");
  assert.deepEqual(asked.map(({ type, v, id, ...m }) => (assert.deepEqual([type, v, typeof id], ["devui:phone", 1, "number"]), m)), [
    { op: "request", feature: "location" },
    { op: "alarms", alarms: [alarm] },
    { op: "locate" },
    { op: "sos" },
    { op: "ble_pick" },
    { op: "ble_connect", device: "d1" },
    { op: "ble_read", ...at },
    { op: "ble_write", ...at, b64: "AQL/" },
    { op: "ble_write", ...at, b64: "Bw==" },
    { op: "ble_listen", ...at },
    { op: "ble_close", device: "d1" },
  ]);
  assert.equal(new Set(asked.map((m) => m.id)).size, asked.length);
});

test("celular: a recusa do aplicativo vira o código da página; no request(), o estado", async () => {
  let r: Msg = {};
  await app({ sos: "granted", location: "ask" }, () => r);
  for (const [error, c] of [["unavailable", "UNAVAILABLE"], ["denied", "DENIED"], ["suspended", "SUSPENDED"], ["gesture", "GESTURE"], ["hidden", "HIDDEN"],
    ["limit", "RATE_LIMITED"], ["invalid", "INVALID"], ["busy", "BUSY"], ["timeout", "TIMEOUT"], ["closed", "CLOSED"], ["failed", "FAILED"], ["a new one", "UNAVAILABLE"], ["constructor", "UNAVAILABLE"]] as const) {
    r = { error };
    await assert.rejects(phone.sos.open(), code(c), error);
    if (["unavailable", "denied", "suspended", "a new one", "constructor"].includes(error)) assert.equal(await phone.request("location"), c.toLowerCase(), error);
    else await assert.rejects(phone.request("location"), code(c), error);
  }
  for (const value of ["ask", "denied"]) {
    r = { value };
    assert.equal(await phone.request("location"), value);
  }
  for (const value of ["yes", null, 1]) {
    r = { value };
    assert.equal(await phone.request("location"), "unavailable");
  }
  for (const value of [null, 3, {}, { lat: "1" }]) {
    r = { value };
    await assert.rejects(phone.location.once(), code("UNAVAILABLE"), JSON.stringify(value));
  }
});

test("celular: o aplicativo que não responde dá TIMEOUT; a tela da pessoa espera mais", async () => {
  await app({ sos: "granted", alarm: "ask" });
  await tick(20); // the calls are loaded
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  let sos = "";
  let asked = "";
  phone.sos.open().catch((e: DevuiError) => (sos = e.code));
  phone.request("alarm").catch((e: DevuiError) => (asked = e.code));
  const flush = async (): Promise<void> => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  await flush();
  mock.timers.tick(29_999);
  await flush();
  assert.equal(sos, "");
  mock.timers.tick(1);
  await flush();
  assert.deepEqual([sos, asked], ["TIMEOUT", ""]);
  mock.timers.tick(270_000);
  await flush();
  assert.equal(asked, "TIMEOUT");
});

test("celular: a lista de alarmes errada é recusada na lib, com o campo e o motivo, sem ir ao aplicativo", async () => {
  const { asked } = await app({ alarm: "granted" }, () => ({ value: { n: 0 } }));
  const week = { id: "a", text: "x", time: "07:30", days: [1, 7] };
  const bad: [unknown, RegExp][] = [
    [undefined, /alarms/], [{}, /alarms/], [Array.from({ length: 65 }, (_, i) => ({ ...alarm, id: `a${i}` })), /up to 64/],
    [[null], /alarms\[0\]/], [new Array(1), /alarms\[0\]/], [[alarm, { ...alarm }], /alarms\[1\]\.id: "a" twice/],
    ...["", "A", "a_b", "a".repeat(17), 7, undefined].map((id): [unknown, RegExp] => [[{ ...alarm, id }], /alarms\[0\]\.id/]),
    ...["", "x".repeat(61), "a\nb", "a\u2028b", "a\u202eb", "a\ufeffb", "\ud800", 7, undefined].map((text): [unknown, RegExp] => [[{ ...alarm, text }], /alarms\[0\]\.text/]),
    ...["", "x".repeat(61), "\u200e", null].map((note): [unknown, RegExp] => [[{ ...alarm, note }], /alarms\[0\]\.note/]),
    ...[0, -1, 1.5, "1", NaN, Infinity, 1_800_000_000_000, null].map((v): [unknown, RegExp] => [[{ ...alarm, at: v }], /alarms\[0\]\.at/]),
    ...["7:30", "24:00", "07:60", "07:30:00", " 07:30", 730, undefined].map((time): [unknown, RegExp] => [[{ ...week, time }], /alarms\[0\]\.time/]),
    ...[[], [0], [8], [1, 1], [1.5], ["1"], [1, 2, 3, 4, 5, 6, 7, 1], 1, undefined, new Array(2)].map((days): [unknown, RegExp] => [[{ ...week, days }], /alarms\[0\]\.days/]),
    [[{ id: "a", text: "x" }], /either at, or time with days/], [[{ ...week, at: 1 }], /either at/], [[{ ...alarm, days: [1] }], /either at/],
    ...["//x", "a b", "a?b", "ç", "a".repeat(256), 7, null].map((route): [unknown, RegExp] => [[{ ...alarm, route }], /alarms\[0\]\.route/]),
    [[{ ...alarm, sound: "x" }], /alarms\[0\]\.sound: no such field/],
  ];
  for (const [list, why] of bad) {
    await assert.rejects(phone.alarms.set(list as PhoneAlarm[]), (e) => code("INVALID")(e) && why.test((e as Error).message), `${JSON.stringify(list)?.slice(0, 90)} ${why}`);
  }
  assert.equal(asked.length, 0);
  const good: PhoneAlarm[] = [
    { id: "a".repeat(16), text: "x".repeat(60), note: "👩‍🚒 já", at: 1, route: "cameras/3" },
    { id: "b", text: "y", time: "00:00", days: [7, 1], route: "/caixa%20d'agua" },
    { id: "-", text: "z", time: "23:59", days: [1, 2, 3, 4, 5, 6, 7], route: "", note: undefined as unknown as string },
  ];
  await phone.alarms.set(good);
  await phone.alarms.set([]);
  await phone.alarms.set(Array.from({ length: 64 }, (_, i) => ({ ...alarm, id: `a${i}` })));
  assert.deepEqual(asked[0]?.alarms, [{ ...good[0], route: "/cameras/3" }, { ...good[1], route: "/caixa%20d%27agua" }, { id: "-", text: "z", time: "23:59", days: [1, 2, 3, 4, 5, 6, 7], route: "/" }]);
  assert.deepEqual([asked[1]?.alarms, (asked[2]?.alarms as unknown[]).length], [[], 64]);
});

test("celular: Bluetooth, o dado que chega vai a quem ouve aquela característica, também antes da resposta", async () => {
  const data = (o: Msg = {}): Msg => ({ type: "devui:phone", v: 1, event: "ble", device: "d1", service: "181d", char: "2a9d", b64: "AQI=", ...o });
  let fail = false;
  const { host } = await app({ ble: "granted" }, (m) => {
    if (m.op === "ble_listen" && !fail) host(data({ b64: "Bw==" }));
    return fail ? { error: "busy" } : { value: {} };
  });
  const heard: number[][] = [];
  const fn = (b: ArrayBuffer): void => void heard.push([...new Uint8Array(b)]);
  const off = await phone.ble.listen(at, fn);
  host(data());
  host(data({ service: "0000181D-0000-1000-8000-00805F9B34FB", char: "00002A9D-0000-1000-8000-00805F9B34FB" })); // the same one, in full
  const { service: _, ...without } = data();
  for (const m of [data({ device: "d2" }), data({ char: "2a9e" }), data({ service: "181b" }), data({ service: 7 }), without, data({ char: 7 }), data({ b64: "*" }), data({ b64: 7 }), data({ extra: 1 }), data({ v: 2 }), data({ event: "x" })]) host(m);
  assert.deepEqual(heard, [[7], [1, 2], [1, 2]]);
  off();
  host(data());
  assert.equal(heard.length, 3);
  // a listener that throws does not silence the next one
  const g = globalThis as { reportError?: (e: unknown) => void };
  const had = g.reportError;
  const errors: unknown[] = [];
  g.reportError = (e) => void errors.push(e);
  try {
    await phone.ble.listen(at, () => { throw new Error("the page's"); });
    heard.length = errors.length = 0;
    await phone.ble.listen(at, fn);
    assert.deepEqual([heard, errors.length], [[[7]], 1]);
  } finally {
    if (had) g.reportError = had;
    else delete g.reportError;
  }
  // a new connection, or the end of it, leaves no listener of the one before; nor a refused listen()
  for (const end of [() => phone.ble.connect("d9"), () => phone.ble.close("d1")]) {
    await phone.ble.listen(at, fn);
    heard.length = 0;
    await end();
    host(data());
    assert.deepEqual(heard, []);
  }
  fail = true;
  await assert.rejects(phone.ble.listen(at, fn), code("BUSY"));
  host(data());
  assert.deepEqual(heard, []);
});

test("celular: Bluetooth, a conexão que cai avisa quem conectou, uma vez, e leva os ouvintes dela", async () => {
  const closed = (o: Msg = {}): Msg => ({ type: "devui:phone", v: 1, event: "ble_closed", device: "d1", ...o });
  let answer: Msg = { value: {} };
  let early = false;
  const { host, asked } = await app({ ble: "granted" }, (m) => {
    if (early && m.op === "ble_connect") host(closed());
    return answer;
  });
  let ends = 0;
  const end = (...a: unknown[]): void => void (assert.deepEqual(a.filter((x) => x !== undefined), []), ends++);
  const heard: unknown[] = [];
  await phone.ble.connect("d1", end);
  assert.deepEqual(Object.keys(asked[0] ?? {}).sort(), ["device", "id", "op", "type", "v"], "the page's function stays in the page");
  await phone.ble.listen(at, () => heard.push(1));
  for (const m of [closed({ device: "d2" }), closed({ v: 2 }), closed({ extra: 1 }), closed({ event: "closed" })]) host(m);
  assert.equal(ends, 0);
  host(closed());
  host(closed());
  host({ type: "devui:phone", v: 1, event: "ble", device: "d1", service: "181d", char: "2a9d", b64: "AQ==" });
  assert.deepEqual([ends, heard], [1, []]);
  // what the page asked for is not told
  await phone.ble.connect("d1", end);
  await phone.ble.close("d1");
  host(closed());
  await phone.ble.connect("d1", end);
  await phone.ble.connect("d1");
  host(closed());
  assert.equal(ends, 1);
  // the page connects again in the notice itself, and the new connection has its own
  let again: Promise<void> | undefined;
  await phone.ble.connect("d1", () => void (again = phone.ble.connect("d1", end)));
  host(closed());
  await again;
  host(closed());
  assert.equal(ends, 2);
  // the end right behind the answer, and a connection that did not open
  early = true;
  await phone.ble.connect("d1", end);
  assert.equal(ends, 3);
  answer = { error: "failed" };
  await assert.rejects(phone.ble.connect("d1", end), code("FAILED"));
  host(closed());
  early = false;
  await assert.rejects(phone.ble.connect("d1", end), code("FAILED"));
  host(closed());
  assert.equal(ends, 3);
});

test("celular: Bluetooth, o que a página escreveu errado é INVALID sem ir ao aplicativo", async () => {
  const { asked } = await app({ ble: "granted" }, () => ({ value: {} }));
  const no = undefined as never;
  for (const [p, why] of [
    [phone.ble.connect(no), /device/], [phone.ble.connect(""), /device/], [phone.ble.connect("d1", 7 as never), /closed/], [phone.ble.close(no), /device/], [phone.ble.read(no), /device/], [phone.ble.read("d1" as never), /target/],
    [phone.ble.read({ ...at, service: "18" }), /service/], [phone.ble.read({ ...at, service: no }), /service/], [phone.ble.read({ ...at, char: "zzzz" }), /char/],
    [phone.ble.write(at, "x" as never), /data/], [phone.ble.write(at, new Uint8Array(513)), /data/], [phone.ble.listen(at, no), /fn/],
  ] as const) await assert.rejects(p, (e) => code("INVALID")(e) && why.test((e as Error).message), String(why));
  assert.equal(asked.length, 0);
  await phone.ble.write(at, new Uint8Array(512));
  await assert.rejects(phone.ble.read(at), code("UNAVAILABLE"), "a value with no bytes");
  await assert.rejects(phone.ble.pick(), code("UNAVAILABLE"), "a value with no device");
});

test("celular: phone.js carrega no anúncio, antes do toque, uma vez; se falhou, o pedido tenta de novo por outro endereço", async () => {
  let fails = 2;
  let tries = 0;
  const [ph, attach] = createPhone((fn, s) => fn(s), async () => {
    tries++;
    if (fails-- > 0) throw new Error("no network");
    return async (_p, args, f, op) => [args, f, op];
  }, () => Promise.reject(new DevuiError("UNAVAILABLE")));
  let say: (ev: { data: unknown }) => void = () => undefined;
  attach({ postMessage() {}, addEventListener: (_t, f) => void (say = f), removeEventListener() {} });
  assert.equal(tries, 0);
  say({ data: says({ sos: "granted", ble: "granted" }) });
  assert.equal(tries, 1, "as the app says it");
  await tick(5);
  await assert.rejects(ph.sos.open(), code("UNAVAILABLE"));
  assert.equal(tries, 2);
  assert.deepEqual(await (ph.ble.connect("x") as Promise<unknown>), [["x"], "ble", "connect"]);
  assert.deepEqual(await (ph.request("sos") as Promise<unknown>), [["sos"], undefined, undefined]);
  say({ data: says({ sos: "ask" }) });
  assert.equal(tries, 3, "kept");
});

test("celular: um recurso ou um estado que esta versão não conhece passa à página", async () => {
  await app({ nfc: "ask", alarm: "paused" }, (m) => ({ value: m.feature === "nfc" ? "granted" : "?" }));
  assert.equal((phone.status() as Record<string, string>).nfc, "ask");
  assert.equal(phone.status().alarm, "paused");
  assert.equal(await phone.request("nfc" as PhoneFeature), "granted");
});
