/**
 * The page's side of devui-web.1 (spec §12 and §12.1 of devui-1.md; scope §7.5 and §7.6), served at /_devui/v1.js.
 *
 * F1: WELCOME (role, canSend, pseudonym, presence and the device's limits), EVENT (`presence`, `update`), TOKEN
 * renewal through a token getter, PING after 30 s without sending and a reconnection after 75 s without a frame of the
 * relay, GOAWAY, and the tab's close codes. A relay of the F0 sends no WELCOME: without one shortly after the open,
 * the lib runs as in the F0 (the device is the first label of the page's host, the development secret comes in the
 * page's fragment `#t=...`, and the device's absence comes as ERROR 4503 with id 0, P28).
 * Errors are codes, never text.
 *
 * The connection of the F1 (T10.1, scope §7.3): without the F0's secret, the lib reads `/_devui/env`, says
 * `devui:hello` to `window.parent` (only to the portals the env lists), takes a MessageChannel port only from one of them
 * and only from `window.parent`, asks the token through the port (`devui:token`), changes it for a ticket at
 * `POST /_devui/ticket` and opens the WebSocket with the ticket. The ticket's refusals are the close reasons (403
 * `revoked`, 410 `unlinked`, 451 `blocked`, a 401 twice `logout`, and a 429 `session_limit`: the plan's ceiling of tabs
 * on the device, which the lib does not retry, decision of 15/10, T2.3); the others reconnect with backoff. The token
 * is reused while it is younger than 4 min; an older one is asked again before the ticket. No token from the host
 * (proposal of 22/12/2026): its `token: null` (its network, its server, its deadline) or no answer in time is no token
 * for now, and the lib goes on reconnecting with its backoff, the network back included; `logout` comes when the host
 * says the session or the access is over (`token: null` with `error: "ended"`), and, as before, with no port, a token
 * out of shape, or no token from a getToken of the page.
 *
 * A tab hidden for 5 min (scope §7.5, proposal) closes its connection and stops dialing: the state is `reconnecting`
 * (no cloud, and it will come back), with no close reason, and what was pending fails with OFFLINE. As the page is
 * shown again (`visibilitychange`), the lib opens at once, with a ticket of its own (never before an attempt the
 * server's RETRY_AFTER_MS pushed back); a timer the browser held back past the 5 min counts as run.
 *
 * The deadlines of what waits for an answer (`request`, `send` with `ack: 'device'`, the host's `devui:storage`,
 * `devui:db`, `devui:files` and `devui:token`, and the wait for the port; proposal of 21/12/2026) count the time the
 * page runs: the app's process frozen by the system (Android), a page the browser froze or the device asleep does not
 * eat them. A deadline's timer that fires more than 2 s late gives 3 s more instead of TIMEOUT (up to 3 times), and the
 * page shown again or resumed gives each deadline at least 3 s; a page that runs still ends each one.
 *
 * The network back (the window's `online`) or the page shown again, while a reconnection waits out its backoff (up to
 * 120 s), cuts the wait (proposal of 22/12/2026): the count of failures starts over and the next attempt goes in 0–2 s,
 * the window of the first attempt after any drop, never before the server's RETRY_AFTER_MS nor the GOAWAY's instant. A
 * hidden page waits to be shown; and at most one cut each 10 s, so a network that comes and goes does not dial in a
 * burst. `offline` changes nothing: a connection that survived the blip stays, and a dead one is the keepalive's.
 *
 * The page runs in an opaque origin (decision of 16/10, "UIs de placa sem cookies": the relay's CSP `sandbox` without
 * `allow-same-origin`), where cookies, localStorage, sessionStorage, IndexedDB and the Cache Storage throw. What the
 * page wants to keep it asks the portal through the same port (`s.storage`: `devui:storage`, spec §12.1), and the
 * portal keeps it in its own browser storage, for this user and this device only, up to 64 KiB. Its hello still goes
 * only to the portals the env lists: the target origin names the parent, whatever the page's own origin is.
 *
 * The other way (decision of 15/10, spec §12.1): when the channel closes for a revocation (4403 `revoked`, 4410
 * `unlinked`, 4451 `blocked`, or the ticket refused for the same reason on reconnecting: 403, 410, 451), the lib tells
 * the frame through the port (`devui:closed` with the close code), so the portal re-checks the access at once instead
 * of waiting for its next poll (the frame then leaves in ~2 s, T14.3). And when the relay closes with 4401 (the
 * channel's token expired or was invalidated, as by the tokens' switch, T7.4), the lib tells the frame the same way
 * (`devui:closed` with 4401), and still asks for a fresh token: the portal reloads the frame once, and a second 4401
 * right after says the session expired, with no loop (decision of 15/10, DP38 (8)). A ticket refused with 401 twice
 * (the login expired) tells the frame the same 4401, and the lib closes with `logout` (decision of 15/10, night).
 *
 * And the presence (decision of 22/12/2026): each time the relay tells, in an EVENT or in a WELCOME, a presence other
 * than the last one it told for that device, the lib posts `{type: "devui:presence"}`, with nothing else, and the host
 * reads the device's state again at once. The first WELCOME is no change; the one of a reconnection is, when the
 * presence changed while the lib was away. The lib's own state (`reconnecting`, `closed`), an ERROR OFFLINE and a DATA
 * of the device are not the presence. On an app's page, each of its devices counts; in the local mode, no port.
 *
 * The vault mode (spec §12.1 and §13i, proposal P79, F3 T8.3): when the portal's first message on the port is
 * `devui:vault` (exactly that), the port is the channel: no token, no ticket, and `devui:open` in the place of the
 * WebSocket (`devui:opened`, `devui:frame`, `devui:close` back). The portal's frame runs the handshake and encrypts
 * (src/vault.ts, which this file never imports); the reconnection, the backoff and the close codes stay the lib's. The
 * first token asked goes before the lib reads the `devui:vault` already waiting on the port, and gets no answer.
 *
 * The user's preferences (T22.4, spec §12.1): the locale, the theme and the time zone (IANA) come with each token, and
 * again as `devui:user` with the three when one changes with the page open, only through the port the token came by;
 * `on('user')` fires only when one of them changed. In the vault mode there is no token: the portal sends a
 * `devui:user` by the vault's port right after the `devui:vault`, and at each change. In the local mode, the board's
 * env brings the locale and the time zone of its owner's account.
 *
 * The page's own route (proposal of 25/12/2026, spec §12.1): `route`, from the page's first line, with the one the host
 * put in the fragment (`route=`), and `devui:route` both ways through the port once the host announces it keeps a history
 * (src/route.ts).
 *
 * Whether the person sees the page (proposal of 26/12/2026, spec §13r): `visible`, from the page's first line, puts
 * together the host's `devui:visible` and `document.hidden` (src/visible.ts). The channel does not close for the host's
 * word: the 5 min above are of `document.hidden` alone.
 *
 * The phone's features (P96, recursos-1.md §5): `phone`, from the page's first line; `unavailable` until the app's
 * `devui:phone` (src/phone-port.ts), which also brings the calls, in src/phone.ts.
 *
 * The binary contract (P95, contrato-1.md): `contract()` and `history()` are only the door here; the reader and the
 * history are in src/contract.ts, loaded at the first use. What the page already hears by `on('message')` does not change.
 *
 * The schema (contrato-2.md): `connect()` of the module `devui schema gen` makes gives an object of the device, with its state
 * and its actions, which src/thing.ts makes over this very `Device`. Here is only the door, too.
 */

import {
  TLV_MAX_RX_FRAME, TLV_MAX_RX_MSG, TLV_MAX_TX_MSG, TLV_BUNDLE_HASH, TLV_PING_INTERVAL_S, TLV_PONG_TIMEOUT_S,
  TLV_ROLE, TLV_USER_PSEUDONYM, TLV_REASON, TLV_ACK_LEVEL, TLV_ERROR_CODE, TLV_RETRY_AFTER_MS,
  TLV_RECONNECT_WITHIN_MS, TLV_CAN_SEND, TLV_PRESENCE, TLV_SINCE_MS, TLV_EVENT_KIND, TLV_PROTO_RANGE,
  TLV_TOKEN_VALUE, TLV_SERVER_TIME_MS, TLV_LAST_STATE_AT_MS, TLV_LAST_STATE, TLV_LAST_STATE_FLAGS, TLV_APP_DEVICES,
  TLV_RTC_CAPS, DEFAULT_MAX_FRAME, DEFAULT_MAX_MSG, REQUEST_TIMEOUT_MS, FIRST_RETRY_MS, RETRY_CEIL_MS, HEALTHY_MS,
  UP_MS, LIMIT_MS, RETRY_AFTER_TTL_MS, EARLY_MAX_BYTES, WELCOME_WAIT_MS, PING_INTERVAL_S, PONG_TIMEOUT_S,
  TOKEN_RENEW_MS, TOKEN_RENEW_MIN_MS, PORT_WAIT_MS, HIDDEN_MS, STORAGE_WAIT_MS, MAX_KEY, DB_WAIT_MS, STALL_MS,
  GRACE_MS, MAX_STALLS, CUT_GAP_MS,
} from "./numbers.ts";
import { encodeHeader, encodeTlv, HDR_SIZE } from "./protocol.ts";
import type { Engine, Host as ContractHost, Listeners } from "./contract.ts";
import type { Channel, Host } from "./direct.ts";
import type { bind } from "./bind.ts";
import type { open } from "./thing.ts";
import * as F from "./flags.ts";
import * as T from "./frames.ts";
import { appDevices, WebReceiver } from "./rx.ts";
import type { createCalls } from "./phone.ts";
import { createPhone } from "./phone-port.ts";
import { createRoute } from "./route.ts";
import { createVisible } from "./visible.ts";

/** A token of the channel (JWS compact, spec §12.1): three base64url parts, up to 1 KiB. */
const TOKEN_RE = /^[\w-]+\.[\w-]+\.[\w-]+$/;
/** A portal's origin the env may list: https, or http on the loopback (the simulator's portal, F3 T14.6). */
const PORTAL_ORIGIN = /^(https:\/\/[a-z0-9.-]+|http:\/\/(localhost|127\.0\.0\.1))(:\d+)?$/;

/** The device's connection as the page sees it. Open, as `Code`, `CloseReason` and `Role` (decision of 16/10): a later
 * v1 may add a state, so a page that switches over it keeps a `default`. */
export type State = "connecting" | "online" | "offline" | "reconnecting" | "closed";
/** The code of a `DevuiError`. Open: a later v1 may add one (a `default` in a page's switch). */
export type Code =
  | "OFFLINE"
  | "FORBIDDEN"
  | "TOO_LARGE"
  | "RATE_LIMITED"
  | "EXPIRED"
  | "TIMEOUT"
  | "CLOSED"
  | "BAD_FRAME"
  | "UNAVAILABLE"
  | "QUOTA"
  | "INVALID"
  | "NOT_FOUND"
  /** `direct()` (§13p.4): the device, the cloud or the browser has no direct channel. */
  | "DIRECT_UNSUPPORTED"
  /** `direct()`: this access (a guest link without the permission) may not open one. */
  | "DIRECT_FORBIDDEN"
  /** `direct()`: the networks did not let the page and the device reach each other. */
  | "DIRECT_BLOCKED"
  /** `direct()`: only through the relay server would it go, and the account's allowance of the month is over. */
  | "DIRECT_QUOTA"
  /** `phone` (recursos-1.md §5.3): the person refused the feature, or did not permit it yet. */
  | "DENIED"
  /** `phone`: ThingFace suspended the feature for this product. */
  | "SUSPENDED"
  /** `phone`: with no tap of the person in the last 5 s. */
  | "GESTURE"
  /** `phone`: the page is out of sight. */
  | "HIDDEN"
  /** `phone`: the phone is busy with another one. */
  | "BUSY"
  /** `phone.ble`: the Bluetooth device refused it. */
  | "FAILED";
/** Why the lib stopped: the close codes of §12.1, or `closed` after close(). `session_limit`: the ticket was refused
 * with 429 `session_limit`, or the channel closed with 4429 and that same reason (23/12/2026: a page that was connected
 * tries again for 2 min first), the device already has as many tabs as its plan allows (T2.3); the lib does not retry it,
 * and the page may tell the user the plan's limit was reached, and call connect() again later (once another tab
 * closed). Open: a later v1 may add a reason (a `default` in a page's switch). */
export type CloseReason = "revoked" | "unlinked" | "blocked" | "logout" | "replaced" | "closed" | "session_limit";
/** The user's role on the device. Open: a later v1 may add one (a `default` in a page's switch). */
export type Role = "owner" | "operator" | "reader";
/** How the page reaches the device: through the cloud relay, or `local`: the board itself serves the page on the LAN or
 * on its AP (F3 T9.2, spec §13g, P77). */
export type Transport = "cloud" | "local";
/** What the device sends: an object (JSON), a string or an ArrayBuffer. */
export type Message = unknown;

/** `/_devui/env` (scope §7.3); `mode: "local"` from the board itself (F3 T9.2, spec §13g). */
export interface Env {
  mode: Transport;
  portalOrigins: string[];
}

export interface User {
  /** The pseudonym of the user for this device and epoch (Q5), in hex; null on a relay of the F0. */
  id: string | null;
  role: Role;
  canSend: boolean;
  /** From the portal, with T10.1; null until then. */
  locale: string | null;
  theme: string | null;
  /** The account's time zone, an IANA name (`America/Sao_Paulo`), from the portal (T22.4); in the local mode, the one
   * the board got from its owner's account; null until then (the page then uses the browser's). */
  timeZone: string | null;
}

/** The device's presence as the relay last told it (EVENT `presence`, §12.1). */
export interface Presence {
  /** ms since 1970 (UTC) since when the presence holds; null when the relay did not say. */
  since: number | null;
  /** The §11 code that took the device down, when there is one. */
  reason: number | null;
}

export interface Update {
  /** SHA-256 of the new bundle, in hex. */
  hash: string | null;
  /** Its protocol range (`"1"`, `"1-2"`). */
  range: string | null;
}

export interface MessageMeta {
  /** The device marked it as state (STATE flag, D20). */
  state: boolean;
}

/** What the page keeps across visits (decision of 16/10, spec §12.1): the portal keeps it in its own browser storage,
 * for this user and this device (this pairing) only, and clears it when the user leaves the device or logs out. Values
 * are anything JSON takes; keys are text of 1 to 256 characters; at most 64 KiB per user and device (keys and values
 * as JSON text in UTF-8). Fails with a DevuiError: `UNAVAILABLE` (no portal's frame, as on a relay of the F0, or the
 * portal keeps nothing here), `QUOTA` (past the 64 KiB), `INVALID` (a key or a value out of shape), `RATE_LIMITED`
 * (too many requests waiting) or `TIMEOUT` (the portal did not answer in 5 s). */
export interface DeviceStorage {
  /** The value kept under `key`, or `undefined` when there is none. */
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  /** Every key kept, in order. */
  keys(): Promise<string[]>;
}

/** The direct channel with the device (spec §13p, `Device.direct`): open, or being made again by itself, or closed for good. */
export type DirectState = "open" | "reconnecting" | "closed";

export interface DirectMessage {
  /** The live stream it came by, 0 to 15. */
  stream: number;
  data: ArrayBuffer | string;
}

export interface DirectStatus {
  state: DirectState;
  /** With `open`: the live connection was made again, and what was on its way was lost. */
  reopened: boolean;
  /** With `reconnecting` and `closed`: why, as the close code (1000 to 4999); null: unknown. */
  reason: number | null;
}

export interface DirectInfo {
  /** `turn`: through a relay server, which counts in the account's allowance; null: not known yet. */
  path: "direct" | "turn" | null;
  rttMs: number | null;
  /** Bytes a second that came by the live connection lately. */
  rate: number;
  /** The page and the device leave by the same public address and still go through the relay: the browser, or the
   * network, does not let them talk inside the house. */
  sameNetwork: boolean;
}

export interface DirectOptions {
  /** How long the first connection may take (15 s). */
  timeoutMs?: number;
  /** `eager` makes the transfers' connection as soon as the live one is up; `lazy`, the default, at the first request. */
  transfers?: "eager" | "lazy";
}

export interface DirectRequestOptions {
  signal?: AbortSignal;
  /** 30 s, counted from the call. */
  timeoutMs?: number;
}

/** A page's direct channel. */
export interface DirectChannel {
  readonly state: DirectState;
  on(ev: "message", fn: (m: DirectMessage) => void): () => void;
  on(ev: "state", fn: (s: DirectStatus) => void): () => void;
  /** Resolves when the last piece of it left the queue; OFFLINE when the live connection is down or falls meanwhile. */
  send(data: unknown, opts?: { stream?: number }): Promise<void>;
  /** The device's answer, up to 4 MB, by the transfers' connection. At most 16 at a time wait for theirs; the others take
   * their turn. OFFLINE when that connection falls with it in course. */
  request(data: unknown, opts?: DirectRequestOptions): Promise<ArrayBuffer | string>;
  info(): DirectInfo;
  close(): void;
}

/** How `route.go()` enters the history: `push`, a new step (the default); `replace`, the current step becomes it;
 * `back`, back to the nearest step behind with that route, or a `replace` when there is none (closing an editor).
 * Open: a later v1 may add one. */
export type RouteMode = "push" | "replace" | "back";

export interface RouteOptions {
  mode?: RouteMode;
  /** The screen's name, up to 60 characters, with no control character nor mark of direction (one out of that is none):
   * what the app suggests for a shortcut to it on the phone's home screen. */
  title?: string | null;
  /** The screen's icon: the exact name of a PNG of the bundle, from its root (`icons/camera.png`). */
  icon?: string | null;
}

/** Which screen of the page is open (proposal of 25/12/2026, spec §12.1), so the browser's and the phone's back, the
 * reload and a copied address work inside the UI. A route is up to 255 characters of ASCII with no `/` in front
 * (`cameras/3`), and `""` is the page's first screen; it goes without `& # ? \` nor quotes, `<`, `>` or a space, which go
 * percent-encoded (`encodeURIComponent` of each part). The slash is left out because the cloud refuses, on upload, a UI
 * with a quoted absolute path in its code; the address and the port show the same route with it (`#r=/cameras/3`).
 * **A route only shows a screen: it never acts on the device** (a link of someone else may open it), and it carries no
 * secret. A page that uses it makes no history of its own (`location.hash =`, `pushState`, `history.go`). With a host that keeps
 * no history (one of before, the board's own page), it lives in the page's memory. */
export interface Route {
  /** The current route; from the first line of the page, before `connect()`. Never with a `/` in front: `cameras/3`,
   * and `""` for the page's first screen. An unknown one is the page's to take as `""`. */
  readonly current: string;
  /** Changes the route at once, without waiting for the host: `current` is the new one, and each `on()` heard it, when
   * it returns. The same route again only changes the name and the icon. One `/` in front is taken and means the same
   * (the cloud refuses it written in quotes); two are out of shape. Throws a DevuiError `INVALID` for a route or a
   * mode out of shape. */
  go(route: string, opts?: RouteOptions): void;
  /** The route changed, by `go()` or by the user's back and forward; `fn` gets it as `current` has it. Gives back what
   * turns it off. */
  on(fn: (route: string) => void): () => void;
}

/** Whether the person sees the page (proposal of 26/12/2026, spec §13r). The app may load a favorite's UI before the tap
 * and keep it alive, out of sight, where `document.hidden` stays `false`: this value has both. Out of sight, the page
 * goes on receiving and may ask for data, to be ready at the tap; it pauses video, audio, camera, a continuous animation
 * and the repeated reading nobody sees, and takes them up again when shown. **Loading the page never acts on the
 * device**: it may load with no tap at all. */
export interface Visible {
  /** `true` unless the host said the page is out of sight or `document.hidden` is `true`. It is there from the first line
   * of the page; the host's word comes with its port, after `connect()` is called. */
  readonly current: boolean;
  /** The value changed; `fn` gets the new one. Gives back what turns it off. */
  on(fn: (visible: boolean) => void): () => void;
}

/** What a device may use of the phone, in the app: `notice` and `alert`, which only the board sends; `alarm`, `location`, `sos`
 * and `ble` (Bluetooth), which the page asks for here too. Open: a later v1 may add one. */
export type PhoneFeature = "notice" | "alarm" | "alert" | "location" | "sos" | "ble";
/** `granted`; `ask`, which `request()` may turn into it; `denied`, refused twice: only the app's settings change it;
 * `suspended` by ThingFace; `unavailable`: the product does not declare it, or the page is not open in the app. Open: a
 * later v1 may add one (a `default` in a page's switch). */
export type PhoneState = "granted" | "ask" | "denied" | "suspended" | "unavailable";
export type PhoneStatus = Readonly<Record<PhoneFeature, PhoneState>>;

/** One alarm of the page's list: `at`, or `time` with `days`. */
export interface PhoneAlarm {
  /** 1 to 16 of `a-z`, `0-9` and `-`, once in the list. The same id with another hour is the same alarm, moved. */
  id: string;
  /** 1 to 60 characters, with no control character nor mark of direction. */
  text: string;
  /** The second line, by the same rule. */
  note?: string;
  /** The moment, in whole **seconds** since 1970. One past by more than 5 min never rings. */
  at?: number;
  /** `"HH:MM"`, in the phone's time zone, on each of `days`. */
  time?: string;
  /** 1 (Monday) to 7 (Sunday), each once. */
  days?: number[];
  /** The screen it opens, as `route.go()` takes it: `cameras/3`. */
  route?: string;
}
export interface PhonePosition {
  lat: number;
  lon: number;
  accuracy_m: number;
  /** When it was read, in seconds since 1970. */
  at: number;
}
/** What the person picked: `device` is good for this load of the page only. */
export interface BleDevice {
  device: string;
  name: string | null;
}
/** A characteristic of a picked device; the UUIDs with 4, 8 or 32 digits (`"181d"`). */
export interface BleTarget {
  device: string;
  service: string;
  char: string;
}
/** Bluetooth with a device the person picked, among the services the product declares. Only `pick()` wants a tap. One
 * connection at a time; leaving the screen, or hiding it (`visible`), closes it, and the page connects again when shown.
 * Besides the other codes of `phone`: `CLOSED` (the connection ended), `FAILED` (the device refused it) and `DENIED` for a
 * service the product does not declare. */
export interface PhoneBle {
  /** Opens the app's choice; the device picked before, if any, is let go, and its `closed` is called. */
  pick(): Promise<BleDevice>;
  /** `closed` is called once when this connection ends without the page asking for it (out of reach, switched off, the page
   * hidden): not by `close()` nor by a new `connect()`. The listeners of the connection end with it. */
  connect(device: string, closed?: () => void): Promise<void>;
  read(from: BleTarget): Promise<ArrayBuffer>;
  /** Up to 512 bytes. */
  write(to: BleTarget, data: ArrayBuffer | ArrayBufferView): Promise<void>;
  /** `fn` gets each value the device sends. Gives back what turns `fn` off; `close()` and a new `connect()` do too. */
  listen(to: BleTarget, fn: (data: ArrayBuffer) => void): Promise<() => void>;
  close(device: string): Promise<void>;
}
/** The phone's features for this device (28/12/2026, spec recursos-1.md §5): only in ThingFace's app, only what the
 * product declares, and only with the person's permission. Elsewhere (the portal, a public page, the board's own page, a
 * guest's link, an app of before) `status()` says `unavailable` for all, `request()` gives `unavailable`, and the others fail with
 * the DevuiError `UNAVAILABLE`. The app says what there is with its port: await `connect()` first, or use `on()`.
 * The calls fail with: `GESTURE` (`request()`, `location.once()`, `sos.open()` and `ble.pick()` go in the handler of a tap;
 * the others need none), `HIDDEN` (the page is out of sight), `DENIED` (also while the state is `ask`: only `request()` asks the
 * person), `SUSPENDED`, `RATE_LIMITED` (30 a minute, one of each at a time; Bluetooth after the choice apart, 20 a second),
 * `BUSY`, `TIMEOUT`, or `INVALID`, whose `message` says the field and why. */
export interface Phone {
  /** The state of each feature, now. */
  status(): PhoneStatus;
  /** One of them changed; `fn` gets what `status()` gives. Gives back what turns it off. */
  on(fn: (status: PhoneStatus) => void): () => void;
  /** The app asks the person, in its own screen; resolves with the new state. */
  request(feature: PhoneFeature): Promise<PhoneState>;
  readonly alarms: {
    /** The page's whole list, up to 64, in the place of the one before (`[]` clears it); apart from the list the board sends. */
    set(list: PhoneAlarm[]): Promise<{ n: number }>;
  };
  readonly location: {
    /** One reading. */
    once(): Promise<PhonePosition>;
  };
  readonly sos: {
    /** Opens the app's screen, where the person holds a button to call for help: it never calls by itself. */
    open(): Promise<void>;
  };
  readonly ble: PhoneBle;
}

/** The module `devui contract gen` writes for the page (P95, contrato-1.md): the contract's name and every version published,
 * as data. A field is `[name, type, to, extra]`: `to` is 1 (screen), 2 (history) or 3 (both), and `extra` the `scale` of
 * a decimal, the `values` of an enum, or null. */
export interface Contract {
  name: string;
  versions: { [version: string]: ContractVersion };
}
export interface ContractVersion {
  /** The SHA-256 of the contract, in hex: a state is only read by the very contract the device has. */
  hash: string;
  fields: readonly (readonly unknown[])[];
  /** A field goes to the history alone: the samples do not come live, and `history()` reads them again each minute. */
  historyOnly?: boolean;
  screen?: unknown;
  history?: unknown;
}
export interface ContractMeta {
  /** It came from the device in this connection; false for the state the cloud kept (`lastKnown`). */
  live: boolean;
  /** When it came, in ms since 1970 by the browser's clock. */
  at: number;
  /** The version of the contract the device uses. */
  version: number;
}
/** The device's state by its contract. The object has every field of the screen, `group.field` as `{group: {field}}`; a
 * decimal or a float with no value is null, `bytes` is a Uint8Array, and a `countdown` and a `countup` go on by
 * themselves: they are of the moment `current` is read, or `state` fires. */
export interface ContractState<S = Record<string, unknown>> {
  /** Null until the first state, and while `outdated`. A new object at each read. */
  readonly current: S | null;
  /** A message was lost: `current` waits for the whole state, already asked for. */
  readonly behind: boolean;
  /** The device uses a version, or a content, neither the page nor the cloud knows: the page is to be updated. */
  readonly outdated: boolean;
  /** Each state, the one already there for who comes later, and each sign of life with nothing changed. */
  on(ev: "state", fn: (state: S, meta: ContractMeta) => void): () => void;
  on(ev: "outdated", fn: () => void): () => void;
}
/** `last` (`"8h"`, or ms), up to now and going on live; or `from`, in ms since 1970 or a Date, up to `to`: with no `to`,
 * live too. */
export interface HistoryOptions {
  last?: string | number;
  from?: number | Date;
  to?: number | Date;
  /** About how many points the cloud may reduce a long interval to (more than 6,000 samples), from 2 to 2,000: see `min` and
   * `max` of the point. */
  points?: number;
}
export interface HistoryPoint {
  /** ms since 1970: the device's time, by the cloud; of a point that came live, its arrival. */
  t: number;
  /** The start of the device the sample is of, and its number in it, which goes up by one: a jump is a sample lost. */
  series: number;
  n: number;
  /** By the field's name (`"heat.relay"`). */
  values: { [field: string]: unknown };
  /** The board did not know the time of the sample: `t` is an estimate, from the points around it. */
  approx?: boolean;
  /** Only in an interval the cloud reduced (`points`): the point is a stretch of time, `t` its start, `n` and `values` of its
   * last sample, and here the least and the greatest value of each field that is a number. */
  min?: { [field: string]: unknown };
  max?: { [field: string]: unknown };
}
export interface HistoryMeta {
  /** The call is of a sample that came live. */
  live: boolean;
  /** The last stretch that stayed without samples after the live join (ms, the points around it); null: none. */
  gap: { from: number; to: number } | null;
  /** Why the cloud did not answer, or null: UNAVAILABLE (no history here: the board's own page, a public page, an app's,
   * or a cloud of before), FORBIDDEN, INVALID (a field that has no history, an interval out of shape, no `contract()`
   * before), and the others of `s.db`. A passing one is tried again by itself. */
  error: DevuiError | null;
}

/** What a send or request fails with: `code` is one of the §7.6 names, or `E<number>` for one this version lacks. */
export class DevuiError extends Error {
  readonly code: string;
  readonly retryAfterMs: number | undefined;
  constructor(code: string, retryAfterMs?: number) {
    super(code);
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

/** A value of a record of the account's simple database (P82, spec §13k.4): text (up to 1,024 characters), a number
 * (a 64-bit integer or a finite decimal), a boolean, or a date (`{"$date": "<ISO 8601 with the offset>"}`; a `Date`
 * goes as one). */
export type DbValue = string | number | boolean | Date | { $date: string };
/** A value as the cloud gives it back (a date always as `{"$date"}`). */
export type DbStored = string | number | boolean | { $date: string };
/** A flat record: up to 32 fields named `[a-z][a-z0-9_]{0,31}`, up to 2 KB as JSON. */
export type DbRecord = Record<string, DbValue>;
/** The fields to change; `null` removes the field. */
export type DbSet = Record<string, DbValue | null>;
/** One field's condition: the operators of §13k.4, and nothing else. */
export interface DbCondition {
  eq?: DbValue;
  ne?: DbValue;
  gt?: DbValue;
  gte?: DbValue;
  lt?: DbValue;
  lte?: DbValue;
  in?: DbValue[];
  exists?: boolean;
}
/** `{field: value}` (equal), `{field: {gte: …}}`, combined by `and` and `or`, up to 4 levels and 32 conditions. The
 * special fields: `ts` (when the cloud kept the record, UTC) and `id`. A date with no time (`"2026-10-01"`) on `ts` or a
 * date field is midnight in the `tz`. */
export type DbFilter = { and: DbFilter[] } | { or: DbFilter[] } | { [field: string]: DbValue | DbCondition };
/** A kept record: its `id` (24 hex digits), its `ts` (ISO) and its fields. */
export type DbRow = { id: string; ts: string; [field: string]: DbStored };
export interface DbFindOptions {
  filter?: DbFilter;
  /** One field: 1 ascending, -1 descending; default `{ts: 1}`. */
  sort?: Record<string, 1 | -1>;
  /** 1 to 100; default 50. */
  limit?: number;
  /** The `cursor` of the page before. */
  cursor?: string | null;
  /** An IANA time zone (`America/Sao_Paulo`) for the dates of the filter; default UTC. */
  tz?: string;
}
export interface DbFound {
  records: DbRow[];
  /** The next page's, or null on the last one. */
  cursor: string | null;
}
/** One calculation: a field's sum, average, least or greatest, or the count. */
export type DbCalc = { sum: string } | { avg: string } | { min: string } | { max: string } | { count: true };
export interface DbAggregateOptions {
  filter?: DbFilter;
  /** None (one group), a field, `day`, `week` (from Monday) or `month` (in the `tz`); on the owner's page also `device`. */
  groupBy?: string;
  tz?: string;
  /** Up to 8, by the name each comes back under. */
  calc: Record<string, DbCalc>;
}
export interface DbAggregated {
  groups: Array<{ key: DbStored | null; [calc: string]: DbStored | null }>;
}
export interface DbInserted {
  id: string;
  ts: string;
}
export interface DbChanged {
  matched: number;
  changed: number;
  /** More than 1,000 matched: call it again. */
  more: boolean;
}
/** One table of the account's simple database (P82, spec §13k.4), through the portal and the user's session. */
export interface DbTable {
  /** `opId` (16 hex digits): the same one again within 24 h gives back the record kept before, not a new one. */
  insert(record: DbRecord, opts?: { opId?: string }): Promise<DbInserted>;
  update(id: string, set: DbSet): Promise<{ ok: true }>;
  updateWhere(filter: DbFilter, set: DbSet): Promise<DbChanged>;
  delete(id: string): Promise<{ ok: true }>;
  deleteWhere(filter: DbFilter): Promise<DbChanged>;
  find(opts?: DbFindOptions): Promise<DbFound>;
  aggregate(opts: DbAggregateOptions): Promise<DbAggregated>;
}
/** `s.db` (P82): the device's records, and under `account` the owning account's (no device). The cloud checks the
 * user's role and, for a guest, the table's marks; the scope comes from the portal's route, never from the page. */
export interface DeviceDb {
  table(name: string): DbTable;
  readonly account: { table(name: string): DbTable };
}
/** One file the board sent to the cloud (spec §13n): kept for `days` days after it arrived. `state` is `stored` (whole,
 * with a download) or `sending` (still arriving). `sha256` is what the board declared, or null; the dates are ISO, and
 * `stored_at` and `expires_at` are null while it arrives. */
export interface StoredFile {
  id: string;
  name: string;
  type: string;
  size: number;
  state: "stored" | "sending";
  sha256: string | null;
  created_at: string;
  stored_at: string | null;
  expires_at: string | null;
}
export interface FileList {
  /** The newest first, up to 200. */
  files: StoredFile[];
  /** Whether this user may delete (the owner and an administrator). */
  can_delete: boolean;
  used_bytes: number;
  quota_bytes: number;
  /** The ceiling of one file. */
  max_bytes: number;
  days: number;
}
export interface FileUrl {
  /** A GET on it answers the file as an attachment, with no session; it lasts `expires_s` seconds. */
  url: string;
  expires_s: number;
  name: string;
  size: number;
  sha256: string | null;
}
/** `s.files` (spec §13n.5): the files this device sent to the cloud, through the portal and the user's session. Every
 * role that opens the device lists and downloads; the owner and an administrator delete. Fails with a DbError, as
 * `s.db`: NOT_FOUND for a file that expired, was deleted or is still arriving. */
export interface DeviceFiles {
  list(): Promise<FileList>;
  /** A fresh address of `id`, to show, to copy or to open in another tab (`window.open`, which the portal asks the
   * user about). The page itself cannot fetch it nor navigate to it: the frame only reaches its own host. */
  url(id: string): Promise<FileUrl>;
  /** Starts the browser's download of `id`: the portal starts it, with no new tab and no question. */
  download(id: string): Promise<void>;
  delete(id: string): Promise<void>;
}
/** What `s.db` fails with: `error` is the cloud's name (`invalido`, `proibido`, `nao_existe`, `cota`, `limite`,
 * `indisponivel`, `grande_demais`, or another of the portal's api), `field` the path it refused, `why` its text (for
 * the developer, never for the screen), `status` the HTTP status (0: no answer: no portal's frame, TIMEOUT, or a
 * request that is not JSON). `code`: INVALID, FORBIDDEN, NOT_FOUND, QUOTA, TOO_LARGE, RATE_LIMITED (with
 * `retryAfterMs`), UNAVAILABLE or TIMEOUT. */
export class DbError extends DevuiError {
  readonly error: string;
  readonly field: string | undefined;
  readonly why: string;
  readonly status: number;
  constructor(code: string, error: string, status: number, why = "", field?: string, retryAfterMs?: number) {
    super(code, retryAfterMs);
    this.error = error;
    this.field = field;
    this.why = why;
    this.status = status;
  }
}

const CODES: Record<number, Code> = {
  4400: "BAD_FRAME",
  4404: "OFFLINE", // the tab has no session on the device yet: for the page, the device is not there
  4405: "FORBIDDEN",
  4408: "EXPIRED",
  4413: "TOO_LARGE",
  4429: "RATE_LIMITED",
  4503: "OFFLINE",
};
/** Close codes after which the lib stops, and the reason it gives (§12.1). 4401 asks for a token first. */
const FINAL: Record<number, CloseReason> = { 4403: "revoked", 4409: "replaced", 4410: "unlinked", 4451: "blocked" };
/** The close code of a reason of FINAL; undefined for another. */
const codeOf = (reason: CloseReason): number | undefined => reason === "session_limit" ? 4429 : Object.keys(FINAL).map(Number).find((c) => FINAL[c] === reason);
const ROLES: Record<number, Role> = { 1: "owner", 2: "operator", 3: "reader" };

export interface ConnectOptions {
  /** base32 device_id; default: the first label of location.hostname. */
  device?: string;
  /** F0: the development secret; default: `t` in location.hash. */
  token?: string;
  /** Gives a fresh token of the channel: the lib renews with it every ~4 min, and asks it again after a 4401. A
   * null, an empty string or a rejection after a 4401 closes with `logout`. With T10.1, the portal's port, whose plain
   * `token: null` is no token for now: the lib goes on reconnecting. */
  getToken?: () => string | null | Promise<string | null>;
  /** default: ws(s)://<location.host>/_devui/ws */
  url?: string;
  /** Until the WELCOME: the device's MAX_RX_FRAME and MAX_RX_MSG (default 1,024 and 4,096 B). */
  maxFrame?: number;
  maxMsg?: number;
  /** @internal Injected in the tests. */
  WebSocket?: new (url: string, protocols: string) => WebSocketLike;
  /** @internal */
  random?: () => number;
  /** @internal */
  welcomeMs?: number;
  /** @internal Called when the lib stops for good, with the reason; connect() uses it to tell the frame, through the
   * port, that the channel closed for a revocation (`devui:closed`), so the portal re-checks the access at once. */
  onStop?: (reason: CloseReason) => void;
  /** @internal Called with each close code of the relay, before the lib acts on it; connect() uses it to tell the
   * frame of a 4401 (`devui:closed`), so the portal reloads it once (DP38 (8)). */
  onClose?: (code: number) => void;
  /** @internal Called when the relay tells, for a device, a presence other than the last one it told; connect() uses it
   * to tell the frame (`devui:presence`), so the portal reads the device's state at once. */
  onPresence?: () => void;
  /** @internal The page's fetch and window (the portal's port), injected in the tests. */
  fetch?: (url: string, init: { method?: string; headers?: Record<string, string>; body?: string; cache?: "no-store"; credentials?: "omit" | "same-origin" }) => Promise<{ ok: boolean; status: number; headers: { get(n: string): string | null }; json(): Promise<unknown> }>;
  /** @internal */
  window?: WindowLike;
  /** @internal The page's document (its visibility), injected in the tests. */
  document?: DocLike;
  /** @internal Where the browser says the network came back (`online`): the page's window; injected in the tests. */
  network?: NetLike;
  /** @internal The portal's port once it came (connect() sets it): `s.storage` goes through it. */
  storagePort?: () => Promise<PortLike | null>;
  /** @internal How long `s.storage` waits for the portal (5 s). */
  storageMs?: number;
  /** @internal How long `s.db` waits for the portal (10 s). */
  dbMs?: number;
  /** @internal When the token in use was asked for (connect() sets it); undefined: none yet. The renewal comes at its
   * 4 min, not 4 min after the open: a reconnection reuses a token up to 4 min old, and the relay closes at its `exp`
   * + 60 s. */
  tokenAt?: () => number | undefined;
  /** @internal A 4401 without a token goes to the backoff, and connect()'s dial asks again (the refused token
   * forgotten) and chooses between the backoff and `logout` (proposal of 22/12/2026). Not in the vault mode: no token
   * goes through the port, and the 4401 of the tunnel, which already asked for one, is `logout`. */
  redial?: () => boolean;
  /** @internal The direct channel's module and the browser's WebRTC, injected in the tests. */
  directModule?: () => Promise<{ Channel: typeof Channel }>;
  /** @internal The contract's module, injected in the tests. */
  contractModule?: () => Promise<{ Engine: typeof Engine }>;
  /** @internal */
  RTCPeerConnection?: Host["RTCPeerConnection"];
}

/** How a page of a schema talks to a board from before it, one that speaks JSON or has a contract of `format` 1 (whose state is
 * read by the contract: there, only the commands come from here). The rest of the page is the same for every board. */
export interface ThingAdapter {
  /** What the board's message says of the state, as the schema has it (`{ lampada: { intensidade: 125 } }`): only the fields it
   * has, over the ones known. Nothing: the message is no state. */
  state?(message: Message): object | null | undefined;
  /** What the page asks a board that only tells its state when asked: the answer goes to `state`. */
  ask?: Message;
  /** The command the board knows for a change of the state (`{ lampada: { intensidade: 125 } }`). Nothing: it has none. */
  // the page writes the types of its own schema
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  set?(change: any): Message;
  /** The command for each action, by its whole name (`"portao.abrir"`); the board has only the ones here. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  actions?: { [name: string]: (params: any) => Message };
  /** What the board's answer to a command means: `true`, done; an object, done, and what the action returns; `false`, or a text
   * with the reason, a refusal. Anything else (`undefined`, `null`, a number, a list) says neither, and the call fails with
   * the code `adapter`. It may be a Promise of one of these. Without `reply` the page waits for no answer, only for the board to
   * get the command. `name` is the action's, and null of a change. */
  reply?(answer: Message, name: string | null): unknown;
  /** The action to the front there is in a message, as `["portao.abrir", { tempo: 5 }]`. Nothing: there is none. */
  event?(message: Message): [name: string, params?: object] | null | undefined;
}

/** The options of `connect()` with a schema. */
export interface ThingOptions extends ConnectOptions {
  /** For the boards from before the schema; with more than one device, one for each alias. */
  adapter?: ThingAdapter | { [alias: string]: ThingAdapter };
  /** @internal The modules of the schema and of the page's attributes, injected in the tests. */
  thingModule?: () => Promise<{ open: typeof open }>;
  /** @internal */
  bindModule?: () => Promise<{ bind: typeof bind }>;
}

/** @internal The part of the document the lib uses: whether the page is hidden, and when that changes; and the Page
 * Lifecycle's `resume` (a page the browser froze runs again). */
export interface DocLike {
  hidden: boolean;
  addEventListener(type: "visibilitychange" | "resume", fn: () => void): void;
  removeEventListener(type: "visibilitychange" | "resume", fn: () => void): void;
}

/** The deadlines in course, by document: each one's `back`, which the page shown again or resumed calls. */
const backs = new Map<DocLike, Set<() => void>>();
const onBack = new Map<DocLike, { vis: () => void; resume: () => void }>();

/** Calls `fire` once `ms` of the page running passed (proposal of 21/12/2026). The time the page did not run does not
 * count: a timer that fires more than STALL_MS late (frozen, asleep: the answer may be right behind it, in the socket
 * or in the host) gives GRACE_MS more, counted from then, instead of firing; and the page shown again
 * (`visibilitychange`) or resumed (`resume`) gives each deadline at least GRACE_MS. A page that runs ends every deadline
 * in at most `ms` plus one GRACE_MS per stop, and a page kept hidden after MAX_STALLS late timers. Returns the cancel. */
function deadline(doc: DocLike | undefined, ms: number, fire: () => void): () => void {
  let t: ReturnType<typeof setTimeout> | undefined;
  let at = 0;
  let stalls = 0;
  const arm = (wait: number): void => {
    clearTimeout(t);
    at = Date.now() + wait;
    t = setTimeout(() => {
      if (Date.now() - at > STALL_MS && stalls++ < MAX_STALLS) arm(GRACE_MS);
      else {
        cancel();
        fire();
      }
    }, wait);
  };
  const back = (): void => {
    if (at - Date.now() < GRACE_MS) arm(GRACE_MS);
  };
  const cancel = (): void => {
    clearTimeout(t);
    const set = doc && backs.get(doc);
    if (!doc || !set?.delete(back) || set.size > 0) return;
    // the last deadline of the page: the document goes
    backs.delete(doc);
    const h = onBack.get(doc);
    onBack.delete(doc);
    if (h) {
      doc.removeEventListener("visibilitychange", h.vis);
      doc.removeEventListener("resume", h.resume);
    }
  };
  if (doc) {
    let set = backs.get(doc);
    if (!set) {
      const all = (): void => {
        for (const b of [...(backs.get(doc) ?? [])]) b();
      };
      const h = { vis: () => doc.hidden || all(), resume: all };
      backs.set(doc, (set = new Set()));
      onBack.set(doc, h);
      doc.addEventListener("visibilitychange", h.vis);
      doc.addEventListener("resume", h.resume);
    }
    set.add(back);
  }
  arm(ms);
  return cancel;
}

/** @internal The window's `online`: the network came back (the browser says it of the device's own link). */
export interface NetLike {
  addEventListener(type: "online", fn: () => void): void;
  removeEventListener(type: "online", fn: () => void): void;
}

/** @internal The part of the window the lib uses: its parent and the messages that come to it; and, in the app's
 * WebView (spec §12.1, the app's transport), the bridge to the host and the function the host answers by. */
export interface WindowLike {
  parent: unknown;
  ReactNativeWebView?: { postMessage(text: string): void };
  devuiHost?: (text: string) => void;
  addEventListener(type: "message", fn: (ev: PortalMessage) => void): void;
  removeEventListener(type: "message", fn: (ev: PortalMessage) => void): void;
}

/** @internal */
export interface PortalMessage {
  source: unknown;
  origin: string;
  data: unknown;
  ports: readonly PortLike[];
}

/** @internal A MessagePort. */
export interface PortLike {
  postMessage(m: unknown): void;
  addEventListener(type: "message", fn: (ev: { data: unknown }) => void): void;
  removeEventListener(type: "message", fn: (ev: { data: unknown }) => void): void;
  start?(): void;
  /** The vault mode (P79): the portal said `devui:vault`, and this port is the channel. */
  vault?: boolean;
  /** A ticket the host sent with the token (the app, which asked both while the page loaded): the next dial's, once. */
  ticket?: string;
}

/** @internal What a connection attempt needs: the URL of the WebSocket (or the channel itself: the portal's port, in the
 * vault mode), or a stop, or a wait (ms; 0 = backoff). */
type Dialed = { url: string | WebSocketLike } | { stop: CloseReason } | { wait: number };

/** @internal The part of the browser's WebSocket the lib uses. */
export interface WebSocketLike {
  binaryType: string;
  readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason?: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: Uint8Array): void;
  close(code?: number): void;
}

interface Pending {
  resolve: (v: Message) => void;
  reject: (e: DevuiError) => void;
  level: number; // 1: the relay took it; 2: the device's callback got it; 0: a request, waits for the reply
  cancel?: () => void; // its deadline's
}

type Handler = (...args: never[]) => void;

/** A module of the lib's own folder, of its own version. */
const load = <M>(file: string): Promise<M> => import(new URL(file, import.meta.url).href) as Promise<M>;
type Tlvs = Map<number, Uint8Array>;

/** Takes `locale`, `theme` and `time_zone` of `m` into `d.user`, each only when valid (one out of shape, null or absent
 * keeps the one before; with `keep` false, as the board's env, it is null), and fires `user` when one of the three
 * changed, the first value after null too (T22.4, spec §13l.4). */
let takeUser: (d: Device, m: Record<string, unknown>, keep: boolean) => void;

/** An IANA time zone the browser knows (spec §13l.2 and §13l.4): up to 64 characters, the syntax of `TIME_ZONE`
 * (parts split by `/`, each beginning with a letter: never an offset such as `+03:00`, which the newer engines take
 * too), and a name `Intl.DateTimeFormat` takes. */
const zoneOk = (z: unknown): z is string => {
  if (typeof z !== "string" || z.length > 64 || !/^[A-Za-z][\w+-]*(\/[A-Za-z][\w+-]*)*$/.test(z)) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: z });
    return true;
  } catch {
    return false;
  }
};

export class Device {
  state: State = "connecting";
  /** D20: the device's last state and when it reached the cloud (ms since 1970, the cloud's clock, never the browser's
   * alone). At the open, the one the cloud kept, in the products that keep it (F2); null without it. Then each message
   * the device marks as state, as it comes, also in the products that keep none (DP23). */
  readonly lastKnown: { data: Message; at: number } | null = null;
  /** F0: every tab with the development secret is the owner (D19); the WELCOME says it in the F1. */
  user: User = { id: null, role: "owner", canSend: true, locale: null, theme: null, timeZone: null };
  presence: Presence = { since: null, reason: null };
  /** The last PRESENCE the relay told, whatever `state` became since (an ERROR OFFLINE, a DATA, a drop). */
  #told: number | undefined;
  /** Why the lib closed for good; null while it runs. */
  closeReason: CloseReason | null = null;
  readonly transport: Transport = "cloud";
  /** On an app's page (F3 T10.3, spec §13d): the aliases of its devices the token reached, in order; empty on a
   * device's page. */
  readonly devices: readonly string[] = [];
  /** What the page keeps across visits, through the portal (decision of 16/10). */
  readonly storage: DeviceStorage;
  /** The account's simple database, through the portal (P82). */
  readonly db: DeviceDb;
  /** The files this device sent to the cloud, through the portal (spec §13n). */
  readonly files: DeviceFiles;

  #opts: Required<Pick<ConnectOptions, "maxFrame" | "maxMsg" | "random" | "welcomeMs">> & ConnectOptions;
  #dial: (token: string) => Dialed | Promise<Dialed>;
  #token: string;
  /** The attempt in flight: a dial that ends after a newer one, or after close(), is dropped. */
  #dialing = 0;
  /** The `device` field of the frame: 0 until the F3 (§12). */
  #dev = 0;
  #ws: WebSocketLike | null = null;
  #handlers = new Map<string, Set<Handler>>();
  #pending = new Map<number, Pending>();
  #nextId = 1;
  #attempt = 0;
  #retryAfter = { ms: 0, at: 0 };
  #openedAt = 0;
  /** When a connection the device had taken (up for UP_MS) ended. */
  #upAt = 0;
  /** The reconnection timer, and the timers of the current connection (WELCOME, keepalive, token, GOAWAY). */
  #timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Per connection: 0 waits for the WELCOME, 1 a relay of the F0, 2 of the F1. */
  #hello = 0;
  #maxFrame = 0;
  #maxMsg = 0;
  #pingMs = PING_INTERVAL_S * 1000;
  #pongMs = PONG_TIMEOUT_S * 1000;
  #lastTx = 0;
  #lastRx = 0;
  /** When the GOAWAY told the lib to come back; 0 without one. */
  #goaway = 0;
  /** The cloud's clock minus the browser's, from the WELCOME's SERVER_TIME_MS (0 without it: a relay of the F1). */
  #skew = 0;
  /** The bundle the page was opened with, from the first WELCOME. */
  #bundle: string | null = null;
  #range: string | null = null;
  /** Checks each frame of the relay (§3.4) and reassembles by (`device`, REPLY), up to 64 KB (§7.3, §12, P12). */
  #rcv = new WebReceiver();
  #settled: (() => void) | null;
  /** Messages that came before the first `on('message')` (the F0's wait for the WELCOME; the state the device sends as
   * the session opens), in order, with their size; null once a listener took them. */
  #early: [Message, MessageMeta, number][] | null = [];
  #earlyBytes = 0;
  #doc: DocLike | undefined;
  /** Since when the page is hidden (0: shown), the timer of the 5 min, and whether the lib closed for it. */
  #hiddenAt = 0;
  #hideTimer: ReturnType<typeof setTimeout> | undefined;
  #parked = false;
  /** When the scheduled reconnection is due; and the part of it the server set (its RETRY_AFTER_MS, the GOAWAY's
   * instant), which neither a tab shown again nor the network back moves. */
  #reopenAt = 0;
  #floorAt = 0;
  /** When `online` or the page shown again last cut the backoff. */
  #cutAt = 0;
  #vis = (): void => this.#visibility();
  #net: NetLike | undefined;
  #online = (): void => this.#cut();
  /** An app's page (§13d): on each device of it, the app's own Device, whose connection it uses; null on the app's. */
  #root: Device | null = null;
  /** On the app's own Device: its devices by alias, and by the `device` field of this connection. */
  #kids = new Map<string, Device>();
  #byIndex = new Map<number, Device>();
  /** The devices of an app's WELCOME still without theirs: connect() resolves once each one has its role (§13d). */
  #faltam = 0;
  /** The app's own Device, once its WELCOME came (§13d): it has no device to send to, with devices linked or none. */
  #isApp = false;
  /** RTC_CAPS, of the WELCOME or of the last presence: the cloud lets this tab open a direct channel with the device now (§13p.4). */
  #caps = 0;
  #direct: Channel | null = null;
  #directing: Promise<DirectChannel> | null = null;
  /** The contract's module (P95), the contracts of the page, and who takes the binary messages. */
  #engine: Engine | undefined;
  /** What waits for the module. */
  readonly #jobs: ((e: Engine | undefined) => void)[] = [];
  #contracts = new Map<Contract, ContractState>();
  #tap: ((b: Uint8Array, at: number) => void) | null = null;
  /** The binary messages in the contract's shape since the last whole state of this connection, for a `contract()` to come:
   * none but those, up to 64. */
  readonly #tail: [Uint8Array, number][] = [];

  static {
    takeUser = (d, m, keep) => {
      const u = d.user;
      const l = m.locale;
      const z = m.time_zone;
      const n = {
        ...u,
        locale: typeof l === "string" && /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(l) ? l : keep ? u.locale : null,
        theme: m.theme === "light" || m.theme === "dark" ? m.theme : keep ? u.theme : null,
        timeZone: zoneOk(z) ? z : keep ? u.timeZone : null,
      };
      if (n.locale !== u.locale || n.theme !== u.theme || n.timeZone !== u.timeZone) d.#emit("user", (d.user = n));
    };
  }

  /** @internal Use connect(). With `root`, one device of an app's page (§13d): no connection of its own. */
  constructor(dial: (token: string) => Dialed | Promise<Dialed>, token: string, opts: ConnectOptions, settled: () => void, root?: Device) {
    this.#dial = dial;
    this.#token = token;
    this.#opts = { maxFrame: DEFAULT_MAX_FRAME, maxMsg: DEFAULT_MAX_MSG, random: Math.random, welcomeMs: WELCOME_WAIT_MS, ...opts };
    this.#settled = settled;
    const doc = opts.document ?? (globalThis as { document?: DocLike }).document;
    this.storage = root?.storage ?? storageOf(opts.storagePort, opts.storageMs ?? STORAGE_WAIT_MS, doc);
    this.db = root?.db ?? dbOf(opts.storagePort, opts.dbMs ?? DB_WAIT_MS, doc);
    this.files = root?.files ?? filesOf(opts.storagePort, opts.dbMs ?? DB_WAIT_MS, doc);
    if (root) {
      this.#root = root;
      this.#maxFrame = this.#opts.maxFrame;
      this.#maxMsg = this.#opts.maxMsg;
      return;
    }
    this.#doc = doc;
    this.#doc?.addEventListener("visibilitychange", this.#vis);
    const g = globalThis as { addEventListener?: unknown };
    this.#net = opts.network ?? (typeof g.addEventListener === "function" ? (g as unknown as NetLike) : undefined);
    this.#net?.addEventListener("online", this.#online);
    this.#open();
    this.#visibility(); // a page opened hidden counts from now
  }

  on(ev: "state", fn: (s: State) => void): () => void;
  on(ev: "message", fn: (data: Message, meta: MessageMeta) => void): () => void;
  on(ev: "update", fn: (u: Update) => void): () => void;
  /** The locale, the theme or the time zone of `user` changed (the portal's `devui:user`, a new token, or the board's
   * env in the local mode); never for the same three again. */
  on(ev: "user", fn: (u: User) => void): () => void;
  on(ev: string, fn: Handler): () => void {
    let set = this.#handlers.get(ev);
    if (!set) this.#handlers.set(ev, (set = new Set()));
    set.add(fn);
    const early = ev === "message" ? this.#early : null;
    if (early) {
      // the first listener gets what came before it, in order, right after it is in place
      this.#early = null;
      queueMicrotask(() => {
        for (const [data, meta] of early) safely(fn, data, meta);
      });
    }
    return () => set.delete(fn);
  }

  /** Resolves when the relay takes it or, with `ack: 'device'`, when the device's callback gets it (D8), else TIMEOUT
   * after `timeout` (10 s): a device that never answers must not leave the page waiting for good. No queue. */
  send(data: Message, opts: { ack?: "relay" | "device"; timeout?: number } = {}): Promise<void> {
    const device = opts.ack === "device";
    return this.#out(data, device ? F.ACK_REQ : 0, device ? 2 : 1, device ? (opts.timeout ?? REQUEST_TIMEOUT_MS) : undefined)
      .then(() => undefined);
  }

  /** The device's answer, or TIMEOUT. */
  request(data: Message, opts: { timeout?: number } = {}): Promise<Message> {
    return this.#out(data, F.REQUEST, 0, opts.timeout ?? REQUEST_TIMEOUT_MS);
  }

  /** On an app's page (F3 T10.3, spec §13d): the device of `alias`, with this same shape; null for an alias the token
   * did not reach (no link of its owner, or the link revoked) and on a device's page. */
  device(alias: string): Device | null {
    return this.#kids.get(alias) ?? null;
  }

  /** The device's state by its binary contract (P95): `contract` is the module `devui contract gen` made. The same contract
   * gives the same state. A device that talks JSON gives none, and `on('message')` goes on the same. */
  contract<S = Record<string, unknown>>(contract: Contract): ContractState<S> {
    let s = this.#contracts.get(contract);
    if (!s) {
      const all: Listeners = new Set();
      const state: ContractState = {
        current: null,
        behind: false,
        outdated: false,
        on(ev: string, fn: Handler) {
          const l: [string, Handler] = [ev, fn];
          all.add(l);
          return () => all.delete(l);
        },
      };
      this.#contracts.set(contract, (s = state));
      this.#use((e) => e?.contract(contract, state, all));
    }
    return s as ContractState<S>;
  }

  /** The history of one or more fields, by the last `contract()` that has them: `fn` gets every point, first with what the
   * cloud kept and then with each live sample at the end. Gives back what turns it off. */
  history(fields: string | readonly string[], opts: HistoryOptions, fn: (points: HistoryPoint[], meta: HistoryMeta) => void): () => void {
    let off: (() => void) | undefined;
    let on = true;
    this.#use((e) => {
      if (!on) return;
      if (e) off = e.history(fields, opts, fn);
      else safely(fn, [], { live: false, gap: null, error: new DevuiError("UNAVAILABLE") });
    });
    return () => {
      on = false;
      off?.();
    };
  }

  /** Runs `job` with the contract's module, never inside this call; with none at each failed try to load it, from the fourth. */
  #use(job: (e: Engine | undefined) => void): void {
    const e = this.#engine;
    if (e) queueMicrotask(() => job(e));
    else if (this.#jobs.push(job) === 1) void this.#load();
  }

  /** The contract's module: tried again after 1, 2, 4… s, up to a minute, until the device closes (at least four times). */
  async #load(): Promise<void> {
    const root = this.#root ?? this;
    const opts = this.#opts;
    for (let i = 0; i < 4 || this.state !== "closed"; i++) {
      try {
        // the browser may keep the failure of an address, so each try has its own
        const { Engine: E } = await (opts.contractModule?.() ?? load<{ Engine: typeof Engine }>("contract.js?" + i));
        this.#engine = new E({
          device: this,
          root,
          opts,
          doc: root.#doc,
          tail: this.#tail,
          tap: (fn) => (this.#tap = fn),
          want: () => root.#ws && this.#tx(root.#ws, 0x76, 0, 0, new Uint8Array(0)),
          skew: () => root.#skew,
          ask: askDb,
          DevuiError,
          call: safely,
        } satisfies ContractHost);
      } catch (e) {
        if (i === 3) console.error(e);
      }
      const e = this.#engine;
      if (e || i > 2) for (const job of [...this.#jobs]) safely(job, e);
      if (e) break;
      await new Promise((r) => setTimeout(r, Math.min(60_000, 1000 * 2 ** i)));
    }
    this.#jobs.length = 0; // closed with no module: who asks later has four tries of its own
  }

  /** The direct channel (spec §13p): heavy data straight between this page and the device's program, by WebRTC, up to 4 MB a
   * message, instead of through the cloud. One per device: asked again while there is one, it is the same. Rejects with
   * DIRECT_UNSUPPORTED, DIRECT_FORBIDDEN, DIRECT_BLOCKED or DIRECT_QUOTA, or OFFLINE and the others of `send`. */
  direct(opts: DirectOptions = {}): Promise<DirectChannel> {
    return (this.#directing ??= this.#openDirect(opts).catch((e) => {
      this.#directing = null;
      throw e;
    }));
  }

  /** Whether the device and the cloud offer the direct channel to this tab now: `direct()` would try. */
  get canDirect(): boolean {
    return this.#caps !== 0 && this.state === "online" && (this.#opts.RTCPeerConnection ?? globalThis.RTCPeerConnection) !== undefined;
  }

  async #openDirect(opts: DirectOptions): Promise<DirectChannel> {
    if (this.state !== "online") throw new DevuiError(this.state === "closed" ? "CLOSED" : "OFFLINE");
    if (!this.canDirect) throw new DevuiError("DIRECT_UNSUPPORTED");
    const root = this.#root ?? this;
    // apart from this file, and only for who asks: in its own folder, of its own version
    const m = await (this.#opts.directModule?.() ?? load<{ Channel: typeof Channel }>("direct.js")).catch(() => null);
    if (!m) throw new DevuiError("UNAVAILABLE");
    if ((this.state as State) === "closed") throw new DevuiError("CLOSED");
    return new Promise((resolve, reject) => {
      const host: Host = {
        ready: () => root.#ws !== null && this.state === "online",
        send: (payload) => {
          const ws = root.#ws;
          if (!ws || (this.#root && root.#byIndex.get(this.#dev) !== this)) return false;
          const id = root.#nextId++;
          const room = this.#maxFrame - HDR_SIZE;
          for (let at = 0; at < payload.length; at += room) {
            this.#tx(ws, T.RTC, at + room < payload.length ? F.MORE : 0, id, payload.subarray(at, at + room));
          }
          return true;
        },
        error: (code, ms) => new DevuiError(code, ms),
        RTCPeerConnection: (this.#opts.RTCPeerConnection ?? globalThis.RTCPeerConnection) as Host["RTCPeerConnection"],
        done: () => (this.#direct = this.#directing = null),
      };
      this.#direct = new m.Channel(host, opts, resolve, reject);
    });
  }

  close(): void {
    this.#direct?.close();
    this.#stop("closed");
  }

  /** An exception in the app's handler never breaks the lib: it goes to the console as an uncaught error. */
  #emit(ev: string, ...args: unknown[]): void {
    for (const fn of this.#handlers.get(ev) ?? []) safely(fn, ...args);
  }

  #setState(s: State): void {
    if (this.state === s) return;
    this.state = s;
    if (s === "online") this.#direct?.online();
    this.#emit("state", s);
  }

  #at(name: string, ms: number, fn: () => void): void {
    if (this.state === "closed") return; // closed from a listener while the lib went on
    this.#clear(name);
    this.#timers.set(name, setTimeout(() => {
      this.#timers.delete(name);
      fn();
    }, ms));
  }

  #clear(name?: string): void {
    for (const [k, t] of this.#timers) {
      if (name === undefined || k === name) {
        clearTimeout(t);
        this.#timers.delete(k);
      }
    }
  }

  #open(): void {
    if (this.state === "closed") return; // nor a page shown after it
    const n = ++this.#dialing;
    const go = (r: Dialed): void => {
      if (n !== this.#dialing || this.state === "closed") return;
      if ("url" in r) this.#connect(r.url);
      else if ("stop" in r) this.#stop(r.stop);
      else {
        if (r.wait) this.#retryAfter = { ms: r.wait, at: Date.now() };
        this.#setState("reconnecting");
        this.#backoff(0);
      }
    };
    const r = this.#dial(this.#token);
    if (r instanceof Promise) r.then(go, () => go({ wait: 0 }));
    else go(r);
  }

  #connect(url: string | WebSocketLike): void {
    const WS = this.#opts.WebSocket ?? (globalThis.WebSocket as unknown as ConnectOptions["WebSocket"]);
    if (!WS) throw new DevuiError("CLOSED");
    const ws = typeof url == "string" ? new WS(url, "devui-web.1") : url;
    ws.binaryType = "arraybuffer";
    this.#ws = ws;
    this.#nextId = 1; // ids are per browser connection (§12)
    this.#rcv = new WebReceiver(); // ids and pieces are per connection
    this.#hello = 0;
    this.#goaway = 0;
    this.#maxFrame = this.#opts.maxFrame;
    this.#maxMsg = this.#opts.maxMsg;
    ws.onopen = () => {
      if (ws !== this.#ws) return; // a socket the lib already left (close(), a newer attempt)
      this.#openedAt = this.#lastRx = this.#lastTx = Date.now();
      this.#at("welcome", this.#opts.welcomeMs, () => this.#f0());
    };
    ws.onmessage = (ev) => {
      if (ws === this.#ws && ev.data instanceof ArrayBuffer) this.#in(new Uint8Array(ev.data));
    };
    ws.onclose = (ev) => this.#closed(ws, ev.code, ev.reason);
    ws.onerror = () => {};
  }

  #settle(): void {
    this.#settled?.();
    this.#settled = null;
  }

  /** No WELCOME: a relay of the F0, which the lib takes as online, as the F0 did. */
  #f0(): void {
    if (this.#hello !== 0) return;
    this.#clear("welcome");
    this.#hello = 1;
    this.#setState("online");
    this.#settle();
  }

  #closed(ws: WebSocketLike, code: number, why?: string): void {
    if (ws !== this.#ws) return;
    this.#ws = null;
    if (this.state === "closed") return;
    this.#opts.onClose?.(code);
    const goaway = this.#goaway;
    this.#clear();
    if (this.#openedAt && Date.now() - this.#openedAt >= UP_MS) this.#upAt = Date.now();
    const get = this.#opts.getToken;
    const reason = FINAL[code] ?? (code === 4401 && !get ? "logout" : code === 4429 && why === "session_limit" && this.#full() ? why : undefined);
    if (reason !== undefined) {
      this.#stop(reason);
      return;
    }
    this.#away();
    if (code === 4401 && get) {
      // the token expired: ask for a fresh one; without it, the user is out (§12.1)
      const n = this.#dialing;
      Promise.resolve()
        .then(get)
        .catch(() => null)
        .then((t) => {
          if (this.state === "closed") return;
          // connect()'s dial asks again and chooses: no token for now is the backoff (proposal of 22/12/2026)
          if (!t && !this.#opts.redial?.()) this.#stop("logout");
          else {
            if (t) this.#token = t;
            if (n === this.#dialing) this.#backoff(0); // not parked, nor opened again since
          }
        });
      return;
    }
    this.#backoff(goaway);
  }

  /** The device refused the session at its limit after the ticket let it through (the ticket counts the tabs of one relay
   * only). A page that just opened stops; one that was up a moment ago may be refused by its own old connection, which the
   * relay drops within PONG_TIMEOUT_S: it goes on trying for LIMIT_MS. */
  #full(): boolean {
    return Date.now() - this.#upAt >= LIMIT_MS;
  }

  /** Reconnects: in the GOAWAY's instant without counting a failure, else with full jitter, first attempt in 0–2 s,
   * ceiling 120 s, never before a recent RETRY_AFTER_MS (§7.5, mirror of D9); the count starts over only after a
   * healthy connection, so a close right after each open still backs off. */
  #backoff(goaway: number): void {
    const now = Date.now();
    if (this.#openedAt !== 0 && now - this.#openedAt >= HEALTHY_MS) this.#attempt = 0;
    this.#openedAt = 0;
    const retryAfter = now - this.#retryAfter.at <= RETRY_AFTER_TTL_MS ? this.#retryAfter.ms : 0;
    this.#retryAfter = { ms: 0, at: 0 };
    let wait: number;
    if (goaway) wait = Math.max(retryAfter, goaway - now, 0);
    else {
      const cap = Math.min(RETRY_CEIL_MS, FIRST_RETRY_MS * 2 ** this.#attempt);
      wait = Math.max(retryAfter, Math.floor(this.#opts.random() * cap));
      this.#attempt = Math.min(this.#attempt + 1, 16);
    }
    this.#settle();
    this.#floorAt = now + (goaway ? wait : retryAfter);
    this.#reopen(now, wait);
  }

  #reopen(now: number, wait: number): void {
    this.#reopenAt = now + wait;
    this.#at("reopen", wait, () => this.#open());
  }

  /** The network back or the page shown again (proposal of 22/12/2026), while reconnecting: the count of failures
   * starts over, and a reconnection waiting out its backoff tries in 0–2 s, as the first attempt after a drop, never
   * before the server's floor. A connection up, a hidden page (a parked one too) or a cut less than 10 s ago keep what
   * they had. */
  #cut(): void {
    const now = Date.now();
    if (this.state !== "reconnecting" || this.#doc?.hidden || now - this.#cutAt < CUT_GAP_MS) return;
    this.#cutAt = now;
    this.#attempt = 0; // the network changed: the failures before it say nothing now
    const wait = Math.max(this.#floorAt - now, Math.floor(this.#opts.random() * FIRST_RETRY_MS), 0);
    if (!this.#timers.has("reopen") || now + wait >= this.#reopenAt) return;
    this.#attempt = 1; // this is the first attempt: the next failure backs off from 4 s
    this.#reopen(now, wait);
  }

  /** No cloud, for now: what was pending fails with OFFLINE (a drop, or a tab hidden for 5 min). */
  #away(): void {
    this.#tail.length = 0;
    this.#failAll("OFFLINE");
    this.#setState("reconnecting");
    this.#direct?.offline();
    for (const k of this.#kids.values()) k.#away();
  }

  /** Hidden for 5 min: the timer ran, or the page came back after it and the browser had held it (§7.5). */
  #visibility(): void {
    clearTimeout(this.#hideTimer); // a new count, or none
    const now = Date.now();
    if (this.#doc?.hidden) {
      this.#hiddenAt ||= now;
      this.#hideTimer = setTimeout(() => this.#park(), this.#hiddenAt + HIDDEN_MS - now);
      return;
    }
    if (this.#hiddenAt !== 0 && now - this.#hiddenAt >= HIDDEN_MS) this.#park();
    this.#hiddenAt = 0;
    if (this.#parked) {
      this.#parked = false;
      // at once, the user is back; but never before an attempt the server pushed back
      if (this.#floorAt > now) this.#reopen(now, this.#floorAt - now);
      else this.#open();
    } else this.#cut();
  }

  /** Closes the connection of a tab hidden for 5 min and stops dialing until it is shown: no cloud, not for good. */
  #park(): void {
    this.#parked = true;
    this.#dialing++; // a dial in flight is dropped
    this.#clear(); // the pending reconnection and the connection's timers
    const ws = this.#ws;
    this.#ws = null;
    ws?.close(1000);
    this.#away();
    this.#settle(); // a first dial that never came back: connect() has its answer
  }

  #stop(reason: CloseReason): void {
    this.#clear();
    clearTimeout(this.#hideTimer); // the 5 min's timer dies with it
    this.#doc?.removeEventListener("visibilitychange", this.#vis);
    this.#net?.removeEventListener("online", this.#online);
    const ws = this.#ws;
    this.#ws = null;
    this.closeReason = reason;
    this.#setState("closed");
    this.#direct?.stop(codeOf(reason) ?? 4401);
    if (ws && reason === "closed") ws.close(1000);
    this.#failAll("CLOSED");
    // tell the frame the channel closed for a revocation (§12.1): the portal re-checks the access at once, so the
    // frame leaves in ~2 s instead of waiting for its next poll (T14.3). close() and `logout`/`replaced` do not notify
    // here (a ticket's 401 twice tells the frame 4401 itself, in connect()).
    if (!this.#root) this.#opts.onStop?.(reason);
    this.#settle();
    for (const k of this.#kids.values()) k.#stop(reason);
  }

  #failAll(code: Code): void {
    for (const [id, p] of this.#pending) this.#settleId(id, p, new DevuiError(code));
  }

  #settleId(id: number, p: Pending, err: DevuiError | null, value?: Message): void {
    this.#pending.delete(id);
    p.cancel?.();
    if (err) p.reject(err);
    else p.resolve(value);
  }

  #tx(ws: WebSocketLike, type: number, flags: number, id: number, payload: Uint8Array): void {
    const f = new Uint8Array(HDR_SIZE + payload.length);
    f.set(encodeHeader({ type, flags, session: this.#dev, id }), 0);
    f.set(payload, HDR_SIZE);
    ws.send(f);
    (this.#root ?? this).#lastTx = Date.now();
  }

  #out(data: Message, flags: number, level: number, timeout?: number): Promise<Message> {
    const root = this.#root ?? this;
    const ws = root.#ws;
    // the app's own Device has no device to send to: each of its devices does (§13d)
    if (this.#isApp) return Promise.reject(new DevuiError("UNAVAILABLE"));
    // a device of an app's page with no session in this connection (left out at its limit): nowhere to go
    if (!ws || (this.#root && root.#byIndex.get(this.#dev) !== this) || this.state === "connecting" || this.state === "reconnecting" || this.state === "closed") {
      return Promise.reject(new DevuiError(this.state === "closed" ? "CLOSED" : "OFFLINE"));
    }
    if (!this.user.canSend) return Promise.reject(new DevuiError("FORBIDDEN"));
    let body: Uint8Array;
    if (data instanceof ArrayBuffer) body = new Uint8Array(data);
    else if (ArrayBuffer.isView(data)) body = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    else {
      body = new TextEncoder().encode(typeof data === "string" ? data : JSON.stringify(data));
      flags |= F.TEXT;
    }
    if (body.length > this.#maxMsg) return Promise.reject(new DevuiError("TOO_LARGE"));
    const id = root.#nextId++; // ids are per connection, whatever the device (§13d)
    const room = this.#maxFrame - HDR_SIZE;
    return new Promise<Message>((resolve, reject) => {
      const p: Pending = { resolve, reject, level };
      if (timeout !== undefined) {
        p.cancel = deadline(root.#doc, timeout, () => this.#settleId(id, p, new DevuiError("TIMEOUT")));
      }
      this.#pending.set(id, p);
      // pieces by the device's MAX_RX_FRAME, all with the message's id (§7.3, §12); an empty message is one frame
      let at = 0;
      do {
        const n = Math.min(room, body.length - at);
        const last = at + n >= body.length;
        this.#tx(ws, T.DATA, flags | (last ? 0 : F.MORE), id, body.subarray(at, at + n));
        at += n;
      } while (at < body.length);
    });
  }

  #in(buf: Uint8Array): void {
    this.#lastRx = Date.now();
    const o = this.#rcv.feed(buf);
    const h = "header" in o ? o.header : null;
    const t: Tlvs = new Map(o.kind === "control" ? o.tlvs.map((x) => [x.type, x.value]) : []);
    // an app's page (§13d): what carries a `device` is that device's; the receiver let only the open ones through
    const to = h?.session ? this.#byIndex.get(h.session) : this;
    if (h?.type === T.WELCOME) {
      if (o.kind !== "control") return; // a WELCOME the receiver refuses is not one: the timer decides
      if (t.has(TLV_APP_DEVICES)) this.#app(t);
      else if (to && to !== this) to.#welcome(t);
      else if (this.#hello !== 2) this.#welcome(t);
      return;
    }
    if (this.#hello === 0) this.#f0(); // the WELCOME is the first frame of a relay of the F1: this one is of the F0
    if (!h || !to || to.state === "closed") return; // a piece, or a type this version does not know (P7)
    to.#got(o, h, t, buf.subarray(HDR_SIZE));
  }

  /** What the receiver let through, on the device it is of. */
  #got(o: ReturnType<WebReceiver["feed"]>, h: { type: number; flags: number; id: number }, t: Tlvs, raw: Uint8Array): void {
    if (o.kind === "deliver") this.#data(h, o.data);
    else if (o.kind === "error") {
      // a reply the receiver refused (past the limit, pieces that do not match) fails its request at once with that
      // code; the receiver refuses the rest of it (§7.3), and without this the request would wait for its timeout
      const p = this.#pending.get(h.id);
      if (h.type === T.DATA && h.flags & F.REPLY && p?.level === 0) this.#settleId(h.id, p, new DevuiError(CODES[o.code] ?? `E${o.code}`));
    } else if (o.kind === "control") {
      if (h.type === T.ACK) {
        const level = t.get(TLV_ACK_LEVEL)?.[0] ?? 1;
        const p = this.#pending.get(h.id);
        if (p && p.level !== 0 && level >= p.level) this.#settleId(h.id, p, null);
      } else if (h.type === T.ERROR) {
        const code = num(t.get(TLV_ERROR_CODE)) ?? 0;
        const retry = num(t.get(TLV_RETRY_AFTER_MS));
        if (retry !== undefined) this.#retryAfter = { ms: retry, at: Date.now() };
        const name = CODES[code] ?? `E${code}`;
        if (name === "OFFLINE") this.#setState("offline");
        const p = this.#pending.get(h.id);
        if (p) this.#settleId(h.id, p, new DevuiError(name, retry));
      } else if (h.type === T.EVENT) {
        const kind = num(t.get(TLV_EVENT_KIND));
        if (kind === 1) this.#presence(t);
        else if (kind === 2) this.#update(t);
      } else if (h.type === T.GOAWAY) {
        // come back at an instant drawn in the window, even if the 1012 arrives first (§12.1, P15)
        const within = num(t.get(TLV_RECONNECT_WITHIN_MS)) ?? 0;
        const ws = this.#ws;
        if (!ws || this.#root) return;
        const wait = Math.floor(this.#opts.random() * within);
        this.#goaway = Date.now() + wait;
        this.#at("goaway", wait, () => {
          ws.close(1000);
          this.#closed(ws, 1012);
        });
      }
      else if (h.type === T.RTC) this.#direct?.frame(raw);
      // PONG: nothing but the keepalive's clock
    }
  }

  /** The receiver checked the required TLVs (ROLE, CAN_SEND, USER_PSEUDONYM, PRESENCE) and every size. On a device of
   * an app's page, only what is the device's: the connection's keepalive, token and limits are the app's. */
  #welcome(t: Tlvs): void {
    this.#hi(t);
    this.#maxFrame = num(t.get(TLV_MAX_RX_FRAME)) ?? this.#opts.maxFrame;
    this.#maxMsg = num(t.get(TLV_MAX_RX_MSG)) ?? this.#opts.maxMsg;
    if (!this.#root) this.#rcv.maxMsg = Math.min(this.#rcv.maxMsg, num(t.get(TLV_MAX_TX_MSG)) ?? Infinity);
    this.#lastState(t);
    const hash = t.get(TLV_BUNDLE_HASH);
    if (this.#bundle === null) {
      this.#bundle = hash ? hex(hash) : null;
      this.#range = str(t.get(TLV_PROTO_RANGE));
    } else if (hash && hex(hash) !== this.#bundle) this.#update(t); // the bundle changed while the lib was away
    this.#presence(t);
    const r = this.#root;
    if (!r) this.#go();
    else if (r.#faltam > 0 && --r.#faltam === 0) r.#settle();
  }

  /** What every WELCOME says: the role, the pseudonym and canSend; the keepalive and the cloud's time. */
  #hi(t: Tlvs): void {
    this.#clear("welcome");
    this.#hello = 2;
    this.user = { ...this.user, id: hex(t.get(TLV_USER_PSEUDONYM) as Uint8Array), role: ROLES[num(t.get(TLV_ROLE)) as number] ?? "reader", canSend: t.get(TLV_CAN_SEND)?.[0] === 1 };
    this.#pingMs = (num(t.get(TLV_PING_INTERVAL_S)) ?? PING_INTERVAL_S) * 1000;
    this.#pongMs = (num(t.get(TLV_PONG_TIMEOUT_S)) ?? PONG_TIMEOUT_S) * 1000;
    const server = num(t.get(TLV_SERVER_TIME_MS));
    this.#skew = server === undefined ? 0 : server - Date.now();
  }

  /** The connection is up: connect() has its answer, and the keepalive and the token's renewal run. */
  #go(): void {
    this.#settle();
    this.#beat();
    this.#renew();
  }

  /** An app's WELCOME (§13d): the user in the app and its devices, each a Device of the page kept across connections
   * (an alias the token no longer reaches closes with `unlinked`); the ones left out at their limit wait offline. */
  #app(t: Tlvs): void {
    this.#hi(t);
    const list = appDevices(t.get(TLV_APP_DEVICES) as Uint8Array) ?? [];
    this.#byIndex.clear();
    const seen = new Set<string>();
    list.forEach(([st, alias], i) => {
      seen.add(alias);
      let k = this.#kids.get(alias);
      if (!k) this.#kids.set(alias, (k = new Device(this.#dial, "", this.#opts, () => {}, this)));
      k.#dev = i + 1;
      if (st === 0) this.#byIndex.set(i + 1, k);
      else k.#setState("offline");
    });
    for (const [alias, k] of this.#kids) {
      if (!seen.has(alias)) {
        this.#kids.delete(alias);
        k.#stop("unlinked");
      }
    }
    (this as { devices: readonly string[] }).devices = list.map(([, a]) => a);
    this.#isApp = true;
    this.#setState("online");
    // connect() waits for each open device's WELCOME, which comes right after this one (never more than 1 s)
    this.#faltam = this.#byIndex.size;
    this.#beat();
    this.#renew();
    if (this.#faltam === 0) this.#settle();
    else this.#at("devs", this.#opts.welcomeMs, () => this.#settle());
  }

  /** The last state the cloud kept (spec §13b.3): its three TLVs together, or none. One or two of them are a relay's
   * defect: ignored, and registered; the WELCOME still counts (P48). A newer state the tab already has stays. */
  #lastState(t: Tlvs): void {
    const data = t.get(TLV_LAST_STATE);
    const at = num(t.get(TLV_LAST_STATE_AT_MS));
    const flags = t.get(TLV_LAST_STATE_FLAGS);
    if (data === undefined || at === undefined || flags === undefined) {
      if ((data ?? at ?? flags) !== undefined) console.warn("LAST_STATE");
      return;
    }
    const known = this.lastKnown;
    if (known && known.at > at) return;
    this.#setLastKnown({ data: (flags[0] as number) & F.TEXT ? text(data) : data.slice().buffer, at });
  }

  #setLastKnown(v: { data: Message; at: number }): void {
    (this as { lastKnown: { data: Message; at: number } | null }).lastKnown = v;
  }

  #presence(t: Tlvs): void {
    const on = num(t.get(TLV_PRESENCE));
    if (on === undefined) return;
    this.#caps = (t.get(TLV_RTC_CAPS)?.[0] ?? 0) & 1;
    const was = this.#told;
    this.#told = on;
    if (was !== undefined && was !== on) this.#opts.onPresence?.();
    this.presence = { since: num(t.get(TLV_SINCE_MS)) ?? null, reason: num(t.get(TLV_REASON)) ?? null };
    this.#setState(on === 1 ? "online" : "offline");
  }

  /** A new bundle: the page reloads by itself only when the new protocol range does not cross its own (§7.5). */
  #update(t: Tlvs): void {
    const hash = t.get(TLV_BUNDLE_HASH);
    const u: Update = { hash: hash ? hex(hash) : null, range: str(t.get(TLV_PROTO_RANGE)) };
    if (u.hash !== null) this.#bundle = u.hash;
    this.#emit("update", u);
    const a = span(this.#range);
    const b = span(u.range);
    // the page of an app is not its devices' bundle: their updates never reload it
    if (a && b && !this.#root && (b[1] < a[0] || a[1] < b[0])) (globalThis as { location?: { reload(): void } }).location?.reload();
  }

  /** PING after PING_INTERVAL_S without sending; the relay answers at once, so PONG_TIMEOUT_S without any frame of
   * the relay is a dead connection: close it and reconnect (§12.1). */
  #beat(): void {
    const ws = this.#ws;
    if (!ws) return;
    const now = Date.now();
    if (now - this.#lastRx >= this.#pongMs) {
      ws.close(1000);
      this.#closed(ws, 1006);
      return;
    }
    if (now - this.#lastTx >= this.#pingMs) this.#tx(ws, T.PING, 0, 0, new Uint8Array(0));
    this.#at("beat", Math.min(this.#lastTx + this.#pingMs, this.#lastRx + this.#pongMs) - now, () => this.#beat());
  }

  /** TOKEN with a fresh token when the one in use turns 4 min (a reused one sooner than 4 min after the open, never
   * before TOKEN_RENEW_MIN_MS); a failed renewal waits 4 min more, and leaves it to the relay's 4401 at `exp` + 60 s. */
  #renew(failed = false): void {
    const get = this.#opts.getToken;
    if (!get) return;
    const at = failed ? undefined : this.#opts.tokenAt?.();
    const ms = at === undefined ? TOKEN_RENEW_MS : Math.min(TOKEN_RENEW_MS, Math.max(TOKEN_RENEW_MIN_MS, at + TOKEN_RENEW_MS - Date.now()));
    this.#at("token", ms, () => {
      const ws = this.#ws;
      Promise.resolve()
        .then(get)
        .catch(() => null)
        .then((t) => {
          if (ws !== this.#ws || !ws) return;
          if (t) {
            this.#token = t;
            this.#tx(ws, T.TOKEN, 0, this.#nextId++, encodeTlv(TLV_TOKEN_VALUE, new TextEncoder().encode(t)));
          }
          this.#renew(!t); // the next one
        });
    });
  }

  #data(h: { flags: number; id: number }, data: Uint8Array): void {
    const msg = h.flags & F.TEXT ? text(data) : data.slice().buffer;
    this.#setState("online"); // the device spoke: it is there
    if (h.flags & F.REPLY) {
      const p = this.#pending.get(h.id);
      if (p && p.level === 0) this.#settleId(h.id, p, null, msg);
      return;
    }
    const meta: MessageMeta = { state: (h.flags & F.STATE) !== 0 };
    // the state updates lastKnown as it comes, with the cloud's time estimated by the WELCOME's (DP23): a reply is not
    // a state the cloud keeps, and went to request() above
    if (meta.state) this.#setLastKnown({ data: msg, at: Date.now() + this.#skew });
    const early = this.#early;
    if (early) {
      early.push([msg, meta, data.length]);
      for (this.#earlyBytes += data.length; this.#earlyBytes > EARLY_MAX_BYTES; ) {
        this.#earlyBytes -= (early.shift() as [Message, MessageMeta, number])[2];
      }
    } else this.#emit("message", msg, meta);
    if (h.flags & F.TEXT) return;
    // a message of the contract (contrato-1.md §3): 0xD4 to 0xD7 is a whole state
    const m = data[0] as number;
    const now = Date.now();
    const tail = this.#tail;
    if (m >> 2 === 0x35) tail.length = 0;
    if (m >> 4 === 0xd && data.length <= 8192 && tail.length < 64) tail.push([data, now]);
    if (this.#tap) safely(this.#tap, data, now);
  }
}

/** A little-endian unsigned integer (the receiver checked its size); undefined when absent. */
function num(v: Uint8Array | undefined): number | undefined {
  return v?.reduceRight((x, b) => x * 256 + b, 0);
}

function str(v: Uint8Array | undefined): string | null {
  return v ? new TextDecoder().decode(v) : null;
}

function hex(v: Uint8Array): string {
  return Array.from(v, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** A protocol range, `"1"` or `"1-2"`; null when absent or of another form (then the lib never reloads by itself). */
function span(s: string | null): [number, number] | null {
  const m = s === null ? null : /^(\d+)(?:-(\d+))?$/.exec(s);
  return m ? [Number(m[1]), Number(m[2] ?? m[1])] : null;
}

/** TEXT is JSON when it parses to an object or array; else the string itself (§7.5). */
function text(b: Uint8Array): Message {
  const s = new TextDecoder().decode(b);
  try {
    const v: unknown = JSON.parse(s);
    if (v !== null && typeof v === "object") return v;
  } catch {
    // not JSON
  }
  return s;
}

/** A value of the page's fragment (`#t=...`), percent-decoded; a `+` stays a `+` (URLSearchParams would make it a
 * space, and the secret would no longer match). */
function fragment(hash: string, key: string): string {
  for (const kv of hash.replace(/^#/, "").split("&")) {
    const i = kv.indexOf("=");
    if (i > 0 && kv.slice(0, i) === key) {
      try {
        return decodeURIComponent(kv.slice(i + 1));
      } catch {
        return kv.slice(i + 1);
      }
    }
  }
  return "";
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

function safely(fn: Handler, ...args: unknown[]): void {
  try {
    (fn as (...a: unknown[]) => void)(...args);
  } catch (e) {
    if (typeof globalThis.reportError === "function") globalThis.reportError(e);
    else console.error(e);
  }
}

const [pageRoute, routePort] = createRoute(
  fragment((globalThis as { location?: Location }).location?.hash ?? "", "route"),
  safely,
  () => new DevuiError("INVALID"),
);
/** Which screen of the page is open. Import it as `import * as tf from "/_devui/v1.js"` and use `tf.route?.go(…)`:
 * `import { route }` stops the whole page where the lib is older than it. */
export const route: Route = pageRoute;

const [pageVisible, visiblePort] = createVisible((globalThis as { document?: DocLike }).document, safely);
/** Whether the person sees the page. Import it as `import * as tf from "/_devui/v1.js"` and use `tf.visible?.on(…)`:
 * `import { visible }` stops the whole page where the lib is older than it. */
export const visible: Visible = pageVisible;

const [pagePhone, phonePort] = createPhone(
  safely,
  // the browser may keep the failure of an address, so each try has its own
  async () => (await load<{ createCalls: typeof createCalls }>("phone.js?" + Date.now())).createCalls(viaPort, DevuiError, safely),
  () => Promise.reject(new DevuiError("UNAVAILABLE")),
);
/** The phone's alarm, location, call for help and Bluetooth, in the app. Import it as `import * as tf from "/_devui/v1.js"`
 * and use `tf.phone?.status()`: `import { phone }` stops the whole page where the lib is older than it. */
export const phone: Phone = pagePhone;

/** The portal's port (§7.3, steps 1 and 2): `devui:hello` to `window.parent`, only to the listed portals, every second;
 * the port is taken only from one of them and only from `window.parent`. Null when there is no parent or no port came. */
function portalPort(win: WindowLike, origins: readonly string[], doc: DocLike | undefined): Promise<PortLike | null> {
  const parent = win.parent as { postMessage?: (m: unknown, origin: string) => void } | null;
  // the main document of the app's WebView has no parent: the host is the app, through the bridge
  const bridge = !parent || parent === win ? win.ReactNativeWebView : undefined;
  if (bridge) return appPort(win, bridge, doc);
  if (!parent || parent === win || typeof parent.postMessage !== "function" || origins.length === 0) return Promise.resolve(null);
  return new Promise((resolve) => {
    const done = (port: PortLike | null): void => {
      clearInterval(hello);
      cancel();
      win.removeEventListener("message", on);
      resolve(port);
    };
    const on = (ev: PortalMessage): void => {
      const port = ev.ports?.[0];
      if (ev.source === parent && origins.includes(ev.origin) && (ev.data as { type?: unknown } | null)?.type === "devui:port" && port && ev.ports.length === 1) done(port);
    };
    const say = (): void => {
      for (const o of origins) {
        try {
          parent.postMessage?.({ type: "devui:hello", v: 1 }, o);
        } catch {
          // an origin the browser does not take: the next one
        }
      }
    };
    win.addEventListener("message", on);
    say();
    const hello = setInterval(say, 1000);
    const cancel = deadline(doc, PORT_WAIT_MS, () => done(null));
  });
}

/** The app's bridge as the port (spec §12.1, the app's transport): the page is the main document of the app's WebView,
 * with no parent window nor MessageChannel. `devui:hello` goes as JSON text through the bridge, every second, until the
 * host answers `devui:port` (exactly that) by calling `window.devuiHost(text)`; from then on the bridge is the port, with
 * the same messages as JSON texts. JSON has no bytes: the `data` of a `devui:frame` (the vault mode) crosses as `b64`. */
function appPort(win: WindowLike, bridge: { postMessage(text: string): void }, doc: DocLike | undefined): Promise<PortLike | null> {
  const fns = new Set<(ev: { data: unknown }) => void>();
  const post = (m: unknown): void => {
    const d = isObj(m) ? m.data : undefined;
    if (d instanceof ArrayBuffer) {
      // in pieces: a frame as the arguments of one call would pass the engine's ceiling of arguments (65,535 in WebKit)
      const u = new Uint8Array(d);
      let s = "";
      for (let i = 0; i < u.length; i += 8192) s += String.fromCharCode(...u.subarray(i, i + 8192));
      m = { type: (m as { type: unknown }).type, b64: btoa(s) };
    }
    bridge.postMessage(JSON.stringify(m));
  };
  // as a MessagePort, what comes before the port is started waits for it (the host may say `devui:vault` at once)
  let held: unknown[] | null = [];
  const give = (m: unknown): void => {
    for (const f of [...fns]) f({ data: m });
  };
  const port: PortLike = {
    postMessage: post,
    addEventListener: (_t, f) => void fns.add(f),
    removeEventListener: (_t, f) => void fns.delete(f),
    start: () => {
      const q = held;
      held = null;
      q?.forEach(give);
    },
  };
  return new Promise((resolve) => {
    let open = false;
    const say = (): void => post({ type: "devui:hello", v: 1 });
    const done = (p: PortLike | null): void => {
      clearInterval(hello);
      cancel();
      // only its own: a later connect() of the page may have put its function there
      if (!p && win.devuiHost === host) delete win.devuiHost;
      resolve(p);
    };
    const host = (text: string): void => {
      let m: unknown;
      try {
        m = JSON.parse(text);
      } catch {
        return;
      }
      if (!isObj(m)) return;
      if (!open) {
        if (m.type === "devui:port" && Object.keys(m).length === 1) done(((open = true), port));
        return;
      }
      if (m.type === "devui:frame" && typeof m.b64 === "string") {
        try {
          m = { type: m.type, data: Uint8Array.from(atob(m.b64), (c) => c.charCodeAt(0)).buffer };
        } catch {
          return;
        }
      }
      if (held) held.push(m);
      else give(m);
    };
    win.devuiHost = host;
    // the timers before the first hello: a host that answers inside the bridge's call finds them to clear
    const hello = setInterval(say, 1000);
    const cancel = deadline(doc, PORT_WAIT_MS, () => done(null));
    say();
  });
}

/** The portal's errors of `devui:storage` (spec §12.1) as the page's codes; any other is `UNAVAILABLE`. */
const STORAGE_CODES: Record<string, Code> = { QUOTA: "QUOTA", INVALID: "INVALID", BUSY: "RATE_LIMITED" };

/** @internal The id after `n` of the requests through one port: counting up, back to 0 after 2³¹−1 (the portal takes
 * 0 to 2³¹). */
export const nextPortId = (n: number): number => (n >= 2 ** 31 - 1 ? 0 : n + 1);
const portIds = new WeakMap<PortLike, number>();

/** One request through the portal's port (`devui:storage`, `devui:db`): `v: 1` and an id (counting up per port); the answer is the message of
 * the same type with the same id. No port: `UNAVAILABLE`; no answer in `waitMs` of the page running (deadline()):
 * `TIMEOUT`. */
async function viaPort(portOf: (() => Promise<PortLike | null>) | undefined, waitMs: number, doc: DocLike | undefined, msg: Record<string, unknown>, fail: (code: Code) => DevuiError): Promise<Record<string, unknown>> {
  const port = portOf ? await portOf() : null;
  if (!port) throw fail("UNAVAILABLE");
  const id = portIds.get(port) ?? 0;
  portIds.set(port, nextPortId(id));
  return new Promise((resolve, reject) => {
    const done = (f: () => void): void => {
      cancel();
      port.removeEventListener("message", on);
      f();
    };
    const on = (ev: { data: unknown }): void => {
      const m = ev.data as Record<string, unknown>; // may be null
      if (m?.type === msg.type && m.id === id) done(() => resolve(m));
    };
    const cancel = deadline(doc, waitMs, () => done(() => reject(fail("TIMEOUT"))));
    port.addEventListener("message", on);
    port.start?.();
    port.postMessage({ ...msg, v: 1, id });
  });
}

/** The cloud's HTTP statuses of a refused request (§13k.2) as the page's codes; any other is `UNAVAILABLE`. */
const DB_CODES: Record<number, Code> = { 400: "INVALID", 402: "QUOTA", 403: "FORBIDDEN", 404: "NOT_FOUND", 413: "TOO_LARGE", 429: "RATE_LIMITED" };

const unavailable = (c: Code): DbError => new DbError(c, "indisponivel", 0);

/** The body of the portal's answer to a `devui:db` or a `devui:files` (the cloud's HTTP status and body), or the
 * DbError of its refusal. */
// each caller types its own answer
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function bodyOf(m: Record<string, unknown>): any {
  const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
  const s = typeof m.status === "number" ? m.status : 0;
  const b = isObj(m.body) ? m.body : {};
  if (s === 200 || s === 201) return b;
  const ms = m.retry_after_ms;
  throw new DbError(DB_CODES[s] ?? "UNAVAILABLE", str(b.error) ?? "indisponivel", s, str(b.why), str(b.field), typeof ms === "number" ? ms : undefined);
}

/** `s.files` through the portal's port (spec §13n.5): `devui:files` with `v: 1`, an id and the `op` (`list`, or `url`,
 * `download` and `delete` with the `file`); the answer as a `devui:db`'s. The device is the frame's own, never the
 * page's to say. The download is the portal's to start (07/12/2026): the frame may not navigate to the storage (the
 * portal's `frame-src`), so a link of the page's own never worked there. */
function filesOf(portOf: (() => Promise<PortLike | null>) | undefined, waitMs: number, doc: DocLike | undefined): DeviceFiles {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const go = async (op: string, file?: string): Promise<any> => {
    if (file !== undefined && !/^[0-9a-f]{24}$/.test(file)) throw new DbError("INVALID", "invalido", 0, "", "file");
    return bodyOf(await viaPort(portOf, waitMs, doc, file === undefined ? { type: "devui:files", op } : { type: "devui:files", op, file }, unavailable));
  };
  return {
    list: () => go("list"),
    url: (id) => go("url", id),
    delete: async (id) => void (await go("delete", id)),
    download: async (id) => void (await go("download", id)),
  };
}

/** One request of the simple database, or of the history, through the port. */
// each caller types its own answer
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function askDb(portOf: (() => Promise<PortLike | null>) | undefined, waitMs: number, doc: DocLike | undefined, scope: string, q: object): Promise<any> {
  const dates = function (this: Record<string, unknown>, k: string, v: unknown): unknown {
    return this[k] instanceof Date ? { $date: v } : v;
  };
  let query: unknown;
  try {
    query = JSON.parse(JSON.stringify(q, dates)); // no undefined, no Date, no cycle
  } catch {
    throw new DbError("INVALID", "invalido", 0, "not JSON");
  }
  return bodyOf(await viaPort(portOf, waitMs, doc, { type: "devui:db", scope, query }, unavailable));
}

/** `s.db` through the portal's port (P82, §5 of the T15.1 survey): `devui:db` with `v: 1`, an id, the scope (`device`
 * or `account`: the portal's route) and the request of §13k.4 without `scope`; the answer with the same id carries the
 * HTTP status, the body and, on a 429 or a 503, `retry_after_ms`. A `Date` goes as `{"$date"}`. */
function dbOf(portOf: (() => Promise<PortLike | null>) | undefined, waitMs: number, doc: DocLike | undefined): DeviceDb {
  const tables = (scope: "device" | "account") => (table: string): DbTable => {
    const go = (op: string, q: object) => askDb(portOf, waitMs, doc, scope, { ...q, op, table }); // never another op or table
    return {
      insert: (record, o = {}) => go("insert", { record, op_id: o.opId }),
      update: (id, set) => go("update", { id, set }),
      updateWhere: (filter, set) => go("update_where", { filter, set }),
      delete: (id) => go("delete", { id }),
      deleteWhere: (filter) => go("delete_where", { filter }),
      find: (o = {}) => go("find", o),
      aggregate: (o) => go("aggregate", { filter: o.filter, group_by: o.groupBy, tz: o.tz, calc: o.calc }),
    };
  };
  return { table: tables("device"), account: { table: tables("account") } };
}

/** `s.storage` through the portal's port (decision of 16/10, spec §12.1): `devui:storage` with `v: 1`, an id and the
 * operation; the answer with the same id. No port (the F0's secret, no portal's frame): `UNAVAILABLE`. */
function storageOf(portOf: (() => Promise<PortLike | null>) | undefined, waitMs: number, doc: DocLike | undefined): DeviceStorage {
  const ask = async (op: string, extra: Record<string, string>): Promise<Record<string, unknown>> => {
    const m = await viaPort(portOf, waitMs, doc, { type: "devui:storage", op, ...extra }, (c) => new DevuiError(c));
    if (m.ok !== true) throw new DevuiError(STORAGE_CODES[String(m.error)] ?? "UNAVAILABLE");
    return m;
  };
  const keyOf = (key: unknown): string => {
    if (typeof key !== "string" || key.length === 0 || key.length > MAX_KEY) throw new DevuiError("INVALID");
    return key;
  };
  return {
    async get(key) {
      const m = await ask("get", { key: keyOf(key) });
      if (typeof m.value !== "string") return undefined;
      try {
        return JSON.parse(m.value) as unknown;
      } catch {
        return undefined; // not kept by the lib: nothing the page can read
      }
    },
    async set(key, value) {
      const k = keyOf(key);
      let text: string | undefined;
      try {
        text = JSON.stringify(value);
      } catch {
        throw new DevuiError("INVALID"); // a cycle, a BigInt
      }
      if (typeof text !== "string") throw new DevuiError("INVALID"); // undefined, a function
      await ask("set", { key: k, value: text });
    },
    async delete(key) {
      await ask("delete", { key: keyOf(key) });
    },
    async keys() {
      const m = await ask("keys", {});
      return Array.isArray(m.keys) ? m.keys.filter((k): k is string => typeof k === "string") : [];
    },
  };
}

/** A token through the port (§7.3, step 3): `devui:token` with an id, the answer with the same id; null when the portal
 * says none, sends something else, or does not answer in time. The locale, the theme and the time zone come with it.
 * `later` hears that the null is for now (proposal of 22/12/2026): a plain `token: null`, or no answer in time. */
function askToken(port: PortLike, user: (m: Record<string, unknown>) => void, later: () => void, doc: DocLike | undefined): Promise<string | null> {
  const id = Math.floor(Math.random() * 2 ** 31);
  return new Promise((resolve) => {
    const done = (t: string | null, now = false): void => {
      cancel();
      port.removeEventListener("message", on);
      if (now) later();
      resolve(t);
    };
    const on = (ev: { data: unknown }): void => {
      const m = ev.data;
      if (!isObj(m)) return;
      // the vault mode (spec §12.1, P79): the portal's first message on the port, before any answer, exactly this (a
      // field more refuses it); no token, ever
      if (m.type === "devui:vault" && m.v === 1 && Object.keys(m).length === 2) {
        port.vault = true;
        done(null);
      }
      if (m.type !== "devui:token" || m.id !== id) return;
      const t = typeof m.token === "string" && m.token.length <= 1024 && TOKEN_RE.test(m.token) ? m.token : null;
      if (t) {
        user(m);
        if (typeof m.ticket === "string") port.ticket = m.ticket;
      }
      // `null` is the host without a token for now (its network, its server); with `error: "ended"`, the session or
      // the access is over; a token out of shape is none, for good
      done(t, m.token === null && m.error !== "ended");
    };
    const cancel = deadline(doc, PORT_WAIT_MS, () => done(null, true));
    port.addEventListener("message", on);
    port.start?.();
    port.postMessage({ type: "devui:token", id });
  });
}

/** The channel through the portal's port, in the vault mode (spec §12.1, P79): `devui:open` in the place of a WebSocket;
 * `devui:opened`, `devui:frame` (a frame of devui-web.1, the DATA in clear) and `devui:close` back, the same events. */
function portSocket(port: PortLike): WebSocketLike {
  const s = {
    send: (d: Uint8Array) => port.postMessage({ type: "devui:frame", data: d.buffer }),
    close: (code?: number) => port.postMessage({ type: "devui:close", code }),
  } as WebSocketLike;
  port.addEventListener("message", ({ data: m }) => {
    ({ "devui:opened": s.onopen, "devui:frame": s.onmessage, "devui:close": s.onclose } as Record<string, ((m: never) => void) | null>)[(m as { type: string } | null)?.type as string]?.(m as never);
  });
  port.postMessage({ type: "devui:open", v: 1 });
  return s;
}

/** @internal The part of the window the link mediation uses. */
export interface LinkWindow {
  location: { href: string; host: string };
  open: unknown;
  document: { addEventListener(type: "click", fn: (e: { defaultPrevented: boolean; target: unknown; preventDefault(): void }) => void, capture: boolean): void };
}

/** @internal Decision of 30/10 (F3 T14.7, Q8; spec §12.1): the frame's sandbox has no `allow-popups`, so the page
 * opens no window of its own. `window.open` and a click on a link that would open a window (`target` other than
 * `_self`) or leave the frame (another host) become `{type: "devui:link", v: 1, url}` to the portal, through the port;
 * the portal shows the address and opens it, without `opener`, only when the user confirms. Only http(s): anything
 * else stays the browser's (a `javascript:` the CSP refuses, a `download`). `window.open` always returns null. */
export function mediateLinks(w: LinkWindow | undefined, portOf: () => Promise<PortLike | null>, local = (): boolean => false): void {
  if (!w?.document || (w as { __devuiLinks?: boolean }).__devuiLinks) return;
  (w as { __devuiLinks?: boolean }).__devuiLinks = true;
  const open = w.open as (...a: unknown[]) => unknown;
  const ask = (to: unknown, force: boolean): boolean => {
    let u: URL;
    try {
      u = new URL(String(to), w.location.href);
    } catch {
      return false;
    }
    if (!/^https?:$/.test(u.protocol) || (!force && u.host === w.location.host)) return false;
    void portOf().then((p) => p?.postMessage({ type: "devui:link", v: 1, url: u.href }), () => undefined);
    return true;
  };
  // the local mode (F3 T9.2, P77) is no frame: links and window.open stay the browser's
  w.open = (...a: unknown[]): unknown => {
    if (local()) return open.apply(w, a);
    if (a[0] !== undefined && a[0] !== "") ask(a[0], true);
    return null;
  };
  w.document.addEventListener("click", (e) => {
    const a = (e.target as { closest?: (s: string) => unknown } | null)?.closest?.("a[href],area[href]") as { href: unknown; getAttribute(n: string): string | null; hasAttribute(n: string): boolean } | null | undefined;
    if (e.defaultPrevented || !a || a.hasAttribute("download") || local()) return;
    const t = (a.getAttribute("target") ?? "").toLowerCase();
    // an SVG <a>: its href is an SVGAnimatedString, the attribute in baseVal
    const h = a.href as { baseVal?: unknown };
    if (ask(typeof h === "string" ? h : h?.baseVal, t !== "" && t !== "_self")) e.preventDefault();
  }, false);
}

/** The device by its schema: `schema` is the module `devui schema gen` makes, and what comes is its `thing`: `thing.state`,
 * `thing.set()`, each action as a method, `thing.on`, and in `thing.tf` the `Device` of always. */
export function connect<T = Device>(schema: { readonly __thing?: T }, opts?: ThingOptions): Promise<T>;
/** On a page of several devices, the schema of each alias: a `thing` for each, or null for the one that is not linked. */
export function connect<M extends { readonly [alias: string]: { readonly __thing?: unknown } }>(schemas: M, opts?: ThingOptions): Promise<{ [A in keyof M]: (M[A] extends { readonly __thing?: infer T } ? T : never) | null }>;
/** Opens the device's channel; resolves once the first attempt settles (online or offline after the WELCOME, online
 * on a relay of the F0, reconnecting, or closed). */
export function connect(opts?: ConnectOptions): Promise<Device>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function connect(opts: any = {}, more: ThingOptions = {}): Promise<unknown> {
  // a schema, or one for each alias
  if ([opts, ...Object.values<{ format?: unknown; versions?: unknown } | null>(opts)].some((s) => s?.format === 2 && s.versions)) {
    const get = more.thingModule ?? (() => load<{ open: typeof open }>("thing.js").catch(() => load<{ open: typeof open }>("thing.js?1")));
    return get().then((m) => m.open(opts, more, connect));
  }
  return page(opts);
}
function page(opts: ConnectOptions): Promise<Device> {
  const g = globalThis as { location?: Location; fetch?: ConnectOptions["fetch"]; window?: WindowLike; document?: DocLike };
  const doc = opts.document ?? g.document;
  const loc = g.location;
  const device = opts.device ?? loc?.hostname.split(".")[0] ?? "";
  const secret = opts.token ?? fragment(loc?.hash ?? "", "t");
  const base = opts.url ?? `${loc?.protocol === "https:" ? "wss" : "ws"}://${loc?.host ?? ""}/_devui/ws`;
  let d: Device | undefined;
  // F0 and the test environment: the development secret in the URL (§12)
  if (secret) {
    return new Promise((resolve) => {
      d = new Device((t) => ({ url: `${base}?d=${encodeURIComponent(device)}&t=${encodeURIComponent(t)}` }), secret, opts, () => resolve(d as Device));
    });
  }
  // F1 (§7.3): the env, the portal's port, the token, the ticket
  const http = opts.fetch ?? g.fetch;
  const win = opts.window ?? g.window;
  let port: Promise<PortLike | null> | null = null;
  /** The port once it arrived: a `devui:closed` goes to it when the channel closes for a revocation, and a
   * `devui:presence` when a device's presence changes. */
  let heldPort: PortLike | null = null;
  /** The board serves the page itself (F3 T9.2, spec §13g, P77): no portal, token nor ticket; its login is a cookie. */
  let local = false;
  /** `/_devui/env`, once per page in the cloud; 401 is the board's answer to a page whose login ended. */
  let envP: Promise<unknown> | null = null;
  const env = (): Promise<unknown> =>
    (envP ??= Promise.resolve()
      .then(() => http?.("/_devui/env", { cache: "no-store", credentials: "same-origin" }))
      .then((r) => (r?.ok ? r.json() : r?.status === 401 ? 401 : null))
      .catch(() => null)
      .then((e) => {
        if (!e) envP = null; // asked again at the next attempt
        return e;
      }));
  /** The `devui:user` that came through the port: a token asked before the last one carries the preferences the portal
   * had then, and never takes the user back to them. */
  let userSeq = 0;
  const user = (m: Record<string, unknown>, keep = true): void => {
    if (d && d.state !== "closed") takeUser(d, m, keep);
  };
  const fromPortal = async (later: () => void): Promise<string | null> => {
    if (!http || !win) return null;
    port ??= env()
      .then((e) => {
        const o = isObj(e) && e.mode === "cloud" && Array.isArray(e.portalOrigins) ? e.portalOrigins : [];
        // https only, and the loopback's http of the simulator (devui-sim, F3 T14.6), which has no certificate: the env
        // comes from the label's own origin, and the cloud's lists only https portals
        return portalPort(win, o.filter((x): x is string => typeof x === "string" && PORTAL_ORIGIN.test(x)), doc);
      })
      .catch(() => null)
      .then((p) => {
        // the portal's `devui:user` (T22.4): only through this port, the token's, never from the window; in its exact
        // shape, the type and the three, no field more nor less
        if (p) {
          routePort(p);
          visiblePort(p);
          phonePort(p);
          (heldPort = p).addEventListener("message", ({ data: m }: { data: any }) => m?.type === "devui:user" && Object.keys(m).length === 4 && "locale" in m && "theme" in m && "time_zone" in m && (userSeq++, user(m)));
        } else port = null; // asked again at the next attempt
        return p;
      });
    const p = await port;
    const seq = userSeq;
    return p ? askToken(p, (m) => seq === userSeq && user(m), later, doc) : null;
  };
  /** The last token and when it was asked for, together: one older than 4 min is not reused (§12.1). The ask, not the
   * answer: a page frozen between the two sees the answer late, and the token is as old as the ask at most. */
  let had: string | null = null;
  let tokenAt = 0;
  /** A fresh token, and whether its absence ends the session (`logout`): no port, the vault, a token out of shape,
   * the host's `error: "ended"`, a getToken of the page. Not the host's plain `token: null`, nor no answer in time:
   * those are for now, and the lib reconnects with its backoff (proposal of 22/12/2026). */
  const ask = async (): Promise<[string | null, boolean]> => {
    let later = false;
    let t: string | null = null;
    if (!heldPort?.vault) {
      const asked = Date.now();
      try {
        t = (await (opts.getToken ? opts.getToken() : fromPortal(() => (later = true)))) || null;
        if (t) {
          had = t;
          tokenAt = asked;
        }
      } catch {
        // the page's getToken failed: no token
      }
    }
    return [t, !later];
  };
  const fresh = async (): Promise<string | null> => (await ask())[0];
  /** A notice to the frame, through the port (§12.1), when the port came. */
  const post = (m: object): void => {
    try {
      heldPort?.postMessage(m);
    } catch {
      // the port is gone: nothing to tell
    }
  };
  /** `devui:closed` with the close code. */
  const tell = (code: number): void => post({ type: "devui:closed", code });
  const onPresence = (): void => post({ type: "devui:presence" });
  const dial = async (): Promise<Dialed> => {
    if (!opts.getToken) {
      // a 401 (the board's login ended) has no portal either: the token's way below stops with `logout`
      const e = await env();
      if (isObj(e) && e.mode === "local") {
        // the board itself: the WebSocket of the same origin, where the browser sends the login's cookie; the env is
        // asked again at each attempt, so a login that ended (the board restarted) stops with `logout`
        envP = null;
        local = true;
        // the locale and the time zone the board got from its owner's account (T22.4); the theme is the browser's
        user({ locale: e.locale, time_zone: e.time_zone }, false);
        (d as { transport: Transport }).transport = "local";
        return { url: base };
      }
      // the board's page, its env not read: 401 is the login that ended; no answer (the board restarting), the backoff
      if (local) {
        envP = null;
        return e === 401 ? { stop: "logout" } : { wait: 0 };
      }
    }
    let [token, ended] = had && Date.now() - tokenAt < TOKEN_RENEW_MS ? [had, true] : await ask();
    if (heldPort?.vault) return { url: portSocket(heldPort) };
    const gift = heldPort?.ticket;
    if (gift && token) {
      delete heldPort!.ticket; // it opens one connection: refused, the next dial asks its own
      return { url: `${base}?t=${encodeURIComponent(gift)}` };
    }
    for (let tries = 0; ; tries++) {
      // no token for now (the host's network, its deadline): the backoff; the session over: `logout`
      if (!token || !http) return ended ? { stop: "logout" } : { wait: 0 };
      let r: Awaited<ReturnType<NonNullable<ConnectOptions["fetch"]>>>;
      try {
        r = await http("/_devui/ticket", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }), cache: "no-store", credentials: "omit" });
      } catch {
        return { wait: 0 };
      }
      const body: unknown = await r.json().catch(() => null);
      if (r.ok) {
        const t = isObj(body) ? body.ticket : null;
        return typeof t === "string" ? { url: `${base}?t=${encodeURIComponent(t)}` } : { wait: 0 };
      }
      // the refusals of §12.1, as the close reasons; a 401 asks one fresh token first
      if (r.status === 401 && tries === 0) {
        had = null; // refused: never reused, also when the host has no token now
        [token, ended] = await ask();
        continue;
      }
      const stop = r.status === 401 ? "logout" : r.status !== 409 && FINAL[4000 + r.status];
      // a fresh token refused too: the login expired; the frame hears it as a 4401 and says the session expired (not
      // after the page's own close() during the dial)
      if (r.status === 401 && d?.state !== "closed") tell(4401);
      if (stop) return { stop };
      // the plan's ceiling of tabs (T2.3): no retry, the page says why; any other 429 waits and tries again
      if (r.status === 429 && isObj(body) && body.error === "session_limit") return { stop: "session_limit" };
      return { wait: Number(r.headers.get("retry-after")) * 1000 || 0 };
    }
  };
  // the close codes that mean the access was revoked (§12.1): the frame hears them through the port and re-checks;
  // and 4409 replaced (27/11/2026): a newer tab took this one's place, which the guest link's page says (its ceiling
  // of tabs is the owner's); the other pages ignore it. And 4429 session_limit (30/12/2026): the portal says there are too
  // many tabs open
  const onStop = (reason: CloseReason): void => {
    const code = codeOf(reason);
    if (code !== undefined) tell(code);
    // the board's login ended: the page again, where the board shows its login (P77, decision 8)
    if (local && reason === "logout") loc?.reload();
  };
  // a 4401 (the token expired or was invalidated): the frame hears it and reloads once (DP38 (8)); the lib still asks
  // for a fresh token, so a portal that does not reload still gets its channel back
  const onClose = (code: number): void => {
    if (code === 4401) {
      tell(4401); // the frame reloads once
      had = null; // the dial asks a fresh one, and never reuses the refused (proposal of 22/12/2026)
    }
  };
  // `s.storage` waits for the port the first dial asked for; none (no portal's frame), UNAVAILABLE
  const storagePort = (): Promise<PortLike | null> => port ?? Promise.resolve(heldPort);
  const o: ConnectOptions = { ...opts, onPresence, getToken: fresh, onStop, onClose, storagePort, tokenAt: () => (had ? tokenAt : undefined), redial: () => !heldPort?.vault };
  if (!opts.window) mediateLinks(g.window as unknown as LinkWindow | undefined, storagePort, () => local);
  return new Promise((resolve) => {
    d = new Device(dial, "", o, () => resolve(d as Device));
  });
}
