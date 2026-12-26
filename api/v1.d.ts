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
 */
/** The device's connection as the page sees it. Open, as `Code`, `CloseReason` and `Role` (decision of 16/10): a later
 * v1 may add a state, so a page that switches over it keeps a `default`. */
export type State = "connecting" | "online" | "offline" | "reconnecting" | "closed";
/** The code of a `DevuiError`. Open: a later v1 may add one (a `default` in a page's switch). */
export type Code = "OFFLINE" | "FORBIDDEN" | "TOO_LARGE" | "RATE_LIMITED" | "EXPIRED" | "TIMEOUT" | "CLOSED" | "BAD_FRAME" | "UNAVAILABLE" | "QUOTA" | "INVALID" | "NOT_FOUND"
/** `direct()` (§13p.4): the device, the cloud or the browser has no direct channel. */
 | "DIRECT_UNSUPPORTED"
/** `direct()`: this access (a guest link without the permission) may not open one. */
 | "DIRECT_FORBIDDEN"
/** `direct()`: the networks did not let the page and the device reach each other. */
 | "DIRECT_BLOCKED"
/** `direct()`: only through the relay server would it go, and the account's allowance of the month is over. */
 | "DIRECT_QUOTA";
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
    send(data: unknown, opts?: {
        stream?: number;
    }): Promise<void>;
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
/** What a send or request fails with: `code` is one of the §7.6 names, or `E<number>` for one this version lacks. */
export declare class DevuiError extends Error {
    readonly code: string;
    readonly retryAfterMs: number | undefined;
    constructor(code: string, retryAfterMs?: number);
}
/** A value of a record of the account's simple database (P82, spec §13k.4): text (up to 1,024 characters), a number
 * (a 64-bit integer or a finite decimal), a boolean, or a date (`{"$date": "<ISO 8601 with the offset>"}`; a `Date`
 * goes as one). */
export type DbValue = string | number | boolean | Date | {
    $date: string;
};
/** A value as the cloud gives it back (a date always as `{"$date"}`). */
export type DbStored = string | number | boolean | {
    $date: string;
};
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
export type DbFilter = {
    and: DbFilter[];
} | {
    or: DbFilter[];
} | {
    [field: string]: DbValue | DbCondition;
};
/** A kept record: its `id` (24 hex digits), its `ts` (ISO) and its fields. */
export type DbRow = {
    id: string;
    ts: string;
    [field: string]: DbStored;
};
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
export type DbCalc = {
    sum: string;
} | {
    avg: string;
} | {
    min: string;
} | {
    max: string;
} | {
    count: true;
};
export interface DbAggregateOptions {
    filter?: DbFilter;
    /** None (one group), a field, `day`, `week` (from Monday) or `month` (in the `tz`); on the owner's page also `device`. */
    groupBy?: string;
    tz?: string;
    /** Up to 8, by the name each comes back under. */
    calc: Record<string, DbCalc>;
}
export interface DbAggregated {
    groups: Array<{
        key: DbStored | null;
        [calc: string]: DbStored | null;
    }>;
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
    insert(record: DbRecord, opts?: {
        opId?: string;
    }): Promise<DbInserted>;
    update(id: string, set: DbSet): Promise<{
        ok: true;
    }>;
    updateWhere(filter: DbFilter, set: DbSet): Promise<DbChanged>;
    delete(id: string): Promise<{
        ok: true;
    }>;
    deleteWhere(filter: DbFilter): Promise<DbChanged>;
    find(opts?: DbFindOptions): Promise<DbFound>;
    aggregate(opts: DbAggregateOptions): Promise<DbAggregated>;
}
/** `s.db` (P82): the device's records, and under `account` the owning account's (no device). The cloud checks the
 * user's role and, for a guest, the table's marks; the scope comes from the portal's route, never from the page. */
export interface DeviceDb {
    table(name: string): DbTable;
    readonly account: {
        table(name: string): DbTable;
    };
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
export declare class DbError extends DevuiError {
    readonly error: string;
    readonly field: string | undefined;
    readonly why: string;
    readonly status: number;
    constructor(code: string, error: string, status: number, why?: string, field?: string, retryAfterMs?: number);
}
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
}
export declare class Device {
    #private;
    state: State;
    /** D20: the device's last state and when it reached the cloud (ms since 1970, the cloud's clock, never the browser's
     * alone). At the open, the one the cloud kept, in the products that keep it (F2); null without it. Then each message
     * the device marks as state, as it comes, also in the products that keep none (DP23). */
    readonly lastKnown: {
        data: Message;
        at: number;
    } | null;
    /** F0: every tab with the development secret is the owner (D19); the WELCOME says it in the F1. */
    user: User;
    presence: Presence;
    /** Why the lib closed for good; null while it runs. */
    closeReason: CloseReason | null;
    readonly transport: Transport;
    /** On an app's page (F3 T10.3, spec §13d): the aliases of its devices the token reached, in order; empty on a
     * device's page. */
    readonly devices: readonly string[];
    /** What the page keeps across visits, through the portal (decision of 16/10). */
    readonly storage: DeviceStorage;
    /** The account's simple database, through the portal (P82). */
    readonly db: DeviceDb;
    /** The files this device sent to the cloud, through the portal (spec §13n). */
    readonly files: DeviceFiles;
    on(ev: "state", fn: (s: State) => void): () => void;
    on(ev: "message", fn: (data: Message, meta: MessageMeta) => void): () => void;
    on(ev: "update", fn: (u: Update) => void): () => void;
    /** The locale, the theme or the time zone of `user` changed (the portal's `devui:user`, a new token, or the board's
     * env in the local mode); never for the same three again. */
    on(ev: "user", fn: (u: User) => void): () => void;
    /** Resolves when the relay takes it or, with `ack: 'device'`, when the device's callback gets it (D8), else TIMEOUT
     * after `timeout` (10 s): a device that never answers must not leave the page waiting for good. No queue. */
    send(data: Message, opts?: {
        ack?: "relay" | "device";
        timeout?: number;
    }): Promise<void>;
    /** The device's answer, or TIMEOUT. */
    request(data: Message, opts?: {
        timeout?: number;
    }): Promise<Message>;
    /** On an app's page (F3 T10.3, spec §13d): the device of `alias`, with this same shape; null for an alias the token
     * did not reach (no link of its owner, or the link revoked) and on a device's page. */
    device(alias: string): Device | null;
    /** The direct channel (spec §13p): heavy data straight between this page and the device's program, by WebRTC, up to 4 MB a
     * message, instead of through the cloud. One per device: asked again while there is one, it is the same. Rejects with
     * DIRECT_UNSUPPORTED, DIRECT_FORBIDDEN, DIRECT_BLOCKED or DIRECT_QUOTA, or OFFLINE and the others of `send`. */
    direct(opts?: DirectOptions): Promise<DirectChannel>;
    /** Whether the device and the cloud offer the direct channel to this tab now: `direct()` would try. */
    get canDirect(): boolean;
    close(): void;
}
/** Which screen of the page is open. Import it as `import * as tf from "/_devui/v1.js"` and use `tf.route?.go(…)`:
 * `import { route }` stops the whole page where the lib is older than it. */
export declare const route: Route;
/** Whether the person sees the page. Import it as `import * as tf from "/_devui/v1.js"` and use `tf.visible?.on(…)`:
 * `import { visible }` stops the whole page where the lib is older than it. */
export declare const visible: Visible;
/** Opens the device's channel; resolves once the first attempt settles (online or offline after the WELCOME, online
 * on a relay of the F0, reconnecting, or closed). */
export declare function connect(opts?: ConnectOptions): Promise<Device>;
