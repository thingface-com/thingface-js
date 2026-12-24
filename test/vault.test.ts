// The frame's side of the vault mode (src/vault.ts; spec §13i, P79): every case of vault-1.vec in the initiator's
// role, on both paths of X25519 (Node's WebCrypto and the JS one), and the tunnel between the lib's port and a fake
// relay, with a device made here with node:crypto alone (another implementation of the responder, so a mistake shared by
// both sides of src/vault.ts cannot hide).

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { fr, libFrames, Placa, Relay, tl, tlvMap, u16, u32, until, WELCOME } from "./vault-fake.ts";
import {
  attestOk,
  type Bytes,
  Initiator,
  keyFromPrivate,
  openMsg,
  parsePsk,
  pskText,
  sealMsg,
  VaultTunnel,
  type VaultFailure,
  x25519Path,
  type X25519Path,
  generateKey,
} from "../src/vault.ts";

const hex = (b: Uint8Array): string => (b.length === 0 ? "-" : Buffer.from(b).toString("hex"));
const unhex = (s: string): Bytes => (s === "-" ? new Uint8Array(0) : new Uint8Array(Buffer.from(s, "hex")));
const tick = (ms = 2) => new Promise((r) => setTimeout(r, ms));

// ---------- the vectors ----------

type Case = { name: string; fields: Map<string, string>; steps: [string, string][] };

function cases(): Case[] {
  const out: Case[] = [];
  let c: Case | null = null;
  for (const raw of readFileSync(new URL("./vectors/vault-1.vec", import.meta.url), "utf8").split("\n")) {
    const line = raw.replace(/\r$/, "").replace(/^\s+/, "");
    if (line === "" || line.startsWith("#")) continue;
    const sp = line.indexOf(" ");
    const word = sp < 0 ? line : line.slice(0, sp);
    const rest = sp < 0 ? "" : line.slice(sp + 1);
    if (word === "case") c = { name: rest, fields: new Map(), steps: [] };
    else if (word === "end") {
      assert.ok(c);
      out.push(c);
      c = null;
    } else {
      assert.ok(c, `fora de um case: ${line}`);
      if (word !== "doc") c.steps.push([word, rest]);
      c.fields.set(word, rest);
    }
  }
  return out;
}

async function runHandshake(c: Case, path: X25519Path): Promise<void> {
  const f = (k: string) => unhex(c.fields.get(k) ?? "-");
  const s = await keyFromPrivate(path, f("init_static"));
  const e = await keyFromPrivate(path, f("init_ephemeral"));
  assert.equal(hex(s.pub), c.fields.get("init_static_pub"), "a pública da estática");
  const init = new Initiator({ prologue: f("prologue_i"), psk: f("psk_i"), s, e });
  assert.equal(hex(await init.write1(f("payload1"))), c.fields.get("msg1"), "msg1");
  if (!c.fields.has("msg2")) return; // fail 1: the responder refuses the message 1
  assert.equal(hex(await init.read2(f("msg2"))), c.fields.get("payload2"), "payload2");
  assert.equal(hex(init.rs as Bytes), c.fields.get("resp_static_pub"), "rs");
  // with the wrong PSK too, the message 3 is the vector's (the responder refuses it)
  assert.equal(hex(await init.write3(f("payload3"))), c.fields.get("msg3"), "msg3");
  if (c.fields.get("result") === "ok") {
    assert.equal(hex(init.hash), c.fields.get("hash"), "hash");
    const [k1, k2] = await init.split();
    assert.equal(hex(k1), c.fields.get("k_i2r"), "k_i2r");
    assert.equal(hex(k2), c.fields.get("k_r2i"), "k_r2i");
  }
}

async function runMsg(c: Case): Promise<void> {
  const key = unhex(c.fields.get("key") ?? "");
  let last: bigint | null = null;
  let got = "";
  for (const [w, rest] of c.steps) {
    const a = rest.split(" ");
    if (w === "seal") {
      const [n, flags, iflags, data] = a as [string, string, string, string];
      got = hex(await sealMsg(key, BigInt(n), parseInt(flags, 16), parseInt(iflags, 16), unhex(data)));
    } else if (w === "open") {
      const r = await openMsg(key, last, unhex(a[0] as string), parseInt(a[1] as string, 16));
      if ("drop" in r) got = `drop ${r.drop}`;
      else {
        last = r.n;
        got = `ok ${r.iflags.toString(16).padStart(2, "0")} ${hex(r.data)}`;
      }
    } else if (w === "expect") assert.equal(got, rest, `${c.name}: ${w}`);
  }
}

for (const path of ["webcrypto", "js"] as const) {
  test(`vault-1.vec: handshake/* no papel de iniciador (X25519 ${path})`, async () => {
    const hs = cases().filter((c) => c.name.startsWith("handshake/"));
    assert.ok(hs.length >= 6 && hs.some((c) => c.name === "handshake/cacophony"));
    for (const c of hs) await runHandshake(c, path).catch((e: Error) => assert.fail(`${c.name}: ${e.message}`));
  });
}

test("o WebCrypto do Node tem X25519 (o caminho padrão aqui)", async () => {
  assert.equal(await x25519Path(), "webcrypto");
  const k = await generateKey("webcrypto");
  assert.ok(!(k.priv instanceof Uint8Array) && k.priv.extractable === false, "a estática do usuário não é exportável");
});

test("vault-1.vec: attest/*, msg/* e psk/*", async () => {
  let n = 0;
  for (const c of cases()) {
    const f = (k: string) => unhex(c.fields.get(k) ?? "-");
    if (c.name.startsWith("attest/")) {
      const ok = await attestOk(f("device"), f("static"), f("payload"));
      assert.equal(ok ? "ok" : "fail", c.fields.get("expect"), c.name);
    } else if (c.name.startsWith("msg/")) await runMsg(c);
    else if (c.name.startsWith("psk/")) {
      if (c.fields.has("encode")) assert.equal(await pskText(f("encode")), c.fields.get("expect"), c.name);
      else {
        const v = await parsePsk(c.fields.get("decode") ?? "");
        assert.equal(v ? hex(v) : "invalid", c.fields.get("expect"), c.name);
      }
    } else continue;
    n++;
  }
  assert.equal(n, 23);
});

async function setup(o: { path?: X25519Path; psk?: Buffer; boardPsk?: Buffer } = {}) {
  const psk = o.psk ?? randomBytes(32);
  const placa = new Placa(o.boardPsk ?? psk);
  const relay = new Relay(placa);
  const got: unknown[] = [];
  const fails: VaultFailure[] = [];
  const user = await generateKey(o.path ?? "webcrypto");
  const t = new VaultTunnel({
    device: new Uint8Array(placa.device),
    psk: new Uint8Array(psk),
    user,
    dial: async () => relay,
    toLib: (m) => got.push(m),
    onFail: (w) => fails.push(w),
  });
  return { placa, relay, got, fails, t };
}

const libData = (flags: number, id: number, text: string) => ({ type: "devui:frame", data: fr(0x20, flags, id, Buffer.from(text)) });

for (const path of ["webcrypto", "js"] as const) {
  test(`túnel (${path}): segura o WELCOME até o handshake, reescreve os limites, cifra e decifra, mapeia os ids`, async () => {
    const { placa, relay, got, fails, t } = await setup({ path });
    t.fromLib({ type: "devui:open", v: 1 });
    await tick();
    relay.push(fr(0x70, 0, relay.id++, WELCOME(1, [tl(0x20, u16(300)), tl(0x21, u32(4096)), tl(0x23, u32(2048)), tl(0x7d, Buffer.alloc(8)), tl(0x7e, Buffer.from("x")), tl(0x7f, Buffer.from([4]))])));
    // nothing reaches the lib before the HS3 went out: not even the open
    await until(() => got.length > 0, "a lib recebeu algo");
    const kinds = relay.frames().filter((f) => f.type === 0x20).map((f) => f.p[0]);
    assert.deepEqual(kinds, [1, 3], "HS1 e HS3, nessa ordem, antes de a lib ouvir");
    assert.deepEqual(fails, []);
    assert.deepEqual(got[0], { type: "devui:opened" });
    const [w] = libFrames(got);
    assert.equal(w?.type, 0x70);
    const tv = tlvMap(w?.p as Buffer);
    assert.equal(tv.get(0x20)?.readUInt16LE(0), 65535);
    assert.equal(tv.get(0x21)?.readUInt32LE(0), 4070);
    assert.equal(tv.get(0x23)?.readUInt32LE(0), 2022);
    for (const k of [0x7d, 0x7e, 0x7f]) assert.ok(!tv.has(k), `sem o TLV ${k.toString(16)}`);
    assert.ok(tv.has(0x60) && tv.has(0x78));
    // every frame the tunnel sent has E2E, and HS1/HS3 have no other flag
    for (const f of relay.frames().filter((f) => f.type === 0x20)) assert.equal(f.flags & 0x08, 0x08);

    // the lib's clear DATA: encrypted, cut by the device's 300 B, heard by the board; the relay's ACK back with the lib's id
    const longo = `{"texto":"${"MARCADOR".repeat(80)}"}`;
    t.fromLib(libData(0x04, 1, longo));
    await until(() => placa.heard.length === 1, "a placa ouviu");
    assert.deepEqual(placa.heard[0], { iflags: 0x04, data: longo, flags: 0x08 });
    const pecas = relay.frames().filter((f) => f.type === 0x20 && f.p[0] !== 1 && f.p[0] !== 3);
    assert.ok(pecas.length > 1 && pecas.every((f) => f.p.length <= 292));
    assert.ok(!Buffer.concat(relay.sent).includes(Buffer.from("MARCADOR")), "nada em claro no fio");
    await until(() => libFrames(got).some((f) => f.type === 0x21), "o ACK");
    assert.equal(libFrames(got).find((f) => f.type === 0x21)?.id, 1, "o ACK com o id da lib");
    assert.ok(!libFrames(got).some((f) => f.type === 0x21 && f.id !== 1), "os ACK do handshake ficam no túnel");

    // the board's MSG, with TEXT and STATE inside: clear to the lib, the flags back in the header
    relay.push(fr(0x20, 0x08, relay.id++, placa.say('{"led":true}', 0x14)));
    await until(() => libFrames(got).some((f) => f.type === 0x20), "o DATA da placa");
    const d = libFrames(got).find((f) => f.type === 0x20);
    assert.equal(d?.flags, 0x14);
    assert.equal(d?.p.toString(), '{"led":true}');

    // a request: the board's reply comes with the wire id and goes to the lib with the lib's
    t.fromLib(libData(0x24, 2, "pergunta"));
    await until(() => placa.heard.length === 2, "o pedido");
    assert.equal(placa.heard[1]?.flags, 0x28, "REQUEST no cabeçalho, E2E");
    const wire = relay.frames().filter((f) => f.type === 0x20).at(-1)?.id as number;
    relay.push(fr(0x20, 0x48, wire, placa.say("resposta", 0x04, true)));
    await until(() => libFrames(got).some((f) => f.type === 0x20 && f.flags & 0x40), "a resposta");
    const r = libFrames(got).find((f) => f.type === 0x20 && f.flags & 0x40);
    assert.equal(r?.id, 2);
    assert.equal(r?.p.toString(), "resposta");

    // a clear DATA from the relay (the cloud forging one) never reaches the lib; nor a replayed MSG
    const antes = libFrames(got).length;
    relay.push(fr(0x20, 0x04, relay.id++, Buffer.from('{"led":false}')));
    const velho = placa.say("velho", 0x04);
    relay.push(fr(0x20, 0x08, relay.id++, velho));
    relay.push(fr(0x20, 0x08, relay.id++, velho));
    await tick(20);
    assert.equal(t.droppedClear, 1);
    const depois = libFrames(got).slice(antes);
    assert.deepEqual(depois.map((f) => f.p.toString()), ["velho"], "só o MSG, uma vez");
  });
}

test("túnel: ALERT 1 (PSK errado) fecha a lib com 4403 e avisa o portal", async () => {
  const { relay, got, fails, t } = await setup({ psk: randomBytes(32), boardPsk: randomBytes(32) });
  t.fromLib({ type: "devui:open", v: 1 });
  await tick();
  relay.push(fr(0x70, 0, relay.id++, WELCOME(1)));
  await until(() => fails.length > 0, "a falha");
  assert.deepEqual(fails, ["psk"]);
  // the board refuses the HS3, after which the WELCOME already went (§13i.7: held until the HS3 is sent); the lib
  // closes with 4403 and never got a DATA
  assert.deepEqual(got.at(-1), { type: "devui:close", code: 4403 });
  assert.deepEqual(libFrames(got).map((f) => f.type), [0x70]);
  assert.equal(relay.closed, 1000);
});

test("túnel: ERROR 4400 ao HS1 é o firmware sem cofre", async () => {
  const { relay, got, fails, t } = await setup();
  relay.noVault = true;
  t.fromLib({ type: "devui:open", v: 1 });
  await tick();
  relay.push(fr(0x70, 0, relay.id++, WELCOME(1)));
  await until(() => fails.length > 0, "a falha");
  assert.deepEqual(fails, ["no_vault"]);
  assert.deepEqual(got, [{ type: "devui:close", code: 4403 }]);
});

test("túnel: a placa que não prova quem é (atestação de outro device_id) não recebe o HS3", async () => {
  const { placa, relay, got, fails, t } = await setup();
  placa.attestFor = Buffer.alloc(16, 7);
  t.fromLib({ type: "devui:open", v: 1 });
  await tick();
  relay.push(fr(0x70, 0, relay.id++, WELCOME(1)));
  await until(() => fails.length > 0, "a falha");
  assert.deepEqual(fails, ["attest"]);
  assert.deepEqual(relay.frames().filter((f) => f.type === 0x20).map((f) => f.p[0]), [1], "só o HS1");
  assert.deepEqual(got, [{ type: "devui:close", code: 4403 }]);
});

test("túnel: placa offline no WELCOME passa na hora; a presença que volta faz handshake novo e segura o EVENT", async () => {
  const { placa, relay, got, t } = await setup();
  t.fromLib({ type: "devui:open", v: 1 });
  await tick();
  relay.push(fr(0x70, 0, relay.id++, WELCOME(0)));
  await until(() => got.length === 2, "o WELCOME offline");
  assert.deepEqual(got[0], { type: "devui:opened" });
  assert.equal(relay.sent.length, 0, "nenhum handshake sem a placa");
  // the lib sends while the device is away: the tunnel answers 4503 itself
  t.fromLib(libData(0x04, 1, "x"));
  await until(() => libFrames(got).some((f) => f.type === 0x7f), "o 4503");
  assert.equal(tlvMap(libFrames(got).find((f) => f.type === 0x7f)?.p as Buffer).get(0x72)?.readUInt16LE(0), 4503);
  const n = got.length;
  relay.push(fr(0x71, 0, relay.id++, Buffer.concat([tl(0x7a, Buffer.from([1])), tl(0x78, Buffer.from([1]))])));
  await until(() => got.length > n, "o EVENT depois do handshake");
  assert.deepEqual(relay.frames().filter((f) => f.type === 0x20).map((f) => f.p[0]), [1, 3]);
  assert.ok(placa.keys, "a placa com as chaves antes de a lib saber da presença");
  assert.equal(libFrames(got).at(-1)?.type, 0x71);
});

test("túnel: ALERT 3 (sem chaves) refaz o handshake, e o DATA da lib durante ele espera", async () => {
  const { placa, relay, got, t } = await setup();
  t.fromLib({ type: "devui:open", v: 1 });
  await tick();
  relay.push(fr(0x70, 0, relay.id++, WELCOME(1)));
  await until(() => got.length === 2, "aberto");
  placa.keys = null; // the board lost the session's keys: the MSG gets ALERT 3, and is lost (its ACK 1 came)
  t.fromLib(libData(0x04, 1, "um"));
  await until(() => relay.frames().filter((f) => f.type === 0x20).length === 4, "o HS1 novo");
  // sent while the new handshake runs: held, and sealed with the new keys
  t.fromLib(libData(0x04, 2, "dois"));
  await until(() => placa.heard.length === 1, "ouvido depois do handshake novo");
  assert.deepEqual(relay.frames().filter((f) => f.type === 0x20).map((f) => f.p[0]), [1, 3, 4, 1, 3, 4]);
  assert.equal(placa.heard[0]?.data, "dois");
});

test("túnel: a lib manda devui:open de novo; o canal anterior fecha", async () => {
  const placa = new Placa(randomBytes(32));
  const relays: Relay[] = [];
  const got: unknown[] = [];
  const t = new VaultTunnel({
    device: new Uint8Array(placa.device),
    psk: new Uint8Array(placa.psk),
    user: await generateKey("js"),
    dial: async () => {
      const r = new Relay(placa);
      relays.push(r);
      return r;
    },
    toLib: (m) => got.push(m),
  });
  t.fromLib({ type: "devui:open", v: 1 });
  t.fromLib({ type: "devui:open", v: 1, extra: 1 }); // out of shape: refused
  t.fromLib({ type: "devui:open", v: 1 });
  await until(() => relays.length === 2, "dois canais");
  assert.equal(relays[0]?.closed, 1000);
  assert.equal(relays[1]?.closed, null);
});

test("túnel: o limite de sessões chega à lib com o motivo, da recusa do ticket e do fechamento do relay", async () => {
  const got: unknown[] = [];
  const relays: Relay[] = [];
  let recusa: number | null = 4429;
  const placa = new Placa(randomBytes(32));
  const t = new VaultTunnel({
    device: new Uint8Array(placa.device),
    psk: new Uint8Array(placa.psk),
    user: await generateKey("js"),
    dial: async () => {
      if (recusa !== null) return recusa;
      const r = new Relay(placa);
      relays.push(r);
      return r;
    },
    toLib: (m) => got.push(m),
  });
  t.fromLib({ type: "devui:open", v: 1 });
  await until(() => got.length === 1, "a recusa do ticket");
  assert.deepEqual(got.pop(), { type: "devui:close", code: 4429, reason: "session_limit" });
  recusa = null;
  for (const [ev, m] of [
    [{ code: 4429, reason: "session_limit" }, { type: "devui:close", code: 4429, reason: "session_limit" }],
    [{ code: 1006, reason: "" }, { type: "devui:close", code: 1006 }],
  ] as const) {
    t.fromLib({ type: "devui:open", v: 1 });
    const k = relays.length;
    await until(() => relays.length === k + 1 && !!relays[k]?.onclose, "o canal");
    relays[k]?.onclose?.(ev);
    await until(() => got.some((x) => (x as { type: string }).type === "devui:close"), "o fechamento");
    assert.deepEqual(got.filter((x) => (x as { type: string }).type === "devui:close"), [m]);
    got.length = 0;
  }
});

test("túnel: as recusas do ticket viram os fechamentos da lib", async () => {
  const { dialer } = await import("../src/vault.ts");
  const casos: [number, unknown, number][] = [
    [403, { error: "revoked" }, 4403],
    [410, { error: "unlinked" }, 4410],
    [451, { error: "blocked" }, 4451],
    [429, { error: "session_limit" }, 4429],
    [429, { error: "rate" }, 1006],
    [503, { error: "unavailable" }, 1006],
  ];
  for (const [status, body, code] of casos) {
    const d = dialer({
      origin: "https://rotulo.conteudo.test",
      token: async () => "a.b.c",
      fetch: async () => ({ ok: false, status, json: async () => body }),
    });
    assert.equal(await d(), code, `${status}`);
  }
  // 401: a fresh token once, then 4401
  let tokens = 0;
  const d401 = dialer({ origin: "https://r.c", token: async () => `t${tokens++}`, fetch: async () => ({ ok: false, status: 401, json: async () => ({}) }) });
  assert.equal(await d401(), 4401);
  assert.equal(tokens, 2);
  // no token: 4401 without a ticket
  assert.equal(await dialer({ origin: "https://r.c", token: async () => null, fetch: async () => assert.fail("sem ticket") })(), 4401);
  // the ticket: the WebSocket of the label, with devui-web.1
  const abertos: [string, string][] = [];
  const ok = dialer({
    origin: "https://rotulo.conteudo.test",
    token: async () => "a.b.c",
    fetch: async (url, init) => {
      assert.equal(url, "https://rotulo.conteudo.test/_devui/ticket");
      assert.equal(init.body, JSON.stringify({ token: "a.b.c" }));
      return { ok: true, status: 200, json: async () => ({ ticket: "T+1", expires_in_s: 30 }) };
    },
    WebSocket: class {
      binaryType = "";
      onmessage = null;
      onclose = null;
      onerror = null;
      constructor(url: string, p: string) {
        abertos.push([url, p]);
      }
      send() {}
      close() {}
    },
  });
  assert.notEqual(typeof (await ok()), "number");
  assert.deepEqual(abertos, [["wss://rotulo.conteudo.test/_devui/ws?t=T%2B1", "devui-web.1"]]);
});

