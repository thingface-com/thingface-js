// A pretend phone for the simulator's portal page (spec recursos-1.md §5): the app's side of `devui:phone`. It says which
// features there are, asks the person (o.ask), and refuses what the app refuses, in its order. The list of alarms goes to
// the simulator's server, which rings them; the Bluetooth device only keeps what is written to it and gives it back.

export const FEATURES = ["notice", "alarm", "alert", "location", "sos", "ble"];
export const STATES = ["granted", "ask", "denied", "suspended"];
/** How many requests a minute the app takes; those of a Bluetooth device already picked count apart, by the second. */
export const LIMIT = 30;
export const BLE_LIMIT = 20;
/** The ops that want a tap of the person: the others are of what the person already permitted, or picked. */
const TAP = ["request", "locate", "sos", "ble_pick"];
const MAX_ALARMS = 64;
const MAX_BLE = 512;
const TARGET = ["device", "service", "char"];
/** The fields of each op, and the feature it is of (`request` names its own). */
const OPS = {
  request: [["feature"]],
  alarms: [["alarms"], "alarm"],
  locate: [[], "location"],
  sos: [[], "sos"],
  ble_pick: [[], "ble"],
  ble_connect: [["device"], "ble"],
  ble_read: [TARGET, "ble"],
  ble_write: [[...TARGET, "b64"], "ble"],
  ble_listen: [TARGET, "ble"],
  ble_close: [["device"], "ble"],
};

const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

/** What is wrong with a request of the frame, or null. */
function bad(m) {
  if (m.v !== 1) return `v = ${JSON.stringify(m.v)}, não 1`;
  if (!Object.hasOwn(OPS, m.op)) return `op ${JSON.stringify(m.op)} desconhecida (${Object.keys(OPS).join(", ")})`;
  const keys = ["type", "v", "id", "op", ...OPS[m.op][0]];
  const extra = Object.keys(m).filter((k) => !keys.includes(k));
  const missing = keys.filter((k) => !(k in m));
  if (extra.length) return `campo a mais: ${extra.join(", ")}`;
  if (missing.length) return `falta: ${missing.join(", ")}`;
  for (const k of ["device", "service", "char", "b64"]) if (k in m && typeof m[k] !== "string") return `${k} não é texto`;
  if ("alarms" in m) {
    if (!Array.isArray(m.alarms) || m.alarms.length > MAX_ALARMS) return `alarms não é uma lista de até ${MAX_ALARMS}`;
    if (!m.alarms.every((a) => isObj(a) && typeof a.id === "string" && typeof a.text === "string")) return "alarme sem id ou sem text";
    if (new Set(m.alarms.map((a) => a.id)).size !== m.alarms.length) return "dois alarmes com o mesmo id";
  }
  return null;
}

export function createPhoneHost(o) {
  const now = o.now ?? Date.now;
  const active = o.active ?? (() => globalThis.navigator?.userActivation?.isActive);
  /** The declared features and their states; undefined until someone turned one on: the portal, which has no phone. */
  let states;
  let post = null;
  let shown = true;
  /** How many times the person refused each one: at the second, it is `denied`. */
  let refusals = {};
  let times = [];
  let bleTimes = [];
  let running = new Set();
  /** The Bluetooth device: the one picked by this load of the page, connected, who listens, and what was written; and
   * whether it refuses what it is asked. */
  let picked = null;
  let picks = 0;
  let refuses = false;
  let connected = false;
  let ears = new Set();
  const kept = new Map();

  const announce = () => post?.({ type: "devui:phone", v: 1, features: { ...states } });
  const drop = () => {
    connected = false;
    ears = new Set();
  };
  /** The connection ends without the page asking for it: the page hears it. */
  const fall = () => {
    if (!connected) return false;
    drop();
    post?.({ type: "devui:phone", v: 1, event: "ble_closed", device: picked });
    return true;
  };

  /** The answer of `op`: a value, or `{ error }` thrown. */
  async function run(m, feature) {
    const no = (error) => {
      throw { error };
    };
    const state = states && Object.hasOwn(states, feature) ? states[feature] : undefined;
    if (!state) no("unavailable");
    if (state === "suspended") no("suspended");
    if (!shown) no("hidden");
    if (TAP.includes(m.op) && active() === false) no("gesture");
    if (m.op.startsWith("ble_") && m.op !== "ble_pick") {
      bleTimes = bleTimes.filter((t) => now() - t < 1000);
      if (bleTimes.length >= BLE_LIMIT) no("limit");
      bleTimes.push(now());
    } else {
      times = times.filter((t) => now() - t < 60_000);
      if (times.length >= LIMIT || running.has(m.op)) no("limit");
      times.push(now());
    }
    if (m.op === "request") {
      if (state !== "ask") return state;
      const mine = running;
      mine.add(m.op);
      const yes = await new Promise((answer) => o.ask(feature, answer)).finally(() => mine.delete(m.op));
      // the panel may have changed it while the question was on the screen
      if (states?.[feature] !== "ask") return states?.[feature] ?? no("unavailable");
      if (!yes) refusals[feature] = (refusals[feature] ?? 0) + 1;
      const to = yes ? "granted" : refusals[feature] >= 2 ? "denied" : "ask";
      if (to !== "ask") {
        states = { ...states, [feature]: to };
        announce();
        o.changed?.(states);
      }
      return to;
    }
    if (state !== "granted") no("denied");
    if (m.op === "alarms") {
      o.alarms?.(m.alarms);
      return { n: m.alarms.length };
    }
    if (m.op === "locate") return { lat: -23.55052, lon: -46.633308, accuracy_m: 12, at: Math.floor(now() / 1000) };
    if (m.op === "sos") return { opened: true };
    if (m.op === "ble_pick") {
      fall();
      picked = `sim-${++picks}`;
      return { device: picked, name: "Aparelho simulado" };
    }
    if (!picked || m.device !== picked) no("invalid");
    if (m.op === "ble_connect") {
      if (refuses) no("failed");
      drop();
      connected = true;
      return {};
    }
    if (m.op === "ble_close") {
      drop();
      return {};
    }
    if (!connected) no("closed");
    if (refuses) no("failed");
    const char = `${m.service} ${m.char}`.toLowerCase();
    if (m.op === "ble_read") return { b64: kept.get(char) ?? "" };
    if (m.op === "ble_listen") {
      ears.add(char);
      return {};
    }
    let size;
    try {
      size = atob(m.b64).length;
    } catch {
      size = Infinity;
    }
    if (size > MAX_BLE) no("invalid");
    kept.set(char, m.b64);
    if (ears.has(char)) post?.({ type: "devui:phone", v: 1, event: "ble", device: m.device, service: m.service, char: m.char, b64: m.b64 });
    return {};
  }

  return {
    /** The features the product declares and their states (`{ alarm: "ask" }`), in the place of the ones before. The page
     * hears it when something changed. */
    set(features) {
      const to = Object.fromEntries(FEATURES.filter((f) => STATES.includes(features[f])).map((f) => [f, features[f]]));
      if (JSON.stringify(to) === JSON.stringify(states ?? {})) return;
      for (const f of FEATURES) if (to[f] !== states?.[f]) delete refusals[f];
      states = to;
      if (to.ble !== "granted") fall();
      announce();
    },
    /** The frame got its port, after the route's announcement: this phone's, if there is one. */
    open(send) {
      post = send;
      picked = null;
      running = new Set();
      drop();
      if (states) announce();
    },
    /** The person sees the page, or not (§13r): out of sight, the Bluetooth connection closes. */
    visible(on) {
      shown = on;
      if (!on) fall();
    },
    /** The Bluetooth device gets out of reach; false when it was not connected. */
    drop: fall,
    /** The Bluetooth device refuses what it is asked (`failed`), or takes it again. */
    refuse(on) {
      refuses = on;
    },
    /** A devui:phone of the frame, whose id is good. */
    receive(m) {
      const reply = post;
      const answer = (r) => reply?.({ type: "devui:phone", v: 1, id: m.id, ...r });
      const why = bad(m);
      if (why) {
        o.log(`devui:phone fora da forma (${why}): invalid`, true);
        return answer({ error: "invalid" });
      }
      const feature = OPS[m.op][1] ?? m.feature;
      run(m, feature).then(
        (value) => {
          o.log(`devui:phone ${m.op}${m.op === "request" ? ` ${feature}: ${value}` : ""}: respondido`, false);
          answer({ value });
        },
        (e) => {
          const error = e?.error ?? "unavailable";
          o.log(`devui:phone ${m.op} (${feature}): ${error}`, false);
          answer({ error });
        },
      );
    },
  };
}
