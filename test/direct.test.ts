// The page's side of the direct channel (spec §13p) against a WebRTC of memory: the cloud and the device of these tests are
// written from the spec. The real WebRTC, with a browser and the SDK, is the e2e's.

import { test } from "node:test";
import assert from "node:assert/strict";
import { connect, DevuiError, type ConnectOptions, type Device, type DirectMessage, type DirectStatus } from "../src/v1.ts";
import { Channel } from "../src/direct.ts";
import { encodeTlv, parseTlvs } from "../src/protocol.ts";
import { FakeWS, last, opts, tick, u16, u32 } from "./fake.ts";

const RTC = 0x2c;
const te = new TextEncoder();
const cat = (...p: Uint8Array[]): Uint8Array => new Uint8Array(p.flatMap((x) => [...x]));
const u8 = (n: number): Uint8Array => new Uint8Array([n]);
const until = async (f: () => unknown, ms = 3000): Promise<void> => {
  for (const t0 = Date.now(); !f(); await tick(2)) assert.ok(Date.now() - t0 < ms, `não aconteceu: ${f}`);
};

class DC {
  readyState = "connecting";
  binaryType = "";
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((e: { data: ArrayBuffer }) => void) | null = null;
  out: Uint8Array[] = [];
  id: number;
  pc: PC;
  constructor(pc: PC, id: number) {
    this.pc = pc;
    this.id = id;
  }
  send(b: Uint8Array): void {
    if (this.readyState !== "open") throw new Error("fechado");
    this.pc.fromPage(this.id, b.slice());
  }
}

/** The browser's connection, and the device at its other end. */
class PC {
  static all: PC[] = [];
  static blocked = false;
  static relayed = false;
  /** The device confirms what it gets. */
  static confirms = true;
  /** How long the page's HELLO takes to arrive more than the rest (its first packet was lost), the PONG behind it. */
  static helloMs = 0;
  static pongs = true;
  hello = false;
  dcs = new Map<number, DC>();
  connectionState = "new";
  localDescription: { sdp: string } | null = null;
  onicecandidate: ((e: unknown) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  config: RTCConfiguration;
  candidates: string[] = [];
  answered = false;
  got = new Map<number, number>();
  parts = new Map<number, Uint8Array[]>();
  messages: { stream: number; flags: number; id: number; data: Uint8Array }[] = [];
  control: [number, number, Uint8Array][] = [];
  order: number[] = [];
  constructor(config: RTCConfiguration) {
    this.config = config;
    PC.all.push(this);
  }
  createDataChannel(_l: string, o: { id: number; negotiated: boolean; protocol: string }): DC {
    assert.ok(o.negotiated && o.protocol === "devui.1");
    const d = new DC(this, o.id);
    this.dcs.set(o.id, d);
    return d;
  }
  async createOffer(): Promise<{ sdp: string }> {
    return { sdp: "v=0 oferta " + "x".repeat(3000) };
  }
  async setLocalDescription(o: { sdp: string }): Promise<void> {
    this.localDescription = o;
    setTimeout(() => this.onicecandidate?.({ candidate: { candidate: "candidate:1 1 udp 9 203.0.113.9 5 typ srflx raddr 0.0.0.0 rport 0" } }), 1);
    setTimeout(() => this.onicecandidate?.({ candidate: null }), 2);
  }
  async setRemoteDescription(d: { type: string; sdp: string }): Promise<void> {
    assert.equal(d.type, "answer");
    this.answered = true;
    if (PC.blocked) return;
    setTimeout(() => {
      if (this.connectionState === "closed") return;
      this.connectionState = "connected";
      for (const d2 of this.dcs.values()) {
        d2.readyState = "open";
        d2.onopen?.();
      }
      this.toPage(100, 0, 0, 0, u8(1));
    }, 2);
  }
  async addIceCandidate(c: { candidate: string }): Promise<void> {
    assert.ok(this.answered, "candidato antes da resposta");
    this.candidates.push(c.candidate);
  }
  async getStats(): Promise<Map<string, unknown>> {
    return new Map<string, unknown>([
      ["t", { id: "t", type: "transport", selectedCandidatePairId: "p" }],
      ["p", { id: "p", type: "candidate-pair", localCandidateId: "l" }],
      ["l", { id: "l", type: "local-candidate", candidateType: PC.relayed ? "relay" : "host" }],
    ]);
  }
  close(): void {
    this.connectionState = "closed";
    for (const d of this.dcs.values()) d.readyState = "closed";
  }
  fall(): void {
    this.connectionState = "failed";
    this.onconnectionstatechange?.();
  }
  toPage(dc: number, type: number, flags: number, id: number, body: Uint8Array): void {
    this.dcs.get(dc)?.onmessage?.({ data: cat(u8(type), u8(flags), u16(0), u32(id), body).buffer as ArrayBuffer });
  }
  message(stream: number, flags: number, id: number, data: Uint8Array): void {
    let at = 0;
    do {
      const n = Math.min(16000, data.length - at);
      const more = at + n < data.length;
      const b = data.subarray(at, at + n);
      this.toPage(stream, 1, flags | (at === 0 ? 2 : 0) | (more ? 1 : 0), id, at === 0 ? cat(u32(data.length), b) : b);
      at += n;
    } while (at < data.length);
  }
  fromPage(dc: number, b: Uint8Array): void {
    assert.ok(b.length <= 16384);
    const v = new DataView(b.buffer, b.byteOffset);
    const [type, flags, id] = [b[0] as number, b[1] as number, v.getUint32(4, true)];
    let p = b.subarray(8);
    if (dc === 100) {
      this.control.push([type, id, p]);
      // the control is in order: what is behind the HELLO waits for it
      const take = (): void => {
        if (type === 0) {
          this.hello = true;
          this.toPage(100, 5, 0, 0, new Uint8Array(8));
        } else if (type === 5 && PC.pongs) this.toPage(100, 6, 0, 0, p);
      };
      if (PC.helloMs && !this.hello) setTimeout(take, PC.helloMs);
      else queueMicrotask(take);
      return;
    }
    if (!this.hello) return; // as the SDK does: thrown away, and not confirmed
    if (flags & 2) {
      p = p.subarray(4);
      this.parts.set(dc, []);
      this.order.push(dc);
    }
    this.parts.get(dc)?.push(p);
    this.got.set(dc, (this.got.get(dc) ?? 0) + p.length);
    if (!(flags & 1)) this.messages.push({ stream: dc, flags, id, data: cat(...(this.parts.get(dc) as Uint8Array[])) });
    if (PC.confirms) this.confirm();
  }
  confirm(): void {
    const all = [...this.got].map(([s, n]) => cat(u8(s), u32(n)));
    setTimeout(() => this.toPage(100, 7, 0, 0, cat(...all)), 1);
  }
}

/** The cloud: it grants, takes the offer to the "device" and brings its answer. */
class Cloud {
  ws: FakeWS;
  id = 1000;
  seen: Map<number, Uint8Array>[] = [];
  channel = new Uint8Array(16).fill(7);
  lease = 120;
  quota = false;
  canSend = 1;
  refuse = 0;
  /** Only the ASK of this kind is refused; 0: any. */
  refuseKind = 0;
  retry = 0;
  silent = false;
  #at = 0;
  #part: Uint8Array[] = [];
  #timer: ReturnType<typeof setInterval>;
  constructor(ws: FakeWS) {
    this.ws = ws;
    this.#timer = setInterval(() => this.#read(), 1);
    clouds.push(this);
  }
  stop(): void {
    clearInterval(this.#timer);
  }
  #read(): void {
    for (; this.#at < this.ws.sent.length; this.#at++) {
      const f = this.ws.sent[this.#at] as Uint8Array;
      if (f[0] !== RTC) continue;
      assert.ok(f.length <= 1024, "o quadro cabe no do dispositivo");
      this.#part.push(f.subarray(8));
      if ((f[1] as number) & 1) continue;
      const t = new Map((parseTlvs(cat(...this.#part)) as { type: number; value: Uint8Array }[]).map((x) => [x.type, x.value]));
      this.#part = [];
      this.seen.push(t);
      const op = t.get(0xc0)?.[0];
      const kind = t.get(0xc2)?.[0] ?? 0;
      if (this.silent) continue;
      if (op === 1) {
        if (this.refuse && (!this.refuseKind || this.refuseKind === kind)) this.push([0xc0, u8(7)], [0xc7, u8(this.refuse)], [0xc2, u8(kind)], ...(this.retry ? [[0x73, u32(this.retry)] as [number, Uint8Array]] : []));
        else this.grant(kind);
      } else if (op === 3) {
        const at = t.get(0xc8) as Uint8Array;
        // a candidate that comes ahead of the answer waits for it
        this.push([0xc0, u8(5)], [0xc1, this.channel], [0xc2, u8(kind)], [0xc8, at], [0xc6, te.encode("candidate:1 1 UDP 9 203.0.113.9 6 typ srflx")]);
        this.push([0xc0, u8(4)], [0xc1, this.channel], [0xc2, u8(kind)], [0xc8, at], [0xc5, te.encode("v=0 resposta")]);
      }
    }
  }
  push(...t: [number, Uint8Array][]): void {
    this.ws.push(RTC, 0, this.id++, cat(...t.map(([k, v]) => encodeTlv(k, v))));
  }
  grant(kind: number, ...more: [number, Uint8Array][]): void {
    this.push([0xc0, u8(2)], [0xc1, this.channel], [0xc2, u8(kind)], [0xc3, u16(this.lease)], [0x77, u8(this.canSend)],
      [0xc4, te.encode('[{"urls":["stun:s:1"]}]')], ...(this.quota ? [[0x5e, u8(4)] as [number, Uint8Array]] : []), ...more);
  }
  ops(op: number, kind?: number): number {
    return this.seen.filter((t) => t.get(0xc0)?.[0] === op && (kind === undefined || t.get(0xc2)?.[0] === kind)).length;
  }
}
let clouds: Cloud[] = [];
let devs: Device[] = [];

const welcome = (caps: number | null, online = 1) => (ws: FakeWS): void =>
  ws.push(0x70, 0, 1, cat(encodeTlv(0x60, u8(1)), encodeTlv(0x61, new Uint8Array(8)), encodeTlv(0x77, u8(1)), encodeTlv(0x78, u8(online)), ...(caps === null ? [] : [encodeTlv(0xc9, u8(caps))])));

const start = async (o: Partial<ConnectOptions> = {}, caps: number | null = 1): Promise<[Device, Cloud]> => {
  FakeWS.greet = welcome(caps);
  const s = await connect(opts({ welcomeMs: 1000, directModule: async () => ({ Channel }), RTCPeerConnection: PC as never, ...o }));
  devs.push(s);
  return [s, new Cloud(last())];
};
const it = (name: string, fn: () => Promise<void>): void =>
  void test(name, async () => {
    FakeWS.all = [];
    PC.all = [];
    PC.blocked = PC.relayed = false;
    PC.confirms = PC.pongs = true;
    PC.helloMs = 0;
    clouds = [];
    devs = [];
    try {
      await fn();
    } finally {
      for (const d of devs) d.close();
      for (const c of clouds) c.stop();
      FakeWS.greet = null;
    }
  });
const code = (c: string) => (e: unknown): boolean => e instanceof DevuiError && e.code === c;

it("direct: opens, and messages go whole both ways", async () => {
  const [s, c] = await start();
  assert.equal(s.canDirect, true);
  const [a, b] = [s.direct(), s.direct()];
  assert.equal(await a, await b, "um canal por dispositivo");
  const ch = await a;
  assert.equal(ch.state, "open");
  const pc = PC.all[0] as PC;
  assert.deepEqual(pc.config, { iceServers: [{ urls: ["stun:s:1"] }] });
  assert.equal(pc.dcs.size, 17);
  assert.equal(pc.candidates.length, 1);
  const got: DirectMessage[] = [];
  pc.message(3, 4, 1, te.encode("cedo")); // before the page listens
  ch.on("message", (m) => got.push(m));
  const big = new Uint8Array(300_000).map((_, i) => i * 7);
  pc.message(1, 0, 1, big);
  pc.message(2, 0, 1, new Uint8Array(0));
  await until(() => got.length === 3);
  const by = (n: number): DirectMessage => got.find((m) => m.stream === n) as DirectMessage;
  assert.equal(by(3).data, "cedo");
  assert.deepEqual(new Uint8Array(by(1).data as ArrayBuffer), big);
  assert.equal((by(2).data as ArrayBuffer).byteLength, 0);
  await ch.send(big, { stream: 5 });
  await ch.send({ a: 1 });
  assert.deepEqual([pc.messages[0]?.stream, pc.messages[0]?.data], [5, big]);
  assert.deepEqual([pc.messages[1]?.stream, new TextDecoder().decode(pc.messages[1]?.data), (pc.messages[1]?.flags ?? 0) & 4], [0, '{"a":1}', 4]);
  await assert.rejects(ch.send(new Uint8Array(4 * 1024 * 1024 + 64 * 1024 + 1)), code("TOO_LARGE"));
  await assert.rejects(ch.send("x", { stream: 16 }), code("INVALID"));
  // what came was confirmed, and the path told
  await until(() => pc.control.some(([t]) => t === 7) && pc.control.some(([t]) => t === 3));
  assert.deepEqual(pc.control.find(([t]) => t === 3)?.[2], u8(1));
  assert.equal(ch.info().path, "direct");
  const st: DirectStatus[] = [];
  ch.on("state", (x) => st.push(x));
  ch.close();
  assert.deepEqual(st, [{ state: "closed", reopened: false, reason: 1000 }]);
  await until(() => c.ops(6) === 1 && pc.connectionState === "closed");
  await assert.rejects(ch.send("x"), code("CLOSED"));
  assert.notEqual(await s.direct(), ch, "depois de fechado, outro");
});

it("direct: refused by the cloud, by the device's age, by the browser and by the network", async () => {
  const [s, c] = await start();
  for (const [r, name] of [[1, "DIRECT_UNSUPPORTED"], [2, "DIRECT_FORBIDDEN"], [3, "DIRECT_UNSUPPORTED"], [4, "OFFLINE"], [5, "RATE_LIMITED"], [7, "UNAVAILABLE"]] as const) {
    c.refuse = r;
    c.retry = r === 5 ? 1500 : 0;
    await assert.rejects(s.direct(), (e) => code(name)(e) && (e as DevuiError).retryAfterMs === (r === 5 ? 1500 : undefined));
  }
  c.refuse = 0;
  PC.blocked = true;
  await assert.rejects(s.direct({ timeoutMs: 60 }), code("DIRECT_BLOCKED"));
  await until(() => c.ops(6) === 1); // the channel that did not open is closed in the cloud
  c.quota = true;
  await assert.rejects(s.direct({ timeoutMs: 60 }), code("DIRECT_QUOTA"));
  c.silent = true;
  await assert.rejects(s.direct({ timeoutMs: 40 }), code("TIMEOUT"));
  const [old] = await start({}, null);
  assert.equal(old.canDirect, false);
  await assert.rejects(old.direct(), code("DIRECT_UNSUPPORTED"));
  const n = last().sent.length;
  await tick(10);
  assert.equal(last().sent.length, n, "sem RTC_CAPS nada vai à nuvem");
  const [none] = await start({ directModule: () => Promise.reject(new Error("404")) });
  await assert.rejects(none.direct(), code("UNAVAILABLE"));
});

it("direct: the device that comes back tells the channel in its presence", async () => {
  FakeWS.greet = welcome(null, 0);
  const s = await connect(opts({ welcomeMs: 1000, directModule: async () => ({ Channel }), RTCPeerConnection: PC as never }));
  devs.push(s);
  assert.equal(s.canDirect, false);
  await assert.rejects(s.direct(), code("OFFLINE"));
  last().push(0x71, 0, 2, cat(encodeTlv(0x7a, u8(1)), encodeTlv(0x78, u8(1)), encodeTlv(0xc9, u8(1))));
  assert.equal(s.canDirect, true);
});

it("direct: requests, 16 at a time, out of order, given up and lost", async () => {
  const [s, c] = await start();
  const ch = await s.direct();
  assert.equal(PC.all.length, 1, "as transferências só no primeiro uso");
  const all = Array.from({ length: 20 }, (_, i) => ch.request(`p${i}`));
  await until(() => PC.all.length === 2 && (PC.all[1] as PC).messages.length === 16);
  const bulk = PC.all[1] as PC;
  assert.equal(bulk.dcs.size, 2);
  assert.ok(bulk.messages.every((m) => m.flags === (2 | 0x20 | 4) || m.flags === (0x20 | 4 | 2)));
  await tick(20);
  assert.equal(bulk.messages.length, 16, "o 17º espera");
  for (const m of [...bulk.messages].reverse()) bulk.message(0, 0x40, m.id, te.encode(`r${m.id}`));
  await until(() => bulk.messages.length === 20);
  for (const m of bulk.messages.slice(16)) bulk.message(0, 0x44, m.id, te.encode(`r${m.id}`));
  const r = await Promise.all(all);
  assert.equal(new TextDecoder().decode(r[0] as ArrayBuffer), "r1");
  assert.equal(r[19], "r20");
  // given up: the device is told, and an answer that still comes goes nowhere
  const stop = new AbortController();
  const gone = ch.request("x", { signal: stop.signal });
  await until(() => bulk.messages.length === 21);
  stop.abort(new Error("mudei de ideia"));
  await assert.rejects(gone, /mudei de ideia/);
  assert.deepEqual(bulk.control.filter(([t]) => t === 2).map(([, id]) => id), [21]);
  bulk.message(0, 0x40, 21, u8(1));
  await assert.rejects(ch.request("y", { timeoutMs: 20 }), code("TIMEOUT"));
  // the transfers fall: what was on its way fails, the live goes on, and the next request makes them again
  const lost = ch.request("z");
  await until(() => bulk.messages.some((m) => new TextDecoder().decode(m.data) === "z"));
  bulk.fall();
  await assert.rejects(lost, code("OFFLINE"));
  assert.equal(ch.state, "open");
  const again = ch.request("w");
  await until(() => PC.all.length === 3 && (PC.all[2] as PC).messages.length === 1);
  (PC.all[2] as PC).message(0, 0x40, (PC.all[2] as PC).messages[0]?.id as number, u8(9));
  assert.deepEqual(new Uint8Array((await again) as ArrayBuffer), u8(9));
  assert.deepEqual(c.seen.filter((t) => t.get(0xc0)?.[0] === 3).map((t) => [t.get(0xc2)?.[0], t.get(0xc8)?.[0]]), [[1, 1], [2, 1], [2, 2]]);
});

it("direct: the streams take turns, the 0 ahead, and the window holds what is not confirmed", async () => {
  const [s] = await start();
  const ch = await s.direct();
  const pc = PC.all[0] as PC;
  PC.confirms = false;
  const done: number[] = [];
  for (const n of [1, 1, 2, 2, 3]) void ch.send(new Uint8Array(40_000), { stream: n }).then(() => done.push(n));
  await tick(5);
  const way = [...pc.got.values()].reduce((a, b) => a + b, 0);
  assert.ok(way >= 64 * 1024 && way < 64 * 1024 + 16384, `a caminho: ${way}`);
  void ch.send("comando");
  PC.confirms = true;
  pc.confirm();
  await until(() => done.length === 5);
  assert.ok(pc.order.indexOf(3) < pc.order.lastIndexOf(2), `a vez: ${pc.order}`);
  assert.ok(pc.messages.findIndex((m) => m.stream === 0) <= 1, "o comando passou à frente");
  // the fall rejects what did not go
  PC.confirms = false;
  const p = ch.send(new Uint8Array(500_000), { stream: 1 });
  pc.fall();
  await assert.rejects(p, code("OFFLINE"));
  assert.equal(ch.state, "reconnecting");
  await assert.rejects(ch.send("x"), code("OFFLINE"));
});

it("direct: made again by itself, in the same channel, with open before its first message", async () => {
  const [s, c] = await start();
  const ch = await s.direct();
  const log: string[] = [];
  ch.on("state", (x) => log.push(x.state + (x.reopened ? "+" : "")));
  ch.on("message", () => log.push("msg"));
  (PC.all[0] as PC).fall();
  await until(() => ch.state === "open");
  (PC.all[1] as PC).message(0, 0, 1, u8(1));
  (PC.all[0] as PC).message(0, 0, 9, u8(1)); // of the one that fell
  assert.deepEqual(log, ["reconnecting", "open+", "msg"]);
  assert.deepEqual(c.seen.filter((t) => t.get(0xc0)?.[0] === 1).map((t) => t.has(0xc1)), [false, true]);
});

it("direct: the cloud falls and the channel goes on; back, it is taken up by its number, or another one is made", async () => {
  const [s, c] = await start();
  const ch = await s.direct();
  const pc = PC.all[0] as PC;
  last().drop(1006);
  assert.equal(s.state, "reconnecting");
  assert.equal(ch.state, "open");
  await ch.send("sem nuvem");
  await until(() => FakeWS.all.length === 2 && s.state === "online");
  const c2 = new Cloud(last());
  await until(() => c2.ops(1) === 1);
  assert.deepEqual(c2.seen[0]?.get(0xc1), c.channel);
  await tick(10);
  assert.equal(PC.all.length, 1, "a conexão é a mesma");
  assert.equal(pc.connectionState, "connected");
  // and when the cloud does not know it any more
  last().drop(1006);
  FakeWS.greet = welcome(1);
  await until(() => FakeWS.all.length === 3 && s.state === "online");
  const c3 = new Cloud(last());
  c3.refuse = 8;
  c3.channel = new Uint8Array(16).fill(9);
  await until(() => c3.ops(1) === 1 && ch.state === "reconnecting");
  c3.refuse = 0;
  await until(() => ch.state === "open");
  assert.equal(PC.all.length, 2);
  assert.equal(c3.seen[1]?.has(0xc1), false);
});

it("direct: ends with the grant, and the renewal keeps it", async () => {
  const [s, c] = await start();
  c.lease = 1;
  const ch = await s.direct();
  await until(() => c.ops(1) === 2); // no renewal by half of it: the page asks, by the number
  assert.deepEqual(c.seen.filter((t) => t.get(0xc0)?.[0] === 1)[1]?.get(0xc1), c.channel);
  await tick(100);
  c.silent = true;
  c.grant(1);
  await tick(700);
  assert.equal(ch.state, "open");
  const why: (number | null)[] = [];
  ch.on("state", (x) => why.push(x.reason));
  await until(() => ch.state === "reconnecting");
  assert.deepEqual(why, [4408]);
  assert.equal((PC.all[0] as PC).connectionState, "closed");
});

it("direct: closed by the cloud, by the program and by the end of the access", async () => {
  for (const [r, ends] of [[4403, true], [4451, true], [4905, true], [1001, false], [4405, false]] as const) {
    const [s, c] = await start();
    const ch = await s.direct();
    const pc = PC.all[PC.all.length - 1] as PC;
    const p = ch.request("nunca");
    if (r >= 4900) pc.toPage(100, 4, 0, 0, u16(r));
    else c.push([0xc0, u8(6)], [0xc1, c.channel], [0x64, u16(r)]);
    if (ends) await assert.rejects(p, code("CLOSED"));
    await tick(1);
    assert.equal(ch.state, ends ? "closed" : "reconnecting", String(r));
    if (ends) continue;
    // the request that had not gone waits for the channel that comes, and goes by it
    await until(() => ((x) => x?.dcs.size === 2 && x.messages.length === 1)(PC.all[PC.all.length - 1]));
    const bulk = PC.all[PC.all.length - 1] as PC;
    bulk.message(0, 0x44, bulk.messages[0]?.id as number, te.encode("enfim"));
    assert.equal(await p, "enfim");
  }
  const [s] = await start();
  const ch = await s.direct();
  let why: number | null = null;
  ch.on("state", (x) => (why = x.reason));
  last().drop(4403);
  assert.deepEqual([ch.state, why], ["closed", 4403]);
});

it("direct: a reader gets, and a page that may not send hears it at once", async () => {
  const [s, c] = await start();
  c.canSend = 0;
  const ch = await s.direct();
  const got: DirectMessage[] = [];
  ch.on("message", (m) => got.push(m));
  (PC.all[0] as PC).message(1, 0, 1, u8(5));
  assert.equal(got.length, 1);
  await assert.rejects(ch.send("x"), code("FORBIDDEN"));
  await assert.rejects(ch.request("x"), code("FORBIDDEN"));
  c.canSend = 1;
  c.grant(1);
  await ch.send("agora sim");
});

it("direct: the same network through the relay is told", async () => {
  PC.relayed = true;
  const [s] = await start();
  const ch = await s.direct();
  await until(() => ch.info().path === "turn");
  assert.equal(ch.info().sameNetwork, true);
  assert.deepEqual((PC.all[0] as PC).control.find(([t]) => t === 3)?.[2], u8(2));
});

it("direct: what no device of ours sends breaks nothing", async () => {
  const [s, c] = await start();
  const ch = await s.direct();
  const pc = PC.all[0] as PC;
  let n = 0;
  ch.on("message", () => n++);
  pc.toPage(1, 1, 0, 5, u8(1)); // no first piece
  pc.toPage(1, 1, 3, 6, cat(u32(9), u8(1)));
  pc.toPage(1, 1, 0, 7, u8(1)); // another message's
  pc.toPage(1, 1, 2, 8, cat(u32(9), u8(1))); // shorter than told
  pc.toPage(1, 9, 0, 8, u8(1));
  pc.toPage(100, 7, 0, 0, cat(u8(0), u32(99))); // of what was not sent
  pc.toPage(100, 6, 0, 0, u8(1));
  pc.dcs.get(1)?.onmessage?.({ data: new ArrayBuffer(3) });
  c.push([0xc0, u8(99)]);
  c.push([0xc0, u8(6)], [0xc1, new Uint8Array(16)], [0x64, u16(4403)]); // of another channel
  c.grant(1, [0xc4 + 0, u8(1)]); // repeated: the receiver refuses it
  c.push([0xc0, u8(5)], [0xc1, c.channel], [0xc2, u8(1)], [0xc8, u16(77)], [0xc6, te.encode("lixo")]);
  assert.equal(n, 0);
  pc.message(1, 0, 9, u8(1));
  assert.equal(n, 1);
  assert.equal(ch.state, "open");
  let why: number | null = null;
  ch.on("state", (x) => (why = x.reason));
  pc.toPage(1, 1, 2, 10, u32(5_000_000));
  assert.equal(why, 4413);
});

// --- the review of 23/12: each of these fails in the version before it

const tlv = (n: number, v: Uint8Array): [number, Uint8Array] => [n, v];
const closes = (c: Cloud, reason: number, ...more: [number, Uint8Array][]): void =>
  c.push(tlv(0xc0, u8(6)), tlv(0xc1, c.channel), tlv(0x64, u16(reason)), ...more);
/** The cloud blinks: the tab's next connection, and the cloud at its other end. */
const blink = async (s: Device, before?: () => void): Promise<Cloud> => {
  const n = FakeWS.all.length;
  last().drop(1006);
  before?.();
  await until(() => FakeWS.all.length === n + 1 && s.state === "online");
  return new Cloud(last());
};

it("direct: nothing goes before the device has the page's HELLO", async () => {
  PC.helloMs = 60;
  const [s] = await start();
  const ch = await s.direct();
  const pc = PC.all[0] as PC;
  assert.ok(pc.hello, "aberto sem o dispositivo conhecer a página");
  assert.deepEqual(pc.control.slice(0, 2).map(([t]) => t), [0, 5]);
  await ch.send("comando");
  await until(() => pc.messages.length === 1);
  const p = ch.request("arquivo");
  await until(() => PC.all[1]?.messages.length === 1);
  (PC.all[1] as PC).message(0, 0x44, 1, te.encode("ok"));
  assert.equal(await p, "ok");
});

it("direct: data of the device proves it too, and without either the channel does not open", async () => {
  const [s] = await start();
  PC.pongs = false;
  const p = s.direct({ timeoutMs: 400 });
  await until(() => PC.all[0]?.hello);
  let open = false;
  void p.then(() => (open = true));
  await tick(30);
  assert.equal(open, false);
  (PC.all[0] as PC).message(2, 4, 1, te.encode("oi"));
  const ch = await p;
  const got: unknown[] = [];
  ch.on("message", (m) => got.push(m.data));
  await tick(1);
  assert.deepEqual(got, ["oi"]);
});

it("direct: close() while it is told of the fall is for good, and direct() while told of the end is another", async () => {
  const [s, c] = await start();
  const ch = await s.direct();
  const log: string[] = [];
  ch.on("state", (x) => {
    log.push(x.state);
    if (x.state === "reconnecting") ch.close();
  });
  closes(c, 1001);
  await tick(700);
  assert.deepEqual([log, ch.state, c.ops(1)], [["reconnecting", "closed"], "closed", 1]);
  const b = await s.direct();
  let again: Promise<unknown> | undefined;
  b.on("state", (x) => {
    if (x.state === "closed") again = s.direct();
  });
  (PC.all[1] as PC).toPage(100, 4, 0, 0, u16(4900));
  const d = (await again) as typeof b;
  assert.notEqual(d, b);
  assert.equal(d.state, "open");
});

it("direct: a request made with no cloud, or caught by its fall, goes when it is back", async () => {
  const [s, c] = await start();
  const ch = await s.direct();
  c.silent = true;
  const all = [ch.request("em voo")];
  await until(() => c.ops(1, 2) === 1);
  await blink(s, () => all.push(ch.request("sem nuvem")));
  await until(() => PC.all[1]?.messages.length === 2);
  for (const m of (PC.all[1] as PC).messages) (PC.all[1] as PC).message(0, 0x44, m.id, te.encode("ok"));
  assert.deepEqual(await Promise.all(all), ["ok", "ok"]);
  assert.equal(PC.all.length, 2, "o ao vivo é o mesmo");
});

it("direct: a renewal refused in passing is asked again, within the grant", async () => {
  const [s, c] = await start();
  c.lease = 3;
  const ch = await s.direct();
  c.refuse = 7;
  await until(() => c.ops(1) === 2);
  await tick(5);
  c.refuse = 0;
  await until(() => c.ops(1) === 3, 1300);
  c.lease = 120;
  await tick(1400);
  assert.equal(ch.state, "open");
});

it("direct: the transfers of a channel the cloud forgot wait for it to be taken up", async () => {
  const [s, c] = await start();
  const ch = await s.direct();
  c.refuse = 8;
  c.refuseKind = 2;
  const first = ch.request("antes");
  await until(() => c.ops(1, 1) === 2); // by the number, and the live one stays
  c.refuse = 0;
  await until(() => PC.all[1]?.messages.length === 1);
  (PC.all[1] as PC).message(0, 0x44, 1, te.encode("ok"));
  assert.deepEqual([await first, ch.state], ["ok", "open"]);
  (PC.all[1] as PC).fall();
  c.refuse = 8;
  c.refuseKind = 0;
  const asked = c.ops(1, 2);
  const p = ch.request("x");
  await until(() => c.ops(1, 2) > asked);
  await tick(5);
  c.refuse = 0;
  // the live's ASK was refused as well: the channel is made again, and the request goes by it
  await until(() => PC.all[3]?.messages.length === 1);
  const bulk = PC.all[3] as PC;
  bulk.message(0, 0x44, bulk.messages[0]?.id as number, te.encode("ok"));
  assert.equal(await p, "ok");
});

it("direct: the cloud blinks in the first negotiation, and it starts over", async () => {
  const [s, c] = await start();
  c.silent = true;
  const p = s.direct({ timeoutMs: 2500 });
  await until(() => c.ops(1) === 1);
  c.grant(1);
  await until(() => c.ops(3) === 1);
  const c2 = await blink(s);
  assert.equal((await p).state, "open");
  assert.equal(c2.ops(3), 1);
  assert.equal((PC.all[0] as PC).connectionState, "closed");
});

it("direct: refused by the device after the grant", async () => {
  const [s, c] = await start();
  const no = (kind: number): void => c.push(tlv(0xc0, u8(7)), tlv(0xc1, c.channel), tlv(0xc2, u8(kind)), tlv(0xc7, u8(6)));
  c.silent = true;
  const p = s.direct({ timeoutMs: 1000 });
  await until(() => c.ops(1) === 1);
  c.grant(1);
  no(1);
  await assert.rejects(p, code("UNAVAILABLE"));
  // and of one already open: it does not know the channel any more
  c.silent = false;
  const ch = await s.direct();
  no(1);
  assert.equal(ch.state, "reconnecting");
  await until(() => ch.state === "open");
});

it("direct: the cloud closes only one connection, and the page makes it again", async () => {
  const [s, c] = await start();
  const ch = await s.direct();
  closes(c, 1006, tlv(0xc2, u8(1)));
  assert.equal(ch.state, "reconnecting");
  await until(() => ch.state === "open");
  assert.equal(PC.all.length, 2);
  assert.ok(c.seen.filter((t) => t.get(0xc0)?.[0] === 1)[1]?.has(0xc1), "o mesmo canal");
});

it("direct: two answers of an ASK repeated: the cloud closes the first channel, and the second one opens", async () => {
  const [s, c] = await start();
  c.silent = true;
  const real = globalThis.setTimeout;
  globalThis.setTimeout = ((f: () => void, ms: number) => real(f, ms === 10_000 ? 30 : ms)) as typeof setTimeout; // the wait for an answer
  const p = s.direct({ timeoutMs: 5000 });
  try {
    await until(() => c.ops(1) === 2);
  } finally {
    globalThis.setTimeout = real;
  }
  c.channel = new Uint8Array(16).fill(1);
  c.grant(1);
  closes(c, 1000);
  c.silent = false;
  c.channel = new Uint8Array(16).fill(2);
  c.grant(1);
  assert.equal((await p).state, "open");
});

it("direct: nothing comes after closed, and all that came before the first on() does", async () => {
  const [s] = await start();
  const ch = await s.direct();
  const pc = PC.all[0] as PC;
  for (let i = 1; i <= 40; i++) pc.message(1, 4, i, te.encode(`m${i}`));
  const got: unknown[] = [];
  ch.on("message", (m) => got.push(m.data));
  await tick(1);
  assert.deepEqual([got.length, got[0], got[39]], [40, "m1", "m40"]);
  ch.close();
  pc.message(1, 4, 41, te.encode("tarde"));
  assert.equal(got.length, 40);
});

it("direct: a tab that was stopped, or whose clock changed, does not take the silence for a fall", async () => {
  const [s] = await start();
  const ch = await s.direct();
  const [date, perf] = [Date.now, performance.now];
  try {
    const d0 = date();
    Date.now = () => d0 + 3_600_000; // the machine's time was set
    await tick(120);
    assert.equal(ch.state, "open");
    performance.now = () => perf.call(performance) + 60_000; // the tab slept for a minute
    await tick(120);
    assert.equal(ch.state, "open");
  } finally {
    Date.now = date;
    performance.now = perf;
  }
});

it("direct: what it measures is by the time that passed", async () => {
  const [s] = await start();
  const ch = await s.direct();
  const pc = PC.all[0] as PC;
  const perf = performance.now;
  try {
    pc.message(1, 0, 1, new Uint8Array(1_000_000));
    performance.now = () => perf.call(performance) + 10_000; // one beat after ten seconds: 100 kB/s, of which half counts
    await until(() => ch.info().rate > 0);
    assert.ok(ch.info().rate < 60_000, String(ch.info().rate));
  } finally {
    performance.now = perf;
  }
});

it("direct: the window grows with the distance", async () => {
  // 64 KB each 100 ms: the 300 ms of before would stop at some 200 KB
  const [s] = await start();
  PC.confirms = false;
  const ch = await s.direct();
  const pc = PC.all[0] as PC;
  const perf = performance.now;
  pc.toPage(100, 6, 0, 0, ((v) => (new DataView(v.buffer).setFloat64(0, perf.call(performance) - 1000, true), v))(new Uint8Array(8)));
  assert.ok((ch.info().rttMs ?? 0) >= 1000);
  void ch.send(new Uint8Array(4_000_000), { stream: 1 }).catch(() => {});
  const all = (): number => pc.got.get(1) ?? 0;
  let told = 0;
  const tell = (n: number): void => pc.toPage(100, 7, 0, 0, cat(u8(1), u32((told += n))));
  for (let i = 0; i < 5; i++) {
    tell(Math.min(65_536, all() - told));
    await tick(100);
  }
  const rate = 65_536 / 110;
  assert.ok(all() - told > rate * 900, `a caminho: ${all() - told}`);
});

it("direct: a command has room of its own ahead of a full window", async () => {
  const [s] = await start();
  PC.confirms = false;
  const ch = await s.direct();
  const pc = PC.all[0] as PC;
  void ch.send(new Uint8Array(500_000), { stream: 1 }).catch(() => {});
  await ch.send("comando");
  assert.deepEqual(pc.messages.map((m) => m.stream), [0]);
});

it("direct: the transfers that keep falling are tried further and further apart", async () => {
  const [s, c] = await start();
  const ch = await s.direct({ timeoutMs: 300 });
  const random = Math.random;
  Math.random = () => 0;
  try {
    PC.blocked = true;
    const at: number[] = [];
    const p = ch.request("x", { timeoutMs: 6000 }).catch(() => {});
    for (const t0 = Date.now(); at.length < 4; await tick(2)) {
      if (c.ops(1, 2) > at.length) at.push(Date.now());
      assert.ok(Date.now() - t0 < 6000);
    }
    const gap = (i: number): number => (at[i + 1] as number) - (at[i] as number) - 300;
    assert.ok(gap(1) > gap(0) * 1.4 && gap(2) > gap(1) * 1.4, `intervalos: ${[0, 1, 2].map(gap)}`);
    assert.equal(ch.state, "open");
    ch.close();
    await p;
  } finally {
    Math.random = random;
  }
});

it("direct: the page that goes away tells the device, and one that comes back makes the channel again", async () => {
  const g = globalThis as { addEventListener?: unknown; removeEventListener?: unknown };
  const hide = new Set<(e: { persisted: boolean }) => void>();
  const [s, c] = await start();
  g.addEventListener = (t: string, f: never) => t === "pagehide" && hide.add(f);
  g.removeEventListener = (t: string, f: never) => t === "pagehide" && hide.delete(f);
  try {
    const ch = await s.direct();
    assert.equal(hide.size, 1);
    for (const f of hide) f({ persisted: true });
    await until(() => c.ops(6) === 1);
    assert.equal(ch.state, "reconnecting");
    await until(() => ch.state === "open");
    for (const f of hide) f({ persisted: false });
    assert.equal(ch.state, "closed");
    assert.deepEqual((PC.all[1] as PC).control.filter(([t]) => t === 4).map(([, , b]) => b), [u16(1000)]);
    assert.equal(hide.size, 0);
  } finally {
    delete g.addEventListener;
    delete g.removeEventListener;
  }
});
