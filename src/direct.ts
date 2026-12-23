/**
 * The page's side of the direct channel (spec devui.1 §13p, P90), served at /_devui/direct.js and loaded by v1.js at the first
 * `direct()`: a page that never opens one never downloads it. The page always offers; the cloud grants, carries the
 * negotiation and never sees the content. Two WebRTC connections: the live one, with the 16 streams, and the transfers', for
 * `request()`, so that a file on its way never holds a command nor a frame of a video.
 *
 * Nothing here knows the WebSocket: `Host` is what v1.ts gives it.
 */

import { encodeTlv, parseTlvs } from "./protocol.ts";
import type { DirectChannel, DirectInfo, DirectMessage, DirectOptions, DirectRequestOptions, DirectState, DirectStatus } from "./v1.ts";

/** @internal What v1.ts gives the channel. */
export interface Host {
  /** An RTC to the cloud: false with no connection. */
  send(payload: Uint8Array): boolean;
  /** There is a connection with the cloud and the device is in it. */
  ready(): boolean;
  error(code: string, retryAfterMs?: number): Error;
  RTCPeerConnection: new (c: RTCConfiguration) => RTCPeerConnection;
  /** The channel ended for good. */
  done(): void;
}

const MAX = 4 * 1024 * 1024 + 64 * 1024;
const PIECE = 16384 - 8;
const STREAMS = 16;
const CONTROL = 100;
const REQUESTS = 16;
const WINDOW_MIN = 64 * 1024;
const WINDOW_MAX = 8 * 1024 * 1024;
const ASK_MS = 10_000;
const DEAD_MS = 10_000;
const PING_MS = 2000;
/** What came before the first `on('message')` waits for it up to here, in bytes; above, the oldest goes. */
const EARLY_MAX = MAX;
const RETRY_MIN = 500;
const RETRY_MAX = 30_000;

const OP = { ASK: 1, GRANT: 2, OFFER: 3, ANSWER: 4, CANDIDATE: 5, CLOSE: 6, REFUSE: 7 } as const;
const P = { HELLO: 0, DATA: 1, CANCEL: 2, PATH: 3, BYE: 4, PING: 5, PONG: 6, RX: 7 } as const;
const F = { MORE: 1, FIRST: 2, TEXT: 4, REQUEST: 0x20, REPLY: 0x40 } as const;
const LIVE = 1;
const BULK = 2;
/** RTC_RESULT (§13p.4) as a code of DevuiError. 8, a channel that is no more, asks for a new one. */
const REFUSED: Record<number, string> = {
  1: "DIRECT_UNSUPPORTED",
  2: "DIRECT_FORBIDDEN",
  3: "DIRECT_UNSUPPORTED",
  4: "OFFLINE",
  5: "RATE_LIMITED",
  6: "UNAVAILABLE",
  7: "UNAVAILABLE",
};
/** The close codes after which another channel would be refused too, or that the program chose (4900 to 4999). */
const final = (code: number): boolean => [1000, 4403, 4410, 4413, 4451].includes(code) || code >= 4900;

const u8 = (n: number): Uint8Array => new Uint8Array([n]);
const u16 = (n: number): Uint8Array => new Uint8Array([n & 0xff, n >> 8]);
const join = (parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const view = (b: Uint8Array): DataView => new DataView(b.buffer, b.byteOffset, b.byteLength);
const utf8 = (b: Uint8Array): string => new TextDecoder().decode(b);

interface Out {
  id: number;
  flags: number;
  body: Uint8Array;
  at: number;
  done: () => void;
  fail: (e: Error) => void;
}

/** One WebRTC connection of the channel. Each side sends a PING right after its HELLO and only sends data after the PONG, which
 * proves that the other one has that HELLO: the streams keep no order among them, and data ahead of the HELLO is thrown away. */
class Peer {
  pc: RTCPeerConnection;
  up = false;
  #hello = false;
  rtt: number | null = null;
  lastRx = 0;
  rate = 0;
  relayed: boolean | null = null;
  /** The public addresses each side offered, to know a same network. */
  mine = new Set<string>();
  theirs = new Set<string>();
  #dcs = new Map<number, RTCDataChannel>();
  #kind: number;
  #attempt: number;
  #c: Channel;
  #answered = false;
  /** The candidates that came before the answer was in place; null after it. */
  #waiting: RTCIceCandidateInit[] | null = [];
  #queues = new Map<number, Out[]>();
  #ids = new Map<number, number>();
  /** Bytes sent and confirmed, and what came and was told, by stream. */
  #sent = new Map<number, number>();
  #acked = new Map<number, number>();
  #got = new Map<number, number>();
  #told = new Map<number, number>();
  #in = new Map<number, { id: number; flags: number; total: number; size: number; parts: Uint8Array[] }>();
  #turn = 0;
  #timer: ReturnType<typeof setInterval> | undefined;
  /** The clocks are performance.now(): a change of the machine's time is no silence. */
  #beatAt = 0;
  #pingAt = 0;
  #rateAt = 0;
  #rxBytes = 0;
  #untold = 0;
  /** What the device confirms: when, how much, how fast (bytes a ms) and how far apart while the window is full. */
  #ackAt = 0;
  #ackFrom = 0;
  #ackBytes = 0;
  #ackRate = 0;
  #gap = 0;
  #full = false;
  #dead = false;

  constructor(c: Channel, kind: number, attempt: number, ice: RTCIceServer[], PC: Host["RTCPeerConnection"]) {
    this.#c = c;
    this.#kind = kind;
    this.#attempt = attempt;
    const pc = (this.pc = new PC({ iceServers: ice }));
    for (let i = 0; i < (kind === LIVE ? STREAMS : 1); i++) this.#open(i);
    const ctl = this.#open(CONTROL);
    ctl.onopen = () => {
      this.#ctl(P.HELLO, 0, u8(1));
      this.#ping();
    };
    ctl.onclose = () => this.#c.fell(this, null); // the device closed: sooner than the connection's own state
    pc.onicecandidate = (e) => {
      const s = e.candidate?.candidate;
      if (this.#dead) return;
      const srflx = s?.split(" ");
      if (srflx?.[7] === "srflx") this.mine.add(srflx[4] as string);
      if (s) this.#tell(OP.CANDIDATE, 0xc6, s);
    };
    pc.onconnectionstatechange = () => {
      if (!this.#dead && (pc.connectionState === "failed" || pc.connectionState === "closed")) this.#c.fell(this, null);
    };
    pc.createOffer()
      .then((o) => pc.setLocalDescription(o))
      .then(() => {
        if (!this.#dead) this.#tell(OP.OFFER, 0xc5, (pc.localDescription as RTCSessionDescription).sdp);
      })
      .catch(() => this.#c.fell(this, null));
  }

  #tell(op: number, tlv: number, text: string): void {
    this.#c.rtc(op, encodeTlv(0xc2, u8(this.#kind)), encodeTlv(0xc8, u16(this.#attempt)), encodeTlv(tlv, new TextEncoder().encode(text)));
  }

  #open(id: number): RTCDataChannel {
    const d = this.pc.createDataChannel("devui.1", { negotiated: true, id, protocol: "devui.1" });
    d.binaryType = "arraybuffer";
    d.onmessage = (e) => {
      if (!this.#dead && e.data instanceof ArrayBuffer && e.data.byteLength >= 8) this.#take(id, new Uint8Array(e.data));
    };
    this.#dcs.set(id, d);
    return d;
  }

  /** ANSWER and CANDIDATE of this connection. */
  remote(op: number, attempt: number, text: string): void {
    if (attempt !== this.#attempt || this.#dead) return;
    const add = (c: RTCIceCandidateInit): void => void this.pc.addIceCandidate(c).catch(() => {}); // one it does not read: the others serve
    if (op === OP.ANSWER && !this.#answered) {
      this.#answered = true;
      this.pc.setRemoteDescription({ type: "answer", sdp: text }).then(
        () => {
          this.#waiting?.forEach(add);
          this.#waiting = null;
        },
        () => this.#c.fell(this, null),
      );
    } else if (op === OP.CANDIDATE && text) {
      const f = text.split(" ");
      if (f[7] === "srflx") this.theirs.add(f[4] as string);
      const c = { candidate: text, sdpMid: "0" };
      if (this.#waiting) this.#waiting.push(c);
      else add(c);
    }
  }

  #put(id: number, type: number, flags: number, mid: number, body: Uint8Array): void {
    const b = new Uint8Array(8 + body.length);
    b[0] = type;
    b[1] = flags;
    view(b).setUint32(4, mid, true);
    b.set(body, 8);
    try {
      (this.#dcs.get(id) as RTCDataChannel).send(b);
    } catch {
      this.#c.fell(this, null);
    }
  }

  #ctl(type: number, id: number, body: Uint8Array): void {
    if (!this.#dead && this.#dcs.get(CONTROL)?.readyState === "open") this.#put(CONTROL, type, 0, id, body);
  }

  #ping(): void {
    const v = new Uint8Array(8);
    view(v).setFloat64(0, (this.#pingAt = performance.now()), true);
    this.#ctl(P.PING, 0, v);
  }

  /** The device has our HELLO, and we have its own. */
  #ready(): void {
    if (this.up) return;
    this.up = true;
    this.#c.up(this);
    this.#pump();
    void this.#path();
  }

  bye(reason: number): void {
    this.#ctl(P.BYE, 0, u16(reason));
  }

  cancel(id: number): void {
    const q = this.#queues.get(0) ?? [];
    const i = q.findIndex((o) => o.id === id && o.at === 0);
    if (i >= 0) q.splice(i, 1); // it did not start to go
    else this.#ctl(P.CANCEL, id, new Uint8Array(0));
  }

  send(stream: number, body: Uint8Array, flags: number, id: number | null): Promise<void> {
    return new Promise((done, fail) => {
      const mid = id ?? (this.#ids.get(stream) ?? 0) + 1;
      if (id === null) this.#ids.set(stream, mid);
      let q = this.#queues.get(stream);
      if (!q) this.#queues.set(stream, (q = []));
      q.push({ id: mid, flags, body, at: 0, done, fail });
      this.#pump();
    });
  }

  /** The stream 0 first, with some room of its own, the others a piece each in turn, while what is on its way fits: the same
   * window as the SDK's, that a far network and a slow confirmation make bigger. */
  #pump(): void {
    if (!this.up || this.#dead) return;
    const ms = Math.max(300 + 2 * (this.rtt ?? 0), 2 * Math.min(this.#gap, 2000));
    const window = Math.min(WINDOW_MAX, Math.max(WINDOW_MIN, this.#ackRate * ms));
    let way = 0;
    for (const [s, n] of this.#sent) way += (n - (this.#acked.get(s) ?? 0)) >>> 0;
    while (!this.#dead && way < window + (this.#kind === LIVE && this.#queues.get(0)?.length ? WINDOW_MIN : 0)) {
      let s = 0;
      let q = this.#queues.get(0);
      for (let i = 0; !q?.length && i < STREAMS - 1; i++) {
        this.#turn = (this.#turn % (STREAMS - 1)) + 1;
        q = this.#queues.get((s = this.#turn));
      }
      const o = q?.[0];
      if (!q || !o) break;
      const n = Math.min(PIECE - (o.at === 0 ? 4 : 0), o.body.length - o.at);
      const more = o.at + n < o.body.length;
      let b = o.body.subarray(o.at, o.at + n);
      if (o.at === 0) {
        const size = new Uint8Array(4);
        view(size).setUint32(0, o.body.length, true);
        b = join([size, b]);
      }
      this.#put(s, P.DATA, o.flags | (o.at === 0 ? F.FIRST : 0) | (more ? F.MORE : 0), o.id, b);
      o.at += n;
      way += n;
      this.#sent.set(s, ((this.#sent.get(s) ?? 0) + n) >>> 0);
      if (!more) {
        q.shift();
        o.done();
      }
    }
    this.#full = way >= window;
  }

  #take(id: number, b: Uint8Array): void {
    const now = (this.lastRx = performance.now());
    const type = b[0] as number;
    const flags = b[1] as number;
    const mid = view(b).getUint32(4, true);
    let p = b.subarray(8);
    if (id !== CONTROL) {
      if (type !== P.DATA || !this.#hello) return;
      this.#ready(); // it only sends once it knows of our hello
      if (flags & F.FIRST) {
        const total = p.length >= 4 ? view(p).getUint32(0, true) : MAX + 1;
        if (total > MAX) {
          this.#c.broken();
          return;
        }
        p = p.subarray(4);
        this.#in.set(id, { id: mid, flags, total, size: 0, parts: [] });
      }
      this.#got.set(id, ((this.#got.get(id) ?? 0) + p.length) >>> 0);
      this.#rxBytes += p.length;
      // not only by the timer, which a hidden tab slows down to one a second
      if ((this.#untold += p.length) > 128 * 1024) queueMicrotask(() => this.#confirm());
      const m = this.#in.get(id);
      if (!m || m.id !== mid || m.size + p.length > m.total) {
        this.#in.delete(id);
        return;
      }
      m.parts.push(p);
      m.size += p.length;
      if (flags & F.MORE) return;
      this.#in.delete(id);
      if (m.size !== m.total) return;
      const all = join(m.parts);
      this.#c.got(this.#kind, id, m.flags, mid, m.flags & F.TEXT ? utf8(all) : (all.buffer as ArrayBuffer));
      return;
    }
    if (type === P.HELLO && p[0] && !this.#hello) {
      this.#hello = true;
      this.#beatAt = this.#rateAt = now;
      this.#timer = setInterval(() => this.#beat(), 50);
    } else if (type === P.PING) this.#ctl(P.PONG, 0, p);
    else if (type === P.PONG && p.length >= 8) {
      this.rtt = Math.max(0, now - view(p).getFloat64(0, true));
      if (this.#hello) this.#ready();
    } else if (type === P.BYE && p.length >= 2) this.#c.ended(view(p).getUint16(0, true));
    else if (type === P.RX) {
      const gap = now - this.#ackAt;
      if (this.#full && this.#ackAt) this.#gap = this.#gap ? this.#gap * 0.7 + gap * 0.3 : gap;
      this.#ackAt = now;
      for (let at = 0; at + 5 <= p.length; at += 5) {
        const s = p[at] as number;
        const v = view(p).getUint32(at + 1, true);
        const was = this.#acked.get(s) ?? 0;
        const n = (v - was) >>> 0;
        if (n > ((this.#sent.get(s) ?? 0) - was) >>> 0) continue; // an old one, or of nothing sent
        this.#acked.set(s, v);
        this.#ackBytes += n;
      }
      const took = now - this.#ackFrom;
      if (took >= 200) {
        // up at once: less than the network takes is what was sent; down slowly
        const r = this.#ackFrom ? this.#ackBytes / took : 0;
        this.#ackRate = r > this.#ackRate ? r : this.#ackRate * 0.8 + r * 0.2;
        this.#ackFrom = now;
        this.#ackBytes = 0;
      }
      this.#pump();
    }
  }

  /** What came is confirmed after the page's handlers took it. */
  #confirm(): void {
    this.#untold = 0;
    const parts: Uint8Array[] = [];
    for (const [s, n] of this.#got) {
      if (this.#told.get(s) === n) continue;
      this.#told.set(s, n);
      const v = new Uint8Array(5);
      v[0] = s;
      view(v).setUint32(1, n, true);
      parts.push(v);
    }
    if (parts.length) this.#ctl(P.RX, 0, join(parts));
  }

  /** Every 50 ms, or once a second in a hidden tab: what it measures is by the time that passed. */
  #beat(): void {
    const now = performance.now();
    // the tab itself was stopped: what the device sent meanwhile is still to be read
    if (now - this.#beatAt > 1500) this.lastRx = now;
    this.#beatAt = now;
    this.#confirm();
    const took = now - this.#rateAt;
    if (took >= 1000) {
      this.rate = Math.round(this.rate * 0.5 + (this.#rxBytes / took) * 500);
      this.#rateAt = now;
      this.#rxBytes = 0;
    }
    if (now - this.#pingAt >= PING_MS) {
      this.#ping();
      void this.#path();
    }
    if (now - this.lastRx > DEAD_MS) this.#c.fell(this, null);
  }

  /** Which way the connection goes, that the device cannot see: told to it when it changes. */
  async #path(): Promise<void> {
    try {
      const all = new Map<string, Record<string, unknown>>();
      (await this.pc.getStats()).forEach((s: Record<string, unknown>) => all.set(s.id as string, s));
      let pair: Record<string, unknown> | undefined;
      for (const s of all.values()) {
        // Firefox has no transport's selectedCandidatePairId: there it is the pair marked as selected
        if (s.type === "transport" && s.selectedCandidatePairId) pair = all.get(s.selectedCandidatePairId as string);
        else if (s.type === "candidate-pair" && s.selected) pair ??= s;
      }
      const local = pair && all.get(pair.localCandidateId as string);
      if (!local || this.#dead) return;
      const relayed = local.candidateType === "relay";
      if (relayed === this.relayed) return;
      this.relayed = relayed;
      if (this.#kind === LIVE) this.#ctl(P.PATH, 0, u8(relayed ? 2 : 1));
    } catch {
      // no statistics: the path stays unknown
    }
  }

  kill(e: Error): void {
    if (this.#dead) return;
    this.#dead = true;
    this.up = false;
    clearInterval(this.#timer);
    for (const q of this.#queues.values()) for (const o of q) o.fail(e);
    this.#queues.clear();
    this.pc.close();
  }
}

interface Ask {
  id: number;
  body: Uint8Array;
  flags: number;
  sent: boolean;
  resolve: (v: ArrayBuffer | string) => void;
  reject: (e: unknown) => void;
}

type Handler = (...args: never[]) => void;

/** @internal */
export class Channel implements DirectChannel {
  state: DirectState = "reconnecting";
  #h: Host;
  #o: DirectOptions;
  #first: { resolve: (c: DirectChannel) => void; reject: (e: Error) => void } | null;
  #handlers = new Map<string, Set<Handler>>();
  /** What came before the first `on('message')`. */
  #early: DirectMessage[] | null = [];
  #earlySize = 0;
  #wire: Uint8Array | null = null;
  #canSend = true;
  #ice: RTCIceServer[] = [];
  /** The TURN's allowance of the account is over (QUOTA_KIND 4). */
  #quota = false;
  #live: Peer | null = null;
  #bulk: Peer | null = null;
  #attempts: Record<number, number> = { [LIVE]: 0, [BULK]: 0 };
  /** The connections asked for and not granted yet. */
  #asked = new Set<number>();
  /** An ASK for a new channel had no answer in time: it may come yet, and the cloud closes one of the two it makes. */
  #spare = false;
  #opened = false;
  #fails: Record<number, number> = { [LIVE]: 0, [BULK]: 0 };
  #reason: number | null = null;
  #timers = new Map<string, ReturnType<typeof setTimeout>>();
  #asks = new Map<number, Ask>();
  #nextAsk = 1;
  /** The page goes: the device knows at once. One that the browser may show again makes the channel again then. */
  #hide = (e: { persisted?: boolean }): void => {
    if (!e.persisted) this.close();
    else {
      this.rtc(OP.CLOSE, encodeTlv(0x64, u16(1000)));
      this.#lost(1000);
    }
  };

  constructor(h: Host, o: DirectOptions, resolve: (c: DirectChannel) => void, reject: (e: Error) => void) {
    this.#h = h;
    this.#o = o;
    this.#first = { resolve, reject };
    this.#at("first", o.timeoutMs ?? 15_000, () => this.#giveUp(this.#quota ? "DIRECT_QUOTA" : this.#wire ? "DIRECT_BLOCKED" : "TIMEOUT"));
    (globalThis as { addEventListener?: Function }).addEventListener?.("pagehide", this.#hide);
    this.#ask(LIVE);
  }

  #at(name: string, ms: number, fn: () => void): void {
    clearTimeout(this.#timers.get(name));
    this.#timers.set(
      name,
      setTimeout(() => {
        this.#timers.delete(name);
        fn();
      }, ms),
    );
  }

  #clear(name: string): void {
    clearTimeout(this.#timers.get(name));
    this.#timers.delete(name);
  }

  // --- the page's side

  on(ev: "message", fn: (m: DirectMessage) => void): () => void;
  on(ev: "state", fn: (s: DirectStatus) => void): () => void;
  on(ev: string, fn: Handler): () => void {
    let set = this.#handlers.get(ev);
    if (!set) this.#handlers.set(ev, (set = new Set()));
    set.add(fn);
    const early = ev === "message" ? this.#early : null;
    if (early) {
      this.#early = null;
      for (const m of early) queueMicrotask(() => this.#call(fn, m));
    }
    return () => set.delete(fn);
  }

  #call(fn: Handler, ...args: unknown[]): void {
    try {
      (fn as (...a: unknown[]) => void)(...args);
    } catch (e) {
      queueMicrotask(() => {
        throw e;
      });
    }
  }

  #emit(ev: string, v: unknown): void {
    for (const fn of [...(this.#handlers.get(ev) ?? [])]) this.#call(fn, v);
  }

  #set(state: DirectState, reopened = false): void {
    if (this.state === "closed" || (this.state === state && !reopened)) return;
    this.state = state;
    this.#emit("state", { state, reopened, reason: state === "open" ? null : this.#reason } satisfies DirectStatus);
  }

  /** The bytes and the flag of what the page gives, or why not. */
  #body(data: unknown): [Uint8Array, number] {
    if (this.state === "closed") throw this.#h.error("CLOSED");
    if (!this.#canSend) throw this.#h.error("FORBIDDEN");
    let b: Uint8Array;
    let flags = 0;
    if (data instanceof ArrayBuffer) b = new Uint8Array(data);
    else if (ArrayBuffer.isView(data)) b = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    else {
      b = new TextEncoder().encode(typeof data === "string" ? data : JSON.stringify(data));
      flags = F.TEXT;
    }
    if (b.length > MAX) throw this.#h.error("TOO_LARGE");
    return [flags ? b : b.slice(), flags]; // a copy: the page may write over its own while it goes
  }

  async send(data: unknown, opts: { stream?: number } = {}): Promise<void> {
    const [b, flags] = this.#body(data);
    const stream = opts.stream ?? 0;
    if (!Number.isInteger(stream) || stream < 0 || stream >= STREAMS) throw this.#h.error("INVALID");
    if (!this.#live?.up) throw this.#h.error("OFFLINE");
    return this.#live.send(stream, b, flags, null);
  }

  async request(data: unknown, opts: DirectRequestOptions = {}): Promise<ArrayBuffer | string> {
    const [body, flags] = this.#body(data);
    const { signal } = opts;
    signal?.throwIfAborted();
    const id = this.#nextAsk++;
    let stop = (): void => {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise((resolve, reject) => {
        const quit = (e: unknown): void => {
          const a = this.#asks.get(id);
          if (!a) return;
          this.#asks.delete(id);
          if (a.sent) this.#bulk?.cancel(id);
          reject(e);
          this.#next();
        };
        stop = () => quit(signal?.reason);
        signal?.addEventListener("abort", stop);
        timer = setTimeout(() => quit(this.#h.error("TIMEOUT")), opts.timeoutMs ?? 30_000);
        this.#asks.set(id, { id, body, flags: flags | F.REQUEST, sent: false, resolve, reject });
        this.#next();
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
    }
  }

  /** The requests go, up to 16 waiting for their answer; the first makes the connection. */
  #next(): void {
    if (this.state !== "open") return;
    if (!this.#bulk) {
      if ((this.#asks.size > 0 || this.#o.transfers === "eager") && !this.#timers.has(`retry${BULK}`)) this.#ask(BULK);
      return;
    }
    if (!this.#bulk.up) return;
    const all = [...this.#asks.values()];
    let n = all.filter((a) => a.sent).length;
    for (const a of all) {
      if (n >= REQUESTS) return;
      if (a.sent) continue;
      a.sent = true;
      n++;
      this.#bulk.send(0, a.body, a.flags, a.id).catch(() => {}); // the fall rejects it
    }
  }

  info(): DirectInfo {
    const p = this.#live;
    const relayed = p?.relayed ?? null;
    return {
      path: relayed === null ? null : relayed ? "turn" : "direct",
      rttMs: p?.rtt ?? null,
      rate: p?.rate ?? 0,
      sameNetwork: relayed === true && [...(p?.mine ?? [])].some((a) => p?.theirs.has(a)),
    };
  }

  close(): void {
    if (this.state === "closed") return;
    this.rtc(OP.CLOSE, encodeTlv(0x64, u16(1000)));
    this.#end(1000);
  }

  // --- the cloud's side

  /** An RTC of this channel. */
  rtc(op: number, ...tlvs: Uint8Array[]): boolean {
    return this.#h.send(join([encodeTlv(0xc0, u8(op)), ...(this.#wire ? [encodeTlv(0xc1, this.#wire)] : []), ...tlvs]));
  }

  #ask(kind: number): void {
    if (this.state === "closed" || this.#asked.has(kind) || !this.#h.ready()) return; // online() asks
    if (kind === BULK && !this.#wire) return;
    if (!this.rtc(OP.ASK, encodeTlv(0xc2, u8(kind)))) return;
    this.#asked.add(kind);
    this.#at(`ask${kind}`, ASK_MS, () => {
      this.#asked.delete(kind);
      if (!this.#wire) this.#spare = true;
      this.#retry(kind, 0);
    });
  }

  /** Another try of a connection: 0.5 s at first, 30 s at most, with a random part, and not before `floor`. */
  #retry(kind: number, floor: number): void {
    if (this.state === "closed") return;
    const n = (this.#fails[kind] = (this.#fails[kind] as number) + 1);
    const cap = Math.min(RETRY_MAX, RETRY_MIN * 2 ** Math.min(n, 6));
    this.#at(`retry${kind}`, Math.max(floor, cap * (0.5 + Math.random() / 2)), () => (kind === LIVE ? this.#ask(LIVE) : this.#next()));
  }

  /** The tab has the cloud again, or the device came back: the channel is taken up by its number. A connection still in its
   * negotiation starts over: what the cloud was carrying of it is lost. */
  online(): void {
    if (this.state === "closed") return;
    this.offline();
    if (!this.#live?.up) this.#live = this.#leave(this.#live);
    if (!this.#bulk?.up) this.#bulk = this.#leave(this.#bulk);
    this.#clear(`retry${LIVE}`);
    this.#ask(LIVE);
  }

  #leave(p: Peer | null): null {
    p?.kill(this.#h.error("OFFLINE"));
    return null;
  }

  /** The tab lost the cloud: the channel goes on until the end of the grant. */
  offline(): void {
    for (const k of this.#asked) this.#clear(`ask${k}`);
    this.#asked.clear(); // no answer of them comes any more
    this.#spare = false;
  }

  /** The Device ended for good. */
  stop(reason: number): void {
    this.#end(reason);
  }

  frame(payload: Uint8Array): void {
    const t = new Map((parseTlvs(payload) ?? []).map((x) => [x.type, x.value]));
    const op = t.get(0xc0)?.[0];
    const kind = t.get(0xc2)?.[0] ?? 0;
    const wire = t.get(0xc1);
    const n16 = (k: number): number => ((v) => (v ? (v[0] as number) | ((v[1] as number) << 8) : 0))(t.get(k));
    if (this.state === "closed") return;
    const ours = wire !== undefined && this.#wire !== null && wire.every((b, i) => b === this.#wire?.[i]);
    if (op === OP.GRANT && wire && (kind === LIVE || kind === BULK)) {
      const asked = this.#asked.delete(kind) || (kind === LIVE && this.#spare);
      this.#clear(`ask${kind}`);
      if (!ours) {
        if (kind !== LIVE || !asked) return; // of a channel this page left
        this.#drop(null);
        if ((this.state as DirectState) === "closed") return; // by the page, that was just told
        this.#wire = wire.slice();
        this.#attempts = { [LIVE]: 0, [BULK]: 0 };
      }
      const ms = n16(0xc3) * 1000;
      this.#at("lease", ms, () => this.#lost(4408));
      // the cloud renews at a third of it; none came: the device connected again before anybody noticed, and the channel asks
      this.#at("renew", ms / 2, () => this.#ask(LIVE));
      if (kind === LIVE) {
        this.#canSend = t.get(0x77)?.[0] !== 0;
        this.#quota = t.get(0x5e)?.[0] === 4;
      }
      const ice = t.get(0xc4);
      if (ice) {
        try {
          this.#ice = JSON.parse(utf8(ice)) as RTCIceServer[];
        } catch {
          // out of shape: the addresses of the machines themselves still serve
        }
      }
      if (asked && kind === LIVE && !this.#live) this.#live = this.#dial(LIVE);
      if (asked && kind === BULK && !this.#bulk && this.#live?.up) this.#bulk = this.#dial(BULK);
      if (kind === LIVE && this.#live?.up) {
        this.#fails[LIVE] = 0;
        this.#next(); // what was asked for with no cloud
      }
    } else if (op === OP.REFUSE) {
      // the cloud's answers an ASK; the device's comes after the GRANT, with the number
      const asked = this.#asked.delete(kind);
      if (wire ? !ours : !asked) return;
      this.#clear(`ask${kind}`);
      const result = t.get(0xc7)?.[0] ?? 0;
      const retry = t.get(0x73);
      const wait = retry ? view(retry).getUint32(0, true) : 0;
      const code = REFUSED[result] ?? "UNAVAILABLE";
      if (kind === BULK) {
        if (result === 8) {
          this.#retry(BULK, 0);
          this.#ask(LIVE); // the cloud forgot the channel: taken up by its number
        } else if (this.#bulk) this.fell(this.#bulk, null);
        else for (const a of [...this.#asks.values()]) this.#fail(a, this.#h.error(code, wait));
      } else if (result === 8 && this.#wire) this.#lost(4408);
      else if (this.#first) this.#giveUp(code, wait);
      else if (!asked) this.#lost(null);
      else if (result <= 3) this.#end(result === 2 ? 4403 : 4410);
      else this.#retry(LIVE, wait);
    } else if (!ours) {
      return;
    } else if (op === OP.CLOSE) {
      const why = n16(0x64);
      const p = kind === BULK ? this.#bulk : this.#live;
      if (kind) {
        if (p) this.fell(p, why || null); // that connection only
      } else if (why === 1000 && this.#spare) this.#lost(why);
      else this.ended(why || 1000);
    } else if (op === OP.ANSWER || op === OP.CANDIDATE) {
      (kind === BULK ? this.#bulk : this.#live)?.remote(op, n16(0xc8), utf8(t.get(op === OP.ANSWER ? 0xc5 : 0xc6) ?? new Uint8Array(0)));
    }
  }

  #dial(kind: number): Peer | null {
    this.#attempts[kind] = (this.#attempts[kind] as number) + 1;
    try {
      const p = new Peer(this, kind, this.#attempts[kind] as number, this.#ice, this.#h.RTCPeerConnection);
      if (kind === BULK || !this.#first) {
        this.#at(`dial${kind}`, this.#o.timeoutMs ?? 15_000, () => {
          if (!p.up) this.fell(p, null);
        });
      }
      return p;
    } catch {
      this.#giveUp("DIRECT_UNSUPPORTED"); // the browser's own refusal (a policy of the page or of the machine)
      return null;
    }
  }

  // --- what the connections tell

  /** @internal */
  up(p: Peer): void {
    if (p === this.#bulk) {
      this.#fails[BULK] = 0;
      this.#clear(`dial${BULK}`);
      this.#next();
      return;
    }
    if (p !== this.#live) return;
    const again = this.#opened;
    this.#opened = true;
    this.#fails = { [LIVE]: 0, [BULK]: 0 };
    this.#spare = false;
    this.#reason = null;
    this.#clear(`retry${BULK}`);
    this.#clear(`dial${LIVE}`);
    this.#set("open", again);
    this.#clear("first");
    this.#first?.resolve(this);
    this.#first = null;
    this.#next();
  }

  /** @internal */
  got(kind: number, stream: number, flags: number, id: number, data: ArrayBuffer | string): void {
    if (this.state === "closed") return;
    if (kind === BULK) {
      const a = flags & F.REPLY ? this.#asks.get(id) : undefined;
      if (!a) return; // given up meanwhile
      this.#asks.delete(id);
      a.resolve(data);
      this.#next();
      return;
    }
    const m = { stream, data };
    if (this.#early) {
      const size = (d: ArrayBuffer | string): number => (typeof d === "string" ? d.length : d.byteLength);
      this.#early.push(m);
      this.#earlySize += size(data);
      while (this.#earlySize > EARLY_MAX) this.#earlySize -= size((this.#early.shift() as DirectMessage).data);
    } else this.#emit("message", m);
  }

  /** @internal A message above the limit: the device is not one of ours. */
  broken(): void {
    if (this.state === "closed") return;
    this.rtc(OP.CLOSE, encodeTlv(0x64, u16(4413)));
    this.#end(4413);
  }

  /** @internal The device closed, or the cloud. */
  ended(reason: number): void {
    if (final(reason)) this.#end(reason);
    else this.#lost(reason);
  }

  #fail(a: Ask, e: Error): void {
    this.#asks.delete(a.id);
    a.reject(e);
  }

  /** @internal One connection fell. */
  fell(p: Peer, reason: number | null): void {
    const off = this.#h.error("OFFLINE");
    p.kill(off);
    if (p === this.#bulk) {
      this.#bulk = null;
      for (const a of [...this.#asks.values()]) if (a.sent) this.#fail(a, off);
      if (this.#asks.size > 0 || this.#o.transfers === "eager") this.#retry(BULK, 0);
      return;
    }
    if (p !== this.#live) return;
    this.#live = null;
    if (this.#bulk) this.fell(this.#bulk, null);
    this.#reason = reason;
    if (!this.#first) this.#set("reconnecting");
    this.#retry(LIVE, 0);
  }

  /** The two connections go. */
  #drop(reason: number | null): void {
    if (this.#live) this.fell(this.#live, reason);
    if (this.#bulk) this.fell(this.#bulk, null);
    this.#clear(`retry${LIVE}`);
  }

  /** The channel is no more, and another may be asked for: the grant ended, the program stopped, the role changed. */
  #lost(reason: number | null): void {
    if (this.state === "closed") return;
    this.#drop(reason); // the page may close it as it is told: from there on nothing here changes that
    for (const k of this.#asked) this.#clear(`ask${k}`);
    this.#asked.clear();
    this.#wire = null;
    this.#clear("lease");
    this.#clear("renew");
    this.#reason = reason;
    if (!this.#first) this.#set("reconnecting");
    this.#retry(LIVE, 0);
  }

  #giveUp(code: string, retryAfterMs?: number): void {
    const f = this.#first;
    this.#first = null;
    if (this.#wire) this.rtc(OP.CLOSE, encodeTlv(0x64, u16(1000)));
    this.#end(1006);
    f?.reject(this.#h.error(code, retryAfterMs || undefined));
  }

  #end(reason: number): void {
    if (this.state === "closed") return;
    if (reason === 1000) this.#live?.bye(1000);
    this.#reason = reason;
    const first = this.#first;
    this.#first = null;
    const e = this.#h.error("CLOSED");
    // BYE goes before the connection does: the browser drops what it did not send yet
    const [live, bulk] = [this.#live, this.#bulk];
    this.#live = this.#bulk = null;
    this.state = "closed";
    for (const t of this.#timers.values()) clearTimeout(t);
    this.#timers.clear();
    for (const a of [...this.#asks.values()]) this.#fail(a, e);
    setTimeout(() => {
      live?.kill(e);
      bulk?.kill(e);
    }, reason === 1000 ? 100 : 0);
    (globalThis as { removeEventListener?: Function }).removeEventListener?.("pagehide", this.#hide);
    this.#h.done(); // before the page hears it: a direct() of its handler is of another channel
    this.#emit("state", { state: "closed", reopened: false, reason } satisfies DirectStatus);
    first?.reject(this.#h.error(reason === 4403 ? "DIRECT_FORBIDDEN" : "CLOSED"));
  }
}
