// The simulator's pretend phone (sim/portal-phone.js; spec recursos-1.md §5), against the page's `phone` itself, through the
// simulator's portal; and the device's own side (sim/cloud-phone.ts): the notices, the alerts, its list of alarms, and what it hears
// of them.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { connect, DevuiError, phone, type Device, type PhoneFeature, type WindowLike } from "../src/v1.ts";
import { createPortal, type Portal } from "../sim/portal-core.js";
import { BLE_LIMIT, createPhoneHost, LIMIT, type PhoneFeatures, type PhoneHostOptions } from "../sim/portal-phone.js";
import { CloudPhone } from "../sim/cloud-phone.ts";
import { startSimulator, type PhoneEvent } from "../sim/server.ts";
import { FakeWS, tick, tlvs, u8 } from "./fake.ts";

registerHooks({ resolve: (spec, ctx, next) => next(/\/src\/phone\.js\?/.test(spec) ? spec.replace("phone.js", "phone.ts") : spec, ctx) });

const PORTAL = "https://portal.test";
const ends: (() => void)[] = [];
after(() => ends.forEach((f) => f()));

const code = (c: string) => (e: unknown): boolean => e instanceof DevuiError && e.code === c;

/** The page in the portal's frame, connected, with the pretend phone. */
async function page(features?: PhoneFeatures, o: Partial<PhoneHostOptions> = {}) {
  const log: { text: string; refused: boolean }[] = [];
  const questions: { feature: PhoneFeature; answer: (yes: boolean) => void }[] = [];
  const lists: unknown[] = [];
  const changed: PhoneFeatures[] = [];
  const g = { active: true as boolean | undefined, now: 1_800_000_000_000 };
  const host = createPhoneHost({
    log: (text, refused) => log.push({ text, refused }),
    ask: (feature, answer) => questions.push({ feature, answer }),
    changed: (f) => changed.push(f),
    alarms: (l) => lists.push(l),
    active: () => g.active,
    now: () => g.now,
    ...o,
  });
  if (features) host.set(features);
  const portal: Portal = createPortal({
    labelOrigin: "http://localhost:1",
    store: { get: () => undefined, set() {}, delete() {}, keys: () => [] },
    token: async () => ({ token: "a.b.c" }),
    log: (text, refused) => log.push({ text, refused }),
    phone: host,
  });
  const fns = new Set<(ev: never) => void>();
  const ports: MessagePort[] = [];
  const win = { addEventListener: (_t: string, f: (ev: never) => void) => fns.add(f), removeEventListener: (_t: string, f: (ev: never) => void) => fns.delete(f) } as unknown as WindowLike;
  const frame = {
    postMessage(data: unknown, _to: string, transfer: unknown[] = []) {
      ports.push(...(transfer as MessagePort[]));
      for (const f of [...fns]) f({ source: win.parent, origin: PORTAL, data, ports: transfer } as never);
    },
  };
  win.parent = { postMessage: (data: unknown) => portal.onMessage({ source: frame, origin: "null", data }, frame) };
  class WS extends FakeWS {
    constructor(...a: ConstructorParameters<typeof FakeWS>) {
      super(...a);
      const body = tlvs([0x60, u8(1)], [0x77, u8(1)], [0x61, new Uint8Array(8)], [0x78, u8(1)]);
      const f = new Uint8Array(8 + body.length);
      f[0] = 0x70;
      f[4] = 1;
      f.set(body, 8);
      setTimeout(() => {
        this.onopen?.({} as never);
        this.onmessage?.({ data: f.buffer } as never);
      }, 0);
    }
  }
  const d: Device = await connect({
    url: "wss://x.test/_devui/ws",
    WebSocket: WS,
    welcomeMs: 20,
    window: win,
    fetch: async (u) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => (String(u).endsWith("env") ? { mode: "cloud", portalOrigins: [PORTAL] } : { ticket: "t" }) }),
  });
  ends.push(() => (d.close(), portal.reset(), ports.forEach((p) => p.close())));
  await tick(20);
  return { host, portal, log, questions, lists, changed, g };
}

const until = async (ok: () => boolean): Promise<void> => {
  for (let i = 0; i < 200 && !ok(); i++) await tick(5);
  assert.ok(ok());
};

test("celular falso: sem ninguém ligar, o simulador é o portal: nada anunciado", async () => {
  const { host } = await page();
  assert.equal(phone.status().alarm, "unavailable");
  await assert.rejects(phone.sos.open(), code("UNAVAILABLE"));
  host.set({ alarm: "ask" });
  await until(() => phone.status().alarm === "ask");
  host.set({});
  await until(() => phone.status().alarm === "unavailable");
});

test("celular falso: permitir, negar uma vez e negar de vez", async () => {
  const { questions, changed, host } = await page({ alarm: "ask", location: "ask" });
  const answer = async (f: PhoneFeature, yes: boolean) => {
    const p = phone.request(f);
    await until(() => questions.length === 1);
    const q = questions.pop();
    assert.equal(q?.feature, f);
    q?.answer(yes);
    return p;
  };
  await assert.rejects(phone.location.once(), code("DENIED"), "not permitted yet");
  assert.equal(await answer("alarm", true), "granted");
  assert.equal(await answer("location", false), "ask");
  assert.equal(phone.status().location, "ask");
  assert.equal(await answer("location", false), "denied");
  assert.equal(await phone.request("location"), "denied", "no question any more");
  assert.equal(questions.length, 0);
  assert.deepEqual(phone.status(), { notice: "unavailable", alarm: "granted", alert: "unavailable", location: "denied", sos: "unavailable", ble: "unavailable" });
  assert.deepEqual(changed.at(-1), { alarm: "granted", location: "denied" });
  // the settings of the app: the person may refuse twice again
  host.set({ alarm: "granted", location: "ask" });
  await until(() => phone.status().location === "ask");
  assert.equal(await answer("location", false), "ask");
  // suspended while the question is on the screen
  const p = phone.request("location");
  await until(() => questions.length === 1);
  host.set({ location: "suspended" });
  questions[0]?.answer(true);
  assert.equal(await p, "suspended");
});

test("celular falso: as recusas do aplicativo: suspenso, escondida, sem toque e o limite", async () => {
  const { host, portal, g, questions, lists } = await page({ alarm: "granted", location: "granted", sos: "ask", ble: "ask" });
  g.active = false;
  for (const p of [phone.location.once(), phone.request("sos"), phone.sos.open(), phone.ble.pick()]) await assert.rejects(p, code("GESTURE"));
  await assert.rejects(phone.ble.connect("sim-1"), code("DENIED"), "not permitted yet: only request() asks");
  assert.deepEqual(await phone.alarms.set([]), { n: 0 }, "already permitted: with no tap");
  g.active = true;
  portal.visible(false);
  await assert.rejects(phone.alarms.set([]), code("HIDDEN"));
  portal.visible(true);
  assert.deepEqual(lists, [[]]);
  const first = phone.request("sos");
  await until(() => questions.length === 1);
  await assert.rejects(phone.request("sos"), code("RATE_LIMITED"), "one of each at a time");
  questions[0]?.answer(true);
  assert.equal(await first, "granted");
  g.now += 60_000;
  for (let i = 0; i < LIMIT; i++) await phone.location.once();
  await assert.rejects(phone.location.once(), code("RATE_LIMITED"));
  g.now += 60_000;
  assert.deepEqual(await phone.location.once(), { lat: -23.55052, lon: -46.633308, accuracy_m: 12, at: 1_800_000_120 });
  host.set({ alarm: "suspended" });
  await until(() => phone.status().alarm === "suspended");
  await assert.rejects(phone.alarms.set([]), code("SUSPENDED"));
  assert.equal(await phone.request("alarm"), "suspended");
});

test("celular falso: o Bluetooth guarda o que se escreve, devolve e avisa quem ouve; escondida, a conexão acaba", async () => {
  const { portal, host, log, g } = await page({ ble: "granted" });
  await assert.rejects(phone.ble.connect("sim-1"), code("INVALID"), "not picked");
  const { device, name } = await phone.ble.pick();
  assert.equal(name, "Aparelho simulado");
  const at = { device, service: "181d", char: "2a9d" };
  await assert.rejects(phone.ble.read(at), code("CLOSED"), "not connected");
  g.active = false; // the tap was the choice's
  let ends = 0;
  const end = (): void => void ends++;
  await phone.ble.connect(device, end);
  assert.equal((await phone.ble.read(at)).byteLength, 0);
  const heard: number[][] = [];
  await phone.ble.listen(at, (b) => heard.push([...new Uint8Array(b)]));
  await phone.ble.write(at, Uint8Array.of(1, 2));
  assert.deepEqual([heard, [...new Uint8Array(await phone.ble.read(at))]], [[[1, 2]], [1, 2]]);
  assert.equal(ends, 0);
  portal.visible(false);
  portal.visible(true);
  await until(() => ends === 1);
  await assert.rejects(phone.ble.read(at), code("CLOSED"));
  // out of reach, and a device that refuses
  assert.equal(host.drop(), false, "nothing to drop");
  await phone.ble.connect(device, end);
  assert.equal(host.drop(), true);
  await until(() => ends === 2);
  host.refuse(true);
  await assert.rejects(phone.ble.connect(device), code("FAILED"));
  host.refuse(false);
  await phone.ble.connect(device, end);
  host.refuse(true);
  await assert.rejects(phone.ble.write(at, Uint8Array.of(3)), code("FAILED"));
  host.refuse(false);
  // 20 a second, apart from the 30 a minute of the others
  g.now += 1000;
  for (let i = 0; i < BLE_LIMIT; i++) await phone.ble.read(at);
  await assert.rejects(phone.ble.read(at), code("RATE_LIMITED"));
  g.now += 1000;
  for (let i = 0; i < BLE_LIMIT; i++) await phone.ble.read(at);
  g.now += 1000;
  // a new choice lets the one before go
  g.active = true;
  const other = await phone.ble.pick();
  await until(() => ends === 3);
  assert.notEqual(other.device, device);
  await assert.rejects(phone.ble.connect(device), code("INVALID"));
  assert.deepEqual(log.filter((l) => l.refused), []);
});

test("celular falso: o pedido fora da forma é recusado com o motivo", () => {
  const log: string[] = [];
  const sent: Record<string, unknown>[] = [];
  const h = createPhoneHost({ log: (t, r) => void (r && log.push(t)), ask: () => undefined });
  h.set({ alarm: "granted", ble: "granted" });
  h.open((m) => sent.push(m as Record<string, unknown>));
  const ok = { type: "devui:phone", v: 1, id: 1, op: "alarms", alarms: [] };
  for (const [m, why] of [[{ ...ok, v: 2 }, /v = 2/], [{ ...ok, op: "x" }, /desconhecida/], [{ ...ok, op: "constructor" }, /desconhecida/], [{ ...ok, tag: "x" }, /a mais: tag/], [{ type: ok.type, v: 1, id: 1, op: "alarms" }, /falta: alarms/],
    [{ ...ok, alarms: {} }, /lista/], [{ ...ok, alarms: [{ id: "a" }] }, /sem text/], [{ ...ok, alarms: [{ id: "a", text: "x" }, { id: "a", text: "x" }] }, /mesmo id/],
    [{ type: ok.type, v: 1, id: 1, op: "ble_connect", device: 7 }, /device/]] as [Record<string, unknown>, RegExp][]) {
    sent.length = log.length = 0;
    h.receive(m);
    assert.deepEqual(sent, [{ type: "devui:phone", v: 1, id: 1, error: "invalid" }]);
    assert.match(log[0] ?? "", why);
  }
});

test("celular falso: a placa ouve o que acontece com os alarmes dela, os alertas e o socorro; o da interface, não", async () => {
  const heard: PhoneEvent[] = [];
  const sim = await startSimulator({
    bundle: fileURLToPath(new URL("../sim/example", import.meta.url)),
    device: (d) => d.on("phone", (e) => heard.push(e)),
    port: 0,
    quiet: true,
    reload: false,
    phone: { alarm: "ask", ble: "granted" },
  });
  const events = new AbortController();
  try {
    let stream = "";
    void fetch(`${sim.portal}_sim/events`, { signal: events.signal }).then(async (r) => {
      for await (const b of r.body as unknown as AsyncIterable<Uint8Array>) stream += new TextDecoder().decode(b);
    }).catch(() => undefined);
    const control = async (body: unknown): Promise<number> =>
      (await fetch(`${sim.portal}_sim/control`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).status;
    const alarms = [{ id: "a", text: "Remédio", at: 1_800_000_000 }, { id: "b", text: "Aula", time: "08:00", days: [1] }];
    assert.equal(await control({ op: "alarms", alarms }), 409, "not permitted yet");
    assert.equal(await control({ op: "phone", features: { alarm: "granted", notice: "granted", alert: "granted", sos: "granted", ble: null } }), 200);
    assert.deepEqual(sim.phone.features, { alarm: "granted", notice: "granted", alert: "granted", sos: "granted" });
    assert.match(await (await fetch(sim.portal)).text(), /start\(.*\{"alarm":"granted",.*"sos":"granted"\}\);/, "the portal's page starts with it");
    assert.equal(await control({ op: "alarms", alarms }), 200);
    assert.deepEqual(sim.phone.alarms.map((a) => a.source), ["ui", "ui"]);
    assert.throws(() => sim.alarm("stop", "a"), /não está tocando/);
    assert.throws(() => sim.alarm("ring", "z"), /não há o alarme/);
    // the page's: the phone rings, and the device does not know its ids
    assert.equal(await control({ op: "alarm", action: "ring", id: "a" }), 200);
    assert.equal(sim.phone.alarms[0]?.state, "ringing");
    sim.alarm("snooze", "a");
    assert.deepEqual([sim.phone.alarms.map((a) => a.state), heard], [["snoozed", "waiting"], []]);
    // the device's own, with an id the page has too
    sim.device.alarms.set([{ id: "a", text: "Bomba", at: 1_800_000_000 }]);
    const t0 = Date.now();
    assert.equal(await control({ op: "alarm", action: "ring", id: "a", source: "device" }), 200);
    assert.deepEqual(sim.phone.alarms.map((a) => [a.source, a.state]), [["ui", "snoozed"], ["ui", "waiting"], ["device", "ringing"]]);
    sim.alarm("snooze", "a", "device");
    sim.alarm("ring", "a", "device");
    sim.alarm("stop", "a", "device");
    assert.deepEqual(heard.map((e) => [e.kind, e.ref, e.user.role]), [[1, "a", "owner"], [3, "a", "owner"], [1, "a", "owner"], [2, "a", "owner"]]);
    const [rang, snoozed] = heard as [PhoneEvent, PhoneEvent];
    assert.ok(rang.at >= t0 && rang.at <= Date.now() && snoozed.at >= t0 + 600_000 && snoozed.at <= Date.now() + 600_000);
    // an alert stopped, and one stopped by opening its screen; a notice says nothing to the device
    heard.length = 0;
    const d = sim.device;
    for (const kind of [1, 2]) assert.equal(d.notify("Vazamento", { kind, level: "alert", route: "/agua" }), "ok");
    assert.equal(d.notify("Porta aberta", { route: "/porta" }), "ok");
    assert.equal(await control({ op: "alert", action: "stop", kind: 1 }), 200);
    assert.equal(d.notify("Lixo cheio", { kind: 3 }), "ok");
    assert.equal(await control({ op: "notice", action: "dismiss", kind: 3 }), 200);
    assert.equal(await control({ op: "alert", action: "open", kind: 2 }), 200);
    assert.equal(await control({ op: "notice", action: "open" }), 200);
    assert.deepEqual(heard.map((e) => [e.kind, e.ref]), [[4, null], [4, null]]);
    const opened = () => [...stream.matchAll(/event: route\ndata: (.*)\n/g)].map((m) => m[1]);
    await until(() => opened().length >= 2);
    assert.deepEqual(opened(), ['{"route":"/agua"}', '{"route":"/porta"}'], "only what the person opened");
    assert.deepEqual(sim.phone.notices, []);
    assert.throws(() => sim.alert("stop", 1), /não há alerta do tipo 1/);
    assert.throws(() => sim.notice("dismiss"), /não há aviso do tipo 0/);
    // the call for help
    heard.length = 0;
    assert.equal(await control({ op: "sos", on: true }), 200);
    assert.equal(await control({ op: "sos", on: true }), 409, "there is one already");
    sim.sos(false);
    assert.deepEqual(heard.map((e) => [e.kind, e.ref]), [[5, null], [6, null]]);
    // offline, the device misses it
    heard.length = 0;
    d.setOnline(false);
    sim.alarm("ring", "a", "device");
    d.setOnline(true);
    assert.deepEqual(heard, []);
    for (const features of [{ x: "ask" }, { alarm: "yes" }, { alarm: 1 }]) assert.equal(await control({ op: "phone", features }), 409);
    for (const body of [{ op: "alarm", action: "ring", id: "a", source: "x" }, { op: "alert", action: "dismiss" }, { op: "notice", action: "stop" }, { op: "notice", action: "open", kind: "0" }, { op: "sos" }]) {
      assert.equal(await control(body), 400, JSON.stringify(body));
    }
    sim.setPhone({ alarm: "suspended", sos: null });
    assert.deepEqual(sim.phone.alarms, [], "suspended, the phone loses them");
    assert.throws(() => sim.sos(true), /não está permitido/);
    for (const [url, has] of [[`${sim.portal}portal-phone.js`, "createPhoneHost"], [`${sim.label}/_devui/phone.js`, "createCalls"]] as const) assert.ok((await (await fetch(url)).text()).includes(has), url);
  } finally {
    events.abort();
    await sim.close();
  }
});

/** The phone alone, with a clock of its own. */
function cloud(features: PhoneFeatures) {
  const g = { online: true, now: Date.UTC(2027, 0, 5, 12) };
  const log: { kind: string; text: string; code: number | undefined }[] = [];
  const heard: PhoneEvent[] = [];
  const c = new CloudPhone({
    log: (kind, text, code) => log.push({ kind, text, code }),
    changed: () => undefined,
    online: () => g.online,
    user: () => ({ id: "00".repeat(8), role: "owner" }),
    event: (e) => heard.push(e),
    now: () => g.now,
  });
  c.set(features);
  return { c, g, log, heard };
}

test("celular falso: o aviso e o alerta da placa aparecem, e o novo toma o lugar do mesmo tipo", () => {
  const { c, g, log } = cloud({ notice: "granted", alert: "ask", alarm: "suspended" });
  assert.equal(c.notify("Portão aberto"), "ok");
  assert.equal(c.notify("Falta de energia", { kind: 7, route: "/energia" }), "ok");
  assert.equal(c.notify("Portão aberto há 10 min", { route: "portao" }), "ok", "without the slash, as the board takes it");
  assert.deepEqual(c.notices.map((n) => [n.level, n.kind, n.text, n.route]), [["notice", 0, "Portão aberto há 10 min", "/portao"], ["notice", 7, "Falta de energia", "/energia"]]);
  assert.equal(c.notify("Fogo", { level: "alert" }), "ok");
  assert.equal(c.notices.length, 2, "nobody permitted the alert");
  assert.match(log.at(-1)?.text ?? "", /ninguém permitiu/);
  c.set({ alert: "granted" });
  c.notify("Fogo", { level: "alert" });
  assert.deepEqual(c.notices.map((n) => [n.level, n.kind]), [["alert", 0], ["notice", 0], ["notice", 7]], "an alert does not take a notice's place");
  c.set({ notice: "denied" });
  assert.deepEqual(c.notices.map((n) => n.level), ["alert"], "what the person turned off leaves the screen");
  c.set({ notice: null });
  assert.equal(c.notify("x"), "not_supported");
  c.set({ notice: "suspended" });
  assert.equal(c.notify("x"), "not_supported");
  g.online = false;
  assert.equal(c.notify("x", { level: "alert" }), "offline");
  for (const bad of [["", {}], ["é".repeat(61), {}], ["a\nb", {}], ["a\u202eb", {}], [7, {}], ["x", { kind: 256 }], ["x", { kind: -1 }], ["x", { kind: 1.5 }], ["x", { level: "loud" }], ["x", { route: "porta aberta" }], ["x", { route: "d'agua" }], ["x", { route: "//x" }]] as const) {
    assert.throws(() => c.notify(bad[0] as string, bad[1] as never), RangeError, JSON.stringify(bad));
  }
});

test("celular falso: os limites do aviso e do alerta: a rajada, a hora, o dia, e a placa que espera depois do 4429", () => {
  const { c, g, log } = cloud({ notice: "granted", alert: "granted" });
  const MIN = 60_000;
  const refused = () => log.filter((l) => l.code === 4429).length;
  for (let i = 0; i < 5; i++) assert.equal(c.notify("é".repeat(60), { kind: i }), "ok");
  assert.deepEqual([c.notices.length, refused()], [5, 0]);
  assert.equal(c.notify("6", { kind: 6 }), "ok", "as on the board: it goes, and is lost");
  assert.deepEqual([c.notices.length, refused(), log.at(-1)?.kind], [5, 1, "refused"]);
  assert.equal(c.notify("7", { kind: 6 }), "over_quota");
  assert.equal(refused(), 1);
  // the alerts have their own
  for (let i = 0; i < 3; i++) assert.equal(c.notify("a", { kind: i, level: "alert" }), "ok");
  assert.deepEqual([c.notices.length, refused()], [8, 1]);
  c.notify("a", { kind: 9, level: "alert" });
  assert.deepEqual([c.notices.length, refused()], [8, 2]);
  // one more notice each 6 min; reconnecting fills nothing
  g.online = false;
  g.online = true;
  g.now += 6 * MIN - 1;
  assert.equal(c.notify("8", { kind: 6 }), "over_quota");
  g.now += 1;
  assert.equal(c.notify("8", { kind: 6 }), "ok");
  assert.equal(c.notices.length, 9);
  assert.equal(c.notify("a", { kind: 9, level: "alert" }), "over_quota", "20 min each");
  // the day: 50, in UTC
  let sent = 6;
  while (sent < 50) {
    g.now += 6 * MIN;
    assert.equal(c.notify(String(sent), { kind: 100 }), "ok");
    sent++;
  }
  const n = refused();
  g.now += 60 * MIN;
  assert.equal(c.notices[0]?.text, "49");
  c.notify("51", { kind: 100 });
  assert.deepEqual([c.notices[0]?.text, refused()], ["49", n + 1]);
  g.now = Date.UTC(2027, 0, 6) - 1;
  assert.equal(c.notify("52", { kind: 100 }), "over_quota");
  g.now++;
  assert.equal(c.notify("52", { kind: 100 }), "ok");
  assert.equal(c.notices[0]?.text, "52");
});

test("celular falso: a lista de alarmes da placa: inteira, com versão e tag, guardada sem permissão, até 60 por hora", () => {
  const { c, g } = cloud({ alarm: "ask" });
  const list = [{ id: "a", text: "Remédio", time: "08:00", days: [1, 2] }, { id: "b", text: "Consulta", at: 1_800_000_000, route: "consulta" }];
  const ids = () => c.alarms.map((a) => `${a.source}:${a.alarm.id}:${a.state}`);
  assert.deepEqual(c.device.get(), { status: "ok", sent: false, version: 0, n: 0, tag: "", phones: 0 });
  assert.deepEqual(c.device.set(list, { tag: "v1" }), { status: "ok", sent: true, version: 1, n: 2, tag: "v1", phones: 0 });
  assert.deepEqual(ids(), [], "nobody permitted");
  c.set({ alarm: "granted" });
  assert.deepEqual(ids(), ["device:a:waiting", "device:b:waiting"], "the cloud kept it");
  assert.deepEqual(c.device.set(list, { tag: "v1" }), { status: "ok", sent: false, version: 1, n: 2, tag: "v1", phones: 0 });
  c.setUi([{ id: "u", text: "x", at: 1 }]);
  c.alarm("ring", "a");
  assert.deepEqual(c.device.set([list[0] as never]), { status: "ok", sent: true, version: 2, n: 1, tag: "", phones: 1 });
  assert.deepEqual(ids(), ["ui:u:waiting", "device:a:ringing"], "the same id is the same alarm, and goes on");
  for (const [bad, why] of [[[{ ...list[0], id: "A" }], /alarms\[0\]\.id/], [[list[1], { ...list[0], days: [8] }], /alarms\[1\]\.days/], [[{ ...list[1], route: "//consulta" }], /alarms\[0\]\.route/], [[{ ...list[1], route: "d'agua" }], /alarms\[0\]\.route/]] as const) {
    assert.throws(() => c.device.set(bad as never), (e) => e instanceof RangeError && why.test(e.message));
  }
  assert.throws(() => c.device.set([], { tag: "v 1" }), /tag/);
  assert.deepEqual([ids().length, c.device.get().version], [2, 2], "whole or not at all");
  g.online = false;
  assert.equal(c.device.set([]).status, "offline");
  assert.equal(c.device.get().status, "offline");
  g.online = true;
  g.now += 60_000;
  for (let i = 0; i < 58; i++) assert.equal(c.device.set([]).status, "ok");
  assert.deepEqual(c.device.set(list), { status: "limit", sent: false, version: 0, n: 0, tag: "", phones: 0, retryAfterMs: 3_540_000 });
  assert.equal(c.device.get().version, 60);
  g.now += 3_540_000;
  assert.equal(c.device.set(list, { tag: "v2" }).status, "ok");
  // turned off, the cloud keeps the device's list; suspended, it goes
  c.set({ alarm: "denied" });
  assert.deepEqual([ids(), c.device.get().tag], [[], "v2"]);
  c.set({ alarm: "granted" });
  assert.deepEqual(ids(), ["device:a:waiting", "device:b:waiting"]);
  c.set({ alarm: "suspended" });
  assert.equal(c.device.get().version, 0);
});
