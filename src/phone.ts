/**
 * The calls of `phone` (spec recursos-1.md §5.2 to §5.5), served at /_devui/phone.js and loaded by v1.js once the app says
 * which features there are (src/phone-port.ts). Each call is one `devui:phone` on the port, `{type, v: 1, id, op, …}` with the
 * fields of the op and nothing more; the answer has the same id and a `value` or an `error`. The app decides everything
 * (the tap, the page in sight, the permission); here goes only what is wrong with what the page wrote, said before the
 * app sees it, with the field and the reason in the error's message.
 */
import type { BleTarget, Code, DocLike, DevuiError, PortLike } from "./v1.ts";
import { hear } from "./hear.ts";
import type { PhoneRun } from "./phone-port.ts";
import { isRoute } from "./route.ts";

/** v1.js's own: one request through the port, and the answer with its id; TIMEOUT after `waitMs` of the page running. */
type ViaPort = (portOf: () => Promise<PortLike>, waitMs: number, doc: DocLike | undefined, msg: Record<string, unknown>, fail: (c: Code) => DevuiError) => Promise<Record<string, unknown>>;

/** What the app answers by itself comes well before it (its own `timeout` too). */
export const PHONE_WAIT_MS = 30_000;
/** An op that opens a screen of the app waits for the person, who may go through the phone's settings. */
export const PHONE_ASK_MS = 300_000;
export const MAX_ALARMS = 64;
/** The longest write of Bluetooth. */
export const MAX_BLE = 512;

const CODES: Record<string, Code> = {
  denied: "DENIED", suspended: "SUSPENDED", gesture: "GESTURE", hidden: "HIDDEN", limit: "RATE_LIMITED", invalid: "INVALID", busy: "BUSY", timeout: "TIMEOUT",
  closed: "CLOSED", failed: "FAILED",
};
/** The rule of AUDIT_TEXT (devui-1 §13c.1): no control, separator of line, mark of direction nor BOM. */
export const BAD_TEXT = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/u;
const FIELDS = ["id", "text", "note", "at", "time", "days", "route"];
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const isText = (v: unknown): boolean => typeof v === "string" && v.length > 0 && v.length <= 60 && !BAD_TEXT.test(v);

/** The list as it goes on the wire, by the rules of §3; throws what `bad(where, why)` gives. */
export function checkAlarms(list: unknown, bad: (where: string, why: string) => Error): Record<string, unknown>[] {
  if (!Array.isArray(list)) throw bad("alarms", "a list");
  if (list.length > MAX_ALARMS) throw bad("alarms", `up to ${MAX_ALARMS}`);
  const ids = new Set<unknown>();
  return Array.from(list as unknown[], (a, i) => {
    const at = `alarms[${i}]`;
    if (!isObj(a)) throw bad(at, "an object");
    const x: Record<string, unknown> = {};
    for (const k of Object.keys(a)) {
      if (a[k] === undefined) continue;
      if (!FIELDS.includes(k)) throw bad(`${at}.${k}`, "no such field");
      x[k] = a[k];
    }
    if (typeof x.id !== "string" || !/^[a-z0-9-]{1,16}$/.test(x.id)) throw bad(`${at}.id`, "1 to 16 of a-z, 0-9 and -");
    if (ids.has(x.id)) throw bad(`${at}.id`, `"${x.id}" twice in the list`);
    ids.add(x.id);
    for (const k of ["text", "note"]) {
      if ((k in x || k === "text") && !isText(x[k])) throw bad(`${at}.${k}`, "1 to 60 characters, with no control nor mark of direction");
    }
    if ("at" in x === ("time" in x || "days" in x)) throw bad(at, "either at, or time with days");
    if ("at" in x) {
      // in milliseconds, the date would be past the year 5000
      if (!Number.isInteger(x.at) || (x.at as number) <= 0 || (x.at as number) >= 1e11) throw bad(`${at}.at`, "whole seconds since 1970 (not milliseconds)");
    } else {
      if (typeof x.time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(x.time)) throw bad(`${at}.time`, '"HH:MM", from 00:00 to 23:59');
      const d = x.days;
      if (!Array.isArray(d) || d.length < 1 || new Set(d).size !== d.length || !d.every((n) => Number.isInteger(n) && n >= 1 && n <= 7)) throw bad(`${at}.days`, "1 to 7 different days, Monday 1 to Sunday 7");
      x.days = [...(d as number[])];
    }
    if ("route" in x) {
      // the page's form has no slash in front, the wire's has it (devui-1 §13q.2), as in route.go()
      const r = typeof x.route === "string" ? (x.route.startsWith("/") ? "" : "/") + x.route.replaceAll("'", "%27") : null;
      if (!isRoute(r)) throw bad(`${at}.route`, "a route of the page, as route.go() takes");
      x.route = r;
    }
    return x;
  });
}

/** A UUID of Bluetooth, in full and in lower case: the page, the product and the app may write one with 4, 8 or 32 digits. */
export function uuid(u: unknown): string | null {
  const s = typeof u === "string" ? u.toLowerCase() : "";
  if (/^([0-9a-f]{4}){1,2}$/.test(s)) return `${s.padStart(8, "0")}-0000-1000-8000-00805f9b34fb`;
  return /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(s) ? s : null;
}

/** A characteristic of a service in one text, or null when one of the two is no UUID. */
function place(service: unknown, char: unknown): string | null {
  const [s, c] = [uuid(service), uuid(char)];
  return s && c && `${s} ${c}`;
}

function bytes(b64: unknown): ArrayBuffer | null {
  try {
    return typeof b64 === "string" ? Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)).buffer : null;
  } catch {
    return null;
  }
}

/** Who listens to a characteristic, or, with no `at`, to the end of the connection. */
interface Ear {
  device: unknown;
  at?: string;
  fn: (data?: ArrayBuffer) => void;
}

/** What does the calls of the page's `phone`, with what is v1.js's: `call` runs a listener of the page. */
export function createCalls(viaPort: ViaPort, Err: typeof DevuiError, call: (fn: Ear["fn"], data?: ArrayBuffer) => void): PhoneRun {
  /** The ears, by the port the connection is of. */
  const ears = new WeakMap<PortLike, Set<Ear>>();
  const fail = (code: Code, why = ""): Error => {
    const e = new Err(code);
    if (why) e.message = `${code}: ${why}`;
    return e;
  };
  const bad = (where: string, why: string): Error => fail("INVALID", `${where}: ${why}`);

  const earsOf = (port: PortLike): Set<Ear> => {
    let set = ears.get(port);
    if (!set) {
      const all = (set = new Set<Ear>());
      ears.set(port, all);
      hear(port, "devui:phone", 7, (m) => {
        const b = m.event === "ble" && bytes(m.b64);
        const at = place(m.service, m.char);
        // each one its own copy
        if (b && at) for (const e of [...all]) if (e.device === m.device && e.at === at) call(e.fn, b.slice(0));
      });
      hear(port, "devui:phone", 4, (m) => {
        if (m.event !== "ble_closed") return;
        const gone = [...all].filter((e) => e.device === m.device);
        drop(all, m.device); // first: the page may connect again in its listener
        for (const e of gone) if (!e.at) call(e.fn);
      });
    }
    return set;
  };
  const drop = (set: Set<Ear>, device?: unknown): void => {
    for (const e of [...set]) if (device === undefined || e.device === device) set.delete(e);
  };

  return async (port, args, feature, ble) => {
    const op = ble ? `ble_${ble}` : feature ? { alarm: "alarms", location: "locate" }[feature as string] ?? feature : "request";
    const ask = async (extra: object = {}, waitMs = PHONE_WAIT_MS): Promise<unknown> => {
      const m = await viaPort(async () => port, waitMs, (globalThis as { document?: DocLike }).document, { type: "devui:phone", op, ...extra }, (c) => new Err(c));
      if ("value" in m && !("error" in m)) return m.value;
      throw fail(Object.hasOwn(CODES, String(m.error)) ? (CODES[String(m.error)] as Code) : "UNAVAILABLE");
    };
    /** The object the op answers; out of its shape, as if the app had no such op. */
    const askFor = async (key: string, type: string, extra?: object, waitMs?: number): Promise<Record<string, unknown>> => {
      const v = await ask(extra, waitMs);
      if (!isObj(v) || typeof v[key] !== type) throw fail("UNAVAILABLE");
      return v;
    };

    if (op === "request") {
      // the state is the answer, also when the app says it as a refusal
      let s: unknown;
      try {
        s = await ask({ feature: args[0] }, PHONE_ASK_MS);
      } catch (e) {
        s = (e as DevuiError).code.toLowerCase();
        if (s !== "denied" && s !== "suspended" && s !== "unavailable") throw e;
      }
      return ["granted", "ask", "denied", "suspended"].includes(s as string) ? s : "unavailable";
    }
    if (op === "alarms") return askFor("n", "number", { alarms: checkAlarms(args[0], bad) });
    if (op === "locate") return askFor("lat", "number");
    if (op === "sos") return void (await ask());
    if (op === "ble_pick") {
      const { device, name } = await askFor("device", "string", {}, PHONE_ASK_MS);
      return { device, name: typeof name === "string" ? name : null };
    }

    const to = args[0] as string | BleTarget;
    const device = isObj(to) ? to.device : to;
    if (typeof device !== "string" || !device) throw bad("device", "what pick() gave");
    const set = earsOf(port);
    if (op === "ble_connect" || op === "ble_close") {
      const fn = op === "ble_connect" ? args[1] : undefined;
      if (fn !== undefined && typeof fn !== "function") throw bad("closed", "a function");
      // one connection at a time: a new one leaves no listener of the one before
      drop(set, op === "ble_close" ? device : undefined);
      if (!fn) return void (await ask({ device }));
      // listens before the answer, which the end may follow at once; a connection that did not open has no end to tell
      let [up, over] = [false, false];
      const end: Ear = { device, fn: () => (up ? (fn as () => void)() : void (over = true)) };
      set.add(end);
      await ask({ device });
      up = true;
      if (over) call(end.fn);
      return;
    }
    if (!isObj(to)) throw bad("target", "{ device, service, char }");
    const { service, char } = to;
    if (!uuid(service)) throw bad("service", "a UUID");
    if (!uuid(char)) throw bad("char", "a UUID");
    const at = { device, service, char };
    if (op === "ble_read") return bytes((await askFor("b64", "string", at)).b64) ?? Promise.reject(fail("UNAVAILABLE"));
    if (op === "ble_write") {
      const d = args[1];
      const b = d instanceof ArrayBuffer ? new Uint8Array(d) : ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : null;
      if (!b || b.length > MAX_BLE) throw bad("data", `an ArrayBuffer or a view of one, up to ${MAX_BLE} bytes`);
      return void (await ask({ ...at, b64: btoa(String.fromCharCode(...b)) }));
    }
    // ble_listen: the first data may come before the answer
    if (typeof args[1] !== "function") throw bad("fn", "a function");
    const ear: Ear = { device, at: place(service, char) as string, fn: args[1] as Ear["fn"] };
    set.add(ear);
    try {
      await ask(at);
    } catch (e) {
      set.delete(ear);
      throw e;
    }
    return () => void set.delete(ear);
  };
}
