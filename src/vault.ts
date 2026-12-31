// SPDX-License-Identifier: Apache-2.0
/**
 * The frame's side of the vault mode (devui.1 spec §13i and §12.1; proposal P79, F3 T8.3): the end-to-end encryption
 * of a product's devices. The portal (the frame) opens the channel, runs the handshake and encrypts; the page's lib
 * talks to it in clear text through the port (`devui:open`, `devui:opened`, `devui:frame`, `devui:close`) and never sees
 * a key. This file is not imported by v1.ts (the page never loads the cipher) and is not inside the 8 KB of v1.js; the
 * portal carries a byte-for-byte copy (portal/src/cofre/vault.ts), checked against the same vectors (vault-1.vec).
 *
 * - Noise_XXpsk3_25519_AESGCM_SHA256, revision 34, in the initiator's role; the prologue is "devui.1/vault\0" and the
 *   raw device_id; the PSK has 32 bytes. WebCrypto for AES-GCM, SHA-256 and HMAC; X25519 from WebCrypto when the engine
 *   has it (the user's static key not extractable), else X25519 in JS with BigInt (RFC 7748; not constant time: the
 *   timing side channel needs code in the same browser, which would read the IndexedDB anyway; P79 decision 11).
 * - The envelope (§13i.2): HS1, HS2, HS3, MSG and ALERT; the MSG with the explicit nonce (u64 LE), strictly increasing
 *   on receipt, the AD of one byte (flags & 0x60) and the inner flags (TEXT, STATE).
 * - The attestation of the device's static key (§13i.4): SHA-256(PUBKEY)[0..16] = device_id, the ECDSA P-256 signature
 *   over "devui.1/vault-key\0" ‖ device_id ‖ the static key, and that key is the one the handshake brought.
 * - The text of the PSK (§13i.5): Crockford base32 of PSK ‖ SHA-256(PSK)[0..2], 55 characters in 11 groups of 5.
 * - The tunnel (P79 §6.2): between the lib's port and the relay's WebSocket. It holds the WELCOME until the handshake,
 *   rewrites its limits, encrypts the lib's DATA and decrypts the device's, maps the ids, and redoes the handshake when
 *   the presence comes back, or when the lib asks for the whole state (`WANT_STATE`), which the cloud does not have here.
 *
 * Everything the engine gives (crypto, fetch, WebSocket) can be injected, for the tests in Node.
 */

export type Bytes = Uint8Array<ArrayBuffer>;

/** The part of WebCrypto this file uses. */
export interface CryptoLike {
  subtle: SubtleCrypto;
  getRandomValues<T extends ArrayBufferView<ArrayBuffer>>(a: T): T;
}

const cryptoOf = (c?: CryptoLike): CryptoLike => c ?? (globalThis.crypto as unknown as CryptoLike);
const te = new TextEncoder();
const utf8 = (s: string): Bytes => new Uint8Array(te.encode(s));
const zeros = (n: number): Bytes => new Uint8Array(n);

export function concat(...parts: Uint8Array[]): Bytes {
  const out = zeros(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** Equal bytes, without stopping at the first difference. */
function same(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= (a[i] as number) ^ (b[i] as number);
  return d === 0;
}

// ---------- the primitives (WebCrypto) ----------

async function sha256(c: CryptoLike, d: Bytes): Promise<Bytes> {
  return new Uint8Array(await c.subtle.digest("SHA-256", d));
}

async function hmac(c: CryptoLike, key: Bytes, d: Bytes): Promise<Bytes> {
  const k = await c.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await c.subtle.sign("HMAC", k, d));
}

/** The HKDF of the Noise (§4.3 of the Noise spec): 2 or 3 outputs of 32 bytes. */
async function hkdf(c: CryptoLike, ck: Bytes, ikm: Bytes, n: 2 | 3): Promise<Bytes[]> {
  const tk = await hmac(c, ck, ikm);
  const o1 = await hmac(c, tk, new Uint8Array([1]));
  const o2 = await hmac(c, tk, concat(o1, new Uint8Array([2])));
  return n === 2 ? [o1, o2] : [o1, o2, await hmac(c, tk, concat(o2, new Uint8Array([3])))];
}

/** The AESGCM nonce of the Noise: 4 bytes 0 and the counter in big-endian. */
function nonce(n: bigint): Bytes {
  const b = zeros(12);
  new DataView(b.buffer).setBigUint64(4, n, false);
  return b;
}

const aesKey = (c: CryptoLike, k: Bytes | CryptoKey): Promise<CryptoKey> =>
  k instanceof Uint8Array ? c.subtle.importKey("raw", k, "AES-GCM", false, ["encrypt", "decrypt"]) : Promise.resolve(k);

async function gcmSeal(c: CryptoLike, k: Bytes | CryptoKey, n: bigint, ad: Bytes, plain: Bytes): Promise<Bytes> {
  const key = await aesKey(c, k);
  return new Uint8Array(await c.subtle.encrypt({ name: "AES-GCM", iv: nonce(n), additionalData: ad, tagLength: 128 }, key, plain));
}

/** null when the tag does not match. */
async function gcmOpen(c: CryptoLike, k: Bytes | CryptoKey, n: bigint, ad: Bytes, ct: Bytes): Promise<Bytes | null> {
  if (ct.length < 16) return null;
  const key = await aesKey(c, k);
  try {
    return new Uint8Array(await c.subtle.decrypt({ name: "AES-GCM", iv: nonce(n), additionalData: ad, tagLength: 128 }, key, ct));
  } catch {
    return null;
  }
}

// ---------- X25519 (RFC 7748): WebCrypto, or JS with BigInt ----------

/** A private X25519 key: a CryptoKey of WebCrypto (not extractable), or 32 raw bytes for the JS path. */
export type Priv = CryptoKey | Bytes;
export interface KeyPair {
  pub: Bytes;
  priv: Priv;
}
/** Which X25519 the engine runs: WebCrypto's, or the JS one (the WebKit of Playwright on Windows has none, T8.1). */
export type X25519Path = "webcrypto" | "js";

const P = (1n << 255n) - 19n;
const BASE = new Uint8Array(32);
BASE[0] = 9;
/** The PKCS#8 of an X25519 private key, before its 32 bytes (RFC 8410). */
const PKCS8 = new Uint8Array([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20]);

const md = (a: bigint): bigint => ((a % P) + P) % P;

function le(b: Uint8Array): bigint {
  let x = 0n;
  for (let i = b.length - 1; i >= 0; i--) x = (x << 8n) | BigInt(b[i] as number);
  return x;
}

function powP(b: bigint, e: bigint): bigint {
  let r = 1n;
  for (b = md(b); e > 0n; e >>= 1n, b = (b * b) % P) if (e & 1n) r = (r * b) % P;
  return r;
}

/** The X25519 function of RFC 7748 §5 (the Montgomery ladder), in JS: not constant time (P79 decision 11). */
export function x25519js(k: Uint8Array, u: Uint8Array): Bytes {
  const kc = new Uint8Array(k);
  kc[0] = (kc[0] as number) & 248;
  kc[31] = ((kc[31] as number) & 127) | 64;
  const s = le(kc);
  const x1 = le(u) & ((1n << 255n) - 1n);
  let x2 = 1n, z2 = 0n, x3 = x1, z3 = 1n, swap = 0n;
  for (let t = 254n; t >= 0n; t--) {
    const kt = (s >> t) & 1n;
    swap ^= kt;
    if (swap) [x2, x3, z2, z3] = [x3, x2, z3, z2];
    swap = kt;
    const a = md(x2 + z2), b = md(x2 - z2), aa = (a * a) % P, bb = (b * b) % P, e = md(aa - bb);
    const c = md(x3 + z3), d = md(x3 - z3), da = (d * a) % P, cb = (c * b) % P;
    x3 = md((da + cb) ** 2n);
    z3 = md(x1 * md(da - cb) ** 2n);
    x2 = (aa * bb) % P;
    z2 = md(e * (aa + 121665n * e));
  }
  if (swap) [x2, z2] = [x3, z3];
  let r = (x2 * powP(z2, P - 2n)) % P;
  const out = zeros(32);
  for (let i = 0; i < 32; i++, r >>= 8n) out[i] = Number(r & 255n);
  return out;
}

/** The Diffie-Hellman of the Noise; the all-zero result (a point of small order) is refused, as WebCrypto does. */
export async function dh(crypto: CryptoLike | undefined, priv: Priv, pub: Bytes): Promise<Bytes> {
  let out: Bytes;
  if (priv instanceof Uint8Array) out = x25519js(priv, pub);
  else {
    const c = cryptoOf(crypto);
    const k = await c.subtle.importKey("raw", pub, { name: "X25519" }, true, []);
    out = new Uint8Array(await c.subtle.deriveBits({ name: "X25519", public: k }, priv, 256));
  }
  if (out.every((b) => b === 0)) throw new Error("x25519");
  return out;
}

/** WebCrypto's X25519 when the engine has it (it makes a key and derives with it), else the JS one. */
export async function x25519Path(crypto?: CryptoLike): Promise<X25519Path> {
  const c = cryptoOf(crypto);
  try {
    const p = (await c.subtle.generateKey({ name: "X25519" }, false, ["deriveBits"])) as CryptoKeyPair;
    await dh(c, p.privateKey, new Uint8Array(await c.subtle.exportKey("raw", p.publicKey)));
    return "webcrypto";
  } catch {
    return "js";
  }
}

/** A new key pair; on WebCrypto the private key is not extractable (the user's static key, P79 §8). */
export async function generateKey(path: X25519Path, crypto?: CryptoLike): Promise<KeyPair> {
  const c = cryptoOf(crypto);
  if (path === "js") {
    const priv = c.getRandomValues(zeros(32));
    return { pub: x25519js(priv, BASE), priv };
  }
  const p = (await c.subtle.generateKey({ name: "X25519" }, false, ["deriveBits"])) as CryptoKeyPair;
  return { pub: new Uint8Array(await c.subtle.exportKey("raw", p.publicKey)), priv: p.privateKey };
}

/** The key pair of 32 raw private bytes (the fixed keys of the vectors). */
export async function keyFromPrivate(path: X25519Path, raw: Bytes, crypto?: CryptoLike): Promise<KeyPair> {
  const c = cryptoOf(crypto);
  if (path === "js") return { pub: x25519js(raw, BASE), priv: new Uint8Array(raw) };
  const priv = await c.subtle.importKey("pkcs8", concat(PKCS8, raw), { name: "X25519" }, false, ["deriveBits"]);
  return { pub: await dh(c, priv, BASE), priv };
}

// ---------- the Noise: XXpsk3_25519_AESGCM_SHA256, the initiator ----------

/** The protocol's name has exactly 32 bytes: it is the first hash itself. */
const NAME = utf8("Noise_XXpsk3_25519_AESGCM_SHA256");
export const PROLOGUE_MAGIC = utf8("devui.1/vault\0");
const EMPTY = zeros(0);

export interface InitiatorOptions {
  prologue: Bytes;
  psk: Bytes;
  /** The user's static key. */
  s: KeyPair;
  /** The ephemeral key (the vectors fix it); default: a new one of the static key's path. */
  e?: KeyPair;
  crypto?: CryptoLike;
}

/** The frame's side of the XXpsk3 (-> e; <- e, ee, s, es; -> s, se, psk), one message at a time. */
export class Initiator {
  #c: CryptoLike;
  #o: InitiatorOptions;
  #h: Bytes = NAME;
  #ck: Bytes = NAME;
  #k: Bytes | null = null;
  #n = 0n;
  #e: KeyPair | null = null;
  #re: Bytes | null = null;
  /** The device's static key, once the message 2 brought it. */
  rs: Bytes | null = null;

  constructor(o: InitiatorOptions) {
    this.#o = o;
    this.#c = cryptoOf(o.crypto);
  }

  /** The handshake's hash (after the message 3). */
  get hash(): Bytes {
    return this.#h;
  }

  async #mixHash(d: Bytes): Promise<void> {
    this.#h = await sha256(this.#c, concat(this.#h, d));
  }

  async #mixKey(ikm: Bytes): Promise<void> {
    const [ck, k] = (await hkdf(this.#c, this.#ck, ikm, 2)) as [Bytes, Bytes];
    this.#ck = ck;
    this.#k = k;
    this.#n = 0n;
  }

  async #mixKeyAndHash(ikm: Bytes): Promise<void> {
    const [ck, th, k] = (await hkdf(this.#c, this.#ck, ikm, 3)) as [Bytes, Bytes, Bytes];
    this.#ck = ck;
    await this.#mixHash(th);
    this.#k = k;
    this.#n = 0n;
  }

  async #enc(p: Bytes): Promise<Bytes> {
    const out = this.#k ? await gcmSeal(this.#c, this.#k, this.#n++, this.#h, p) : new Uint8Array(p);
    await this.#mixHash(out);
    return out;
  }

  async #dec(ct: Bytes): Promise<Bytes> {
    let p = ct;
    if (this.#k) {
      const r = await gcmOpen(this.#c, this.#k, this.#n, this.#h, ct);
      if (!r) throw new Error("mac");
      p = r;
      this.#n++;
    }
    await this.#mixHash(ct);
    return p;
  }

  /** -> e (in the psk modes the e is also a MixKey). */
  async write1(payload: Bytes = EMPTY): Promise<Bytes> {
    await this.#mixHash(this.#o.prologue);
    const e = (this.#e = this.#o.e ?? (await generateKey(this.#o.s.priv instanceof Uint8Array ? "js" : "webcrypto", this.#c)));
    await this.#mixHash(e.pub);
    await this.#mixKey(e.pub);
    return concat(e.pub, await this.#enc(payload));
  }

  /** <- e, ee, s, es: the payload of the message 2 (throws on a MAC that does not match). */
  async read2(m: Bytes): Promise<Bytes> {
    const e = this.#e;
    if (!e || m.length < 32 + 48 + 16) throw new Error("msg2");
    const re = (this.#re = m.slice(0, 32));
    await this.#mixHash(re);
    await this.#mixKey(re);
    await this.#mixKey(await dh(this.#c, e.priv, re));
    const rs = await this.#dec(m.slice(32, 80));
    await this.#mixKey(await dh(this.#c, e.priv, rs));
    const p = await this.#dec(m.slice(80));
    this.rs = rs;
    return p;
  }

  /** -> s, se, psk. */
  async write3(payload: Bytes = EMPTY): Promise<Bytes> {
    if (!this.#re) throw new Error("msg3");
    const c1 = await this.#enc(this.#o.s.pub);
    await this.#mixKey(await dh(this.#c, this.#o.s.priv, this.#re));
    await this.#mixKeyAndHash(this.#o.psk);
    return concat(c1, await this.#enc(payload));
  }

  /** The transport keys of the Split: the first frame → device, the second device → frame. */
  async split(): Promise<[Bytes, Bytes]> {
    return (await hkdf(this.#c, this.#ck, EMPTY, 2)) as [Bytes, Bytes];
  }
}

// ---------- the envelope (§13i.2) ----------

export const K_HS1 = 1;
export const K_HS2 = 2;
export const K_HS3 = 3;
export const K_MSG = 4;
export const K_ALERT = 5;
/** What a MSG adds to the clear message: kind, n, the inner flags and the tag. */
export const MSG_OVERHEAD = 26;
const NONCE_MAX = (1n << 64n) - 1n;

// the flags of the header (§3.1) and the frame types of the browser leg (§12.1)
const F_MORE = 0x01, F_ACK_REQ = 0x02, F_TEXT = 0x04, F_E2E = 0x08, F_STATE = 0x10, F_REQUEST = 0x20, F_REPLY = 0x40;
const T_DATA = 0x20, T_ACK = 0x21, T_WELCOME = 0x70, T_EVENT = 0x71, T_TOKEN = 0x72, T_PING = 0x73, T_WANT = 0x76, T_ERROR = 0x7f;

/** The MSG: 4 ‖ n (u64 LE) ‖ AES-256-GCM(iflags ‖ data), the AD the REQUEST and REPLY bits of the header's flags. */
export async function sealMsg(key: Bytes | CryptoKey, n: bigint, flags: number, iflags: number, data: Uint8Array, crypto?: CryptoLike): Promise<Bytes> {
  const head = zeros(9);
  head[0] = K_MSG;
  new DataView(head.buffer).setBigUint64(1, n, true);
  return concat(head, await gcmSeal(cryptoOf(crypto), key, n, new Uint8Array([flags & (F_REQUEST | F_REPLY)]), concat(new Uint8Array([iflags]), data)));
}

export type Opened = { drop: "short" | "kind" | "nonce" | "replay" | "mac" } | { n: bigint; iflags: number; data: Bytes };

/** Opens a MSG given the last n accepted (null: none yet), in the order of §13i.3; only TEXT and STATE come out of the
 * inner flags. */
export async function openMsg(key: Bytes | CryptoKey, last: bigint | null, env: Bytes, flags: number, crypto?: CryptoLike): Promise<Opened> {
  if (env.length < MSG_OVERHEAD) return { drop: "short" };
  if (env[0] !== K_MSG) return { drop: "kind" };
  const n = new DataView(env.buffer, env.byteOffset, env.byteLength).getBigUint64(1, true);
  if (n === NONCE_MAX) return { drop: "nonce" };
  if (last !== null && n <= last) return { drop: "replay" };
  const p = await gcmOpen(cryptoOf(crypto), key, n, new Uint8Array([flags & (F_REQUEST | F_REPLY)]), env.slice(9));
  if (!p) return { drop: "mac" };
  return { n, iflags: (p[0] as number) & (F_TEXT | F_STATE), data: p.slice(1) };
}

// ---------- the attestation (§13i.4) ----------

const ATTEST_MAGIC = utf8("devui.1/vault-key\0");

/** The device proved who it is: the PUBKEY is the device_id's (its SHA-256 cut at 16 bytes), the signature checks, and
 * the attested static key is `rs`, the one the handshake brought. */
export async function attestOk(device: Bytes, rs: Bytes, payload: Bytes, crypto?: CryptoLike): Promise<boolean> {
  const c = cryptoOf(crypto);
  if (payload.length !== 129 || device.length !== 16) return false;
  const pk = payload.slice(0, 65);
  if (!same((await sha256(c, pk)).subarray(0, 16), device)) return false;
  try {
    const k = await c.subtle.importKey("raw", pk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return await c.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, k, payload.slice(65), concat(ATTEST_MAGIC, device, rs));
  } catch {
    return false;
  }
}

// ---------- the text of the PSK (§13i.5) ----------

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** The text the device shows (55 characters of Crockford base32 in 11 groups of 5): PSK ‖ SHA-256(PSK)[0..2]. */
export async function pskText(psk: Bytes, crypto?: CryptoLike): Promise<string> {
  const b = concat(psk, (await sha256(cryptoOf(crypto), psk)).subarray(0, 2));
  let v = 0n;
  for (const x of b) v = (v << 8n) | BigInt(x);
  v <<= 3n;
  let s = "";
  for (let i = 54; i >= 0; i--) s += CROCKFORD[Number((v >> BigInt(5 * i)) & 31n)];
  return (s.match(/.{5}/g) as string[]).join("-");
}

/** The PSK of a text, or null: hyphens and spaces ignored, lowercase taken, O read as 0, I and L as 1; another length,
 * another character, padding ≠ 0 or the check wrong is invalid (the short pairing code `XXXX-XXXX` among them). */
export async function parsePsk(text: string, crypto?: CryptoLike): Promise<Bytes | null> {
  const s = text.toUpperCase().replace(/[- ]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  if (s.length !== 55) return null;
  let v = 0n;
  for (const ch of s) {
    const i = CROCKFORD.indexOf(ch);
    if (i < 0) return null;
    v = (v << 5n) | BigInt(i);
  }
  if (v & 7n) return null;
  v >>= 3n;
  const b = zeros(34);
  for (let i = 33; i >= 0; i--, v >>= 8n) b[i] = Number(v & 255n);
  const psk = b.slice(0, 32);
  return same((await sha256(cryptoOf(crypto), psk)).subarray(0, 2), b.subarray(32)) ? psk : null;
}

// ---------- frames of devui-web.1 (§3, §4, §12) ----------

export interface Header {
  type: number;
  flags: number;
  session: number;
  id: number;
}

function header(b: Uint8Array): Header | null {
  if (b.length < 8) return null;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return { type: b[0] as number, flags: b[1] as number, session: v.getUint16(2, true), id: v.getUint32(4, true) };
}

function frame(type: number, flags: number, id: number, payload: Uint8Array): Bytes {
  const f = zeros(8 + payload.length);
  const v = new DataView(f.buffer);
  f[0] = type;
  f[1] = flags;
  v.setUint32(4, id, true);
  f.set(payload, 8);
  return f;
}

function tlvs(p: Uint8Array): [number, Bytes][] | null {
  const out: [number, Bytes][] = [];
  for (let at = 0; at < p.length; ) {
    if (p.length - at < 3) return null;
    const len = (p[at + 1] as number) | ((p[at + 2] as number) << 8);
    if (at + 3 + len > p.length) return null;
    out.push([p[at] as number, p.slice(at + 3, at + 3 + len)]);
    at += 3 + len;
  }
  return out;
}

function tlv(t: number, v: Uint8Array): Bytes {
  return concat(new Uint8Array([t, v.length & 255, v.length >> 8]), v);
}

function uint(v: Uint8Array | undefined): number | undefined {
  if (!v) return undefined;
  let x = 0;
  for (let i = v.length - 1; i >= 0; i--) x = x * 256 + (v[i] as number);
  return x;
}

function u32(n: number): Bytes {
  const b = zeros(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
}

export type RxOutcome =
  | { kind: "ignore" }
  | { kind: "pending" }
  | { kind: "deliver"; header: Header; data: Bytes }
  | { kind: "error"; header: Header; code: number };

/** The frame's receiver of the DATA with E2E from the relay (the browser cases of `limit vault` in devui-1.vec): E2E with
 * TEXT, STATE or anything but MORE and REPLY is 4400 (they go inside the envelope), and so is a `device` ≠ 0; pieces are
 * put together by the REPLY bit, up to 64 KiB. A DATA without E2E of a device in the vault mode is dropped (`ignore`);
 * what is not a DATA is the lib's (null). */
export class VaultRx {
  #slots = new Map<number, { id: number; flags: number; parts: Bytes[]; size: number }>();

  feed(b: Uint8Array): RxOutcome | null {
    const h = header(b);
    if (!h || h.type !== T_DATA) return null;
    if (!(h.flags & F_E2E)) return { kind: "ignore" };
    const flags = h.flags & 0x7f & ~F_MORE;
    const hd = { ...h, flags };
    if (flags & ~(F_E2E | F_REPLY) || h.session !== 0) return { kind: "error", header: hd, code: 4400 };
    const key = flags & F_REPLY ? 1 : 0;
    let s = this.#slots.get(key);
    if (s && (s.id !== h.id || s.flags !== flags)) s = undefined;
    const part = new Uint8Array(b.subarray(8));
    const size = (s?.size ?? 0) + part.length;
    if (size > 65536) {
      this.#slots.delete(key);
      return { kind: "error", header: hd, code: 4413 };
    }
    if (h.flags & F_MORE) {
      if (s) {
        s.parts.push(part);
        s.size = size;
      } else this.#slots.set(key, { id: h.id, flags, parts: [part], size });
      return { kind: "pending" };
    }
    this.#slots.delete(key);
    return { kind: "deliver", header: hd, data: s ? concat(...s.parts, part) : part };
  }
}

// ---------- the channel from the portal's origin (§12.1, §13i.7) ----------

/** The part of the browser's WebSocket the tunnel uses. */
export interface SocketLike {
  binaryType: string;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason?: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(d: Bytes): void;
  close(code?: number): void;
}

/** A channel open (not yet with its WELCOME), or the close code the lib gets in its place. */
export type Dial = () => Promise<SocketLike | number>;

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; cache: "no-store"; credentials: "omit" },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface DialOptions {
  /** The label's origin, `https://<label>.<content domain>`. */
  origin: string;
  /** A fresh channel token for this device, from the api (its `aud` is the portal's origin); null: none. */
  token: () => Promise<string | null>;
  fetch?: FetchLike;
  WebSocket?: new (url: string, protocol: string) => SocketLike;
}

/** The ticket's refusals as the close codes the lib knows (P79 §6.1): 403 → 4403, 410 → 4410, 451 → 4451; 401 asks a
 * fresh token once and then 4401; 429 `session_limit` → 4429, which goes to the lib with that reason; any
 * other refusal and the network → 1006 (the lib backs off and dials again). */
export function dialer(o: DialOptions): Dial {
  return async () => {
    const http = o.fetch ?? (globalThis.fetch as unknown as FetchLike);
    const WS = o.WebSocket ?? (globalThis.WebSocket as unknown as new (url: string, protocol: string) => SocketLike);
    let token = await o.token().catch(() => null);
    for (let i = 0; ; i++) {
      if (!token) return 4401;
      let r: Awaited<ReturnType<FetchLike>>;
      try {
        r = await http(`${o.origin}/_devui/ticket`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token }),
          cache: "no-store",
          credentials: "omit",
        });
      } catch {
        return 1006;
      }
      const body = (await r.json().catch(() => null)) as { ticket?: unknown; error?: unknown } | null;
      if (r.ok) {
        if (typeof body?.ticket !== "string") return 1006;
        try {
          return new WS(`${o.origin.replace(/^http/, "ws")}/_devui/ws?t=${encodeURIComponent(body.ticket)}`, "devui-web.1");
        } catch {
          return 1006;
        }
      }
      if (r.status === 401 && i === 0) {
        token = await o.token().catch(() => null);
        continue;
      }
      const code = ({ 401: 4401, 403: 4403, 410: 4410, 451: 4451 } as Record<number, number>)[r.status];
      return code ?? (r.status === 429 && body?.error === "session_limit" ? 4429 : 1006);
    }
  };
}

// ---------- the tunnel (P79 §6.2) ----------

/** Why the tunnel gave up: `psk` (ALERT 1: the device refused the handshake, the PSK is wrong), `access` (ALERT 2: its
 * access list refused this user), `no_vault` (ERROR 4400 to the HS1: the firmware, or the cloud, has no vault mode),
 * `attest` (the device did not prove who it is: the attestation or the message 2), `timeout` (no HS2 in time). */
export type VaultFailure = "psk" | "access" | "no_vault" | "attest" | "timeout";

export interface TunnelOptions {
  /** The device_id, 16 raw bytes. */
  device: Bytes;
  psk: Bytes;
  /** The user's static key (kept by the portal; on WebCrypto, not extractable). */
  user: KeyPair;
  dial: Dial;
  /** A message to the lib, through the port. */
  toLib: (m: unknown) => void;
  onFail?: (why: VaultFailure) => void;
  /** Each handshake closed (with the X25519 path in use). */
  onReady?: () => void;
  /** A fresh token for the TOKEN renewal (every `renewMs`); none, the relay closes at the token's end with 4401. */
  token?: () => Promise<string | null>;
  crypto?: CryptoLike;
  /** The ephemeral key of each handshake (the tests fix it). */
  ephemeral?: () => Promise<KeyPair>;
  /** How long the HS2 may take (10 s). */
  handshakeMs?: number;
  /** The token's renewal (240 s, as the lib's). */
  renewMs?: number;
  /** Between two handshakes for a lost state (10 s; doubles, up to 32 times it, while no whole state comes). */
  wantMs?: number;
  /** How long a request with no answer yet holds such a handshake (30 s). */
  busyMs?: number;
}

/** What the lib may send in a clear DATA. */
const FROM_LIB = F_TEXT | F_ACK_REQ | F_REQUEST;
/** MAX_RX_FRAME of the WELCOME the lib gets: 65,544 B (P79 §6.2) does not fit the TLV's u16; 65,535 still holds any
 * message (at most 65,536 − 26 B) in one frame, and the tunnel splits the cipher by the device's real one. */
const LIB_MAX_FRAME = 65535;
/** The lib's DATA kept while a handshake runs, and the ids kept for the ACK, ERROR and REPLY. */
const QUEUE_MAX = 64;
/** The most the wait between two handshakes for a lost state grows, in times the first. */
const WANT_GROWS = 32;
const IDS_MAX = 4096;

const isMsg = (m: unknown, keys: string[]): m is Record<string, unknown> =>
  typeof m === "object" && m !== null && Object.keys(m).length === keys.length && keys.every((k) => k in m);

/** Between the lib's port and the relay's WebSocket: a channel at a time, as the lib asks (`devui:open`). */
export class VaultTunnel {
  #o: TunnelOptions;
  #c: CryptoLike;
  #q: Promise<void> = Promise.resolve();
  /** The channel's number: what comes from an older one is dropped. */
  #chan = 0;
  #ws: SocketLike | null = null;
  #next = 1;
  /** Wire id → the lib's id, for the ACK, ERROR and REPLY; the handshake's ids, whose ACK and ERROR stay here. */
  #ids = new Map<number, number>();
  #hs = new Set<number>();
  #hs1 = 0;
  #welcomed = false;
  #opened = false;
  /** Frames for the lib held until the handshake (the WELCOME, the EVENT of the presence, what follows them). */
  #holding = true;
  #held: Bytes[] = [];
  #maxFrame = 1024;
  #phase: "idle" | "hs" | "ready" | "dead" = "idle";
  #init: Initiator | null = null;
  #tx: CryptoKey | null = null;
  #rx: CryptoKey | null = null;
  #txN = 0n;
  #rxLast: bigint | null = null;
  #queue: [number, number, Bytes][] = [];
  #asm: { id: number; flags: number; parts: Bytes[] } | null = null;
  #rcv = new VaultRx();
  #timers = new Set<ReturnType<typeof setTimeout>>();
  /** The wire ids of the requests with no answer yet, and since when. */
  #asked = new Map<number, number>();
  /** When the next one may be, and how many times `wantMs` comes after it. Not of the channel: opening another does not
   * give the page more of them. */
  #wantAt = 0;
  #wantTimes = 1;
  /** DATA dropped for coming in clear from a device in the vault mode (the tests read it). */
  droppedClear = 0;

  constructor(o: TunnelOptions) {
    this.#o = o;
    this.#c = cryptoOf(o.crypto);
  }

  /** A message of the lib on the port: `devui:open`, `devui:frame` or `devui:close`, each of its exact shape. */
  fromLib(m: unknown): void {
    this.#run(() => {
      if (isMsg(m, ["type", "v"]) && m.type === "devui:open" && m.v === 1) return this.#open();
      if (isMsg(m, ["type", "code"]) && m.type === "devui:close" && Number.isInteger(m.code)) this.#drop();
      else if (isMsg(m, ["type", "data"]) && m.type === "devui:frame" && m.data instanceof ArrayBuffer) return this.#page(new Uint8Array(m.data));
      return undefined;
    });
  }

  /** The frame goes away: the channel closes, and the lib hears nothing more. */
  close(): void {
    this.#run(() => this.#drop());
  }

  #run(f: () => Promise<void> | void): void {
    this.#q = this.#q.then(f).catch(() => undefined);
  }

  #at(ms: number, f: () => Promise<void> | void): void {
    const chan = this.#chan;
    const t = setTimeout(() => {
      this.#timers.delete(t);
      this.#run(() => (chan === this.#chan ? f() : undefined));
    }, ms);
    this.#timers.add(t);
  }

  #toLib(f: Bytes): void {
    this.#o.toLib({ type: "devui:frame", data: f.buffer });
  }

  /** To the lib now, or held with what is held. */
  #pass(f: Bytes): void {
    if (this.#holding) {
      if (this.#held.length < 256) this.#held.push(f);
    } else this.#toLib(f);
  }

  #flush(): void {
    this.#holding = false;
    if (!this.#opened) {
      this.#opened = true;
      this.#o.toLib({ type: "devui:opened" });
    }
    for (const f of this.#held.splice(0)) this.#toLib(f);
  }

  #drop(): void {
    this.#chan++;
    for (const t of this.#timers) clearTimeout(t);
    this.#timers.clear();
    const ws = this.#ws;
    this.#ws = null;
    if (ws) {
      ws.onmessage = ws.onclose = ws.onerror = null;
      ws.close(1000);
    }
    this.#next = 1;
    this.#ids.clear();
    this.#hs.clear();
    this.#welcomed = this.#opened = false;
    this.#holding = true;
    this.#held = [];
    this.#maxFrame = 1024;
    this.#keys(null);
    this.#queue = [];
    this.#asm = null;
    this.#rcv = new VaultRx();
  }

  /** Ready with the transport keys, or back to no keys (`idle`). */
  #keys(k: [CryptoKey, CryptoKey] | null): void {
    this.#init = null;
    this.#tx = k?.[0] ?? null;
    this.#rx = k?.[1] ?? null;
    this.#txN = 0n;
    this.#rxLast = null;
    this.#asked.clear();
    if (this.#phase !== "dead" || k) this.#phase = k ? "ready" : "idle";
  }

  async #open(): Promise<void> {
    this.#drop();
    this.#phase = "idle";
    const chan = this.#chan;
    const r = await this.#o.dial();
    if (chan !== this.#chan) {
      if (typeof r !== "number") r.close(1000);
      return;
    }
    if (typeof r === "number") {
      this.#o.toLib({ type: "devui:close", code: r, ...(r === 4429 ? { reason: "session_limit" } : {}) });
      return;
    }
    this.#ws = r;
    r.binaryType = "arraybuffer";
    r.onmessage = (ev) => {
      if (ev.data instanceof ArrayBuffer) {
        const b = new Uint8Array(ev.data);
        this.#run(() => (chan === this.#chan ? this.#relay(b) : undefined));
      }
    };
    r.onclose = (ev) =>
      this.#run(() => {
        if (chan !== this.#chan) return;
        this.#ws = null;
        this.#drop();
        // the relay's reason goes along (4429 `session_limit`: the lib stops, and says why)
        this.#o.toLib({ type: "devui:close", code: ev.code, ...(ev.reason ? { reason: ev.reason } : {}) });
      });
    r.onerror = () => undefined;
    const renew = (): void =>
      this.#at(this.#o.renewMs ?? 240_000, async () => {
        const t = await this.#o.token?.().catch(() => null);
        if (t && chan === this.#chan) this.#send(T_TOKEN, 0, this.#next++, tlv(0x7c, utf8(t)));
        renew();
      });
    if (this.#o.token) renew();
  }

  #send(type: number, flags: number, id: number, payload: Uint8Array): void {
    this.#ws?.send(frame(type, flags, id, payload));
  }

  /** A DATA with E2E, cut by the device's MAX_RX_FRAME, all pieces with the same id; returns the id. */
  #sendE2e(flags: number, env: Bytes): number {
    const id = this.#next++;
    const room = Math.max(1, this.#maxFrame - 8);
    let at = 0;
    do {
      const n = Math.min(room, env.length - at);
      this.#send(T_DATA, F_E2E | flags | (at + n < env.length ? F_MORE : 0), id, env.subarray(at, at + n));
      at += n;
    } while (at < env.length);
    return id;
  }

  #hsSend(kind: number, body: Bytes): number {
    const id = this.#sendE2e(0, concat(new Uint8Array([kind]), body));
    this.#hs.add(id);
    return id;
  }

  /** With `again`, the board still has the session: what it sealed before it hears the HS1 is on the way, and comes before the
   * HS2. The key of before stays to read that, with its count of what was read; it seals nothing more, and the HS2 ends it. */
  async #handshake(again = false): Promise<void> {
    const [rx, last] = again ? [this.#rx, this.#rxLast] : [null, null];
    this.#keys(null);
    if (this.#phase === "dead") return;
    this.#rx = rx;
    this.#rxLast = last;
    this.#phase = "hs";
    const o = this.#o;
    const init = new Initiator({ prologue: concat(PROLOGUE_MAGIC, o.device), psk: o.psk, s: o.user, crypto: this.#c, ...(o.ephemeral ? { e: await o.ephemeral() } : {}) });
    this.#init = init;
    this.#hs1 = this.#hsSend(K_HS1, await init.write1());
    this.#at(o.handshakeMs ?? 10_000, () => {
      if (this.#init === init && this.#phase === "hs") this.#fail("timeout");
    });
  }

  /** The lib lost a message of the state and may not ask the board (a reader): the board says the whole state to who comes in,
   * so the page comes in again, with a new handshake in the same channel. Nothing of it goes to the cloud but the handshake.
   * Not while a request waits for its answer, which the board drops with the old session. What is not done now is asked
   * again by the lib (every 3 s, until the whole state comes). */
  async #want(): Promise<void> {
    const now = performance.now();
    if (this.#phase !== "ready" || now < this.#wantAt) return;
    for (const at of this.#asked.values()) if (now - at < (this.#o.busyMs ?? 30_000)) return;
    this.#wantAt = now + (this.#o.wantMs ?? 10_000) * this.#wantTimes;
    this.#wantTimes = Math.min(WANT_GROWS, this.#wantTimes * 2);
    await this.#handshake(true);
  }

  /** The tunnel gives up: the portal hears why, and the lib's channel closes (4403 stops it; 1006 dials again). */
  #fail(why: VaultFailure): void {
    const timeout = why === "timeout";
    this.#drop();
    if (!timeout) this.#phase = "dead";
    this.#o.onFail?.(why);
    this.#o.toLib({ type: "devui:close", code: timeout ? 1006 : 4403 });
  }

  #libError(id: number, code: number): void {
    const v = zeros(2);
    v[0] = code & 255;
    v[1] = code >> 8;
    this.#pass(frame(T_ERROR, 0, id, tlv(0x72, v)));
  }

  /** The WELCOME the lib gets (P79 §6.2, decision 9): MAX_RX_FRAME 65,535, MAX_RX_MSG and MAX_TX_MSG less 26 (the
   * device's default 4,096 when absent), and no LAST_STATE*. */
  #welcome(h: Header, list: [number, Bytes][]): Bytes {
    const t = new Map(list);
    this.#maxFrame = uint(t.get(0x20)) ?? 1024;
    const keep = list.filter(([k]) => ![0x20, 0x21, 0x23, 0x7d, 0x7e, 0x7f].includes(k)).map(([k, v]) => tlv(k, v));
    const lim = [tlv(0x20, new Uint8Array([LIB_MAX_FRAME & 255, LIB_MAX_FRAME >> 8])), tlv(0x21, u32((uint(t.get(0x21)) ?? 4096) - MSG_OVERHEAD))];
    const tx = uint(t.get(0x23));
    if (tx !== undefined) lim.push(tlv(0x23, u32(Math.max(0, tx - MSG_OVERHEAD))));
    return frame(T_WELCOME, h.flags, h.id, concat(...keep, ...lim));
  }

  async #relay(b: Bytes): Promise<void> {
    const h = header(b);
    if (!h) return;
    if (h.type === T_WELCOME && !this.#welcomed) {
      const list = tlvs(b.subarray(8));
      this.#welcomed = true;
      if (!list) {
        // out of shape: the lib's receiver refuses it, and its timer decides (P48)
        this.#pass(b);
        this.#flush();
        return;
      }
      this.#pass(this.#welcome(h, list));
      if (uint(new Map(list).get(0x78)) === 1) await this.#handshake();
      else this.#flush();
      return;
    }
    if (h.type === T_EVENT) {
      const t = new Map(tlvs(b.subarray(8)) ?? []);
      if (uint(t.get(0x7a)) === 1 && t.has(0x78)) {
        if (uint(t.get(0x78)) === 1) {
          // the presence came back (or came): a new handshake, the event held until it closes
          this.#holding = true;
          this.#pass(b);
          await this.#handshake();
        } else {
          this.#keys(null);
          this.#pass(b);
          for (const [id] of this.#queue.splice(0)) this.#libError(id, 4503);
          if (this.#holding) this.#flush();
        }
        return;
      }
    }
    if (h.type === T_ACK || h.type === T_ERROR) {
      if (h.type === T_ERROR) this.#asked.delete(h.id);
      if (this.#hs.has(h.id)) {
        const code = h.type === T_ERROR ? uint(new Map(tlvs(b.subarray(8)) ?? []).get(0x72)) : undefined;
        if (code === 4400 && h.id === this.#hs1 && this.#phase === "hs") this.#fail("no_vault");
        return;
      }
      if (h.id === 0) this.#pass(b);
      else {
        const lib = this.#ids.get(h.id);
        if (lib !== undefined) this.#pass(frame(h.type, h.flags, lib, b.subarray(8)));
      }
      return;
    }
    const o = this.#rcv.feed(b);
    if (!o) {
      this.#pass(b); // PONG, GOAWAY, EVENT update, and what the lib's receiver judges
      return;
    }
    if (o.kind === "ignore" && h.type === T_DATA) this.droppedClear++;
    if (o.kind !== "deliver") return;
    const env = o.data;
    if (env[0] === K_HS2 && this.#phase === "hs" && this.#init) await this.#hs2(this.#init, env.slice(1));
    else if (env[0] === K_ALERT && env.length === 2) {
      // before the HS2 it is not of the PSK, which only the HS3 proves: a board with no room to answer. The portal keeps the
      // user's key, and the lib dials again
      if (env[1] === 1) this.#fail(this.#phase === "hs" ? "timeout" : "psk");
      else if (env[1] === 2) this.#fail("access");
      // with a handshake in course it answers what went before the HS1: another one would lose the HS2 on the way
      else if (env[1] === 3 && this.#phase === "ready") await this.#handshake();
    } else if (env[0] === K_MSG && this.#rx) {
      const r = await openMsg(this.#rx, this.#rxLast, env, o.header.flags, this.#c);
      if ("drop" in r) return;
      this.#rxLast = r.n;
      if (r.iflags & F_STATE) this.#wantTimes = 1;
      const reply = o.header.flags & F_REPLY;
      if (reply) this.#asked.delete(h.id);
      const id = reply ? this.#ids.get(h.id) : h.id;
      if (id !== undefined) this.#pass(frame(T_DATA, reply | r.iflags, id, r.data));
    }
  }

  async #hs2(init: Initiator, m: Bytes): Promise<void> {
    let payload: Bytes;
    try {
      payload = await init.read2(m);
    } catch {
      this.#fail("attest");
      return;
    }
    if (!init.rs || !(await attestOk(this.#o.device, init.rs, payload, this.#c))) {
      this.#fail("attest");
      return;
    }
    this.#hsSend(K_HS3, await init.write3());
    const [k1, k2] = await init.split();
    const imp = (k: Bytes) => this.#c.subtle.importKey("raw", k, "AES-GCM", false, ["encrypt", "decrypt"]);
    this.#keys([await imp(k1), await imp(k2)]);
    this.#o.onReady?.();
    this.#flush();
    for (const [id, flags, data] of this.#queue.splice(0)) await this.#seal(id, flags, data);
  }

  async #seal(lib: number, flags: number, data: Bytes): Promise<void> {
    if (!this.#tx) return;
    const env = await sealMsg(this.#tx, this.#txN++, flags, flags & F_TEXT, data, this.#c);
    const id = this.#sendE2e(flags & (F_ACK_REQ | F_REQUEST), env);
    if (flags & F_REQUEST) this.#asked.set(id, performance.now());
    this.#ids.set(id, lib);
    if (this.#ids.size > IDS_MAX) {
      const old = this.#ids.keys().next().value as number;
      this.#ids.delete(old);
      this.#asked.delete(old);
    }
  }

  /** A frame of the lib: its clear DATA (put together when it came in pieces) goes encrypted; PING passes; a WANT_STATE is
   * answered here, and the relay never sees it; the rest
   * (a TOKEN, which the lib of the vault mode never sends) stays here. */
  async #page(b: Bytes): Promise<void> {
    const h = header(b);
    if (!h || !this.#ws) return;
    if (h.type === T_PING) {
      this.#ws.send(b);
      return;
    }
    if (h.type === T_WANT) return this.#want();
    if (h.type !== T_DATA) return;
    let data = b.slice(8);
    let a = this.#asm;
    if (a && a.id !== h.id) a = this.#asm = null;
    if (h.flags & F_MORE || a) {
      if (!a) a = this.#asm = { id: h.id, flags: h.flags & ~F_MORE, parts: [] };
      a.parts.push(data);
      if (h.flags & F_MORE) return;
      this.#asm = null;
      data = concat(...a.parts);
    }
    const flags = h.flags & FROM_LIB;
    if (this.#phase === "ready") await this.#seal(h.id, flags, data);
    else if (this.#phase === "hs" && this.#queue.length < QUEUE_MAX) this.#queue.push([h.id, flags, data]);
    else this.#libError(h.id, this.#phase === "hs" ? 4429 : 4503);
  }
}
