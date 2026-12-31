/**
 * The simulator of the lib (F3 T14.6; scope §7.5, §12.4, D25): the cloud and the device, on the developer's machine,
 * with no board and no cloud. The bundle talks to it through the same contract the portal gives it (devui-1.md §12.1):
 *
 * - the portal's page, at http://127.0.0.1:<port>/, frames the bundle and gives it the MessageChannel port
 *   (`devui:hello`, `devui:port`, `devui:token`, `devui:storage`, `devui:closed`, `devui:presence`), with a panel of the device;
 * - the label's origin, http://localhost:<port>/, serves the bundle under `/_t/<credential>/` (an absolute path does
 *   not open, as in the cloud), in an opaque origin (CSP `sandbox` without `allow-same-origin`), the lib at
 *   `/_devui/v1.js`, ThingFace's own style sheets and fonts at `/_devui/lib/thingface-ui@<version>/`, `/_devui/env`,
 *   `POST /_devui/ticket` and the WebSocket `/_devui/ws` (devui-web.1);
 * - the relay checks every frame of the tab in the order of §3.4 (sim/wire.ts) and refuses what is out of the
 *   protocol with the code and a sentence saying why; the device is a script of the developer (`SimDevice`).
 *
 * Not simulated: an app's page with several devices (§13d), the plan's quotas (4429), the bundle's signature, and the
 * ids of a real account. Nothing here talks to a board or to the cloud.
 */

import { createHash, randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, watch, type FSWatcher } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Contract } from "../src/v1.ts";
import type { Schema } from "../src/schema.ts";
import { history, Publisher, type SimContract } from "./contract.ts";
import { Board, demo, type SimThing } from "./schema.ts";
import { CloudPhone, type DeviceAlarms, type NotifyOptions, type NotifyResult, type PhoneEvent, type Role, type SimAlarm, type SimNotice } from "./cloud-phone.ts";
import type { PhoneFeature, PhoneFeatures } from "./portal-phone.js";
import { errorFrame, F, frame, T, TabReceiver, TLV, tlvs, u16, u32, u64, u8, utf8 } from "./wire.ts";
import { accept, refuseUpgrade, type WsConn } from "./ws.ts";

export type { AlarmsResult, DeviceAlarms, NotifyOptions, NotifyResult, PhoneEvent, Role, SimAlarm, SimNotice } from "./cloud-phone.ts";

/** What the device's script gets with each message of a tab. */
export interface DeviceMeta {
  /** The tab's session on the device (1, 2, ...). */
  session: number;
  /** The tab asked for an answer (`s.request`): `reply`, or the handler's return value, answers it. */
  request: boolean;
  /** The user of the tab: the pseudonym (USER_PSEUDONYM, 8 B in hex) and the role (D19). */
  user: { id: string; role: Role };
  /** Answers a request (DATA with REPLY, the request's id); once. */
  reply(data: unknown): void;
}

export interface SessionInfo {
  session: number;
  user: { id: string; role: Role };
}

/** The simulated device, as its script sees it (the SDK's devui_* calls, in JS). */
export interface SimDevice {
  readonly online: boolean;
  /** The sessions open (one per tab). */
  readonly sessions: readonly number[];
  on(ev: "message", fn: (data: unknown, meta: DeviceMeta) => unknown): void;
  on(ev: "open" | "close", fn: (s: SessionInfo) => void): void;
  /** What happened on the person's phone: an alarm of this device's list, an alert of it, a call for help (from the panel, or
   * `sim.alarm()`, `sim.alert()` and `sim.sos()`). Offline, the device misses it. */
  on(ev: "phone", fn: (e: PhoneEvent) => void): void;
  /** To every tab (broadcast), or to one `session`; `state: true` marks it as state (D20: `lastKnown`). An object
   * goes as JSON text, a string as text, an ArrayBuffer or Uint8Array as binary. Throws past MAX_TX_MSG. */
  send(data: unknown, opts?: { state?: boolean; session?: number }): void;
  /** The device's connection to the cloud: offline, the tabs see `offline` and their sends fail with OFFLINE. */
  setOnline(on: boolean, reason?: number): void;
  /** A notice, or an alert, on the pretend phone (`devui_notify`), with the cloud's limits. Throws only for a text, a kind or a
   * route out of the rules. */
  notify(text: string, opts?: NotifyOptions): NotifyResult;
  /** This device's list of alarms on the phones, apart from the page's. */
  readonly alarms: DeviceAlarms;
  log(...args: unknown[]): void;
  /** The firmware uses a binary contract (contrato-1.md, P95): `contract` is the module `devui contract gen` made for the
   * page, and `publish(state)` of what it gives is the SDK's. `version`: the newest of the module by default. The screen
   * goes by the contract's rates, and the samples of its history are kept in memory for the page's `history()`. */
  contract(contract: Contract, opts?: { version?: number }): SimContract;
  /** The firmware uses a schema (contrato-2.md): `schema` is the module `devui schema gen` made for the page (casa.js), and what
   * comes is the program's `thing`, with the names of the firmware: `thing.state` (the variables), `thing.on`, `thing.ui` and
   * `thing.done`. `version`: the newest of the module by default. */
  thing(schema: object, opts?: { version?: number }): SimThing;
}

export type DeviceScript = (device: SimDevice) => void | Promise<void>;

export interface SimOptions {
  /** The bundle's folder (with index.html). */
  bundle: string;
  /** The device's script: a module path (its default export) or the function; none, an echo device. */
  device?: string | DeviceScript;
  /** The module of a schema (casa.js), for a board with no script: it takes every change, answers ok to every action, and the
   * numbers nobody sets go up and down. */
  schema?: string;
  /** 8787 by default; 0 takes a free one. */
  port?: number;
  role?: Role;
  /** The device starts online (default true). */
  online?: boolean;
  /** The device's MAX_RX_FRAME, MAX_RX_MSG and MAX_TX_MSG (§7.4): 1,024, 4,096 and 65,536 B by default. */
  maxFrame?: number;
  maxMsg?: number;
  maxTxMsg?: number;
  /** How many tabs the device takes (§7.4 `MAX_SESSIONS`): 4. */
  sessions?: number;
  /** The pretend phone's features, those the product would declare, and their states (`{ alarm: "ask" }`); none, no phone, as
   * in the portal. */
  phone?: PhoneFeatures;
  /** The frame reloads when the bundle changes (default true); false sends only the EVENT `update`. */
  reload?: boolean;
  /** No log on the console. */
  quiet?: boolean;
}

export interface LogEntry {
  at: number;
  /** in: tab → device; out: device → tab; refused: out of the protocol, refused; portal: the frame's port; info. */
  kind: "in" | "out" | "refused" | "portal" | "info";
  text: string;
  code?: number;
}

/** The user's preferences the portal hands the page (T22.4): with the token and, on each change, as `devui:user`. */
export interface UserPrefs {
  locale: string;
  theme: string;
  /** An IANA time zone. */
  time_zone: string;
}

export interface Simulator {
  /** The portal's page: open it in the browser. */
  readonly portal: string;
  /** The label's origin and the bundle's address in it. */
  readonly label: string;
  readonly frameUrl: string;
  readonly device: SimDevice;
  readonly log: readonly LogEntry[];
  role: Role;
  onLog(fn: (e: LogEntry) => void): () => void;
  /** Changes the user's role: the tabs close with 4403 (revoked) and the portal mounts the frame again (§12.1). */
  setRole(role: Role): void;
  /** Cuts every tab's connection with no close frame (1006): the lib takes a new ticket and comes back. */
  drop(): void;
  /** The preferences the portal hands the page (default `pt-BR`, `dark`, `America/Sao_Paulo`). */
  readonly user: UserPrefs;
  /** Changes them (only the fields given): the next token brings them, and the portal's page sends the frame a
   * `devui:user` with the three at once, as the portal does on a change (T22.4). From the panel, or
   * `POST /_sim/control {"op":"user","time_zone":"Europe/Lisbon"}`. Not checked: a value out of shape goes as it is, so
   * the page's lib can be seen keeping the one before. */
  setUser(p: Partial<UserPrefs>): void;
  /** The pretend phone: the declared features and their states, the alarms of the page's list and of the device's, and the notices
   * and alerts on its screen, the newest first. */
  readonly phone: { readonly features: PhoneFeatures; readonly alarms: readonly SimAlarm[]; readonly notices: readonly SimNotice[] };
  /** Changes them (only the ones given; null: no longer declared), as the person in the app's settings, or ThingFace
   * (`suspended`). Without `alarm` granted, the phone loses its alarms. From the panel, or
   * `POST /_sim/control {"op":"phone","features":{"alarm":"granted"}}`. */
  setPhone(features: { [F in PhoneFeature]?: PhoneFeatures[F] | null }): void;
  /** The alarm `id` rings, is stopped or snoozed for 10 min on the phone; the device's script hears it (`device.on("phone")`)
   * when it is of the device's own list. `source` (`"ui"` or `"device"`) chooses when both lists have the id. Throws for one
   * that is not there, and for a stop or a snooze of one that is not ringing. From the panel, or
   * `POST /_sim/control {"op":"alarm","action":"ring","id":"…"}`. */
  alarm(action: "ring" | "stop" | "snooze", id: string, source?: SimAlarm["source"]): void;
  /** The person touches the notice of this `kind` (0 by default; the portal's page goes to its screen), or takes it away. Or
   * `POST /_sim/control {"op":"notice","action":"open","kind":0}`. */
  notice(action: "open" | "dismiss", kind?: number): void;
  /** The person stops the alert of this `kind`, or opens its screen, which stops it too; the device's script hears it. Or
   * `POST /_sim/control {"op":"alert","action":"stop","kind":0}`. */
  alert(action: "stop" | "open", kind?: number): void;
  /** Somebody calls for help in the app's screen, or ends the call; the device's script hears it. With `sos` granted only. Or
   * `POST /_sim/control {"op":"sos","on":true}`. */
  sos(on: boolean): void;
  close(): Promise<void>;
}

const ROLE_CODE: Record<Role, number> = { owner: 1, operator: 2, reader: 3 };
const TOKEN_LIFE_MS = 300_000;
const TICKET_LIFE_MS = 30_000;
const PING_INTERVAL_S = 30;
const PONG_TIMEOUT_S = 75;
/** The development secret of the F0's path (`#t=sim` in the page's address, outside the portal). */
export const DEV_SECRET = "sim";
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};
/** The bundle's CSP in the cloud ends with this sandbox, without allow-same-origin (decision of 16/10, §12.1) and,
 * since the decision of 30/10 (Q8, F3 T14.7), without allow-popups: the lib asks the portal (`devui:link`). */
const SANDBOX = "sandbox allow-scripts allow-forms allow-downloads allow-modals";
const here = fileURLToPath(new URL(".", import.meta.url));

/** The file of `/_devui/lib/<name>@<version>/<file>`, as the cloud serves it: from sim/lib, by the exact version or by the
 * major alone (`thingface-ui@1`: the newest 1.x.y here). Null: not here. */
export function libFile(path: string, dir = join(here, "lib")): string | null {
  const m = /^\/_devui\/lib\/([a-z0-9][a-z0-9.-]*)@(\d+(?:\.\d+\.\d+)?)\/([A-Za-z0-9][A-Za-z0-9._-]*)$/.exec(path);
  if (!m || !existsSync(dir)) return null;
  const [, name, version, file] = m as unknown as [string, string, string, string];
  let folder = `${name}@${version}`;
  if (!version.includes(".")) {
    const n = (f: string) => f.slice(name.length + 1).split(".").map(Number) as [number, number, number];
    const all = readdirSync(dir).filter((f) => f.startsWith(`${folder}.`)).sort((a, b) => n(b)[1] - n(a)[1] || n(b)[2] - n(a)[2]);
    if (all[0] === undefined) return null;
    folder = all[0];
  }
  // the exact name, as in the cloud: the disk of Windows and macOS takes any case
  return readdirSync(dir).includes(folder) && readdirSync(join(dir, folder)).includes(file) ? join(dir, folder, file) : null;
}

interface TokenRec {
  token: string;
  sub: string;
  sid: string;
  role: Role;
  exp: number;
  revoked: boolean;
}

interface Tab {
  ws: WsConn;
  rx: TabReceiver;
  /** 0: no session on the device (above MAX_SESSIONS): its DATA gets 4404. */
  session: number;
  user: { id: string; role: Role };
  sid: string;
  nextId: number;
  lastRx: number;
  /** When the channel's token expires; null on the F0's path. */
  texp: number | null;
}

export async function startSimulator(o: SimOptions): Promise<Simulator> {
  const bundle = resolve(o.bundle);
  if (!existsSync(join(bundle, "index.html"))) throw new Error(`${bundle} não tem index.html: aponte para a pasta do bundle`);
  const maxFrame = o.maxFrame ?? 1024;
  const maxMsg = o.maxMsg ?? 4096;
  const maxTxMsg = o.maxTxMsg ?? 65536;
  const maxSessions = o.sessions ?? 4;
  const reload = o.reload ?? true;
  const lib = await libSource("v1");
  const contractLib = await libSource("contract");
  const thingLib = await libSource("thing");
  const bindLib = await libSource("bind");
  const phoneLib = await libSource("phone");
  let publisher: Publisher | null = null;
  let board: Board | null = null;
  const cred = `sim.${randomBytes(6).toString("hex")}`;
  const log: LogEntry[] = [];
  const logFns = new Set<(e: LogEntry) => void>();
  const sse = new Set<ServerResponse>();
  const tokens = new Map<string, TokenRec>();
  const tickets = new Map<string, { rec: TokenRec; exp: number; used: boolean }>();
  const tabs = new Set<Tab>();
  const sid = randomBytes(8).toString("hex");
  const sub = randomBytes(8).toString("hex");
  let role: Role = o.role ?? "owner";
  let prefs: UserPrefs = { locale: "pt-BR", theme: "dark", time_zone: "America/Sao_Paulo" };
  let online = o.online ?? true;
  let since = Date.now();
  let offReason: number | null = null;
  let lastState: { data: Uint8Array; flags: number; at: number } | null = null;
  let hash = bundleHash(bundle);
  const handlers = { message: new Set<(d: unknown, m: DeviceMeta) => unknown>(), open: new Set<(s: SessionInfo) => void>(), close: new Set<(s: SessionInfo) => void>(), phone: new Set<(e: PhoneEvent) => void>() };

  const say = (kind: LogEntry["kind"], text: string, code?: number): void => {
    const e: LogEntry = code === undefined ? { at: Date.now(), kind, text } : { at: Date.now(), kind, text, code };
    log.push(e);
    if (log.length > 2000) log.shift();
    if (!o.quiet) {
      const t = new Date(e.at).toISOString().slice(11, 23);
      const tag = { in: "aba→disp", out: "disp→aba", refused: "RECUSADO", portal: "porta", info: "info" }[kind];
      (kind === "refused" ? console.error : console.log)(`${t} ${tag.padEnd(8)} ${code !== undefined ? `${code} ` : ""}${text}`);
    }
    for (const fn of logFns) fn(e);
    push("log", e);
  };
  const push = (event: string, data: unknown): void => {
    const s = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const r of sse) r.write(s);
  };
  const status = () => ({ online, role, user: prefs, tabs: [...tabs].map((t) => ({ session: t.session, role: t.user.role })), hash, maxFrame, maxMsg, alarms: phone.alarms, notices: phone.notices, help: phone.help });
  const phone = new CloudPhone({
    log: (kind, text, code) => say(kind, text, code),
    changed: () => push("status", status()),
    online: () => online,
    user: () => ({ id: sub, role }),
    event: (e) => {
      for (const fn of handlers.phone) {
        try {
          fn({ ...e });
        } catch (x) {
          say("info", `[dispositivo] erro no tratador de phone: ${String(x)}`);
        }
      }
    },
  });

  // The device, as its script sees it.

  const openSessions = (): Tab[] => [...tabs].filter((t) => t.session > 0);
  const toTab = (t: Tab, flags: number, body: Uint8Array, id?: number): void => {
    t.ws.send(frame(T.DATA, flags, id ?? t.nextId++, body));
  };
  const encode = (data: unknown): { body: Uint8Array; text: boolean } => {
    if (data instanceof ArrayBuffer) return { body: new Uint8Array(data), text: false };
    if (ArrayBuffer.isView(data)) return { body: new Uint8Array(data.buffer, data.byteOffset, data.byteLength), text: false };
    const s = typeof data === "string" ? data : JSON.stringify(data);
    if (typeof s !== "string") throw new TypeError("devui-sim: o dispositivo só manda objeto (JSON), texto ou bytes");
    return { body: utf8(s), text: true };
  };
  const device: SimDevice = {
    get online() {
      return online;
    },
    get sessions() {
      return openSessions().map((t) => t.session);
    },
    on(ev: string, fn: never) {
      (handlers as Record<string, Set<unknown>>)[ev]?.add(fn);
    },
    send(data, opts = {}) {
      if (!online) throw new Error("devui-sim: o dispositivo está offline (setOnline(false)): nada sai dele");
      const { body, text } = encode(data);
      if (body.length > maxTxMsg) {
        throw new RangeError(`devui-sim: mensagem do dispositivo de ${body.length} B acima do MAX_TX_MSG (${maxTxMsg} B; §7.4)`);
      }
      const flags = (text ? F.TEXT : 0) | (opts.state ? F.STATE : 0);
      if (opts.state && opts.session === undefined) lastState = { data: body.slice(), flags, at: Date.now() };
      const to = openSessions().filter((t) => opts.session === undefined || t.session === opts.session);
      for (const t of to) toTab(t, flags, body);
      say("out", `${opts.session === undefined ? "broadcast" : `sessão ${opts.session}`}${opts.state ? " (STATE)" : ""}: ${show(body, text)}`);
    },
    setOnline(on, reason) {
      if (on === online) return;
      if (!on) for (const t of openSessions()) emit("close", info(t));
      online = on;
      since = Date.now();
      offReason = on ? null : (reason ?? null);
      for (const t of tabs) t.ws.send(presence(t));
      say("info", `dispositivo ${on ? "online" : "offline"}`);
      push("status", status());
      if (on) for (const t of openSessions()) emit("open", info(t));
    },
    thing(schema, opts = {}) {
      board?.stop();
      const b: Board = (board = new Board(schema as Schema, opts.version, {
        publisher: (c, version) => device.contract(c, { version }) as Publisher,
        emit: (x) => {
          if (online) device.send(x);
        },
        log: (text) => say("info", `[dispositivo] ${text}`),
      }));
      return b;
    },
    contract(contract, opts = {}) {
      publisher?.stop();
      const p = (publisher = new Publisher(contract, opts.version, (b, whole) => {
        if (!online || (openSessions().length === 0 && !whole)) return false;
        device.send(b, { state: whole });
        return true;
      }));
      return p;
    },
    notify: (text, opts) => phone.notify(text, opts),
    alarms: phone.device,
    log(...args) {
      say("info", `[dispositivo] ${args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")}`);
    },
  };
  const info = (t: Tab): SessionInfo => ({ session: t.session, user: { ...t.user } });
  const emit = (ev: "open" | "close", s: SessionInfo): void => {
    if (ev === "open") publisher?.whole(); // someone opened the page
    for (const fn of handlers[ev]) {
      try {
        fn(s);
      } catch (e) {
        say("info", `[dispositivo] erro no tratador de ${ev}: ${String(e)}`);
      }
    }
  };

  // The relay's frames.

  const presence = (t: Tab): Uint8Array => {
    const parts: [number, Uint8Array][] = [[TLV.EVENT_KIND, u8(1)], [TLV.PRESENCE, u8(online ? 1 : 0)], [TLV.SINCE_MS, u64(since)]];
    if (!online && offReason !== null) parts.push([TLV.REASON, u16(offReason)]);
    return frame(T.EVENT, 0, t.nextId++, tlvs(...parts));
  };
  const welcome = (t: Tab): Uint8Array => {
    const parts: [number, Uint8Array][] = [
      [TLV.ROLE, u8(ROLE_CODE[t.user.role])],
      [TLV.CAN_SEND, u8(t.user.role === "reader" && !board?.readers ? 0 : 1)],
      [TLV.USER_PSEUDONYM, Buffer.from(t.user.id, "hex")],
      [TLV.PRESENCE, u8(online ? 1 : 0)],
      [TLV.SINCE_MS, u64(since)],
      [TLV.BUNDLE_HASH, Buffer.from(hash, "hex")],
      [TLV.PROTO_RANGE, utf8("1")],
      [TLV.MAX_RX_FRAME, u16(maxFrame)],
      [TLV.MAX_RX_MSG, u32(maxMsg)],
      [TLV.MAX_TX_MSG, u32(maxTxMsg)],
      [TLV.PING_INTERVAL_S, u16(PING_INTERVAL_S)],
      [TLV.PONG_TIMEOUT_S, u16(PONG_TIMEOUT_S)],
      [TLV.SERVER_TIME_MS, u64(Date.now())],
    ];
    if (lastState) {
      parts.push([TLV.LAST_STATE, lastState.data], [TLV.LAST_STATE_AT_MS, u64(lastState.at)], [TLV.LAST_STATE_FLAGS, u8(lastState.flags)]);
    }
    return frame(T.WELCOME, 0, t.nextId++, tlvs(...parts));
  };

  const ack = (t: Tab, id: number, level: number): void => t.ws.send(frame(T.ACK, 0, id, tlvs([TLV.ACK_LEVEL, u8(level)])));

  const onFrame = async (t: Tab, buf: Uint8Array): Promise<void> => {
    t.lastRx = Date.now();
    const v = t.rx.feed(buf);
    switch (v.kind) {
      case "refuse":
        t.ws.send(errorFrame(v.code, v.id));
        say("refused", `${v.why} [${hexOf(buf.subarray(0, 24))}${buf.length > 24 ? "…" : ""}]`, v.code);
        return;
      case "ignore":
        say("info", v.why);
        return;
      case "piece":
        return;
      case "ping":
        t.ws.send(frame(T.PONG, 0, 0));
        return;
      case "want":
        if (publisher) say("in", `sessão ${t.session}: WANT_STATE, o estado completo do contrato`);
        publisher?.whole();
        return;
      case "token": {
        const rec = tokens.get(v.token);
        const why = !rec ? "token que o simulador não emitiu" : rec.revoked ? "token revogado" : Date.now() >= rec.exp ? "token vencido" :
          rec.sid !== t.sid || rec.role !== t.user.role ? "token de outra sessão ou outro papel" : null;
        if (why || !rec) {
          say("refused", `TOKEN inválido (${why}): o relay fecha com 4401 (§12.1)`, 4401);
          t.ws.close(4401);
          return;
        }
        t.texp = rec.exp;
        say("info", `token renovado na sessão ${t.session}`);
        return;
      }
      case "data": {
        const text = (v.flags & F.TEXT) !== 0;
        const request = (v.flags & F.REQUEST) !== 0;
        say("in", `sessão ${t.session}${request ? " (pedido)" : ""}${v.flags & F.ACK_REQ ? " (ack do dispositivo)" : ""}: ${show(v.data, text)}`);
        if (t.session === 0) {
          t.ws.send(errorFrame(4404, v.id));
          say("info", `a aba não tem sessão no dispositivo (mais de ${maxSessions} abas, MAX_SESSIONS): 4404, OFFLINE na lib`, 4404);
          return;
        }
        if (!online) {
          t.ws.send(errorFrame(4503, v.id));
          say("info", "dispositivo offline: 4503 (OFFLINE na lib)", 4503);
          return;
        }
        ack(t, v.id, 1);
        if (publisher && v.flags === 0 && v.data.length === 1 && v.data[0] === 0xdf) {
          say("info", "0xDF: a página pede o estado completo; o SDK atende, e o aplicativo não o vê (contrato-1.md §3)");
          publisher.whole();
          return;
        }
        if (board && t.user.role === "reader" && (text || !board.forReader(v.data))) {
          t.ws.send(errorFrame(4405, v.id));
          say("info", "DATA de leitor que não é uma action com role reader: 4405 (contrato-2.md §4.1)", 4405);
          return;
        }
        if (board && !text) {
          const answer = (b: Uint8Array): void => {
            if (!request || !t.ws.open) return;
            toTab(t, F.REPLY, b, v.id);
            say("out", `resposta à sessão ${t.session}: resultado ${b[1]} (contrato-2.md §4.2)`);
          };
          if (board.take(v.data, t.user, answer)) return;
        }
        const data = text ? parseText(v.data) : v.data.slice().buffer;
        let replied = false;
        const reply = (r: unknown): void => {
          if (!request || replied || !t.ws.open) return;
          replied = true;
          const { body, text: rt } = encode(r);
          if (body.length > maxTxMsg) throw new RangeError(`devui-sim: resposta de ${body.length} B acima do MAX_TX_MSG (${maxTxMsg} B)`);
          toTab(t, F.REPLY | (rt ? F.TEXT : 0), body, v.id);
          say("out", `resposta à sessão ${t.session}: ${show(body, rt)}`);
        };
        const meta: DeviceMeta = { session: t.session, request, user: { ...t.user }, reply };
        for (const fn of handlers.message) {
          try {
            const r = await fn(data, meta);
            if (r !== undefined) reply(r);
          } catch (e) {
            say("info", `[dispositivo] erro no tratador de message: ${String(e)}`);
          }
        }
        if (v.flags & F.ACK_REQ && t.ws.open) ack(t, v.id, 2); // delivered to the callback (D8)
        if (request && !replied) say("info", "pedido sem resposta do dispositivo: a lib dá TIMEOUT");
        return;
      }
    }
  };

  // HTTP: the portal's page and the label's origin.

  const sendText = (res: ServerResponse, status: number, type: string, body: string | Uint8Array, headers: Record<string, string> = {}): void => {
    res.writeHead(status, { "content-type": type, "cache-control": "no-store", ...headers });
    res.end(body);
  };
  const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void =>
    sendText(res, status, "application/json", JSON.stringify(body), headers);
  const readBody = (req: IncomingMessage, cap: number): Promise<string | null> =>
    new Promise((ok) => {
      const parts: Buffer[] = [];
      let n = 0;
      req.on("data", (d: Buffer) => {
        n += d.length;
        if (n <= cap) parts.push(d);
      });
      req.on("end", () => ok(n > cap ? null : Buffer.concat(parts).toString("utf8")));
      req.on("error", () => ok(null));
    });

  const issueToken = (): TokenRec => {
    const b64 = (x: unknown) => Buffer.from(JSON.stringify(x)).toString("base64url");
    const iat = Date.now();
    const claims = { aud: labelOrigin(), sub, dev: "sim", role, sid, grant: role === "owner" ? "owner:sim" : "sim", ten: "sim", iat, exp: iat + TOKEN_LIFE_MS };
    const token = `${b64({ alg: "EdDSA", kid: "sim" })}.${b64(claims)}.${randomBytes(64).toString("base64url")}`;
    const rec: TokenRec = { token, sub, sid, role, exp: claims.exp, revoked: false };
    tokens.set(token, rec);
    return rec;
  };

  let port = 0;
  const portalOrigin = () => `http://127.0.0.1:${port}`;
  const labelOrigin = () => `http://localhost:${port}`;
  const LABEL_HDRS = { "access-control-allow-origin": "*", "cross-origin-resource-policy": "cross-origin" };
  const LABEL_CSP = { ...LABEL_HDRS, "content-security-policy": "default-src 'none'; sandbox" };

  const label = async (req: IncomingMessage, res: ServerResponse, path: string): Promise<void> => {
    if (path === "/_devui/v1.js") return sendText(res, 200, TYPES[".js"] as string, lib, LABEL_HDRS);
    if (path === "/_devui/thing.js") return sendText(res, 200, TYPES[".js"] as string, thingLib, LABEL_HDRS);
    if (path === "/_devui/bind.js") return sendText(res, 200, TYPES[".js"] as string, bindLib, LABEL_HDRS);
    if (path === "/_devui/contract.js") return sendText(res, 200, TYPES[".js"] as string, contractLib, LABEL_HDRS);
    if (path === "/_devui/phone.js") return sendText(res, 200, TYPES[".js"] as string, phoneLib, LABEL_HDRS);
    // a version of the device's contract the page lacks
    const asked = /^\/_devui\/contract\/([0-9a-f]{8})-(\d{1,5})\.json$/.exec(path);
    if (asked) {
      const d = publisher?.contract.versions[asked[2] as string];
      return d?.hash.startsWith(asked[1] as string) ? json(res, 200, { name: publisher?.name, version: Number(asked[2]), ...d }, LABEL_CSP) : json(res, 404, { error: "not_found" }, LABEL_CSP);
    }
    if (path.startsWith("/_devui/lib/")) {
      const f = libFile(path);
      if (f) return sendText(res, 200, TYPES[extname(f)] ?? "text/plain; charset=utf-8", readFileSync(f), LABEL_HDRS);
      say("info", `GET ${path}: 404. O simulador só tem o pacote thingface-ui (${readdirSync(join(here, "lib")).join(", ")}); a nuvem pode ter outros`);
      return sendText(res, 404, "text/plain", "404", LABEL_CSP);
    }
    if (path === "/_devui/env") return json(res, 200, { mode: "cloud", portalOrigins: [portalOrigin()] }, LABEL_CSP);
    if (path === "/_devui/ticket") {
      if (req.method === "OPTIONS") {
        res.writeHead(204, { ...LABEL_CSP, "access-control-allow-methods": "POST", "access-control-allow-headers": "content-type" });
        return void res.end();
      }
      if (req.method !== "POST") return json(res, 405, { error: "method" }, LABEL_CSP);
      const raw = await readBody(req, 4096);
      let body: unknown = null;
      try {
        body = raw === null ? null : JSON.parse(raw);
      } catch {
        // below
      }
      const token = isObj(body) && typeof body["token"] === "string" && Object.keys(body).length === 1 ? body["token"] : null;
      if (token === null) {
        say("refused", "POST /_devui/ticket fora da forma: o corpo é exatamente {\"token\":\"…\"}, até 4 KiB (§12.1)", 400);
        return json(res, 400, { error: "bad_request" }, LABEL_CSP);
      }
      const rec = tokens.get(token);
      if (!rec) return json(res, 401, { error: "token_invalid" }, LABEL_CSP);
      if (Date.now() >= rec.exp) return json(res, 401, { error: "token_expired" }, LABEL_CSP);
      if (rec.revoked) return json(res, 403, { error: "revoked" }, LABEL_CSP);
      const ticket = `${Buffer.from(JSON.stringify({ sub: rec.sub, role: rec.role, n: randomBytes(16).toString("hex") })).toString("base64url")}.${randomBytes(32).toString("base64url")}`;
      tickets.set(ticket, { rec, exp: Date.now() + TICKET_LIFE_MS, used: false });
      return json(res, 200, { ticket, expires_in_s: 30 }, LABEL_CSP);
    }
    const prefix = `/_t/${cred}/`;
    if (path.startsWith(prefix) || path === prefix.slice(0, -1)) {
      let rel = decodeURIComponent(path.slice(prefix.length));
      if (rel === "" || rel.endsWith("/")) rel += "index.html";
      const file = resolve(bundle, rel);
      if ((file === bundle || file.startsWith(bundle + sep)) && existsSync(file) && statSync(file).isFile()) {
        return sendText(res, 200, TYPES[extname(file).toLowerCase()] ?? "application/octet-stream", readFileSync(file), {
          ...LABEL_HDRS,
          "content-security-policy": SANDBOX,
        });
      }
      return sendText(res, 404, "text/plain", "404", LABEL_CSP);
    }
    if (path !== "/favicon.ico") {
      say("info", `GET ${path} no rótulo: 404. Na nuvem os arquivos do bundle só abrem pelo prefixo da credencial (/_t/<credencial>/): use caminhos relativos (§12.1)`);
    }
    return sendText(res, 404, "text/plain", "404", LABEL_CSP);
  };

  const portalPage = async (req: IncomingMessage, res: ServerResponse, path: string): Promise<void> => {
    if (path === "/") {
      const html = readFileSync(join(here, "portal.html"), "utf8")
        .replace("%FRAME%", JSON.stringify(`${labelOrigin()}/_t/${cred}/`))
        .replace("%LABEL%", JSON.stringify(labelOrigin()))
        .replace("%PHONE%", JSON.stringify(phone.features));
      return sendText(res, 200, TYPES[".html"] as string, html);
    }
    if (path === "/favicon.ico") return void res.writeHead(204).end();
    if (path === "/portal.js" || path === "/portal-core.js" || path === "/portal-route.js" || path === "/portal-phone.js") return sendText(res, 200, TYPES[".js"] as string, readFileSync(join(here, path.slice(1))));
    if (path === "/_sim/token" && req.method === "POST") {
      const rec = issueToken();
      return json(res, 200, { token: rec.token, ...prefs });
    }
    if (path === "/_sim/history" && req.method === "POST") {
      let q: unknown = null;
      try {
        q = JSON.parse((await readBody(req, 4096)) ?? "null");
      } catch {
        // below
      }
      if (!isObj(q)) return json(res, 400, { error: "invalido" });
      const a = history(publisher, q);
      return json(res, a.status, a.body);
    }
    if (path === "/_sim/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      res.write(`event: status\ndata: ${JSON.stringify(status())}\n\n`);
      res.write(`event: phone\ndata: ${JSON.stringify(phone.features)}\n\n`);
      for (const e of log.slice(-200)) res.write(`event: log\ndata: ${JSON.stringify(e)}\n\n`);
      sse.add(res);
      req.on("close", () => sse.delete(res));
      return;
    }
    if (path === "/_sim/control" && req.method === "POST") {
      // only the panel's fetch, with a JSON body: a form of another site (text/plain, no preflight) does not drive it
      if (!/^application\/json(;|$)/i.test(String(req.headers["content-type"] ?? ""))) return json(res, 415, { error: "content-type" });
      const raw = await readBody(req, 70 * 1024);
      let c: unknown = null;
      try {
        c = raw === null ? null : JSON.parse(raw);
      } catch {
        // below
      }
      if (!isObj(c)) return json(res, 400, { error: "bad_request" });
      try {
        if (c["op"] === "online") device.setOnline(c["on"] === true);
        else if (c["op"] === "role" && (c["role"] === "owner" || c["role"] === "operator" || c["role"] === "reader")) sim.setRole(c["role"]);
        else if (c["op"] === "drop") sim.drop();
        else if (c["op"] === "user") {
          const p: Partial<UserPrefs> = {};
          for (const k of ["locale", "theme", "time_zone"] as const) if (typeof c[k] === "string") p[k] = c[k];
          sim.setUser(p);
        }
        else if (c["op"] === "phone" && isObj(c["features"])) sim.setPhone(c["features"]);
        else if (c["op"] === "alarm" && (c["action"] === "ring" || c["action"] === "stop" || c["action"] === "snooze") && typeof c["id"] === "string" &&
          (c["source"] === undefined || c["source"] === "ui" || c["source"] === "device")) sim.alarm(c["action"], c["id"], c["source"]);
        else if (c["op"] === "notice" && (c["action"] === "open" || c["action"] === "dismiss") && isKind(c["kind"])) sim.notice(c["action"], c["kind"]);
        else if (c["op"] === "alert" && (c["action"] === "stop" || c["action"] === "open") && isKind(c["kind"])) sim.alert(c["action"], c["kind"]);
        else if (c["op"] === "sos" && typeof c["on"] === "boolean") sim.sos(c["on"]);
        else if (c["op"] === "alarms" && Array.isArray(c["alarms"]) && c["alarms"].every((a) => isObj(a) && typeof a["id"] === "string")) {
          // the page's list, from the portal's page: the whole of it, in the place of the one before
          if (!phone.setUi(c["alarms"] as SimAlarm["alarm"][])) return json(res, 409, { error: "o celular simulado não tem o alarme permitido" });
        }
        else if (c["op"] === "send" && typeof c["text"] === "string") {
          let data: unknown = c["text"];
          try {
            data = JSON.parse(c["text"]);
          } catch {
            // a string
          }
          device.send(data, { state: c["state"] === true });
        } else if (c["op"] === "portal" && typeof c["text"] === "string") {
          say(c["refused"] === true ? "refused" : "portal", c["text"]);
        } else return json(res, 400, { error: "bad_request" });
      } catch (e) {
        return json(res, 409, { error: String(e instanceof Error ? e.message : e) });
      }
      return json(res, 200, status());
    }
    return sendText(res, 404, "text/plain", "404");
  };

  /** The two names of the loopback the simulator answers (the label's and the portal's); any other Host, as a name
   * pointed at 127.0.0.1 by another site (DNS rebinding), gets 403. */
  const hostOf = (req: IncomingMessage): "label" | "portal" | null => {
    const host = (req.headers.host ?? "").replace(/:\d+$/, "");
    return host === "localhost" ? "label" : host === "127.0.0.1" ? "portal" : null;
  };
  const server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0] as string;
    const side = hostOf(req);
    if (!side) {
      say("refused", `pedido com Host ${JSON.stringify(req.headers.host ?? "")}: o simulador só atende localhost e 127.0.0.1 (403)`, 403);
      return sendText(res, 403, "text/plain", "403");
    }
    const go = side === "label" ? label(req, res, path) : portalPage(req, res, path);
    go.catch((e: unknown) => {
      say("info", `erro em ${path}: ${String(e)}`);
      if (!res.headersSent) sendText(res, 500, "text/plain", "500");
    });
  });

  server.on("upgrade", (req, sock) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://x");
    } catch {
      return refuseUpgrade(sock, 400, "Bad Request");
    }
    const protocols = String(req.headers["sec-websocket-protocol"] ?? "").split(",").map((s) => s.trim());
    // the channel opens only on the label's origin, as in the cloud
    if (hostOf(req) !== "label" || url.pathname !== "/_devui/ws" || !protocols.includes("devui-web.1")) {
      say("refused", `upgrade em ${url.pathname} fora da origem do rótulo ou sem o subprotocolo devui-web.1: recusado (403; a aba vê 1006)`);
      return refuseUpgrade(sock, 403, "Forbidden");
    }
    let user: Tab["user"];
    let tsid = sid;
    let texp: number | null = null;
    const t = url.searchParams.get("t") ?? "";
    if (url.searchParams.has("d")) {
      // the F0's path: the development secret in the page's fragment (#t=sim), outside the portal
      if (t !== DEV_SECRET) {
        say("refused", `segredo de desenvolvimento errado (#t=…): o do simulador é "${DEV_SECRET}" (403)`);
        return refuseUpgrade(sock, 403, "Forbidden");
      }
      user = { id: sub, role: "owner" };
    } else {
      const k = tickets.get(t);
      if (!k || k.used || Date.now() >= k.exp || k.rec.revoked) {
        say("refused", `ticket ${!k ? "desconhecido" : k.used ? "já usado (vale uma vez)" : k.rec.revoked ? "de um token revogado" : "vencido (30 s)"}: upgrade recusado (403; a aba vê 1006 e pede outro)`);
        return refuseUpgrade(sock, 403, "Forbidden");
      }
      k.used = true;
      user = { id: k.rec.sub, role: k.rec.role };
      tsid = k.rec.sid;
      texp = k.rec.exp;
    }
    const ws = accept(req, sock, "devui-web.1");
    if (!ws) return refuseUpgrade(sock, 400, "Bad Request");
    const used = new Set(openSessions().map((x) => x.session));
    let session = 0;
    if (used.size < maxSessions) for (session = 1; used.has(session); session++);
    const tab: Tab = { ws, rx: new TabReceiver({ maxFrame, maxMsg }, user.role !== "reader" || !!board?.readers), session, user, sid: tsid, nextId: 1, lastRx: Date.now(), texp };
    tabs.add(tab);
    ws.listen({
      binary: (d) => {
        onFrame(tab, d).catch((e: unknown) => say("info", `erro no quadro da aba: ${String(e)}`));
      },
      text: (s) => {
        say("refused", `mensagem de texto no WebSocket (${JSON.stringify(s.slice(0, 60))}): o devui-web.1 só usa mensagens binárias; o relay fecha com 1003 (§11)`, 1003);
        ws.close(1003);
      },
      close: (code) => {
        tabs.delete(tab);
        if (tab.session > 0 && online) emit("close", info(tab));
        say("info", `aba ${tab.session || "sem sessão"} fechou (${code})`);
        push("status", status());
      },
    });
    ws.send(welcome(tab));
    say("info", `aba aberta: sessão ${session || "nenhuma (MAX_SESSIONS)"}, papel ${user.role}`);
    push("status", status());
    if (session > 0 && online) emit("open", info(tab));
  });

  // keepalive and the token's deadline (§12.1)
  const beat = setInterval(() => {
    const now = Date.now();
    for (const t of tabs) {
      if (now - t.lastRx > PONG_TIMEOUT_S * 1000) {
        say("info", `aba ${t.session} muda por ${PONG_TIMEOUT_S} s: fechada com 1000 (§12.1)`);
        t.ws.close(1000);
      } else if (t.texp !== null && now > t.texp + 60_000) {
        say("info", `aba ${t.session} sem TOKEN renovado até exp + 60 s: fechada com 4401 (§12.1)`, 4401);
        t.ws.close(4401);
      }
    }
  }, 5000);
  beat.unref();

  // a new bundle: EVENT update, and the frame reloads (§7.5)
  let watcher: FSWatcher | null = null;
  let pending: ReturnType<typeof setTimeout> | null = null;
  try {
    watcher = watch(bundle, { recursive: true }, () => {
      if (pending) clearTimeout(pending);
      pending = setTimeout(() => {
        const h = bundleHash(bundle);
        if (h === hash) return;
        hash = h;
        for (const t of tabs) t.ws.send(frame(T.EVENT, 0, t.nextId++, tlvs([TLV.EVENT_KIND, u8(2)], [TLV.BUNDLE_HASH, Buffer.from(h, "hex")], [TLV.PROTO_RANGE, utf8("1")])));
        say("info", `bundle novo (${h.slice(0, 12)}…): EVENT update${reload ? "; a moldura recarrega" : ""}`);
        if (reload) push("reload", {});
        push("status", status());
      }, 150);
    });
  } catch {
    // a platform without recursive watch: no live update
  }

  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(o.port ?? 8787, "127.0.0.1", () => ok());
  });
  port = (server.address() as AddressInfo).port;
  // localhost may resolve to ::1 first: the same handler there too, when the machine has IPv6
  const v6: Server = createServer(server.listeners("request")[0] as Parameters<typeof createServer>[0]);
  for (const l of server.listeners("upgrade")) v6.on("upgrade", l as never);
  await new Promise<void>((ok) => {
    v6.once("error", () => ok());
    v6.listen(port, "::1", () => ok());
  });

  const sim: Simulator = {
    portal: `${portalOrigin()}/`,
    label: labelOrigin(),
    frameUrl: `${labelOrigin()}/_t/${cred}/`,
    device,
    log,
    get role() {
      return role;
    },
    set role(r: Role) {
      sim.setRole(r);
    },
    onLog(fn) {
      logFns.add(fn);
      return () => logFns.delete(fn);
    },
    setRole(r) {
      if (r === role) return;
      role = r;
      for (const rec of tokens.values()) rec.revoked = true;
      for (const t of [...tabs]) if (t.texp !== null) t.ws.close(4403);
      say("info", `papel trocado para ${r}: as abas fecham com 4403 (revoked) e o portal monta a moldura de novo`);
      push("remount", {});
      push("status", status());
    },
    get user() {
      return prefs;
    },
    setUser(p) {
      prefs = { ...prefs, ...p };
      say("info", `preferências do usuário: ${JSON.stringify(prefs)}; o portal manda devui:user à moldura`);
      push("user", prefs);
      push("status", status());
    },
    get phone() {
      return { features: phone.features, alarms: phone.alarms, notices: phone.notices };
    },
    setPhone(p) {
      if (!phone.set(p)) return;
      push("phone", phone.features);
      push("status", status());
    },
    alarm: (action, id, source) => phone.alarm(action, id, source),
    notice(action, kind) {
      const route = phone.notice(action, kind);
      if (route !== null) push("route", { route });
    },
    alert(action, kind) {
      const route = phone.alert(action, kind);
      if (route !== null) push("route", { route });
    },
    sos: (on) => phone.sos(on),
    drop() {
      for (const t of [...tabs]) t.ws.close(1006, true);
      say("info", "queda simulada: conexões cortadas sem fechamento (1006)");
    },
    close() {
      clearInterval(beat);
      board?.stop();
      publisher?.stop();
      watcher?.close();
      if (pending) clearTimeout(pending);
      for (const t of [...tabs]) t.ws.close(1001, true);
      for (const r of sse) r.end();
      server.closeAllConnections();
      v6.closeAllConnections();
      return Promise.all([
        new Promise<void>((ok) => server.close(() => ok())),
        new Promise<void>((ok) => (v6.listening ? v6.close(() => ok()) : ok())),
      ]).then(() => undefined);
    },
  };

  if (o.phone) sim.setPhone(o.phone);
  const { schema } = o;
  const noProgram: DeviceScript = async (d) => {
    const m = ((await import(pathToFileURL(resolve(schema as string)).href)) as { default?: { format?: unknown; versions?: unknown } }).default;
    if (m?.format !== 2 || !m.versions) throw new Error(`${schema} não é o módulo de um esquema: use o que "devui schema gen" escreve para a página (casa.js)`);
    demo(d.thing(m), (board as Board).version);
  };
  const script = o.device ?? (schema === undefined ? echoDevice : noProgram);
  try {
    const fn: DeviceScript = typeof script === "function" ? script :
      ((await import(pathToFileURL(resolve(script)).href)) as { default?: DeviceScript }).default ?? (() => {
        throw new Error(`${script} não exporta uma função padrão (export default function (device) { … })`);
      });
    await fn(device);
  } catch (e) {
    await sim.close(); // no board: nothing stays open
    throw e;
  }
  say("info", `simulador no ar: portal ${sim.portal} · bundle ${relative(process.cwd(), bundle) || "."}`);
  return sim;
}

/** With no script: answers each request with what came, and logs the rest. */
const echoDevice: DeviceScript = (d) => {
  d.on("message", (data, m) => (m.request ? { echo: data } : undefined));
};

/** A file of the lib the platform serves (`v1`, `contract`, `thing`, `bind`): the build beside this file (the npm package), else built from src/ (the repository). */
async function libSource(name: string): Promise<string> {
  const built = join(here, `${name}.js`);
  if (existsSync(built)) return readFileSync(built, "utf8");
  const { buildSync } = await import("esbuild");
  const r = buildSync({ entryPoints: [join(here, "..", "src", `${name}.ts`)], bundle: true, minify: true, format: "esm", target: "es2022", legalComments: "none", write: false });
  return r.outputFiles[0]?.text ?? "";
}

/** SHA-256 of the bundle: each file's path and content, in order. */
function bundleHash(dir: string): string {
  const h = createHash("sha256");
  const walk = (d: string): void => {
    for (const n of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = join(d, n.name);
      if (n.isDirectory()) walk(p);
      else if (n.isFile()) h.update(relative(dir, p).split(sep).join("/")).update("\0").update(readFileSync(p)).update("\0");
    }
  };
  walk(dir);
  return h.digest("hex");
}

/** TEXT is JSON when it parses to an object or an array; else the string (the lib's rule, §7.5). */
function parseText(b: Uint8Array): unknown {
  const s = new TextDecoder().decode(b);
  try {
    const v: unknown = JSON.parse(s);
    if (v !== null && typeof v === "object") return v;
  } catch {
    // not JSON
  }
  return s;
}

function show(b: Uint8Array, text: boolean): string {
  if (!text) return `${b.length} B binários`;
  const s = new TextDecoder().decode(b);
  return s.length > 200 ? `${s.slice(0, 200)}… (${b.length} B)` : s;
}

function hexOf(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join(" ");
}

/** The `kind` of a notice in a control message; none is 0. */
const isKind = (v: unknown): v is number | undefined => v === undefined || typeof v === "number";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
