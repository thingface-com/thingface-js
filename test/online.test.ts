// The network back and the backoff (proposal of 22/12/2026, ramo reconecta-online): a reconnection that waits out a
// long backoff (up to 120 s) while the network was down tries again in 0–2 s when the window says `online`, or when
// the page is shown again, the count of failures started over; never before the server's RETRY_AFTER_MS, never from
// a hidden page, at most once each 10 s. The finding of 22/12 in the app: the network back, the interface `online`
// only 79 s later. `random` at 0.99 puts each wait near its cap: 1.98, 3.96, 7.92, 15.84, 31.68, 63.36 and 118.8 s.

import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { connect, type ConnectOptions, type Device, type DocLike, type NetLike, type WindowLike } from "../src/v1.ts";
import { err, FakeWS, last, opts, tlvs, u32, u8 } from "./fake.ts";

const flush = () => new Promise((r) => setImmediate(r));

/** Moves the mocked clock in steps of 100 ms, running the promises between them. */
async function advance(ms: number): Promise<void> {
  for (let t = 0; t < ms; t += 100) {
    mock.timers.tick(Math.min(100, ms - t));
    await flush();
  }
}

/** The window's network: `fire('online')` and `fire('offline')`, as the browser does; `count` of the listeners. */
function network() {
  const fns = new Map<string, Set<() => void>>();
  const net: NetLike = {
    addEventListener: (t, f) => void (fns.get(t) ?? fns.set(t, new Set()).get(t))?.add(f),
    removeEventListener: (t, f) => void fns.get(t)?.delete(f),
  };
  const fire = (t: "online" | "offline") => {
    for (const f of [...(fns.get(t) ?? [])]) f();
  };
  const count = () => [...fns.values()].reduce((n, s) => n + s.size, 0);
  return { net, fire, count };
}

/** The page's document: `set` changes its visibility and fires `visibilitychange`. */
function page(hidden = false) {
  const fns = new Set<() => void>();
  const doc: DocLike = {
    hidden,
    addEventListener: (_t, f) => void fns.add(f),
    removeEventListener: (_t, f) => void fns.delete(f),
  };
  const set = (h: boolean) => {
    doc.hidden = h;
    for (const f of [...fns]) f();
  };
  return { doc, set };
}

/** The lib on a relay of the F0 (online at once), waits near their caps. */
async function online(o: Partial<ConnectOptions> = {}): Promise<Device> {
  const p = connect(opts({ random: () => 0.99, ...o }));
  mock.timers.tick(0);
  await flush();
  const d = await p;
  assert.equal(d.state, "online");
  return d;
}

/** The network goes away under a live connection: the relay unreachable from now on, the socket dropped (1006), and
 * 125 s of attempts that fail; the next one waits 118.8 s, until 243.54 s after the drop. */
async function down(): Promise<number> {
  FakeWS.refuse = true;
  last().drop(1006);
  await advance(125_000);
  return FakeWS.all.length;
}

test.beforeEach(() => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
});

test.afterEach(() => {
  FakeWS.refuse = false;
  FakeWS.greet = null;
  mock.timers.reset();
});

test("online: the network back cuts the 2-min backoff, and the page is online in 0–2 s; offline closes nothing", async () => {
  const n = network();
  const d = await online({ network: n.net });
  try {
    // offline under a live connection: a TCP that survives the blip stays; a dead one is the keepalive's
    const ws = last();
    n.fire("offline");
    await advance(1_000);
    assert.equal(ws.closedWith, null);
    assert.equal(d.state, "online");
    const k = await down();
    assert.equal(d.state, "reconnecting");
    FakeWS.refuse = false; // the network back, 5 s later
    await advance(5_000);
    assert.equal(FakeWS.all.length, k, "the backoff alone: nothing until 243.54 s");
    n.fire("online");
    await advance(1_900);
    assert.equal(FakeWS.all.length, k, "0–2 s: random() × 2 s, 1.98 s");
    await advance(100);
    assert.equal(FakeWS.all.length, k + 1);
    assert.equal(d.state, "online");
  } finally {
    d.close();
  }
});

test("online: never before the server's RETRY_AFTER_MS", async () => {
  const n = network();
  const d = await online({ network: n.net });
  try {
    const k = FakeWS.all.length;
    err(last(), 0, 1013, 600_000); // overload: come back in 10 min
    last().drop(1013);
    await advance(5_000);
    n.fire("online");
    await advance(594_900);
    assert.equal(FakeWS.all.length, k, "not before the 10 min");
    await advance(200);
    assert.equal(FakeWS.all.length, k + 1);
    assert.equal(d.state, "online");
  } finally {
    d.close();
  }
});

test("online: never before the GOAWAY's drawn instant, even when the 1012 came first", async () => {
  const n = network();
  const d = await online({ network: n.net });
  try {
    const k = FakeWS.all.length;
    last().push(0x51, 0, 2, tlvs([0x75, u32(60_000)])); // GOAWAY: come back within 60 s; drawn: 59.4 s
    await advance(1_000);
    last().drop(1012); // the relay drains before the instant
    await advance(1_000);
    n.fire("online");
    await advance(57_300);
    assert.equal(FakeWS.all.length, k, "not before 59.4 s");
    await advance(200);
    assert.equal(FakeWS.all.length, k + 1);
    assert.equal(d.state, "online");
  } finally {
    d.close();
  }
});

test("online: a hidden page keeps its wait; shown again, it cuts it", async () => {
  const n = network();
  const pg = page();
  const d = await online({ network: n.net, document: pg.doc });
  try {
    const k = await down();
    FakeWS.refuse = false;
    pg.set(true); // hidden 2:05 after the drop, less than the 5 min that park it
    n.fire("online");
    await advance(30_000);
    assert.equal(FakeWS.all.length, k, "hidden: the network back moves nothing");
    pg.set(false);
    await advance(2_000);
    assert.equal(FakeWS.all.length, k + 1, "shown: in 0–2 s");
    assert.equal(d.state, "online");
  } finally {
    d.close();
  }
});

test("shown again with the network up: the backoff is cut too", async () => {
  const pg = page();
  const d = await online({ document: pg.doc });
  try {
    pg.set(true);
    const k = await down();
    FakeWS.refuse = false;
    pg.set(false); // 2:05 hidden, not parked
    await advance(2_000);
    assert.equal(FakeWS.all.length, k + 1);
    assert.equal(d.state, "online");
  } finally {
    d.close();
  }
});

test("online: at most one cut each 10 s, and the count starts over at 4 s, so a network that blinks does not burst", async () => {
  const n = network();
  const d = await online({ network: n.net });
  try {
    const k = await down(); // still down: each attempt fails
    n.fire("online"); // t0: the attempt at 1.98 s, then 3.96 s (from the count started over), at 5.94 s
    await advance(6_000);
    assert.equal(FakeWS.all.length, k + 2);
    n.fire("online"); // 6 s after the cut: nothing; the next is still 7.92 s after the last, at 13.86 s
    await advance(7_800);
    assert.equal(FakeWS.all.length, k + 2, "the second online, 6 s after the first, cut nothing");
    await advance(200);
    assert.equal(FakeWS.all.length, k + 3);
    await advance(2_000); // 16 s: the next waits 15.84 s, until 29.7 s
    n.fire("online"); // 16 s after the first cut: it cuts, 1.98 s
    await advance(1_900);
    assert.equal(FakeWS.all.length, k + 3);
    await advance(100);
    assert.equal(FakeWS.all.length, k + 4);
  } finally {
    d.close();
  }
});

test("online: a cut never makes the wait longer, nor dials a second time; the count starts over all the same", async () => {
  const n = network();
  const d = await online({ network: n.net });
  try {
    const k = FakeWS.all.length;
    FakeWS.refuse = true;
    last().drop(1006); // the first attempt: 1.98 s
    await advance(1_500);
    n.fire("online"); // 1.98 s from now would be 3.48 s: it keeps 1.98
    await advance(500);
    assert.equal(FakeWS.all.length, k + 1);
    // that attempt failed: the count started over, so the next waits 1.98 s again, not 3.96
    // (refused at 1.98 s: the next attempt at 3.96 s, not at 5.94)
    await advance(100);
    assert.equal(d.state, "reconnecting");
    FakeWS.refuse = false;
    await advance(1_700);
    assert.equal(FakeWS.all.length, k + 1);
    await advance(300);
    assert.equal(FakeWS.all.length, k + 2);
    assert.equal(d.state, "online");
    await advance(10_000);
    n.fire("online"); // online: nothing to cut, nothing dialed
    await advance(5_000);
    assert.equal(FakeWS.all.length, k + 2);
  } finally {
    d.close();
  }
});

test("close() lets go of the window's online; an online after it dials nothing", async () => {
  const n = network();
  const d = await online({ network: n.net });
  assert.equal(n.count(), 1);
  await down();
  d.close();
  assert.equal(n.count(), 0);
  const k = FakeWS.all.length;
  n.fire("online");
  await advance(5_000);
  assert.equal(FakeWS.all.length, k);
  assert.equal(d.state, "closed");
});

test("a page parked hidden opens at once when shown, not at the end of the wait it had pending", async () => {
  const pg = page();
  const d = await online({ document: pg.doc });
  try {
    const k = await down(); // the next attempt at 243.54 s
    pg.set(true); // hidden at 125 s: parked at 425 s; the attempts at 243.54 and 362.34 s, then one pending at 481.14 s
    await advance(301_000);
    assert.equal(FakeWS.all.length, k + 2);
    FakeWS.refuse = false;
    pg.set(false); // 426 s
    mock.timers.tick(0);
    await flush();
    assert.equal(FakeWS.all.length, k + 3, "at once");
    assert.equal(d.state, "online");
  } finally {
    d.close();
  }
});

// No token from the host (proposal of 22/12/2026, the finding of the emulator's test): the network down for more than 4
// min since the token was asked, the next attempt asks a fresh one; the app, without network, answers `token: null`
// (or the lib's 10 s pass first), and the lib closed with `logout`: the network back, the interface stayed dead. The
// host's plain `token: null` and no answer in time are no token for now; `logout` is the host's `error: "ended"`.

const TOKEN = "eyJh.eyJi.c2ln";
const WELCOME = () => tlvs([0x60, u8(1)], [0x77, u8(1)], [0x61, new Uint8Array(8)], [0x78, u8(1)]);

/** The lib in the app's WebView (spec §12.1, the app's transport), online: the host answers each `devui:token` as
 * `answer` says (`token`, `token: null`, `error: "ended"`, or nothing), the ticket refuses the token `refused` with
 * 401, and the network (`up`) takes the page's fetch (the env, the ticket) and the relay's sockets along. */
async function inApp(o: Partial<ConnectOptions> = {}) {
  const s = { answer: "token" as "token" | "null" | "ended" | "none", token: TOKEN, refused: "", up: true, asked: 0, tickets: 0 };
  const win = { addEventListener: () => undefined, removeEventListener: () => undefined } as unknown as WindowLike;
  win.parent = win;
  const host = (m: unknown) => win.devuiHost?.(JSON.stringify(m));
  win.ReactNativeWebView = {
    postMessage: (text: string) => {
      const m = JSON.parse(text) as { type: string; id?: number };
      if (m.type === "devui:hello") queueMicrotask(() => host({ type: "devui:port" }));
      if (m.type !== "devui:token") return;
      s.asked++;
      const a = s.answer;
      const end = a === "ended" ? { error: "ended" } : {};
      if (a !== "none") queueMicrotask(() => host({ type: "devui:token", id: m.id, token: a === "token" ? s.token : null, ...end }));
    },
  };
  const fetch: NonNullable<ConnectOptions["fetch"]> = async (url, init) => {
    if (!s.up) throw new TypeError("Failed to fetch");
    if (url !== "/_devui/env") s.tickets++;
    if (url !== "/_devui/env" && JSON.parse(init.body ?? "{}").token === s.refused) {
      return { ok: false, status: 401, headers: { get: () => null }, json: async () => ({ error: "token_expired" }) };
    }
    const body = url === "/_devui/env" ? { mode: "cloud", portalOrigins: ["https://app.thingface.test"] } : { ticket: `T-${s.tickets}` };
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => body };
  };
  FakeWS.greet = (ws) => ws.push(0x70, 0, 1, WELCOME());
  const p = connect({ url: "wss://rotulo.conteudo.test/_devui/ws", WebSocket: FakeWS, random: () => 0.99, welcomeMs: 1000, fetch, window: win, ...o });
  for (let i = 0; i < 20; i++) {
    mock.timers.tick(0);
    await flush();
  }
  const d = await p;
  assert.equal(d.state, "online");
  assert.equal(s.asked, 1);
  /** The network goes down, under the live connection: the fetch fails, the sockets too. */
  const down = () => {
    s.up = false;
    FakeWS.refuse = true;
    last().drop(1006);
  };
  const back = () => {
    s.up = true;
    FakeWS.refuse = false;
  };
  return { d, s, down, back };
}

test("the network down 4 min and more: the host's token: null keeps the lib reconnecting; the network back, it opens", async () => {
  const n = network();
  const { d, s, down, back } = await inApp({ network: n.net });
  try {
    s.answer = "null"; // the app, without network: no token
    down();
    // the attempts at 1.98, 5.94, 13.86, 29.7, 61.38 and 124.74 s reuse the token (younger than 4 min): the ticket
    // fails; the one at 243.54 s asks a fresh one, and the host has none
    await advance(240_000);
    assert.equal(s.asked, 1);
    await advance(5_000);
    assert.equal(s.asked, 2, "a fresh token, asked at the attempt after its 4 min");
    assert.equal(d.closeReason, null, "no token for now is not the session over");
    assert.equal(d.state, "reconnecting");
    // and still trying, with the backoff: the next attempt asks again
    await advance(120_000);
    assert.equal(s.asked, 3);
    assert.equal(d.state, "reconnecting");
    // the network back: the online cuts the wait, the host has a token, the ticket comes
    back();
    s.answer = "token";
    const k = FakeWS.all.length;
    n.fire("online");
    await advance(2_100); // 1.98 s, and the socket's open
    assert.equal(s.asked, 4);
    assert.equal(FakeWS.all.length, k + 1);
    assert.equal(d.state, "online");
  } finally {
    d.close();
  }
});

test("the host does not answer the token in time (the app's own deadline is longer): reconnecting, not logout", async () => {
  const { d, s, down, back } = await inApp();
  try {
    s.answer = "none";
    down();
    await advance(245_000); // the attempt at 243.54 s asks the token
    assert.equal(s.asked, 2);
    await advance(9_000);
    assert.equal(d.state, "reconnecting");
    await advance(2_000); // 10 s of page running: no answer
    assert.equal(d.closeReason, null);
    assert.equal(d.state, "reconnecting");
    back();
    s.answer = "token";
    await advance(120_000); // the backoff alone (no online in this page): the next attempt opens
    assert.equal(d.state, "online");
    assert.equal(s.asked, 3);
  } finally {
    d.close();
  }
});

test("the host says the session is over (token: null, error: ended): logout, and no attempt after it", async () => {
  const { d, s, down } = await inApp();
  s.answer = "ended";
  down();
  await advance(245_000);
  assert.equal(s.asked, 2);
  assert.equal(d.state, "closed");
  assert.equal(d.closeReason, "logout");
  const k = FakeWS.all.length;
  const t = s.tickets;
  await advance(300_000);
  assert.equal(s.asked, 2, "no token asked after it");
  assert.equal(FakeWS.all.length, k);
  assert.equal(s.tickets, t);
});

test("4401 and the host without a token for now: reconnecting, the refused token never reused, and a new one opens; with error: ended, logout", async () => {
  for (const answer of ["null", "ended"] as const) {
    const { d, s } = await inApp();
    try {
      s.answer = answer;
      const t = s.tickets;
      last().drop(4401);
      await advance(100);
      assert.equal(s.asked, 2, `${answer}: a fresh token at once after the 4401`);
      assert.equal(d.state, "reconnecting");
      await advance(2_000); // the attempt in 0–2 s (1.98 s) asks again: the relay refused the token it had
      assert.equal(s.asked, 3, `${answer}: asked again at the attempt`);
      assert.equal(s.tickets, t, `${answer}: no ticket with the refused token`);
      if (answer === "ended") {
        assert.equal(d.closeReason, "logout");
        continue;
      }
      assert.equal(d.closeReason, null);
      assert.equal(d.state, "reconnecting");
      s.answer = "token";
      const k = FakeWS.all.length;
      await advance(4_100); // the next attempt, 3.96 s later: a token, and it opens
      assert.equal(s.asked, 4);
      assert.equal(s.tickets, t + 1);
      assert.equal(FakeWS.all.length, k + 1);
      assert.equal(d.state, "online");
    } finally {
      d.close();
    }
  }
});

test("a ticket refused with 401 and the host without a token for now: reconnecting, and the refused token never goes again", async () => {
  const { d, s } = await inApp();
  try {
    s.refused = TOKEN; // the relay's key cut the tokens (T7.4): the one in use is refused
    s.answer = "null";
    const t = s.tickets;
    last().drop(1006); // the attempt in 1.98 s reuses it (younger than 4 min): 401, and the host has none now
    await advance(2_100);
    assert.equal(s.tickets, t + 1);
    assert.equal(s.asked, 2, "a fresh token after the 401");
    assert.equal(d.closeReason, null);
    assert.equal(d.state, "reconnecting");
    await advance(4_000); // the next attempt, 3.96 s later, asks again: no ticket with the refused token
    assert.equal(s.asked, 3);
    assert.equal(s.tickets, t + 1, "the refused token never goes again");
    s.answer = "token";
    s.token = "eyJh.eyJj.c2ln";
    await advance(8_100); // 7.92 s later: the new token, its ticket, the socket
    assert.equal(s.asked, 4);
    assert.equal(s.tickets, t + 2);
    assert.equal(d.state, "online");
  } finally {
    d.close();
  }
});

// The session limit past the ticket (found by the first app with 4 tabs open, 23/12/2026): the ticket counts one relay's
// tabs, production has two relays, and the device's connection refuses the tab with 4429 `session_limit`.
test("4429 session_limit on a page that just opened: closed with the reason, no retry", async () => {
  const d = await online();
  const k = FakeWS.all.length;
  await advance(500); // the refusal comes after the WELCOME
  last().drop(4429, "session_limit");
  assert.deepEqual([d.state, d.closeReason], ["closed", "session_limit"]);
  await advance(300_000);
  assert.equal(FakeWS.all.length, k);
});

test("control: a 4429 with no reason, or the reason with another code, is a drop like any other", async () => {
  for (const [code, why] of [[4429, ""], [1013, "session_limit"]] as const) {
    const d = await online();
    try {
      const k = FakeWS.all.length;
      last().drop(code, why);
      assert.equal(d.state, "reconnecting");
      await advance(2_100);
      assert.deepEqual([FakeWS.all.length, d.state], [k + 1, "online"], String(code));
    } finally {
      d.close();
    }
  }
});

test("4429 session_limit on a page that was up: its own old connection may hold the place, so it tries for 2 min", async () => {
  const d = await online();
  try {
    await advance(6_000);
    last().drop(1006); // the network changed; the relay still has the old tab
    const t0 = Date.now();
    let tries = 0;
    for (let n = FakeWS.all.length; d.state !== "closed"; ) {
      await advance(100);
      assert.ok(Date.now() - t0 < 400_000, "it ends");
      if (FakeWS.all.length === n) continue;
      n = FakeWS.all.length;
      tries++;
      await advance(400);
      last().drop(4429, "session_limit");
    }
    assert.ok(tries >= 4, `${tries} tries`);
    assert.ok(Date.now() - t0 >= 120_000, `gave up after ${Date.now() - t0} ms`);
    assert.equal(d.closeReason, "session_limit");
  } finally {
    d.close();
  }
  // and the place freed meanwhile: the page is back
  const e = await online();
  try {
    await advance(6_000);
    last().drop(1006);
    await advance(2_100);
    last().drop(4429, "session_limit");
    assert.equal(e.state, "reconnecting");
    await advance(5_000);
    assert.equal(e.state, "online");
  } finally {
    e.close();
  }
});
