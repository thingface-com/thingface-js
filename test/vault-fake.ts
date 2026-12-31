// The fakes of the vault mode's tests: a board of the vault mode made with node:crypto alone (another implementation of
// the responder of Noise_XXpsk3_25519_AESGCM_SHA256 and of the MSG, so a mistake shared by both sides of src/vault.ts
// cannot hide) and the relay between the tunnel and it (it puts the tab's pieces together, as the gateway, P24).

import assert from "node:assert/strict";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  randomBytes,
  sign,
  type KeyObject,
} from "node:crypto";
import type { SocketLike } from "../src/vault.ts";

const tick = (ms = 2) => new Promise((r) => setTimeout(r, ms));

// ---------- a device of the vault mode, with node:crypto alone ----------

const SPKI = Buffer.from("302a300506032b656e032100", "hex");
const PKCS8 = Buffer.from("302e020100300506032b656e04220420", "hex");
const priv = (raw: Buffer): KeyObject => createPrivateKey({ key: Buffer.concat([PKCS8, raw]), format: "der", type: "pkcs8" });
const pubOf = (raw: Buffer): Buffer =>
  createPublicKey(priv(raw)).export({ format: "der", type: "spki" }).subarray(12);
const x = (a: Buffer, b: Buffer): Buffer =>
  diffieHellman({ privateKey: priv(a), publicKey: createPublicKey({ key: Buffer.concat([SPKI, b]), format: "der", type: "spki" }) });
const sha = (...b: Buffer[]) => createHash("sha256").update(Buffer.concat(b)).digest();
const mac = (k: Buffer, d: Buffer) => createHmac("sha256", k).update(d).digest();
const nonceOf = (n: number) => Buffer.concat([Buffer.alloc(4), Buffer.from(BigInt(n).toString(16).padStart(16, "0"), "hex")]);
function seal(k: Buffer, n: number, ad: Buffer, p: Buffer): Buffer {
  const c = createCipheriv("aes-256-gcm", k, nonceOf(n)).setAAD(ad);
  return Buffer.concat([c.update(p), c.final(), c.getAuthTag()]);
}
function open(k: Buffer, n: number, ad: Buffer, ct: Buffer): Buffer | null {
  try {
    const d = createDecipheriv("aes-256-gcm", k, nonceOf(n)).setAAD(ad);
    d.setAuthTag(ct.subarray(-16));
    return Buffer.concat([d.update(ct.subarray(0, -16)), d.final()]);
  } catch {
    return null;
  }
}

class Sym {
  h: Buffer = Buffer.from("Noise_XXpsk3_25519_AESGCM_SHA256");
  ck: Buffer = this.h;
  k: Buffer | null = null;
  n = 0;
  constructor(prologue: Buffer) {
    this.mixHash(prologue);
  }
  mixHash(d: Buffer) {
    this.h = sha(this.h, d);
  }
  hk(ikm: Buffer, n: number) {
    const tk = mac(this.ck, ikm);
    const o1 = mac(tk, Buffer.from([1]));
    const o2 = mac(tk, Buffer.concat([o1, Buffer.from([2])]));
    return n === 2 ? [o1, o2] : [o1, o2, mac(tk, Buffer.concat([o2, Buffer.from([3])]))];
  }
  mixKey(ikm: Buffer) {
    [this.ck, this.k] = this.hk(ikm, 2) as [Buffer, Buffer];
    this.n = 0;
  }
  mixKeyAndHash(ikm: Buffer) {
    const [ck, th, k] = this.hk(ikm, 3) as [Buffer, Buffer, Buffer];
    this.ck = ck;
    this.mixHash(th);
    this.k = k;
    this.n = 0;
  }
  enc(p: Buffer) {
    const c = this.k ? seal(this.k, this.n++, this.h, p) : p;
    this.mixHash(c);
    return c;
  }
  dec(c: Buffer) {
    const p = this.k ? open(this.k, this.n, this.h, c) : c;
    if (!p) throw new Error("mac");
    if (this.k) this.n++;
    this.mixHash(c);
    return p;
  }
}

/** The board: its identity (P-256), its static X25519 key, the PSK, and per session the handshake and the keys. */
export class Placa {
  psk: Buffer;
  s = randomBytes(32);
  ident = generateKeyPairSync("ec", { namedCurve: "P-256" });
  pk: Buffer;
  device: Buffer;
  /** Sign the attestation for this device_id instead (the control of a board that does not prove who it is). */
  attestFor: Buffer | null = null;
  sym: Sym | null = null;
  e: Buffer = Buffer.alloc(0);
  re: Buffer = Buffer.alloc(0);
  keys: { rx: Buffer; tx: Buffer; n: number; last: bigint | null } | null = null;
  heard: { iflags: number; data: string; flags: number }[] = [];
  /** A session just got its keys: the board counts one page more, and says the whole state (contrato-1.md §7). */
  opened: (() => void) | null = null;
  constructor(psk: Buffer) {
    this.psk = psk;
    const j = this.ident.publicKey.export({ format: "jwk" });
    this.pk = Buffer.concat([Buffer.from([4]), Buffer.from(j.x as string, "base64url"), Buffer.from(j.y as string, "base64url")]);
    this.device = sha(this.pk).subarray(0, 16);
  }
  /** The envelope of a DATA with E2E from the tab; what the board answers (envelopes), in order. */
  hear(env: Buffer, flags: number): Buffer[] {
    const kind = env[0];
    if (kind === 1) {
      const sym = (this.sym = new Sym(Buffer.concat([Buffer.from("devui.1/vault\0"), this.device])));
      this.re = env.subarray(1, 33);
      sym.mixHash(this.re);
      sym.mixKey(this.re);
      sym.dec(env.subarray(33));
      this.e = randomBytes(32);
      const ep = pubOf(this.e);
      sym.mixHash(ep);
      sym.mixKey(ep);
      sym.mixKey(x(this.e, this.re));
      const sp = pubOf(this.s);
      const c1 = sym.enc(sp);
      sym.mixKey(x(this.s, this.re));
      const dev = this.attestFor ?? this.device;
      const sig = sign("sha256", Buffer.concat([Buffer.from("devui.1/vault-key\0"), dev, sp]), { key: this.ident.privateKey, dsaEncoding: "ieee-p1363" });
      return [Buffer.concat([Buffer.from([2]), ep, c1, sym.enc(Buffer.concat([this.pk, sig]))])];
    }
    if (kind === 3 && this.sym) {
      const sym = this.sym;
      try {
        const rs = sym.dec(env.subarray(1, 49));
        sym.mixKey(x(this.e, rs));
        sym.mixKeyAndHash(this.psk);
        sym.dec(env.subarray(49));
      } catch {
        this.sym = null;
        return [Buffer.from([5, 1])];
      }
      const [a, b] = sym.hk(Buffer.alloc(0), 2) as [Buffer, Buffer];
      this.keys = { rx: a, tx: b, n: 0, last: null };
      this.sym = null;
      if (this.opened) queueMicrotask(this.opened);
      return [];
    }
    if (kind === 4) {
      if (!this.keys) return [Buffer.from([5, 3])];
      const n = env.readBigUInt64LE(1);
      if (this.keys.last !== null && n <= this.keys.last) return [];
      const p = open(this.keys.rx, Number(n), Buffer.from([flags & 0x60]), env.subarray(9));
      if (!p) return [];
      this.keys.last = n;
      this.heard.push({ iflags: p[0] as number, data: p.subarray(1).toString(), flags });
    }
    return [];
  }
  /** A MSG to the tab, with REPLY when it answers a request. */
  say(text: string | Uint8Array, iflags: number, reply = false): Buffer {
    const k = this.keys as NonNullable<Placa["keys"]>;
    const n = k.n++;
    const head = Buffer.alloc(9);
    head[0] = 4;
    head.writeBigUInt64LE(BigInt(n), 1);
    return Buffer.concat([head, seal(k.tx, n, Buffer.from([reply ? 0x40 : 0]), Buffer.concat([Buffer.from([iflags]), typeof text === "string" ? Buffer.from(text) : text]))]);
  }
}

// ---------- the relay, between the tunnel and the board ----------

export const fr = (type: number, flags: number, id: number, p: Uint8Array = new Uint8Array(0)): ArrayBuffer => {
  const b = Buffer.alloc(8 + p.length);
  b[0] = type;
  b[1] = flags;
  b.writeUInt32LE(id, 4);
  Buffer.from(p).copy(b, 8);
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.length);
};
export const tl = (t: number, v: Uint8Array) => Buffer.concat([Buffer.from([t, v.length & 255, v.length >> 8]), v]);
export const u16 = (n: number) => Buffer.from([n & 255, n >> 8]);
export const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};

/** The relay's socket as the tunnel sees it; the test pushes frames in and reads what the tunnel sent. */
export class Relay implements SocketLike {
  binaryType = "";
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason?: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  sent: Buffer[] = [];
  closed: number | null = null;
  placa: Placa;
  /** The relay's own id sequence toward the tab. */
  id = 1;
  /** Echo what the board hears, as the simulated device does. */
  echo = false;
  /** Answer the HS1 with ERROR 4400 (a device without VAULT, P3). */
  noVault = false;
  /** The DATA pieces of the tab, put together by id (the gateway does it, P24). */
  pieces = new Map<number, Buffer[]>();
  constructor(placa: Placa) {
    this.placa = placa;
  }
  send(d: Uint8Array): void {
    const b = Buffer.from(d);
    this.sent.push(b);
    const type = b[0] as number, flags = b[1] as number, id = b.readUInt32LE(4);
    if (type !== 0x20) return;
    const parts = this.pieces.get(id) ?? [];
    parts.push(b.subarray(8));
    if (flags & 1) {
      this.pieces.set(id, parts);
      return;
    }
    this.pieces.delete(id);
    const env = Buffer.concat(parts);
    if (this.noVault && env[0] === 1) {
      this.push(fr(0x7f, 0, id, tl(0x72, u16(4400))));
      return;
    }
    this.push(fr(0x21, 0, id, tl(0x71, Buffer.from([1])))); // the relay took it
    const heard = this.placa.heard.length;
    for (const out of this.placa.hear(env, flags)) this.push(fr(0x20, 0x08, this.id++, out));
    // the echo of the simulated device (examples/sim_device.rs): what it heard, back as state; a request also answered
    const h = this.placa.heard[heard];
    if (this.echo && h) {
      if (flags & 0x20) this.push(fr(0x20, 0x48, id, this.placa.say(`eco:${h.data}`, 0x04, true)));
      this.push(fr(0x20, 0x08, this.id++, this.placa.say(h.data, 0x14)));
    }
  }
  close(code?: number): void {
    this.closed = code ?? 1000;
  }
  push(b: ArrayBuffer): void {
    queueMicrotask(() => this.onmessage?.({ data: b }));
  }
  /** What the tunnel sent, as (type, flags, id, payload). */
  frames() {
    return this.sent.map((b) => ({ type: b[0] as number, flags: b[1] as number, id: b.readUInt32LE(4), p: b.subarray(8) }));
  }
}

export const WELCOME = (presence: number, extra: Buffer[] = []) =>
  Buffer.concat([tl(0x60, Buffer.from([1])), tl(0x77, Buffer.from([1])), tl(0x61, Buffer.alloc(8)), tl(0x78, Buffer.from([presence])), ...extra]);

export function libFrames(got: unknown[]) {
  return got
    .filter((m): m is { type: string; data: ArrayBuffer } => (m as { type: string }).type === "devui:frame")
    .map((m) => {
      const b = Buffer.from(m.data);
      return { type: b[0] as number, flags: b[1] as number, id: b.readUInt32LE(4), p: b.subarray(8) };
    });
}

export function tlvMap(p: Buffer): Map<number, Buffer> {
  const m = new Map<number, Buffer>();
  for (let at = 0; at < p.length; ) {
    const len = (p[at + 1] as number) | ((p[at + 2] as number) << 8);
    m.set(p[at] as number, p.subarray(at + 3, at + 3 + len));
    at += 3 + len;
  }
  return m;
}

export async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400 && !cond(); i++) await tick(2);
  assert.ok(cond(), what);
}

