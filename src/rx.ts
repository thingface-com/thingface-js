/**
 * The tab's receiver on the browser leg (devui-web.1, spec §12 and §12.1 of devui-1.md): checks each frame the relay
 * sends in the order of §3.4 and reassembles the pieces by (device, REPLY). It never sends anything: each `feed`
 * returns one outcome, and the page's side acts on it. The conformance vectors of the `browser` role (P19) run here.
 * The `session` field of the header is the `device`: 0 on a device's page; on an app's page (F3 T10.3, spec §13d) the
 * app's WELCOME (`device` 0, with APP_DEVICES) names the devices open, 1 to N, and only those carry frames after it.
 */

import { decodeHeader, parseTlvs, type Header, type Tlv } from "./protocol.ts";

/** Frame types of the browser leg (§5, §12.1). The device leg's own types are unknown here, and ignored (P7). */
export const T = {
  DATA: 0x20,
  ACK: 0x21,
  /** The direct channel's negotiation (§13p): whole on this leg, whatever its size. */
  RTC: 0x2c,
  GOAWAY: 0x51,
  WELCOME: 0x70,
  EVENT: 0x71,
  TOKEN: 0x72,
  PING: 0x73,
  PONG: 0x74,
  ERROR: 0x7f,
} as const;

/** Flags (§3.1). E2E is reserved (D21) and refused; STATE comes from the device (D20, P41). */
export const F = { MORE: 0x01, ACK_REQ: 0x02, TEXT: 0x04, E2E: 0x08, STATE: 0x10, REQUEST: 0x20, REPLY: 0x40 } as const;
const DEFINED = 0x7f;
/** What may come from the relay in a DATA. */
const FROM_RELAY = F.MORE | F.TEXT | F.STATE | F.REPLY;

/** Size of each TLV the browser leg knows (§4.1): > 0 exact bytes, < 0 up to that many bytes. */
const SIZE: Record<number, number> = {
  0x03: 8, // SERVER_TIME_MS (F2, §13b.3)
  0x20: 2, // MAX_RX_FRAME
  0x21: 4, // MAX_RX_MSG
  0x23: 4, // MAX_TX_MSG
  0x30: 32, // BUNDLE_HASH
  0x51: 2, // PING_INTERVAL_S
  0x52: 2, // PONG_TIMEOUT_S
  0x5e: 1, // QUOTA_KIND, in the ERROR 4429: 1 the quota per second, 2 the allowance of the month (F2, §13b.4)
  0x60: 1, // ROLE
  0x61: 8, // USER_PSEUDONYM
  0x64: 2, // REASON
  0x71: 1, // ACK_LEVEL
  0x72: 2, // ERROR_CODE
  0x73: 4, // RETRY_AFTER_MS
  0x74: -128, // TEXT
  0x75: 4, // RECONNECT_WITHIN_MS
  0x77: 1, // CAN_SEND
  0x78: 1, // PRESENCE
  0x79: 8, // SINCE_MS
  0x7a: 1, // EVENT_KIND
  0x7b: -16, // PROTO_RANGE
  0x7c: -1024, // TOKEN_VALUE
  0x7d: 8, // LAST_STATE_AT_MS (F2, §13b.3)
  0x7e: -4096, // LAST_STATE: 0 to 4,096 B (D20)
  0x7f: 1, // LAST_STATE_FLAGS
  0xc0: 1, // RTC_OP (§13p.2, P90)
  0xc1: 16, // RTC_CHANNEL
  0xc2: 1, // RTC_KIND
  0xc3: 2, // RTC_LEASE_S
  0xc4: -2048, // RTC_ICE
  0xc5: -4096, // RTC_SDP
  0xc6: -512, // RTC_CANDIDATE
  0xc7: 1, // RTC_RESULT
  0xc8: 2, // RTC_ATTEMPT
  0xc9: 1, // RTC_CAPS, in the WELCOME and in the EVENT of presence: bit 0, this tab may open a direct channel
  0x83: -144, // APP_DEVICES (F3, §13d): up to 8 entries of 2 + 16 B
};

/** The TLVs each frame takes (§12.1) and, first in each list, how many of them are required. */
const TLVS: Record<number, [number, number[]]> = {
  [T.WELCOME]: [4, [0x60, 0x77, 0x61, 0x78, 0x79, 0x30, 0x7b, 0x20, 0x21, 0x23, 0x51, 0x52, 0x03, 0x7e, 0x7d, 0x7f, 0x83, 0xc9]],
  [T.RTC]: [1, [0xc0, 0xc1, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0x64, 0x77, 0x5e, 0x73]],
  [T.EVENT]: [1, [0x7a, 0x78, 0x79, 0x64, 0x30, 0x7b, 0xc9]],
  [T.TOKEN]: [1, [0x7c]],
  [T.ACK]: [0, [0x71]],
  [T.ERROR]: [1, [0x72, 0x73, 0x74, 0x5e]],
  [T.GOAWAY]: [1, [0x75]],
};

/** Is this TLV known and allowed in this frame type? */
export function tlvAllowed(type: number, tlv: number): boolean {
  return TLVS[type]?.[1].includes(tlv) ?? false;
}

export type Outcome =
  | { kind: "ignore" }
  | { kind: "pending" }
  /** A whole DATA message; `header.flags` without MORE and the reserved bit. */
  | { kind: "deliver"; header: Header; data: Uint8Array }
  /** A valid control frame, with its known TLVs in wire order. */
  | { kind: "control"; header: Header; tlvs: Tlv[] }
  /** The frame is refused with this code (§11). */
  | { kind: "error"; header: Header; code: number };

/** The entries of an app's APP_DEVICES (§13d): [state, alias] in the order of their `device` (1, 2, ...); null out of
 * shape (0 to 8 entries, aliases of 1 to 16 bytes, nothing left over). */
export function appDevices(v: Uint8Array): [number, string][] | null {
  const out: [number, string][] = [];
  for (let at = 0; at < v.length; ) {
    const n = v[at + 1] ?? 0;
    if (n < 1 || n > 16 || at + 2 + n > v.length) return null;
    out.push([v[at] as number, new TextDecoder().decode(v.subarray(at + 2, at + 2 + n))]);
    at += 2 + n;
  }
  return out.length <= 8 ? out : null;
}

export class WebReceiver {
  /** Biggest frame and message (§12: up to 64 KB, sent whole by the relay of the F0, P24). */
  maxFrame: number;
  maxMsg: number;
  #lastId = 0;
  /** An app's page (§13d): the `device`s open, once its WELCOME came; null on a device's page. */
  devices: Set<number> | null = null;
  /** One message in progress per `device` and REPLY bit (P12). A refused one stays `dead` until another id
   * takes its key, and the rest of it is refused with 4400: a reply has no id sequence to catch its tail, which would
   * otherwise come out as a whole reply (§7.3). */
  #slots = new Map<number, { id: number; flags: number; parts: Uint8Array[]; size: number; dead?: boolean }>();

  constructor(maxFrame = 65536 + 8, maxMsg = 65536) {
    this.maxFrame = maxFrame;
    this.maxMsg = maxMsg;
  }

  feed(buf: Uint8Array): Outcome {
    const fr = decodeHeader(buf);
    if (!fr) return { kind: "error", header: { type: 0, flags: 0, session: 0, id: 0 }, code: 4400 };
    const h = fr.header;
    const bad = (code: number): Outcome => ({ kind: "error", header: h, code });
    if (buf.length > this.maxFrame) return bad(4413);
    if (!Object.values(T).includes(h.type as never)) return { kind: "ignore" };
    if (h.type === T.TOKEN || h.type === T.PING) return bad(4400); // the tab's, never the relay's
    // a device's page: `device` 0 only; an app's: a device open, or 0 for what is not a DATA (§13d)
    if (h.session !== 0 ? !this.devices?.has(h.session) : this.devices && h.type === T.DATA) return bad(4400);
    const reply = h.type === T.DATA && (h.flags & F.REPLY) !== 0;
    const key = h.session * 2 + (reply ? 1 : 0);
    const reference = reply || h.type === T.ACK || h.type === T.ERROR || h.type === T.PONG; // PONG: id 0
    if (!reference && !(h.type === T.DATA && this.#slots.get(key)?.id === h.id)) {
      if (h.id <= this.#lastId) return bad(4400);
      this.#lastId = h.id;
    }
    if (h.type === T.DATA) {
      if (h.flags & DEFINED & ~FROM_RELAY) return bad(4400);
      return this.#data(h, fr.payload, key);
    }
    const all = parseTlvs(fr.payload);
    if (!all) return bad(4400);
    const known = all.filter((t) => tlvAllowed(h.type, t.type));
    const seen = new Set<number>();
    for (const t of known) {
      const size = SIZE[t.type] as number;
      if ((size > 0 ? t.value.length !== size : t.value.length > -size) || seen.has(t.type)) return bad(4400);
      seen.add(t.type);
    }
    const [n, list] = TLVS[h.type] ?? [0, []];
    // an app's WELCOME (§13d): ROLE, USER_PSEUDONYM and APP_DEVICES, which names the devices open
    const app = h.type === T.WELCOME && seen.has(0x83);
    const need = app ? [0x60, 0x61] : list.slice(0, n);
    if (need.some((t) => !seen.has(t))) return bad(4400);
    if (app) {
      if (h.session !== 0 || this.devices) return bad(4400);
      const d = appDevices(known.find((t) => t.type === 0x83)?.value as Uint8Array);
      if (!d) return bad(4400);
      this.devices = new Set(d.flatMap(([st], i) => (st === 0 ? [i + 1] : [])));
    }
    return { kind: "control", header: h, tlvs: known };
  }

  #data(h: Header, payload: Uint8Array, key: number): Outcome {
    const flags = h.flags & DEFINED & ~F.MORE;
    const header = { ...h, flags };
    const more = (h.flags & F.MORE) !== 0;
    let s = this.#slots.get(key);
    if (s && s.id !== h.id) {
      this.#slots.delete(key); // another message in the middle of this one replaces it (P31)
      s = undefined;
    }
    const refuse = (code: number): Outcome => {
      this.#slots.set(key, { id: h.id, flags, parts: [], size: 0, dead: true }); // the partial is dropped
      return { kind: "error", header, code };
    };
    if (s?.dead) return refuse(4400);
    if (s && s.flags !== flags) return refuse(4400);
    if ((s?.size ?? 0) + payload.length > this.maxMsg) return refuse(4413);
    if (!s && !more) return { kind: "deliver", header, data: payload };
    if (!s) this.#slots.set(key, (s = { id: h.id, flags, parts: [], size: 0 }));
    s.parts.push(payload);
    s.size += payload.length;
    if (more) return { kind: "pending" };
    this.#slots.delete(key);
    const data = new Uint8Array(s.size);
    let at = 0;
    for (const p of s.parts) {
      data.set(p, at);
      at += p.length;
    }
    return { kind: "deliver", header, data };
  }
}
