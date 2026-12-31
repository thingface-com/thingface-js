// A page of a schema against a board, with no network: the simulator's board (sim/schema.ts) behind the fake relay of fake.ts.
// The clock is the test's (mock.timers).

import { mock } from "node:test";
import { connect, type ConnectOptions, type Device, type ThingOptions } from "../src/v1.ts";
import { open } from "../src/thing.ts";
import { bind } from "../src/bind.ts";
import { Engine } from "../src/contract.ts";
import type { Schema } from "../src/schema.ts";
import { Publisher } from "../sim/contract.ts";
import { Board } from "../sim/schema.ts";
import { FakeWS, last, opts, tlvs, u16, u64, u8, utf8 } from "./fake.ts";
import type { Json } from "./canon.ts";

export const DATA = 0x20, TEXT = 4, REQUEST = 0x20, REPLY = 0x40, STATE = 0x10;
export const flush = async (): Promise<void> => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};
export const advance = async (ms: number): Promise<void> => {
  for (let left = ms; left > 0; left -= 50) {
    mock.timers.tick(Math.min(50, left));
    await flush();
  }
};

type Role = "owner" | "operator" | "reader";
const ROLE = { owner: 1, operator: 2, reader: 3 };

/** What the page sent to the board: binary, or a JSON. */
export interface Sent { id: number; request: boolean; bytes: Uint8Array; json: unknown }

export class Rig {
  board: Board | null = null;
  role: Role = "owner";
  canSend: boolean | null = null;
  online = true;
  kept: { data: Uint8Array; flags: number; at: number } | null = null;
  /** The next requests get no answer; the board does not even see them. */
  deaf = false;
  /** The answers of the board are lost on the way. */
  mute = false;
  /** Takes a message in place of the board. */
  got: ((m: Sent) => void) | null = null;
  readonly sent: Sent[] = [];
  /** `WANT_STATE` frames. */
  wants = 0;
  #id = 100;
  #devices: Device[] = [];

  constructor() {
    const rig = this;
    FakeWS.greet = (ws) => ws.push(0x70, 0, 1, rig.welcome());
    this.WS = class extends FakeWS {
      override send(d: Uint8Array): void {
        super.send(d);
        rig.#in(d.slice());
      }
    };
  }
  readonly WS: typeof FakeWS;

  welcome(): Uint8Array {
    const parts: [number, Uint8Array][] = [[0x60, u8(ROLE[this.role])], [0x77, u8(Number(this.canSend ?? (this.role !== "reader" || !!this.board?.readers)))],
      [0x61, new Uint8Array(8)], [0x78, u8(Number(this.online))]];
    if (this.kept) parts.push([0x7e, this.kept.data], [0x7d, u64(this.kept.at)], [0x7f, u8(this.kept.flags)]);
    return tlvs(...parts);
  }

  /** The board's program. */
  firmware(schema: Schema, version?: number): Board {
    this.board?.stop();
    return (this.board = new Board(schema, version, {
      publisher: (c, v) => new Publisher(c, v, (b, whole) => {
        if (!this.online || !FakeWS.all.length || last().readyState !== 1) return false;
        this.push(b, whole ? STATE : 0);
        return true;
      }),
      emit: (b) => this.push(b),
      log: () => {},
    }));
  }

  push(b: Uint8Array, flags = 0, id = ++this.#id): void {
    if (last().readyState === 1) last().push(DATA, flags, id, b);
  }
  json(m: unknown, state = false): void {
    this.push(utf8(JSON.stringify(m)), TEXT | (state ? STATE : 0));
  }
  reply(id: number, m: unknown): void {
    if (m instanceof Uint8Array) this.push(m, REPLY, id);
    else this.push(utf8(JSON.stringify(m)), REPLY | TEXT, id);
  }
  /** The board left the cloud, or came back. */
  power(on: boolean): void {
    this.online = on;
    last().push(0x71, 0, ++this.#id, tlvs([0x7a, u8(1)], [0x78, u8(Number(on))]));
    if (on) this.board?.restart();
  }

  #in(f: Uint8Array): void {
    if (f[0] === 0x76) return void (this.wants++, queueMicrotask(() => this.#whole()));
    if (f[0] !== DATA) return;
    const flags = f[1] as number;
    const id = new DataView(f.buffer).getUint32(4, true);
    const bytes = f.slice(8);
    const m: Sent = { id, request: !!(flags & REQUEST), bytes, json: flags & TEXT ? JSON.parse(new TextDecoder().decode(bytes)) : undefined };
    this.sent.push(m);
    if (this.deaf) return;
    queueMicrotask(() => {
      if (this.got) return this.got(m);
      if (bytes.length === 1 && bytes[0] === 0xdf) return this.#whole();
      this.board?.take(bytes, { id: "00", role: this.role }, (b) => this.mute || this.reply(id, b));
    });
  }
  #whole(): void {
    this.board?.loop();
    this.publisher?.whole();
  }
  get publisher(): Publisher | null {
    return this.board?.publisher ?? null;
  }

  options(o: ThingOptions = {}): ConnectOptions {
    return opts({
      welcomeMs: 1000, WebSocket: this.WS, contractModule: async () => ({ Engine }), thingModule: async () => ({ open }), bindModule: async () => ({ bind }),
      fetch: async () => ({ ok: false, status: 404, headers: { get: () => null }, json: async () => null }), ...o,
    } as ConnectOptions);
  }
  /** The page: `connect(schema)`, as it writes. */
  async page<T = Json>(schema: object, o: ThingOptions = {}): Promise<T> {
    const p = connect(schema as { __thing?: T }, this.options(o));
    await flush();
    mock.timers.tick(0);
    await flush();
    const t = await p;
    const dev = (t as { tf?: Device }).tf;
    if (dev) this.#devices.push(dev);
    this.#whole(); // someone opened the page
    await flush();
    return t;
  }
  close(): void {
    this.board?.stop();
    for (const d of this.#devices) d.close();
    FakeWS.greet = null;
  }
}
export const error = (code: number): Uint8Array => tlvs([0x72, u16(code)]);
