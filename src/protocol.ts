/**
 * devui.1 wire format: frame header and TLVs (spec: thingface-hub/docs/protocol/devui-1.md, §3 and §4).
 * The browser leg (devui-web.1) uses the same frame, with `device` in the place of `session`.
 */

export const HDR_SIZE = 8;

export interface Header {
  type: number;
  flags: number;
  /** `session` on the device leg; `device` on the browser leg. */
  session: number;
  id: number;
}

export interface Tlv {
  type: number;
  value: Uint8Array;
}

/** Splits a frame into header and payload; null when shorter than 8 bytes. */
export function decodeHeader(buf: Uint8Array): { header: Header; payload: Uint8Array } | null {
  if (buf.length < HDR_SIZE) return null;
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return {
    header: {
      type: v.getUint8(0),
      flags: v.getUint8(1),
      session: v.getUint16(2, true),
      id: v.getUint32(4, true),
    },
    payload: buf.subarray(HDR_SIZE),
  };
}

export function encodeHeader(h: Header): Uint8Array {
  const out = new Uint8Array(HDR_SIZE);
  const v = new DataView(out.buffer);
  v.setUint8(0, h.type);
  v.setUint8(1, h.flags);
  v.setUint16(2, h.session, true);
  v.setUint32(4, h.id, true);
  return out;
}

/** Every TLV of a payload, unknown ones included; null when the payload ends inside a TLV. */
export function parseTlvs(payload: Uint8Array): Tlv[] | null {
  const out: Tlv[] = [];
  let at = 0;
  while (at < payload.length) {
    if (payload.length - at < 3) return null;
    const type = payload[at] as number;
    const len = (payload[at + 1] as number) | ((payload[at + 2] as number) << 8);
    if (len > payload.length - at - 3) return null;
    out.push({ type, value: payload.subarray(at + 3, at + 3 + len) });
    at += 3 + len;
  }
  return out;
}

/** One TLV, ready to append to a payload. */
export function encodeTlv(type: number, value: Uint8Array): Uint8Array {
  if (value.length > 0xffff) throw new RangeError("TLV value longer than 65535 bytes");
  const out = new Uint8Array(3 + value.length);
  out[0] = type;
  out[1] = value.length & 0xff;
  out[2] = value.length >> 8;
  out.set(value, 3);
  return out;
}
