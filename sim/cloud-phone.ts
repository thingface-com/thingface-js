/**
 * What the board sends to the pretend phone in the simulator (recursos-1.md §2 to §4): the notices and the alerts, with the
 * cloud's limits, the board's list of alarms, and what the board hears back. The page's own side of the phone (`devui:phone`)
 * is portal-phone.js. The device is as if it had an owner, and there is one phone: the panel's.
 */

import { BAD_TEXT, checkAlarms } from "../src/phone.ts";
import type { PhoneAlarm } from "../src/v1.ts";
import { FEATURES, STATES, type PhoneFeature, type PhoneFeatures } from "./portal-phone.js";
import { isRoute } from "./portal-route.js";

/** A route as the firmware may write it, with the slash in front or without it (devui_route_app_ok, SDK 1.35.0), as the wire
 * has it; null when out of the rules. */
function boardRoute(r: unknown): string | null {
  const s = typeof r === "string" ? (r.startsWith("/") ? r : `/${r}`) : null;
  return isRoute(s) ? s : null;
}

export type Role = "owner" | "operator" | "reader";

/** What happened on the person's phone (PHONE_EVENT, §4), as the SDK tells the firmware. */
export interface PhoneEvent {
  /** 1 an alarm of the board's list rang, 2 it was stopped, 3 it was snoozed; 4 an alert was stopped; 5 somebody called for
   * help, 6 that call ended. A later cloud may add others. */
  kind: number;
  /** The alarm's `id`; null in the others. */
  ref: string | null;
  /** ms since 1970: when it happened; of a snooze, when it rings again. */
  at: number;
  user: { id: string; role: Role };
}

/** What `device.notify()` gives: `ok` (sent, which does not say that somebody got it), `offline`, `not_supported` (the product
 * does not declare it, or ThingFace suspended it) or `over_quota` (above the limit: later). */
export type NotifyResult = "ok" | "offline" | "not_supported" | "over_quota";
export interface NotifyOptions {
  /** 0 to 255, which notice it is: a new one takes the place of the last of its kind. 0 by default. */
  kind?: number;
  /** `alert` rings until somebody stops it. `notice` by default. */
  level?: "notice" | "alert";
  /** The screen the touch opens, with the `/` first. */
  route?: string;
}

/** What `device.alarms` gives, as the SDK's `devui_alarms_result_t`. */
export interface AlarmsResult {
  /** `limit`: more than 60 lists in an hour (`retryAfterMs`). */
  status: "ok" | "offline" | "limit";
  /** The list went now; false: the one in force had this tag and this many alarms already. */
  sent: boolean;
  /** The version in force; 0: no list. */
  version: number;
  n: number;
  tag: string;
  /** How many phones got it: the pretend one, when it permits alarms. */
  phones: number;
  retryAfterMs?: number;
}

/** The board's list of alarms on the phones (`devui_alarms_set`, `devui_alarms_get`). */
export interface DeviceAlarms {
  /** The whole list, up to 64, in the place of the one before (`[]` leaves none). `tag` (up to 32 of `A-Za-z0-9_-`): a list in
   * force with the same one is not sent again. Throws for an alarm out of the rules, saying which. */
  set(list: PhoneAlarm[], opts?: { tag?: string }): AlarmsResult;
  get(): AlarmsResult;
}

/** An alarm on the pretend phone, of the page's list (`ui`) or of the board's (`device`). */
export interface SimAlarm {
  source: "ui" | "device";
  alarm: Record<string, unknown> & { id: string; text: string };
  state: "waiting" | "ringing" | "snoozed";
}

/** A notice or an alert on the pretend phone's screen. */
export interface SimNotice {
  level: "notice" | "alert";
  kind: number;
  text: string;
  route: string;
  at: number;
}

const SNOOZE_MS = 600_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Per device (§2): how many at once, an hour and a day (UTC). */
export const QUOTA = { notice: { burst: 5, hour: 10, day: 50 }, alert: { burst: 3, hour: 3, day: 10 } } as const;
/** How many lists an hour (§3). */
export const LISTS_HOUR = 60;
const NAMES = { notice: "aviso", alert: "alerta" } as const;

interface Bucket {
  left: number;
  at: number;
  day: number;
  today: number;
  /** The board waits until then, by the 4429. */
  until: number;
}

export interface CloudPhoneOptions {
  log(kind: "out" | "refused" | "info", text: string, code?: number): void;
  /** Something of the phone changed: the panel draws it again. */
  changed(): void;
  online(): boolean;
  user(): { id: string; role: Role };
  /** To the device's script, only online. */
  event(e: PhoneEvent): void;
  now?: () => number;
}

export class CloudPhone {
  readonly #o: CloudPhoneOptions;
  readonly #now: () => number;
  #features: PhoneFeatures = {};
  #ui: SimAlarm[] = [];
  /** The board's list in the cloud: it stays there while the person does not permit alarms. */
  #board: SimAlarm[] = [];
  #version = 0;
  #tag = "";
  #lists: number[] = [];
  #notices: SimNotice[] = [];
  #help = false;
  readonly #buckets = new Map<"notice" | "alert", Bucket>();

  constructor(o: CloudPhoneOptions) {
    this.#o = o;
    this.#now = o.now ?? Date.now;
  }

  get features(): PhoneFeatures {
    return this.#features;
  }
  /** What is on the phone. */
  get alarms(): readonly SimAlarm[] {
    return this.#features.alarm === "granted" ? [...this.#ui, ...this.#board] : [];
  }
  get notices(): readonly SimNotice[] {
    return this.#notices;
  }
  /** A call for help is on. */
  get help(): boolean {
    return this.#help;
  }

  /** True when something changed. */
  set(p: { [F in PhoneFeature]?: PhoneFeatures[F] | null }): boolean {
    for (const [f, s] of Object.entries(p)) {
      if (!FEATURES.includes(f as PhoneFeature) || (s !== null && !STATES.includes(s))) throw new RangeError(`celular: ${f}=${s} (${FEATURES.join(", ")}; ${STATES.join(", ")})`);
    }
    const to = Object.fromEntries(Object.entries({ ...this.#features, ...p }).filter(([, s]) => s)) as PhoneFeatures;
    if (JSON.stringify(to) === JSON.stringify(this.#features)) return false;
    const had = this.#declared("alarm");
    this.#features = to;
    if (to.alarm !== "granted") {
      this.#ui = [];
      for (const a of this.#board) a.state = "waiting";
    }
    // no longer declared, or suspended: the cloud erases it (§6.4)
    if (had && !this.#declared("alarm")) [this.#board, this.#version, this.#tag] = [[], 0, ""];
    this.#notices = this.#notices.filter((n) => to[n.level] === "granted");
    if (to.sos !== "granted") this.#help = false;
    this.#o.log("info", `celular: ${Object.entries(to).map(([f, s]) => `${f} ${s}`).join(", ") || "nenhum recurso declarado"}`);
    return true;
  }

  #declared(f: PhoneFeature): boolean {
    return this.#features[f] !== undefined && this.#features[f] !== "suspended";
  }
  /** The new list; an alarm of the same id is the same one, and goes on ringing. */
  #fresh(source: SimAlarm["source"], list: SimAlarm["alarm"][], before: SimAlarm[]): SimAlarm[] {
    return list.map((alarm) => ({ source, alarm, state: before.find((x) => x.alarm.id === alarm.id)?.state ?? "waiting" }));
  }

  /** The page's list, from the portal's page: false without the permission. */
  setUi(list: SimAlarm["alarm"][]): boolean {
    if (this.#features.alarm !== "granted") return false;
    this.#ui = this.#fresh("ui", list, this.#ui);
    this.#o.log("info", `celular: ${list.length} alarme(s) da interface`);
    this.#o.changed();
    return true;
  }

  notify(text: string, { kind = 0, level = "notice", route: asked }: NotifyOptions = {}): NotifyResult {
    const route = asked === undefined ? undefined : boardRoute(asked);
    const size = typeof text === "string" ? new TextEncoder().encode(text).length : 0;
    if (size < 1 || size > 120 || BAD_TEXT.test(text)) throw new RangeError("devui-sim: notify: o texto tem de 1 a 120 bytes, sem caractere de controle nem de direção");
    if (!Number.isInteger(kind) || kind < 0 || kind > 255) throw new RangeError("devui-sim: notify: kind vai de 0 a 255");
    if (level !== "notice" && level !== "alert") throw new RangeError('devui-sim: notify: level é "notice" ou "alert"');
    if (route === null) throw new RangeError(`devui-sim: notify: rota fora da forma: ${JSON.stringify(asked)} (é uma tela da interface, como "/cameras/3")`);
    const what = `${NAMES[level]} do tipo ${kind}`;
    if (!this.#o.online()) {
      this.#o.log("info", `${what}: o dispositivo está offline, nada sai dele`);
      return "offline";
    }
    if (!this.#declared(level)) {
      this.#o.log("info", `${what}: ${this.#features[level] ? "suspenso pelo ThingFace" : `o produto não declara ${level}`}; a placa não envia`);
      return "not_supported";
    }
    const now = this.#now();
    const wait = this.#take(level, now);
    if (wait === null) return "over_quota";
    if (wait > 0) {
      // as on the board: the first one above the limit goes and is lost, and the next ones do not go
      this.#o.log("refused", `${what} acima do limite (${QUOTA[level].hour} por hora, ${QUOTA[level].day} por dia): perdido; o próximo daqui a ${Math.ceil(wait / 1000)} s`, 4429);
      return "ok";
    }
    if (this.#features[level] !== "granted") {
      this.#o.log("info", `${what}: ninguém permitiu; perdido`);
      return "ok";
    }
    this.#o.log("out", `${what} no celular: ${text}`);
    this.#notices = [{ level, kind, text, route: route ?? "/", at: now }, ...this.#notices.filter((n) => n.level !== level || n.kind !== kind)];
    this.#o.changed();
    return "ok";
  }

  /** One more of `level`: 0, it goes; the ms until the next one, and it is lost; null, the board is still waiting. */
  #take(level: "notice" | "alert", now: number): number | null {
    const q = QUOTA[level];
    const day = Math.floor(now / DAY);
    const b: Bucket = this.#buckets.get(level) ?? { left: q.burst, at: now, day, today: 0, until: 0 };
    this.#buckets.set(level, b);
    if (now < b.until) return null;
    b.left = Math.min(q.burst, b.left + ((now - b.at) * q.hour) / HOUR);
    b.at = now;
    if (b.day !== day) [b.day, b.today] = [day, 0];
    const wait = Math.max(b.left >= 1 ? 0 : Math.ceil(((1 - b.left) * HOUR) / q.hour), b.today >= q.day ? (day + 1) * DAY - now : 0);
    if (wait > 0) b.until = now + wait;
    else {
      b.left--;
      b.today++;
    }
    return wait;
  }

  readonly device: DeviceAlarms = {
    set: (list, { tag = "" } = {}) => {
      if (!/^[A-Za-z0-9_-]{0,32}$/.test(tag)) throw new RangeError("devui-sim: alarms.set: a tag tem até 32 caracteres A-Z, a-z, 0-9, - e _");
      const bad = (where: string, why: string): Error => new RangeError(`devui-sim: alarms.set: ${where}: ${why}`);
      const alarms = checkAlarms(list, bad) as SimAlarm["alarm"][];
      list.forEach((a, i) => {
        if (a.route !== undefined && boardRoute(a.route) === null) throw bad(`alarms[${i}].route`, 'é uma tela da interface, como "/remedios"');
      });
      if (!this.#o.online()) return this.#result("offline");
      if (tag && tag === this.#tag && alarms.length === this.#board.length) {
        this.#o.log("info", `alarmes da placa: a lista ${tag} já está em vigor; nada foi enviado`);
        return this.#result("ok");
      }
      const now = this.#now();
      this.#lists = this.#lists.filter((t) => now - t < HOUR);
      if (this.#lists.length >= LISTS_HOUR) {
        const retryAfterMs = (this.#lists[0] as number) + HOUR - now;
        this.#o.log("refused", `alarmes da placa: mais de ${LISTS_HOUR} listas em uma hora (limite)`, 429);
        return { ...this.#result("limit"), retryAfterMs };
      }
      this.#lists.push(now);
      const phones = this.#features.alarm === "granted" ? 1 : 0;
      this.#board = this.#fresh("device", alarms, this.#board);
      this.#version++;
      this.#tag = tag;
      this.#o.log("out", `alarmes da placa: ${alarms.length}, em ${phones} celular(es)${this.#declared("alarm") ? "" : "; o produto não declara alarm, ou ele está suspenso"}`);
      this.#o.changed();
      return { ...this.#result("ok"), sent: true, phones };
    },
    get: () => this.#result(this.#o.online() ? "ok" : "offline"),
  };

  #result(status: AlarmsResult["status"]): AlarmsResult {
    return status === "ok" ? { status, sent: false, version: this.#version, n: this.#board.length, tag: this.#tag, phones: 0 } : { status, sent: false, version: 0, n: 0, tag: "", phones: 0 };
  }

  /** `source`: only when the two lists have the same id; the page's by default. */
  alarm(action: "ring" | "stop" | "snooze", id: string, source?: SimAlarm["source"]): void {
    const a = this.alarms.find((x) => x.alarm.id === id && (!source || x.source === source));
    if (!a) throw new Error(`celular: não há o alarme ${JSON.stringify(id)}`);
    if (action !== "ring" && a.state !== "ringing") throw new Error(`celular: o alarme ${JSON.stringify(id)} não está tocando`);
    const at = this.#now() + (action === "snooze" ? SNOOZE_MS : 0);
    a.state = action === "ring" ? "ringing" : action === "snooze" ? "snoozed" : "waiting";
    const text = `o alarme ${id} ${action === "ring" ? "tocou" : action === "stop" ? "parou" : `volta às ${new Date(at).toTimeString().slice(0, 5)}`}`;
    if (a.source === "device") this.#tell(action === "ring" ? 1 : action === "stop" ? 2 : 3, text, at, id);
    else this.#o.log("info", `celular: ${text}; é da interface, e a placa não fica sabendo`);
    this.#o.changed();
  }

  /** The person touches a notice (its screen opens) or takes it away: the route to open, or null. */
  notice(action: "open" | "dismiss", kind = 0): string | null {
    return this.#gone("notice", kind, action === "open");
  }
  /** The person stops an alert, or stops it by opening its screen; the board hears it. */
  alert(action: "stop" | "open", kind = 0): string | null {
    const route = this.#gone("alert", kind, action === "open");
    this.#tell(4, `o alerta do tipo ${kind} foi parado`);
    return route;
  }
  #gone(level: "notice" | "alert", kind: number, open: boolean): string | null {
    const n = this.#notices.find((x) => x.level === level && x.kind === kind);
    if (!n) throw new Error(`celular: não há ${NAMES[level]} do tipo ${kind}`);
    this.#notices = this.#notices.filter((x) => x !== n);
    if (level === "notice") this.#o.log("info", `celular: ${NAMES[level]} do tipo ${kind} ${open ? "aberto" : "dispensado"}`);
    this.#o.changed();
    return open ? n.route : null;
  }

  /** Somebody with access asks for help, holding the button of the app's screen, or ends it: the board hears who and when,
   * never where. */
  sos(on: boolean): void {
    if (this.#features.sos !== "granted") throw new Error("celular: o socorro não está permitido");
    if (on === this.#help) throw new Error(`celular: ${on ? "já há" : "não há"} um pedido de socorro`);
    this.#help = on;
    this.#tell(on ? 5 : 6, on ? "pedido de socorro" : "o pedido de socorro acabou");
    this.#o.changed();
  }

  #tell(kind: number, text: string, at = this.#now(), ref: string | null = null): void {
    const online = this.#o.online();
    this.#o.log("info", `celular: ${text}${online ? "" : "; o dispositivo está offline e não fica sabendo"}`);
    if (online) this.#o.event({ kind, ref, at, user: this.#o.user() });
  }
}
