// The lib in the vault mode (spec §12.1, P79 §6.1): the portal's first message on the port is `devui:vault`, and the
// lib uses the port as its channel (`devui:open`, `devui:opened`, `devui:frame`, `devui:close`), with no token and no
// ticket; `send`, `on` and `request` do not change. The page here is the F2's "Olá, LED" (portal/e2e/ui-led of the
// server, the same lines), and the portal's side is src/vault.ts's tunnel over the fake relay and board of
// test/vault-fake.ts: what the page sends reaches the board, what the board says reaches the page, and nothing goes
// in clear on the wire.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { connect, type ConnectOptions, type Device, type PortalMessage, type PortLike, type WindowLike } from "../src/v1.ts";
import { generateKey, VaultTunnel, type VaultFailure } from "../src/vault.ts";
import { open } from "../src/thing.ts";
import type { Schema } from "../src/schema.ts";
import { Publisher } from "../sim/contract.ts";
import { Board } from "../sim/schema.ts";
import { CASA } from "./canon.ts";
import { Placa, Relay, fr, tl, until, WELCOME } from "./vault-fake.ts";

const PORTAL = "https://app.thingface.test";

/** A port of a MessageChannel, as the browser's: each message arrives later, as a copy (test/connect.test.ts). */
class Porta implements PortLike {
  outra: Porta | null = null;
  ouvintes = new Set<(ev: { data: unknown }) => void>();
  postMessage(m: unknown): void {
    const o = this.outra;
    if (!o) return;
    const copia = structuredClone(m);
    setTimeout(() => {
      for (const f of [...o.ouvintes]) f({ data: copia });
    }, 0);
  }
  addEventListener(_t: "message", f: (ev: { data: unknown }) => void): void {
    this.ouvintes.add(f);
  }
  removeEventListener(_t: "message", f: (ev: { data: unknown }) => void): void {
    this.ouvintes.delete(f);
  }
  start(): void {}
}

/** The portal of the vault mode around a page: the env, the hello, the port with `devui:vault` first, the tunnel. */
async function portal(o: { vault?: boolean; boardPsk?: Buffer; user?: Record<string, unknown>; role?: number } = {}) {
  const psk = randomBytes(32);
  const placa = new Placa(o.boardPsk ?? psk);
  const relays: Relay[] = [];
  const fails: VaultFailure[] = [];
  const doPortal: unknown[] = [];
  const fetches: string[] = [];
  const listeners = new Set<(ev: PortalMessage) => void>();
  const p1 = new Porta();
  const p2 = new Porta();
  p1.outra = p2;
  p2.outra = p1;
  const tunnel = new VaultTunnel({
    device: new Uint8Array(placa.device),
    psk: new Uint8Array(psk),
    user: await generateKey("webcrypto"),
    dial: async () => {
      const r = new Relay(placa);
      r.echo = o.role === undefined;
      relays.push(r);
      // the relay's first frame, once open: the WELCOME with the device online
      setTimeout(() => r.push(fr(0x70, 0, r.id++, o.role === undefined ? WELCOME(1) : Buffer.concat([tl(0x60, Buffer.from([o.role])), WELCOME(1).subarray(4)]))), 1);
      return r;
    },
    toLib: (m) => p2.postMessage(m),
    onFail: (w) => fails.push(w),
  });
  p2.addEventListener("message", (ev) => {
    doPortal.push(ev.data);
    const m = ev.data as { type?: string; id?: number };
    // the portal of the vault mode never answers a devui:token; the one of before answers at once that the session is
    // over (a plain null is no token for now, and the lib would go on reconnecting: proposal of 22/12/2026)
    if (m.type !== "devui:token") tunnel.fromLib(ev.data);
    else if (o.vault === false) p2.postMessage({ type: "devui:token", id: m.id, token: null, error: "ended" });
  });
  const parent = {
    postMessage: (m: unknown) => {
      if ((m as { type?: string }).type !== "devui:hello") return;
      // the port, and on it, first, the vault mode
      for (const f of [...listeners]) f({ source: parent, origin: PORTAL, data: { type: "devui:port" }, ports: [p1] });
      if (o.vault !== false) p2.postMessage({ type: "devui:vault", v: 1 });
      // the user's preferences right after it, by the same port: the vault mode has no token to bring them (T22.4)
      if (o.user) p2.postMessage({ type: "devui:user", ...o.user });
    },
  };
  const win: WindowLike = { parent, addEventListener: (_t, f) => listeners.add(f), removeEventListener: (_t, f) => listeners.delete(f) };
  const fetch: NonNullable<ConnectOptions["fetch"]> = async (url) => {
    fetches.push(url);
    const body = url === "/_devui/env" ? { mode: "cloud", portalOrigins: [PORTAL] } : { error: "token_invalid" };
    return { ok: url === "/_devui/env", status: url === "/_devui/env" ? 200 : 401, headers: { get: () => null }, json: async () => body };
  };
  const opts: ConnectOptions = { url: "wss://rotulo.conteudo.test/_devui/ws", random: () => 0, welcomeMs: 1000, fetch, window: win };
  return { placa, relays, fails, doPortal, fetches, opts, tunnel, port: p2, parent, listeners };
}

/** The script of the F2's LED page (portal/e2e/ui-led/index.html), without the DOM: the same calls of the lib. */
async function paginaDoLed(d: Device) {
  let aceso = false;
  const estados: string[] = [];
  d.on("message", (m) => {
    aceso = !!(m as { led?: boolean }).led;
  });
  d.on("state", (s) => estados.push(s));
  return {
    alternar: () => d.send({ led: !aceso }),
    aceso: () => aceso,
    estados,
  };
}

test("modo cofre: o bundle da F2 conecta pela porta, sem token nem ticket, e o LED responde cifrado", async () => {
  const p = await portal();
  const d = await connect(p.opts);
  assert.equal(d.state, "online");
  const led = await paginaDoLed(d);
  await led.alternar();
  await until(() => led.aceso(), "o eco aceso");
  assert.deepEqual(p.placa.heard.map((h) => h.data), ['{"led":true}']);
  assert.ok(d.lastKnown && (d.lastKnown.data as { led: boolean }).led, "o eco veio como estado (STATE dentro do envelope)");
  // a request: the board's REPLY back to request()
  assert.equal(await d.request("ping"), "eco:ping");
  // nothing of the page in clear on the relay's wire, in either way
  const fio = Buffer.concat(p.relays.flatMap((r) => r.sent));
  assert.ok(!fio.includes(Buffer.from('"led"')) && !fio.includes(Buffer.from("ping")));
  // the lib asked no ticket, and no token after the portal said devui:vault (the first ask went before it read it)
  assert.deepEqual(p.fetches, ["/_devui/env"]);
  const tipos = () => p.doPortal.map((m) => (m as { type: string }).type);
  assert.equal(tipos().filter((t) => t === "devui:token").length, 1);
  // a drop: the lib dials again by the port (devui:open), and still asks no token
  p.relays[0]?.onclose?.({ code: 1006 });
  await until(() => p.relays.length === 2 && d.state === "online", "de volta");
  assert.equal(tipos().filter((t) => t === "devui:open").length, 2);
  assert.equal(tipos().filter((t) => t === "devui:token").length, 1);
  await led.alternar();
  await until(() => !led.aceso(), "o eco apagado, no canal novo");
  d.close();
  await until(() => tipos().at(-1) === "devui:close", "o close() da página fecha o canal da moldura");
});

test("modo cofre: o PSK errado (ALERT 1) fecha a lib com revoked e avisa a moldura pela porta", async () => {
  const p = await portal({ boardPsk: randomBytes(32) });
  const d = await connect(p.opts);
  await until(() => d.state === "closed", "fechada");
  assert.equal(d.closeReason, "revoked");
  assert.deepEqual(p.fails, ["psk"]);
  await until(() => p.doPortal.some((m) => (m as { type: string; code?: number }).type === "devui:closed"), "o devui:closed");
  assert.ok(p.doPortal.some((m) => JSON.stringify(m) === JSON.stringify({ type: "devui:closed", code: 4403 })));
});

test("modo cofre: o 4401 pela porta fecha a lib com logout, sem abrir de novo (o túnel já pediu o token dele)", async () => {
  const p = await portal();
  const d = await connect(p.opts);
  assert.equal(d.state, "online");
  try {
    p.port.postMessage({ type: "devui:close", code: 4401 });
    await until(() => p.doPortal.some((m) => JSON.stringify(m) === JSON.stringify({ type: "devui:closed", code: 4401 })), "o devui:closed");
    await until(() => d.state === "closed", "fechada");
    assert.equal(d.closeReason, "logout");
    assert.equal(p.doPortal.filter((m) => (m as { type: string }).type === "devui:open").length, 1);
  } finally {
    d.close(); // a lib that goes on reconnecting would keep the test's process alive
  }
});

test("modo cofre: a mudança de presença avisa a moldura pela porta do cofre (devui:presence), e o canal segue", async (t) => {
  const p = await portal();
  const d = await connect(p.opts);
  t.after(() => d.close());
  const avisos = () => p.doPortal.filter((m) => (m as { type: string }).type === "devui:presence");
  const evento = (on: number) => {
    const r = p.relays.at(-1) as Relay;
    r.push(fr(0x71, 0, r.id++, Buffer.from([0x7a, 1, 0, 1, 0x78, 1, 0, on])));
  };
  const led = await paginaDoLed(d);
  await led.alternar();
  await until(() => led.aceso(), "o canal cifrado de pé");
  assert.deepEqual(avisos(), [], "o primeiro WELCOME não é mudança");
  evento(0);
  await until(() => avisos().length === 1, "a placa caiu");
  evento(1);
  await until(() => avisos().length === 2 && d.state === "online", "a placa voltou");
  assert.deepEqual(avisos(), [{ type: "devui:presence" }, { type: "devui:presence" }]);
  // the tunnel takes the notice for nothing: the channel still goes, encrypted by the new handshake
  await led.alternar();
  await until(() => !led.aceso(), "o eco depois da volta");
  assert.equal(p.relays.length, 1);
  // the lib's own drop, back with the same presence: no notice
  p.relays[0]?.onclose?.({ code: 1006 });
  await until(() => p.relays.length === 2 && d.state === "online", "reconectada");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(avisos().length, 2);
});

test("sem o devui:vault, a lib segue pelo token (o controle: o portal de antes)", async () => {
  const p = await portal({ vault: false });
  const d = await connect({ ...p.opts, WebSocket: class {
    binaryType = "";
    readyState = 0;
    onopen = null;
    onmessage = null;
    onclose: ((ev: { code: number }) => void) | null = null;
    onerror = null;
    constructor() {
      assert.fail("sem token, nenhum WebSocket");
    }
    send() {}
    close() {}
  } });
  // the portal of the test answers that the session is over: the lib closes with logout, and never opened by the port
  assert.equal(d.closeReason, "logout");
  assert.ok(!p.doPortal.some((m) => (m as { type: string }).type === "devui:open"));
});

test("devui:vault fora da forma exata não liga o modo cofre", async () => {
  const p = await portal({ vault: false });
  // the same portal, with a field more in the vault message: the lib takes it for the portal of before and asks a token
  const listeners = new Set<(ev: PortalMessage) => void>();
  const a = new Porta();
  const b = new Porta();
  a.outra = b;
  b.outra = a;
  const got: unknown[] = [];
  b.addEventListener("message", (ev) => {
    got.push(ev.data);
    const m = ev.data as { type?: string; id?: number };
    if (m.type === "devui:token") b.postMessage({ type: "devui:token", id: m.id, token: null, error: "ended" });
  });
  const parent = {
    postMessage: (m: unknown) => {
      if ((m as { type?: string }).type !== "devui:hello") return;
      for (const f of [...listeners]) f({ source: parent, origin: PORTAL, data: { type: "devui:port" }, ports: [a] });
      b.postMessage({ type: "devui:vault", v: 1, x: 1 });
    },
  };
  const d = await connect({ ...p.opts, window: { parent, addEventListener: (_t, f) => listeners.add(f), removeEventListener: (_t, f) => listeners.delete(f) } });
  assert.equal(d.closeReason, "logout");
  assert.ok(!got.some((m) => (m as { type: string }).type === "devui:open"));
});

// T22.4 (decision of the coordinator, 10/11): in the vault mode the portal answers no devui:token, so it sends the
// user's preferences as a devui:user by the vault's port, right after the devui:vault and at each change; the lib takes
// them only from that port, with the same rules and the same on("user").
test("modo cofre: o devui:user pela porta do cofre preenche s.user e chama on('user'); de outra porta ou da janela, nada", async (t) => {
  const p = await portal({ user: { locale: "pt-BR", theme: "dark", time_zone: "America/Sao_Paulo" } });
  const d = await connect(p.opts);
  t.after(() => d.close());
  assert.equal(d.state, "online");
  await until(() => d.user.timeZone === "America/Sao_Paulo", "o devui:user logo depois do devui:vault");
  assert.deepEqual([d.user.locale, d.user.theme, d.user.timeZone], ["pt-BR", "dark", "America/Sao_Paulo"]);
  const seen: unknown[] = [];
  d.on("user", (u) => seen.push(u.timeZone));
  // the same three again: nothing; out of shape (a field more): nothing
  p.port.postMessage({ type: "devui:user", locale: "pt-BR", theme: "dark", time_zone: "America/Sao_Paulo" });
  p.port.postMessage({ type: "devui:user", locale: "en", theme: "light", time_zone: "UTC", v: 1 });
  // another port, handed by the parent after the first, and the window: never heard
  const outra = new Porta();
  const delas = new Porta();
  outra.outra = delas;
  delas.outra = outra;
  for (const f of [...p.listeners]) f({ source: p.parent, origin: PORTAL, data: { type: "devui:port" }, ports: [outra] });
  delas.postMessage({ type: "devui:user", locale: "en", theme: "light", time_zone: "Europe/Lisbon" });
  for (const f of [...p.listeners]) f({ source: p.parent, origin: PORTAL, data: { type: "devui:user", locale: "en", theme: "light", time_zone: "Europe/Lisbon" }, ports: [] });
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(seen, [], "only the vault's port, and only on a change");
  assert.equal(d.user.timeZone, "America/Sao_Paulo");
  // a change by the vault's port: taken, one event; a bad time zone keeps the one before, the other fields count
  p.port.postMessage({ type: "devui:user", locale: "pt-BR", theme: "dark", time_zone: "Europe/Lisbon" });
  await until(() => seen.length === 1, "a troca pela porta do cofre");
  p.port.postMessage({ type: "devui:user", locale: "en", theme: "dark", time_zone: "Marte/Olimpo" });
  await until(() => seen.length === 2, "a segunda troca");
  assert.deepEqual([d.user.locale, d.user.theme, d.user.timeZone], ["en", "dark", "Europe/Lisbon"]);
  // the channel still runs by the port, with no token after the vault
  assert.equal(p.doPortal.filter((m) => (m as { type: string }).type === "devui:token").length, 1);
});

// The hub's proposal 2026-12-30-aba-testar.md, §1, item 3: who may not send the 0xDF (a reader) asks the relay for the whole
// state (WANT_STATE), and the relay of the vault mode has none. The board here is the simulator's, with a schema of format 2.
for (const [quem, role] of [["o leitor", 3], ["o dono (o controle: pede à placa, com o 0xDF)", 1]] as const) {
  test(`modo cofre: ${quem} que perde uma mensagem do estado volta a tê-lo, sem esperar o próximo completo da placa`, async (t) => {
    const p = await portal({ role });
    let perde = false;
    const board = new Board(CASA, undefined, {
      publisher: (c, v) =>
        new Publisher(c, v, (b, whole) => {
          if (!p.placa.keys) return false;
          const env = p.placa.say(b, whole ? 0x10 : 0); // sealed: its nonce is spent, lost or not
          const r = p.relays.at(-1) as Relay;
          if (!perde) r.push(fr(0x20, 0x08, r.id++, env));
          perde = false;
          return true;
        }),
      emit: () => {},
      log: () => {},
    });
    const muda = (x: number) => {
      (board.state as { temperatura: number }).temperatura = x;
      board.loop();
    };
    muda(20);
    const completo = () => {
      board.loop();
      board.publisher?.whole();
    };
    p.placa.opened = completo;
    const thing = await connect<{ state: { temperatura: number | null }; tf: Device }>(CASA as Schema & { __thing?: never }, { ...p.opts, thingModule: async () => ({ open }) } as never);
    const ouvir = setInterval(() => p.placa.heard.splice(0).some((h) => Buffer.from(h.data)[0] === 0xef) && completo(), 5); // 0xDF, as UTF-8 reads it
    t.after(() => {
      clearInterval(ouvir);
      board.stop();
      thing.tf.close();
      p.tunnel.close();
    });
    const leu = () => thing.state.temperatura;
    await until(() => leu() === 20, "o primeiro completo");
    await new Promise((r) => setTimeout(r, 1100));
    muda(21);
    await until(() => leu() === 21, "uma mudança");
    await new Promise((r) => setTimeout(r, 1100));
    perde = true;
    muda(22);
    await new Promise((r) => setTimeout(r, 1100));
    assert.equal(perde, false, "a mudança saiu, e se perdeu");
    muda(23);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(leu(), 21, "a que veio depois não serve sem a perdida");
    for (let i = 0; i < 100 && leu() !== 23; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(leu(), 23);
    assert.equal(p.relays.length, 1, "no mesmo canal");
    assert.equal(p.relays[0]?.frames().filter((f) => f.type === 0x76).length, 0, "a nuvem não fica sabendo que faltou uma");
  });
}
