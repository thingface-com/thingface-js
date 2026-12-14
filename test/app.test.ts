// The page of an app with several devices (F3 T10.3, spec §13d) against a fake relay: the app's WELCOME with
// APP_DEVICES, a WELCOME per device with its `device`, `s.devices` and `s.device(alias)` with the shape of a device's
// page, and each frame on the device it carries.

import { test } from "node:test";
import assert from "node:assert/strict";
import { connect, DevuiError } from "../src/v1.ts";
import { FakeWS, last, opts, tick, tlvs, u8 } from "./fake.ts";

const pseud = (n: number) => new Uint8Array(8).fill(n);
const utf = (s: string) => new TextEncoder().encode(s);
/** APP_DEVICES: [state, alias] in the order of their `device`. */
const appDevices = (...e: [number, string][]) => {
  const parts = e.flatMap(([st, a]) => [st, a.length, ...utf(a)]);
  return new Uint8Array(parts);
};
/** A device's WELCOME: role, canSend, its pseudonym, presence. */
const devWelcome = (role: number, canSend: number, p: number) =>
  tlvs([0x60, u8(role)], [0x77, u8(canSend)], [0x61, pseud(p)], [0x78, u8(1)]);

/** The app's WELCOME (owner in the app), then one per open device, as the relay of §13d sends them. */
function app(...e: [number, string][]): void {
  FakeWS.greet = (ws) => {
    ws.push(0x70, 0, 1, tlvs([0x60, u8(1)], [0x61, pseud(9)], [0x83, appDevices(...e)]));
    let id = 2;
    e.forEach(([st], i) => {
      if (st === 0) ws.push(0x70, 0, id++, devWelcome(i === 0 ? 2 : 3, i === 0 ? 1 : 0, i + 1), i + 1);
    });
  };
}

test.afterEach(() => {
  FakeWS.greet = null;
});

test("an app's page: s.devices, s.device(alias) with the role of each, and each frame on its device", async () => {
  app([0, "bomba"], [0, "caixa"]);
  const s = await connect(opts({ welcomeMs: 1000 }));
  assert.equal(s.state, "online");
  assert.deepEqual(s.devices, ["bomba", "caixa"]);
  assert.equal(s.user.role, "owner");
  assert.equal(s.device("poco"), null, "an alias the token did not reach");
  const bomba = s.device("bomba");
  const caixa = s.device("caixa");
  assert.ok(bomba && caixa);
  assert.equal(bomba.state, "online");
  assert.deepEqual([bomba.user.role, bomba.user.canSend, bomba.user.id], ["operator", true, "0101010101010101"]);
  assert.deepEqual([caixa.user.role, caixa.user.canSend], ["reader", false]);
  const ws = last();
  // the operator's DATA goes with `device` 1, an id of the connection's counter
  const sent = bomba.send({ liga: true });
  assert.deepEqual(ws.frames().map((f) => [f.type, f.session, f.id]), [[0x20, 1, 1]]);
  ws.push(0x21, 0, 1, tlvs([0x71, u8(1)]), 1); // the ACK comes with the device's `device`
  await sent;
  // the reader does not send DATA: FORBIDDEN, and nothing goes out
  await assert.rejects(caixa.send("enche"), (e: DevuiError) => e.code === "FORBIDDEN");
  assert.equal(ws.frames().length, 1);
  // the app's own Device has no device to send to
  await assert.rejects(s.send("x"), (e: DevuiError) => e.code === "UNAVAILABLE");
  // what each device says comes on its own Device
  const got: [string, unknown][] = [];
  bomba.on("message", (m) => got.push(["bomba", m]));
  caixa.on("message", (m) => got.push(["caixa", m]));
  ws.push(0x20, 0x04, 4, utf("80"), 2);
  ws.push(0x20, 0x04, 5, utf("ligada"), 1);
  await tick();
  assert.deepEqual(got, [["caixa", "80"], ["bomba", "ligada"]]);
  // a request on the tank's device is answered by its REPLY with `device` 2
  const r = s.device("bomba")?.request("nivel?");
  const id = ws.frames()[1]?.id as number;
  ws.push(0x20, 0x44, id, utf("ok"), 1);
  assert.equal(await r, "ok");
  // a revocation closes the page: the app and every device
  ws.drop(4403);
  await tick();
  assert.deepEqual([s.state, bomba.state, caixa.state, bomba.closeReason], ["closed", "closed", "closed", "revoked"]);
});

test("a device left out at its limit waits offline, and frames of it never reach the page", async () => {
  app([0, "bomba"], [1, "caixa"]);
  const s = await connect(opts({ welcomeMs: 1000 }));
  const caixa = s.device("caixa");
  assert.ok(caixa);
  assert.equal(caixa.state, "offline");
  await assert.rejects(caixa.send("x"), (e: DevuiError) => e.code === "OFFLINE");
  const got: unknown[] = [];
  caixa.on("message", (m) => got.push(m));
  last().push(0x20, 0x04, 9, utf("intruso"), 2);
  await tick();
  assert.deepEqual(got, []);
  s.close();
});

test("control: a device's page keeps `device` 0 and refuses a frame of another device (4400 of the receiver)", async () => {
  FakeWS.greet = (ws) => ws.push(0x70, 0, 1, devWelcome(2, 1, 1));
  const s = await connect(opts({ welcomeMs: 1000 }));
  assert.deepEqual(s.devices, []);
  assert.equal(s.device("bomba"), null);
  const got: unknown[] = [];
  s.on("message", (m) => got.push(m));
  last().push(0x20, 0x04, 2, utf("de outro"), 1);
  last().push(0x20, 0x04, 3, utf("meu"), 0);
  await tick();
  assert.deepEqual(got, ["meu"]);
  s.close();
});

test("connect() resolves only once each open device has its WELCOME: the page reads each one's role at once", async () => {
  FakeWS.greet = (ws) => {
    ws.push(0x70, 0, 1, tlvs([0x60, u8(1)], [0x61, pseud(9)], [0x83, appDevices([0, "bomba"], [0, "caixa"])]));
    // the devices' WELCOMEs come in their own messages, after the app's
    setTimeout(() => ws.push(0x70, 0, 2, devWelcome(2, 1, 1), 1), 20);
    setTimeout(() => ws.push(0x70, 0, 3, devWelcome(3, 0, 2), 2), 40);
  };
  const s = await connect(opts({ welcomeMs: 1000 }));
  assert.deepEqual([s.device("bomba")?.user.role, s.device("caixa")?.user.role], ["operator", "reader"]);
  assert.equal(s.device("bomba")?.state, "online");
  s.close();
});

test("an app's page with no device linked: its own send fails with UNAVAILABLE and no DATA of `device` 0 goes out", async () => {
  app();
  const s = await connect(opts({ welcomeMs: 1000 }));
  assert.deepEqual(s.devices, []);
  await assert.rejects(s.send("x"), (e: DevuiError) => e.code === "UNAVAILABLE");
  await assert.rejects(s.request("x"), (e: DevuiError) => e.code === "UNAVAILABLE");
  assert.deepEqual(last().frames().filter((f) => f.type === 0x20), []);
  s.close();
});
