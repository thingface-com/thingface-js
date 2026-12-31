/**
 * The relay's side of devui-web.1 in the simulator (spec devui-1.md §3.4, §12, §12.1): checks each frame a tab sends
 * in the order of §3.4 and stops at the first defect, with the code the relay gives and a sentence saying what was
 * wrong. It never sends anything: each `feed` returns one verdict, and the server acts on it. The frames the relay
 * sends to the tab are built here too.
 */

import { decodeHeader, encodeHeader, encodeTlv, HDR_SIZE, parseTlvs } from "../src/protocol.ts";
import { F, T } from "../src/rx.ts";

/** TLVs of the browser leg (§4.1) the simulator sends or reads. */
export const TLV = {
  SERVER_TIME_MS: 0x03,
  MAX_RX_FRAME: 0x20,
  MAX_RX_MSG: 0x21,
  MAX_TX_MSG: 0x23,
  BUNDLE_HASH: 0x30,
  PING_INTERVAL_S: 0x51,
  PONG_TIMEOUT_S: 0x52,
  ROLE: 0x60,
  USER_PSEUDONYM: 0x61,
  REASON: 0x64,
  ACK_LEVEL: 0x71,
  ERROR_CODE: 0x72,
  RETRY_AFTER_MS: 0x73,
  CAN_SEND: 0x77,
  PRESENCE: 0x78,
  SINCE_MS: 0x79,
  EVENT_KIND: 0x7a,
  PROTO_RANGE: 0x7b,
  TOKEN_VALUE: 0x7c,
  LAST_STATE_AT_MS: 0x7d,
  LAST_STATE: 0x7e,
  LAST_STATE_FLAGS: 0x7f,
} as const;

/** Only from the tab: the lib's receiver does not know it. */
const WANT_STATE = 0x76;
const NAMES: Record<number, string> = Object.fromEntries([...Object.entries(T), ["WANT_STATE", WANT_STATE] as const].map(([k, v]) => [v, k]));
/** What a tab may send (§12.1): everything else of the browser leg goes from the relay to the tab. */
const FROM_TAB = new Set<number>([T.DATA, T.TOKEN, T.PING, WANT_STATE]);
/** The flags a tab may set in a DATA (§3.1): STATE and REPLY come from the device, E2E is reserved. */
const TAB_FLAGS = F.MORE | F.ACK_REQ | F.TEXT | F.REQUEST;
const DEFINED = 0x7f;
/** The biggest control frame the simulated relay takes from a tab: a TOKEN of 1,024 B and room to spare. */
const MAX_CONTROL_FRAME = 4096;
const MAX_TOKEN = 1024;

export type Verdict =
  /** A whole DATA message of the tab; `flags` without MORE. */
  | { kind: "data"; id: number; flags: number; data: Uint8Array }
  /** A piece kept, waiting for the rest. */
  | { kind: "piece"; id: number }
  | { kind: "token"; id: number; token: string }
  | { kind: "ping" }
  /** WANT_STATE (0x76, contrato-1.md §6): the tab lost a message of the contract and asks for the whole state. */
  | { kind: "want" }
  /** Taken and dropped: a type this leg does not know (§5), or the rest of a message already refused (§12). */
  | { kind: "ignore"; why: string }
  /** Refused: the relay answers ERROR with `code`, `session` and `id`, and goes on (§11). */
  | { kind: "refuse"; code: number; session: number; id: number; why: string };

export interface TabLimits {
  /** The device's MAX_RX_FRAME and MAX_RX_MSG (§7.4): the relay checks them for the device (§12). */
  maxFrame: number;
  maxMsg: number;
}

/** The checks of one tab's connection: the id sequence and the message in pieces are per connection (§3.3, §7.3). */
export class TabReceiver {
  readonly limits: TabLimits;
  /** False for a reader (D19): its DATA gets 4405. */
  canSend: boolean;
  #lastId = 0;
  #slot: { id: number; flags: number; size: number; parts: Uint8Array[]; dead: boolean } | null = null;

  constructor(limits: TabLimits, canSend: boolean) {
    this.limits = limits;
    this.canSend = canSend;
  }

  feed(buf: Uint8Array): Verdict {
    // 1. shorter than the header
    const fr = decodeHeader(buf);
    if (!fr) {
      return refuse(4400, 0, 0, `quadro de ${buf.length} B: o cabeçalho do devui-web.1 tem 8 B (type, flags, device u16, id u32; §3, §3.4 passo 1)`);
    }
    const h = fr.header;
    const name = NAMES[h.type] ?? `0x${hex2(h.type)}`;
    const bad = (code: number, why: string): Verdict => refuse(code, h.session, h.id, why);
    // 2. above the receiver's limit: the device's MAX_RX_FRAME for a DATA (§12), the relay's own for the rest
    const cap = h.type === T.DATA ? this.limits.maxFrame : MAX_CONTROL_FRAME;
    if (buf.length > cap) {
      return bad(4413, h.type === T.DATA ?
        `DATA de ${buf.length} B acima do MAX_RX_FRAME do dispositivo (${cap} B, com o cabeçalho); a lib fragmenta pelo WELCOME (§7.4, §12)` :
        `${name} de ${buf.length} B acima do limite do relay para quadros de controle (${cap} B)`);
    }
    // 3. a type this leg does not know: ignored (§5)
    if (!(h.type in NAMES)) return { kind: "ignore", why: `tipo 0x${hex2(h.type)} desconhecido na perna do navegador: ignorado (§5)` };
    // 5. direction
    if (!FROM_TAB.has(h.type)) return bad(4400, `${name} (0x${hex2(h.type)}) só vai do relay para a aba; a aba manda só DATA, TOKEN, PING e WANT_STATE (§12.1, §3.4 passo 5)`);
    // 6. the `device` field: 0 on a device's page (§12, P47)
    if (h.session !== 0) return bad(4400, `campo device = ${h.session}: numa página de dispositivo ele é 0 (§12, P47; de 1 a N só na página de aplicação, §13d, que o simulador não faz)`);
    // 7. the id of an origin frame: strictly increasing, or the same in a piece of the message in progress (§3.3)
    const origin = (h.type === T.DATA && !(h.flags & F.REPLY)) || h.type === T.TOKEN;
    if (origin && !(h.type === T.DATA && this.#slot?.id === h.id)) {
      if (h.id <= this.#lastId) return bad(4400, `id ${h.id} de ${name} não é maior que o último (${this.#lastId}): a sequência é por conexão, começa em 1 e só cresce (§3.3, §3.4 passo 7)`);
      this.#lastId = h.id;
    }
    // 8. flags, only in a DATA
    if (h.type === T.DATA) {
      const f = h.flags & DEFINED;
      if (f & F.E2E) return bad(4400, "DATA com a flag E2E (0x08), reservada (D21): o payload cifrado não pode ser entregue como claro (§3.1)");
      if (f & F.REQUEST && f & F.REPLY) return bad(4400, "DATA com REQUEST e REPLY juntos (§3.1)");
      const extra = f & ~TAB_FLAGS;
      if (extra) return bad(4400, `DATA da aba com a flag ${flagNames(extra)}, que só vem do dispositivo (§3.1, §12.1); da aba valem MORE, ACK_REQ, TEXT e REQUEST`);
      return this.#data(h.id, h.flags & DEFINED, fr.payload, h.session);
    }
    // 9. TLVs
    const tlvs = parseTlvs(fr.payload);
    if (!tlvs) return bad(4400, `${name} com um TLV cortado: o payload acaba no meio de tipo u8, tamanho u16 e valor (§4, §3.4 passo 9)`);
    if (h.type === T.PING) return { kind: "ping" };
    if (h.type === WANT_STATE) return { kind: "want" };
    const values = tlvs.filter((t) => t.type === TLV.TOKEN_VALUE);
    if (values.length === 0) return bad(4400, "TOKEN sem o TLV obrigatório TOKEN_VALUE (0x7c) (§12.1, §3.4 passo 9)");
    if (values.length > 1) return bad(4400, "TOKEN com TOKEN_VALUE repetido (§4, §3.4 passo 9)");
    const v = values[0]?.value as Uint8Array;
    if (v.length === 0 || v.length > MAX_TOKEN) return bad(4400, `TOKEN_VALUE de ${v.length} B: o token tem de 1 a ${MAX_TOKEN} B (§12.1)`);
    return { kind: "token", id: h.id, token: new TextDecoder().decode(v) };
  }

  /** 10. A DATA's own rules: the reader, the pieces of one message, the device's MAX_RX_MSG (§7.3, §12). */
  #data(id: number, flags: number, payload: Uint8Array, session: number): Verdict {
    const more = (flags & F.MORE) !== 0;
    const base = flags & ~F.MORE;
    let s = this.#slot;
    if (s && s.id !== id) s = this.#slot = null; // another message in the middle of this one replaces it (P31)
    if (s?.dead) {
      if (!more) this.#slot = null; // its last piece: the message is over, and its id is spent (§3.3)
      return { kind: "ignore", why: `pedaço da mensagem ${id}, já recusada: descartado sem outro ERROR (§12)` };
    }
    const dead = (code: number, why: string): Verdict => {
      // the rest of it is dropped while it comes; a refused last piece ends it
      this.#slot = more ? { id, flags: base, size: 0, parts: [], dead: true } : null;
      return refuse(code, session, id, why);
    };
    if (!this.canSend) return dead(4405, "DATA de quem não pode enviar: o papel é leitor (CAN_SEND 0 no WELCOME); a lib dá FORBIDDEN antes de mandar (D19, §11)");
    if (s && s.flags !== base) return dead(4400, `pedaço da mensagem ${id} com flags 0x${hex2(base)}, diferentes das do primeiro (0x${hex2(s.flags)}) (§7.3)`);
    const size = (s?.size ?? 0) + payload.length;
    if (size > this.limits.maxMsg) {
      return dead(4413, `mensagem de ${size} B${more ? " (e ainda há pedaços)" : ""} acima do MAX_RX_MSG do dispositivo (${this.limits.maxMsg} B); a lib recusa com TOO_LARGE antes de mandar (§7.4, §12)`);
    }
    if (!s && !more) return { kind: "data", id, flags: base, data: payload };
    if (!s) this.#slot = s = { id, flags: base, size: 0, parts: [], dead: false };
    s.parts.push(payload.slice());
    s.size = size;
    if (more) return { kind: "piece", id };
    this.#slot = null;
    const data = new Uint8Array(size);
    let at = 0;
    for (const p of s.parts) {
      data.set(p, at);
      at += p.length;
    }
    return { kind: "data", id, flags: base, data };
  }
}

function refuse(code: number, session: number, id: number, why: string): Verdict {
  return { kind: "refuse", code, session, id, why };
}

function hex2(n: number): string {
  return n.toString(16).padStart(2, "0");
}

function flagNames(bits: number): string {
  return Object.entries(F).filter(([, v]) => bits & v).map(([k, v]) => `${k} (0x${hex2(v)})`).join(", ");
}

// The relay's frames to the tab.

export function frame(type: number, flags: number, id: number, payload: Uint8Array = new Uint8Array(0)): Uint8Array {
  const out = new Uint8Array(HDR_SIZE + payload.length);
  out.set(encodeHeader({ type, flags, session: 0, id }), 0);
  out.set(payload, HDR_SIZE);
  return out;
}

export function tlvs(...ts: [number, Uint8Array][]): Uint8Array {
  const parts = ts.map(([t, v]) => encodeTlv(t, v));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export const u8 = (n: number): Uint8Array => new Uint8Array([n]);
export const u16 = (n: number): Uint8Array => new Uint8Array([n & 0xff, (n >> 8) & 0xff]);
export const u32 = (n: number): Uint8Array => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
};
export const u64 = (n: number): Uint8Array => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(n), true);
  return b;
};
export const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

/** ERROR with the code, after a refused frame (§11): the `session` and `id` of the refused frame. */
export function errorFrame(code: number, id: number): Uint8Array {
  return frame(T.ERROR, 0, id, tlvs([TLV.ERROR_CODE, u16(code)]));
}

export { F, T };
