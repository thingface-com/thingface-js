// Runs the devui.1 conformance vectors (a copy of thingface-hub/docs/protocol/vectors/devui-1.vec, kept by tools/sync-vectors.sh of the hub).
// The lib runs the `codec` cases and the `browser` ones (its receiver, src/rx.ts); the device and cloud receivers are
// the SDK's and the server's (P19), and their cases are counted as skipped. A `browser` case with `limit vault=1` (a
// device in the vault mode, spec §13i, P79) is the frame's: the DATA with E2E goes to the tunnel's receiver
// (src/vault.ts, VaultRx), which the portal runs before the lib, and everything else to the lib's, as in the tunnel.
// The `user` cases (the user's preferences, spec §12.1 and §13l.4, P83, T22.4) have no frame: they run through
// connect() itself, with a fake portal (its port and window) and a fake board's env (vectors/README.md, "user").

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { decodeHeader, encodeHeader, parseTlvs } from "../src/protocol.ts";
import { connect, type ConnectOptions, type Device, type PortalMessage, type PortLike, type WindowLike } from "../src/v1.ts";
import { FakeWS, last, tick, tlvs, u8 } from "./fake.ts";
import { WebReceiver, type Outcome } from "../src/rx.ts";
import { VaultRx } from "../src/vault.ts";

const hex = (b: Uint8Array): string =>
  b.length === 0 ? "-" : Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

function unhex(s: string): Uint8Array {
  if (s === "-") return new Uint8Array(0);
  const d = s.replaceAll(" ", "");
  if (d.length % 2 !== 0 || /[^0-9a-f]/i.test(d)) throw new Error(`hex inválido: ${s}`);
  const out = new Uint8Array(d.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(d.slice(2 * i, 2 * i + 2), 16);
  return out;
}

function recv(buf: Uint8Array): string {
  const f = decodeHeader(buf);
  if (f === null) return "error code=4400 session=0 id=0";
  const h = f.header;
  const t = (n: number) => n.toString(16).padStart(2, "0");
  return `frame type=${t(h.type)} flags=${t(h.flags)} session=${h.session} id=${h.id} payload=${hex(f.payload)}`;
}

const h2 = (n: number) => n.toString(16).padStart(2, "0");

function describe(o: Outcome): string {
  switch (o.kind) {
    case "ignore":
    case "pending":
      return o.kind;
    case "deliver":
      return `deliver session=${o.header.session} id=${o.header.id} flags=${h2(o.header.flags)} data=${hex(o.data)}`;
    case "control":
      return [`control type=${h2(o.header.type)} session=${o.header.session} id=${o.header.id}`]
        .concat(o.tlvs.map((t) => `tlv=${h2(t.type)}:${hex(t.value)}`))
        .join(" ");
    case "error":
      return `error code=${o.code} session=${o.header.session} id=${o.header.id}`;
  }
}

function parse(buf: Uint8Array): string {
  const tlvs = parseTlvs(buf);
  if (tlvs === null) return "truncated";
  if (tlvs.length === 0) return "tlvs -";
  return "tlvs " + tlvs.map((t) => `tlv=${t.type.toString(16).padStart(2, "0")}:${hex(t.value)}`).join(" ");
}

/** A `user` case: its state before (`before`, `ask`) and its steps, each with its expects. */
interface UserCase {
  name: string;
  before: [string | null, string | null, string | null] | null;
  ask: number | null;
  steps: { kind: "port" | "window" | "env"; msg: Record<string, unknown>; expects: string[] }[];
  failures: string[];
}
const userCases: UserCase[] = [];
const dash = (v: string | undefined): string | null => (v === undefined || v === "-" ? null : v);

test("conformance vectors (codec and browser)", () => {
  const text = readFileSync(new URL("./vectors/devui-1.vec", import.meta.url), "utf8");
  let uc: UserCase | null = null;
  let name: string | null = null;
  let role = "";
  let actual: string | null = null;
  let steps = 0;
  let failures: string[] = [];
  let rx: WebReceiver | null = null;
  let vault: VaultRx | null = null;
  let limits: [string, number][] = [];
  let ran = 0;
  let skipped = 0;
  const failed: string[] = [];

  for (const [i, raw] of text.split("\n").entries()) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const sp = line.indexOf(" ");
    const word = sp < 0 ? line : line.slice(0, sp);
    const rest = sp < 0 ? "" : line.slice(sp + 1);
    if (word === "case") {
      assert.equal(name, null, `linha ${i + 1}: case sem end`);
      name = rest;
      role = "";
      actual = null;
      steps = 0;
      failures = [];
      rx = null;
      vault = null;
      limits = [];
      uc = null;
      continue;
    }
    assert.notEqual(name, null, `linha ${i + 1}: fora de um case`);
    if (role === "user" && uc) {
      const step = uc.steps.at(-1);
      if (word === "before") {
        const [l, t, z] = rest.split(" ");
        uc.before = [dash(l), dash(t), dash(z)];
      } else if (word === "ask") uc.ask = Number(rest);
      else if (word === "port" || word === "window" || word === "env") uc.steps.push({ kind: word, msg: JSON.parse(rest), expects: [] });
      else if (word === "expect") {
        if (step) step.expects.push(rest);
        else uc.failures.push(`expect antes de um passo: ${rest}`);
      } else if (word === "end") {
        if (uc.steps.length === 0) uc.failures.push("nenhum passo");
        userCases.push(uc);
        name = null;
      } else if (word !== "doc") assert.fail(`linha ${i + 1}: diretiva ${word} no papel user`);
      continue;
    }
    const mine = role === "codec" || role === "browser";
    if (role !== "" && !mine && word !== "end") continue;
    switch (word) {
      case "doc":
        break;
      case "phase":
      case "session":
        failures.push(`${word} não se usa no papel ${role}`);
        break;
      case "limit": {
        const [k, v] = rest.split("=");
        limits.push([k ?? "", Number(v)]);
        break;
      }
      case "role":
        role = rest;
        if (role === "user") uc = { name: name as string, before: null, ask: null, steps: [], failures: [] };
        break;
      case "recv":
      case "parse":
        if (actual !== null) failures.push(`nenhum expect para: ${actual}`);
        if (word === "recv" && role === "browser") {
          if (!rx) {
            rx = new WebReceiver();
            for (const [k, v] of limits) {
              if (k === "max_rx_frame") rx.maxFrame = v;
              else if (k === "max_rx_msg") rx.maxMsg = v;
              else if (k === "vault" && v === 1) vault = new VaultRx();
              else failures.push(`limite desconhecido ${k}`);
            }
          }
          const buf = unhex(rest === "" ? "-" : rest);
          actual = describe((vault?.feed(buf) as Outcome | null | undefined) ?? rx.feed(buf));
        } else {
          actual = word === "recv" ? recv(unhex(rest === "" ? "-" : rest)) : parse(unhex(rest));
        }
        steps++;
        break;
      case "expect":
        if (actual === null) failures.push(`expect sem reação: ${rest}`);
        else if (actual !== rest) failures.push(`esperado: ${rest}\n    obtido:   ${actual}`);
        actual = null;
        break;
      case "end":
        if (mine) {
          if (actual !== null) failures.push(`nenhum expect para: ${actual}`);
          if (steps === 0) failures.push("nenhum recv");
          ran++;
          if (failures.length > 0) failed.push(`${name}\n    ${failures.join("\n    ")}`);
        } else {
          skipped++;
        }
        name = null;
        break;
      default:
        assert.fail(`linha ${i + 1}: diretiva desconhecida ${word}`);
    }
  }
  assert.equal(name, null, "o arquivo terminou dentro de um case");
  console.log(`${ran - failed.length} de ${ran} vetores codec e browser ok; ${userCases.length} do papel user (no teste ` +
    `abaixo); ${skipped} de outros papéis pulados (P19)`);
  assert.ok(ran > 0, "nenhum vetor codec lido");
  assert.deepEqual(failed, []);
});

// The `user` cases (P83, T22.4): each through connect(), in the cloud (the portal's port, a first token with none of
// the three, then `before` as d.user) or, with an `env` step, in the local mode (a first env with none of them, then
// each `env` step read at a reconnection). A token step (`port` with a devui:token) answers the fresh token the lib
// asks after a 4401, with the id the lib chose in the place of `ask`'s. `ignore`: d.user did not change and no event
// came, which is what the lib shows of a message it dropped whole.
const PORTAL = "https://app.thingface.test";
const TOKEN = "eyJh.eyJi.c2ln";
const WELCOME = () => tlvs([0x60, u8(1)], [0x77, u8(1)], [0x61, new Uint8Array(8)], [0x78, u8(1)]);

async function until(cond: () => boolean, ms = 2000): Promise<boolean> {
  for (const end = Date.now() + ms; !cond() && Date.now() < end; ) await tick(5);
  return cond();
}

/** The two ends of a MessageChannel, as the browser's: each message later, as a copy, to the other end's listeners. */
function channel(): [PortLike, PortLike] {
  const ls = [new Set<(ev: { data: unknown }) => void>(), new Set<(ev: { data: unknown }) => void>()];
  const end = (me: 0 | 1): PortLike => ({
    postMessage: (m) => {
      const copy = structuredClone(m);
      setTimeout(() => ls[1 - me]?.forEach((f) => f({ data: copy })), 0);
    },
    addEventListener: (_t, f) => void ls[me]?.add(f),
    removeEventListener: (_t, f) => void ls[me]?.delete(f),
  });
  return [end(0), end(1)];
}

async function runUser(c: UserCase): Promise<string[]> {
  const failures = [...c.failures];
  const local = c.steps.some((s) => s.kind === "env");
  // the vault mode (P79, §13l.4): the case's first step is the devui:vault, the portal's first message on the port, in
  // the place of the token's answer; the channel then runs by the port (devui:open, devui:opened, devui:frame)
  const first = c.steps[0];
  const vault = first?.kind === "port" && first.msg.type === "devui:vault" ? first : null;
  let tickets = 0;
  FakeWS.greet = (ws) => ws.push(0x70, 0, 1, WELCOME());
  let env: unknown = local ? { mode: "local", portalOrigins: [] } : { mode: "cloud", portalOrigins: [PORTAL] };
  let envReads = 0;
  const fetch: NonNullable<ConnectOptions["fetch"]> = async (url) => {
    if (url === "/_devui/env") envReads++;
    else tickets++;
    const body = url === "/_devui/env" ? env : { ticket: "T-1" };
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => body };
  };
  const listeners = new Set<(ev: PortalMessage) => void>();
  const parent = { postMessage: () => {} };
  const win: WindowLike = { parent, addEventListener: (_t, f) => listeners.add(f), removeEventListener: (_t, f) => listeners.delete(f) };
  const [mine, portal] = channel();
  let answer: (id: unknown) => unknown = (id) => ({ type: "devui:token", id, token: TOKEN });
  let asks = 0;
  portal.addEventListener("message", ({ data: m }) => {
    const type = (m as { type?: unknown }).type;
    if (type === "devui:token") asks++;
    if (type === "devui:token" && !vault) portal.postMessage(answer((m as { id: unknown }).id));
    if (type === "devui:open" && vault) {
      // the frame's tunnel, open: the relay's WELCOME, as the vault's frame hands it (the DATA in clear)
      const w = WELCOME();
      const f = new Uint8Array(8 + w.length);
      f.set(encodeHeader({ type: 0x70, flags: 0, session: 0, id: 1 }), 0);
      f.set(w, 8);
      portal.postMessage({ type: "devui:opened" });
      portal.postMessage({ type: "devui:frame", data: f.buffer });
    }
  });
  const p = connect({ url: "wss://rotulo.test/_devui/ws", WebSocket: FakeWS, random: () => 0, welcomeMs: 1000, fetch, window: win });
  // the portal hands its port from the parent, with its origin, once the lib says hello
  if (!local && (await until(() => listeners.size > 0))) {
    for (const f of [...listeners]) f({ source: parent, origin: PORTAL, data: { type: "devui:port" }, ports: [mine] });
    if (vault) portal.postMessage(vault.msg);
  }
  const d: Device = await p;
  try {
    if (d.state !== "online") return [...failures, `o connect() não ficou online: ${d.state}`];
    if (c.before) d.user = { ...d.user, locale: c.before[0], theme: c.before[1], timeZone: c.before[2] };
    let events = 0;
    d.on("user", () => events++);
    const line = () => `user locale=${d.user.locale ?? "-"} theme=${d.user.theme ?? "-"} time_zone=${d.user.timeZone ?? "-"}`;
    for (const s of c.steps) {
      const before = line();
      events = 0;
      const got: string[] = [];
      if (s === vault) {
        // taken: the channel by the port, no ticket, no logout (its token asked first gets no answer)
        if (tickets === 0 && d.closeReason === null && d.state === "online") got.push("vault");
        else failures.push(`o devui:vault não ligou o modo cofre: ${d.state}, ${tickets} ticket(s), ${d.closeReason}`);
      } else if (s.kind === "port" && s.msg.type === "devui:token") {
        answer = (id) => ({ ...s.msg, id: s.msg.id === c.ask ? id : s.msg.id });
        const ws = last();
        const before4401 = asks;
        ws.drop(4401);
        // no token (proposal of 22/12/2026): the plain `token: null` is no token for now, and the lib, reconnecting,
        // asks again at its next attempt, never with the token the relay refused; with `error: "ended"`, `logout`
        const again = () => d.state === "reconnecting" && asks >= before4401 + 2 && last() === ws;
        if (!(await until(() => d.state === "closed" || again() || (last() !== ws && d.state === "online")))) failures.push(`o token não assentou: ${d.state}`);
        if (again()) await until(() => d.state === "closed" || asks >= before4401 + 3); // the second answer was read
        if ((d.state as string) === "closed" || again()) {
          got.push("token null");
          // the end of the session closes, and only it (the .vec says it in the doc of token/none and token/ended)
          const want = s.msg.error === "ended" ? "logout" : null;
          if (d.closeReason !== want) failures.push(`sem token, o closeReason: ${d.closeReason}, esperado ${want}`);
          if (line() !== before) failures.push(`sem token, o user mudou: ${line()}`);
        } else got.push("token present", line());
      } else if (s.kind === "env") {
        env = s.msg;
        const reads = envReads;
        last().drop(1006);
        if (!(await until(() => envReads > reads && d.state === "online"))) failures.push(`o env não foi relido: ${d.state}`);
        got.push(line());
      } else {
        if (s.kind === "port") portal.postMessage(s.msg);
        else for (const f of [...listeners]) f({ source: parent, origin: PORTAL, data: s.msg, ports: [] });
        await tick(20);
        got.push(line());
      }
      if (events > 1) failures.push(`on("user") chamado ${events} vezes num passo`);
      if (events > 0) got.push("event user");
      for (const e of s.expects) {
        const g = got.shift();
        if (e === "ignore") {
          if (!(g === before && events === 0)) failures.push(`esperado: ignore\n    obtido:   ${g}${events ? " e event user" : ""}`);
        } else if (g !== e) failures.push(`esperado: ${e}\n    obtido:   ${g ?? "nada"}`);
      }
      for (const g of got) failures.push(`nenhum expect para: ${g}`);
    }
    return failures;
  } finally {
    d.close();
    FakeWS.greet = null;
  }
}

test("conformance vectors (user: the token, devui:user and the local env, through connect())", async () => {
  assert.ok(userCases.length > 0, "nenhum vetor user lido");
  const failed: string[] = [];
  for (const c of userCases) {
    const f = await runUser(c);
    if (f.length > 0) failed.push(`${c.name}\n    ${f.join("\n    ")}`);
  }
  console.log(`${userCases.length - failed.length} de ${userCases.length} vetores user ok`);
  assert.deepEqual(failed, []);
});
