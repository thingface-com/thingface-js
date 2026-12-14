/**
 * A WebSocket server of RFC 6455, only what the simulator needs, with no dependency: the handshake, binary and text
 * messages (fragmented or not), ping, pong and close. A text message, which devui-web.1 does not use, closes with 1003
 * (§11 of the spec).
 */

import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
/** The biggest message taken: the 64 KiB of a message and its header, with room (§12.1). */
const MAX_MESSAGE = 70 * 1024;

export interface WsHandlers {
  binary(data: Uint8Array): void;
  text(data: string): void;
  close(code: number): void;
}

export class WsConn {
  #sock: Duplex;
  #buf: Buffer = Buffer.alloc(0);
  #frag: { op: number; parts: Buffer[]; size: number } | null = null;
  #closed = false;
  #h: WsHandlers | null = null;

  constructor(sock: Duplex) {
    this.#sock = sock;
    sock.on("data", (d: Buffer) => this.#read(d));
    sock.on("close", () => this.#gone(1006));
    sock.on("error", () => this.#gone(1006));
  }

  get open(): boolean {
    return !this.#closed;
  }

  listen(h: WsHandlers): void {
    this.#h = h;
  }

  send(data: Uint8Array): void {
    if (this.#closed) return;
    this.#write(2, Buffer.from(data.buffer, data.byteOffset, data.byteLength));
  }

  /** Close with a code (1000 by default); `drop` cuts the TCP without a close frame (the tab sees 1006). */
  close(code = 1000, drop = false): void {
    if (this.#closed) return;
    if (!drop) {
      const p = Buffer.alloc(2);
      p.writeUInt16BE(code, 0);
      this.#write(8, p);
      this.#sock.end();
    } else this.#sock.destroy();
    this.#gone(drop ? 1006 : code);
  }

  #gone(code: number): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#h?.close(code);
  }

  #write(op: number, payload: Buffer): void {
    const n = payload.length;
    const head = n < 126 ? Buffer.from([0x80 | op, n]) :
      n < 65536 ? Buffer.from([0x80 | op, 126, n >> 8, n & 0xff]) :
      Buffer.concat([Buffer.from([0x80 | op, 127]), u64be(n)]);
    this.#sock.write(Buffer.concat([head, payload]));
  }

  #read(d: Buffer): void {
    if (this.#closed) return; // after the close, nothing more of the tab is read (RFC 6455 §5.5.1)
    this.#buf = this.#buf.length ? Buffer.concat([this.#buf, d]) : d;
    for (;;) {
      const b = this.#buf;
      if (b.length < 2) return;
      const fin = (b[0] as number) & 0x80;
      const op = (b[0] as number) & 0x0f;
      const masked = (b[1] as number) & 0x80;
      let len = (b[1] as number) & 0x7f;
      let at = 2;
      if (len === 126) {
        if (b.length < 4) return;
        len = b.readUInt16BE(2);
        at = 4;
      } else if (len === 127) {
        if (b.length < 10) return;
        const big = b.readBigUInt64BE(2);
        if (big > BigInt(MAX_MESSAGE)) return this.close(1009);
        len = Number(big);
        at = 10;
      }
      if (!masked) return this.close(1002); // a client's frame is always masked (RFC 6455 §5.1)
      // a control frame is never fragmented and carries at most 125 B (RFC 6455 §5.5); the reserved bits are 0 (§5.2)
      if ((op >= 8 && (!fin || len > 125)) || ((b[0] as number) & 0x70) !== 0) return this.close(1002);
      if (len > MAX_MESSAGE) return this.close(1009);
      if (b.length < at + 4 + len) return;
      const mask = b.subarray(at, at + 4);
      const payload = Buffer.from(b.subarray(at + 4, at + 4 + len));
      for (let i = 0; i < payload.length; i++) payload[i] = (payload[i] as number) ^ (mask[i & 3] as number);
      this.#buf = b.subarray(at + 4 + len);
      this.#frame(fin !== 0, op, payload);
      if (this.#closed) return;
    }
  }

  #frame(fin: boolean, op: number, payload: Buffer): void {
    if (op === 8) {
      // the close's code: none (1000 back), or one that may go on the wire (RFC 6455 §7.4); else 1002
      if (payload.length === 0) return this.close(1000);
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 0;
      const valid = (code >= 1000 && code <= 1011 && code !== 1004 && code !== 1005 && code !== 1006) || (code >= 3000 && code <= 4999);
      return this.close(valid ? code : 1002);
    }
    if (op === 9) return this.#write(10, payload);
    if (op === 10) return;
    if (op === 0) {
      const f = this.#frag;
      if (!f) return this.close(1002);
      f.parts.push(payload);
      f.size += payload.length;
      if (f.size > MAX_MESSAGE) return this.close(1009);
      if (!fin) return;
      this.#frag = null;
      return this.#message(f.op, Buffer.concat(f.parts));
    }
    if (op !== 1 && op !== 2) return this.close(1002);
    if (this.#frag) return this.close(1002); // a new message in the middle of a fragmented one (RFC 6455 §5.4)
    if (!fin) {
      this.#frag = { op, parts: [payload], size: payload.length };
      return;
    }
    this.#message(op, payload);
  }

  #message(op: number, payload: Buffer): void {
    if (op === 1) this.#h?.text(payload.toString("utf8"));
    else this.#h?.binary(new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength));
  }
}

function u64be(n: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n), 0);
  return b;
}

/** The upgrade's answer (101), with the subprotocol; null when the request is not a WebSocket of version 13. */
export function accept(req: IncomingMessage, sock: Duplex, protocol: string): WsConn | null {
  const key = req.headers["sec-websocket-key"];
  if (typeof key !== "string" || req.headers["sec-websocket-version"] !== "13") return null;
  const accepted = createHash("sha1").update(key + GUID).digest("base64");
  sock.write(
    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accepted}\r\nSec-WebSocket-Protocol: ${protocol}\r\n\r\n`,
  );
  return new WsConn(sock);
}

/** The upgrade refused with an HTTP status: the tab sees 1006 (§12.1). */
export function refuseUpgrade(sock: Duplex, status: number, text: string): void {
  sock.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}
