/**
 * The phone's features (`phone`, spec recursos-1.md §5): what of it is always in v1.js. The app says on the port, with
 * `devui:phone`, which features the device's product declares and how the person answered each one. Until it does (the
 * portal, a public page, the board's own page, an app of before) every feature is `unavailable`: nothing is posted, and
 * nothing more is loaded. The calls themselves are in src/phone.ts, a file apart, loaded as the app says what there is,
 * so that a tap does not wait for it (the app takes a tap for 5 s).
 */
import { hear, onOf } from "./hear.ts";
import type { Phone, PhoneBle, PhoneFeature, PhoneState, PhoneStatus, PortLike } from "./v1.ts";

const NO: PhoneState = "unavailable";
const NONE: PhoneStatus = { notice: NO, alarm: NO, alert: NO, location: NO, sos: NO, ble: NO };

/** Does a call of the page with its `args`, through `port`: the feature it is of (none, `request()`), and which of Bluetooth's. */
export type PhoneRun = (port: PortLike, args: unknown[], feature?: PhoneFeature, op?: string) => Promise<unknown>;

/** The page's `phone`, and what gives it the host's port, before the port starts. `call` runs a listener of the page,
 * `load` brings the calls (tried again at the next one when it failed), and `fail` rejects as a call without the feature
 * does. */
export function createPhone(call: (fn: (s: PhoneStatus) => void, s: PhoneStatus) => void, load: () => Promise<PhoneRun>, fail: () => Promise<never>): [Phone, (p: PortLike) => void] {
  const fns = new Set<(s: PhoneStatus) => void>();
  let port: PortLike | undefined;
  let run: Promise<PhoneRun> | undefined;
  let now = NONE;
  /** A feature or a state of an app newer than this lib goes to the page as it came (the two unions are open). */
  const take = (features?: unknown): void => {
    const was = JSON.stringify(now);
    now = { ...NONE, ...(features as PhoneStatus) };
    if (was !== JSON.stringify(now)) for (const fn of [...fns]) call(fn, now);
  };
  // each member of Phone types its own
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const go = (f?: PhoneFeature, op?: string) => async (...args: any[]): Promise<any> => {
    if ((now[f ?? (args[0] as PhoneFeature)] ?? NO) === NO) {
      return f ? fail() : NO; // request(): the state is the answer
    }
    return (await (run as Promise<PhoneRun>).catch(() => (run = load())).catch(fail))(port as PortLike, args, f, op);
  };

  return [
    {
      status: () => now,
      on: onOf(fns),
      request: go(),
      alarms: { set: go("alarm") },
      location: { once: go("location") },
      sos: { open: go("sos") },
      ble: Object.fromEntries(["pick", "connect", "read", "write", "listen", "close"].map((k) => [k, go("ble", k)])) as unknown as PhoneBle,
    },
    (p) => {
      port = p;
      take(); // nothing said yet by this host
      hear(p, "devui:phone", 3, (m) => {
        if (p !== port || !m.features || typeof m.features !== "object") return;
        // before the listeners hear it: one of them may call at once
        (run ??= load()).catch(() => undefined);
        take(m.features);
      });
    },
  ];
}
