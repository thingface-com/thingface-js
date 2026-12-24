// A fake relay for the page's side: a WebSocket that records what the lib sends and pushes frames of the relay.

import assert from "node:assert/strict";
import type { ConnectOptions, WebSocketLike } from "../src/v1.ts";
import { decodeHeader, encodeHeader, encodeTlv } from "../src/protocol.ts";

export class FakeWS implements WebSocketLike {
  static all: FakeWS[] = [];
  binaryType = "blob";
  readyState = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason?: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  sent: Uint8Array[] = [];
  closedWith: number | null = null;
  readonly url: string;
  readonly protocol: string;
  constructor(url: string, protocol: string) {
    this.url = url;
    this.protocol = protocol;
    FakeWS.all.push(this);
    setTimeout(() => {
      if (FakeWS.refuse) {
        this.drop(1006);
        return;
      }
      this.readyState = 1;
      this.onopen?.({});
      FakeWS.greet?.(this);
      if (FakeWS.dropAfterOpen) this.drop(4429); // opens, then the relay closes it at once
    }, FakeWS.openDelay);
  }
  /** How long a new socket takes to open (ms). */
  static openDelay = 0;
  static dropAfterOpen = false;
  /** What the relay sends right after the open (the WELCOME of the F1); null: nothing, as the relay of the F0. */
  static greet: ((ws: FakeWS) => void) | null = null;
  static refuse = false;
  send(d: Uint8Array): void {
    this.sent.push(d.slice());
  }
  close(code?: number): void {
    this.closedWith = code ?? 1000;
  }
  /** A frame from the relay. */
  push(type: number, flags: number, id: number, payload: Uint8Array = new Uint8Array(0), device = 0): void {
    const f = new Uint8Array(8 + payload.length);
    f.set(encodeHeader({ type, flags, session: device, id }), 0);
    f.set(payload, 8);
    this.onmessage?.({ data: f.buffer });
  }
  drop(code: number, reason = ""): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
  frames() {
    return this.sent.map((b) => {
      const f = decodeHeader(b);
      assert.ok(f);
      return { ...f.header, payload: new TextDecoder().decode(f.payload) };
    });
  }
}

export const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
export const u16 = (n: number) => new Uint8Array([n & 0xff, n >> 8]);
export const u32 = (n: number) => new Uint8Array(new Uint32Array([n]).buffer);
export const opts = (o: Partial<ConnectOptions> = {}): ConnectOptions => ({
  device: "abc",
  token: "dev",
  url: "ws://x/_devui/ws",
  WebSocket: FakeWS,
  random: () => 0,
  welcomeMs: 0, // a relay of the F0: no WELCOME
  ...o,
});
export const last = () => FakeWS.all[FakeWS.all.length - 1] as FakeWS;
export const ack = (ws: FakeWS, id: number, level: number) => ws.push(0x21, 0, id, encodeTlv(0x71, new Uint8Array([level])));
export const err = (ws: FakeWS, id: number, code: number, retry?: number) => {
  const parts = [encodeTlv(0x72, u16(code))];
  if (retry !== undefined) parts.push(encodeTlv(0x73, u32(retry)));
  ws.push(0x7f, 0, id, new Uint8Array(parts.flatMap((p) => [...p])));
};

export const u8 = (n: number) => new Uint8Array([n]);
export const u64 = (n: number) => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(n), true);
  return b;
};
export const utf8 = (s: string) => new TextEncoder().encode(s);
/** A TLV payload from [type, value] pairs, in order. */
export const tlvs = (...ts: [number, Uint8Array][]) =>
  new Uint8Array(ts.flatMap(([t, v]) => [...encodeTlv(t, v)]));
