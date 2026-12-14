// The page's side of devui-web.1 (T4.6) against a fake WebSocket: pieces, ids, ACK levels, request/reply, errors as
// codes, reassembly and the reconnection rules.

import { test } from "node:test";
import assert from "node:assert/strict";
import { connect, DevuiError } from "../src/v1.ts";
import { ack, err, FakeWS, last, opts, tick } from "./fake.ts";

test("opens /_devui/ws with devui-web.1, the device and the secret, and resolves online", async () => {
  const d = await connect(opts());
  assert.equal(last().url, "ws://x/_devui/ws?d=abc&t=dev");
  assert.equal(last().protocol, "devui-web.1");
  assert.equal(last().binaryType, "arraybuffer");
  assert.equal(d.state, "online");
  d.close();
});

test("send: object as JSON text, ids from 1, resolves on the relay's ACK; ack 'device' waits for level 2", async () => {
  const d = await connect(opts());
  const ws = last();
  let done1 = false;
  const p1 = d.send({ led: true }).then(() => (done1 = true));
  const [f1] = ws.frames();
  assert.deepEqual(f1, { type: 0x20, flags: 0x04, session: 0, id: 1, payload: '{"led":true}' });
  ack(ws, 1, 1);
  await p1;
  assert.ok(done1);

  let done2 = false;
  const p2 = d.send("oi", { ack: "device" }).then(() => (done2 = true));
  assert.equal(ws.frames()[1]?.flags, 0x04 | 0x02); // TEXT | ACK_REQ
  assert.equal(ws.frames()[1]?.id, 2);
  ack(ws, 2, 1);
  await tick();
  assert.equal(done2, false, "level 1 is not the device's callback");
  ack(ws, 2, 2);
  await p2;
  d.close();
});

test("pieces by the device's MAX_RX_FRAME, all with the message's id; TOO_LARGE above MAX_RX_MSG sends nothing", async () => {
  const d = await connect(opts({ maxFrame: 8 + 4, maxMsg: 10 }));
  const ws = last();
  const p = d.send(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));
  const fs = ws.frames();
  assert.deepEqual(
    fs.map((f) => [f.id, f.flags, f.payload.length]),
    [
      [1, 0x01, 4],
      [1, 0x01, 4],
      [1, 0x00, 2],
    ],
  );
  ack(ws, 1, 1);
  await p;
  await assert.rejects(d.send(new Uint8Array(11)), (e: DevuiError) => e.code === "TOO_LARGE");
  assert.equal(ws.sent.length, 3);
  d.send(new Uint8Array(0)).catch(() => {}); // an empty message is one frame, with the next id
  assert.deepEqual([ws.frames()[3]?.id, ws.frames()[3]?.flags, ws.frames()[3]?.payload], [2, 0, ""]);
  d.close();
});

test("request: REQUEST flag, the REPLY with the same id answers it, and TIMEOUT when none comes", async () => {
  const d = await connect(opts());
  const ws = last();
  const r = d.request({ q: "temp" });
  assert.equal(ws.frames()[0]?.flags, 0x04 | 0x20);
  ack(ws, 1, 1); // the relay took it: still waiting for the answer
  ws.push(0x20, 0x04 | 0x40, 1, new TextEncoder().encode('{"t":21.5}'));
  assert.deepEqual(await r, { t: 21.5 });
  await assert.rejects(d.request("x", { timeout: 20 }), (e: DevuiError) => e.code === "TIMEOUT");
  // a REPLY with the id of a plain send does not settle it: a send waits for its ACK
  let sent = false;
  const s = d.send("z").then(() => (sent = true));
  const id = ws.frames()[2]?.id as number;
  ws.push(0x20, 0x04 | 0x40, id, new TextEncoder().encode("?"));
  await tick();
  assert.equal(sent, false);
  ack(ws, id, 1);
  await s;
  d.close();
});

test("a 4408 from the device after the relay's ACK fails a send with ack 'device' as EXPIRED (P30)", async () => {
  const d = await connect(opts());
  const ws = last();
  const p = d.send("velha", { ack: "device" });
  ack(ws, 1, 1); // the relay sent it
  err(ws, 1, 4408); // the device read it too late and dropped it, without running it
  await assert.rejects(p, (e: DevuiError) => e.code === "EXPIRED");
  d.close();
});

test("errors are codes: 4503 is OFFLINE and sets the state; an unknown code is E<n>", async () => {
  const d = await connect(opts());
  const ws = last();
  const states: string[] = [];
  d.on("state", (s) => states.push(s));
  const p = d.send("x");
  err(ws, 1, 4503);
  await assert.rejects(p, (e: DevuiError) => e.code === "OFFLINE");
  assert.equal(d.state, "offline");
  const p2 = d.send("y"); // offline does not block: the device may be back
  err(ws, 2, 4999);
  await assert.rejects(p2, (e: DevuiError) => e.code === "E4999");
  ws.push(0x20, 0, 1, new Uint8Array([7])); // the device spoke
  assert.equal(d.state, "online");
  assert.deepEqual(states, ["offline", "online"]);
  d.close();
});

test("messages: pieces reassembled, binary as ArrayBuffer, text that is not JSON as string, STATE in meta", async () => {
  const d = await connect(opts());
  const ws = last();
  const got: unknown[] = [];
  d.on("message", (m, meta) => got.push([m, meta.state]));
  const enc = (s: string) => new TextEncoder().encode(s);
  ws.push(0x20, 0x04 | 0x01, 5, enc('{"a":'));
  ws.push(0x20, 0x04 | 0x01, 5, enc("[1,"));
  ws.push(0x20, 0x04, 5, enc("2]}"));
  ws.push(0x20, 0x00, 6, new Uint8Array([1, 2]));
  ws.push(0x20, 0x04 | 0x10, 7, enc("aceso"));
  ws.push(0x20, 0x04, 8, enc("42")); // JSON, but not an object: the string
  assert.equal(got.length, 4);
  assert.deepEqual(got[0], [{ a: [1, 2] }, false]);
  const [bin] = got[1] as [ArrayBuffer];
  assert.ok(bin instanceof ArrayBuffer);
  assert.deepEqual([...new Uint8Array(bin)], [1, 2]);
  assert.deepEqual(got[2], ["aceso", true]);
  assert.deepEqual(got[3], ["42", false]);
  d.close();
});

test("a piece of another id drops the message in progress", async () => {
  const d = await connect(opts());
  const ws = last();
  const got: unknown[] = [];
  d.on("message", (m) => got.push(m));
  ws.push(0x20, 0x04 | 0x01, 5, new TextEncoder().encode("meio"));
  ws.push(0x20, 0x04, 6, new TextEncoder().encode("inteira"));
  assert.deepEqual(got, ["inteira"]);
  d.close();
});

test("a drop fails what is pending with OFFLINE, reconnects with jitter after RETRY_AFTER_MS, and ids restart", async () => {
  const d = await connect(opts({ random: () => 0 }));
  const ws = last();
  const p = d.send("x");
  err(ws, 0, 1013, 40); // overload: come back in 40 ms
  ws.drop(1013);
  await assert.rejects(p, (e: DevuiError) => e.code === "OFFLINE");
  assert.equal(d.state, "reconnecting");
  const n = FakeWS.all.length;
  await tick(15);
  assert.equal(FakeWS.all.length, n, "it waited for RETRY_AFTER_MS");
  for (let i = 0; i < 100 && (d.state as string) !== "online"; i++) await tick(5); // the timer of Windows rounds to ~15 ms
  assert.equal(FakeWS.all.length, n + 1);
  assert.equal(d.state, "online");
  const p2 = d.send("y");
  assert.equal(last().frames()[0]?.id, 1);
  ack(last(), 1, 1);
  await p2;
  d.close();
});

test("full jitter: the wait is random() times the cap, which doubles from 2 s", async () => {
  const waits: number[] = [];
  const real = globalThis.setTimeout;
  FakeWS.refuse = true;
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    if (ms !== undefined && ms > 0) waits.push(ms);
    return real(fn, 0);
  }) as typeof setTimeout;
  try {
    const d = await connect(opts({ random: () => 0.5 }));
    // the timer of Windows rounds to ~15 ms: wait for the attempts, not for a fixed time
    for (let i = 0; i < 200 && waits.length < 4; i++) await new Promise((r) => real(r, 5));
    d.close();
  } finally {
    globalThis.setTimeout = real;
    FakeWS.refuse = false;
  }
  assert.deepEqual(waits.slice(0, 4), [1000, 2000, 4000, 8000]);
});

test("revoked, unlinked and blocked close for good", async () => {
  for (const code of [4403, 4410, 4451]) {
    const d = await connect(opts());
    const n = FakeWS.all.length;
    last().drop(code);
    await tick(10);
    assert.equal(d.state, "closed");
    assert.equal(FakeWS.all.length, n);
    await assert.rejects(d.send("x"), (e: DevuiError) => e.code === "CLOSED");
  }
});

test("close() closes the socket with 1000 and stops", async () => {
  const d = await connect(opts());
  const ws = last();
  d.close();
  assert.equal(ws.closedWith, 1000);
  assert.equal(d.state, "closed");
});

/** The waits the lib schedules, with setTimeout running everything at once. */
async function waitsOf(run: () => Promise<void>, want: number): Promise<number[]> {
  const waits: number[] = [];
  const real = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    if (ms !== undefined && ms > 0) waits.push(ms);
    return real(fn, 0);
  }) as typeof setTimeout;
  try {
    await run();
    for (let i = 0; i < 200 && waits.length < want; i++) await new Promise((r) => real(r, 5));
  } finally {
    globalThis.setTimeout = real;
  }
  return waits;
}

test("a close right after each open still backs off: the count only starts over after a healthy connection", async () => {
  FakeWS.dropAfterOpen = true;
  let d: Awaited<ReturnType<typeof connect>> | undefined;
  try {
    const waits = await waitsOf(async () => {
      d = await connect(opts({ random: () => 0.5 }));
    }, 3);
    assert.deepEqual(waits.slice(0, 3), [1000, 2000, 4000]);
  } finally {
    FakeWS.dropAfterOpen = false;
    d?.close();
  }
});

test("an exception in the app's handler does not stop the reconnection", async () => {
  const d = await connect(opts());
  const off = d.on("state", () => {
    throw new Error("handler do app");
  });
  const n = FakeWS.all.length;
  let seen = 0;
  const real = console.error;
  console.error = (e: unknown) => {
    if (e instanceof Error && e.message === "handler do app") seen++; // reported, as the browser's reportError would
    else real(e);
  };
  try {
    last().drop(1006);
    // the handler throws at "reconnecting" and again at "online"
    for (let i = 0; i < 100 && (seen < 2 || d.state !== "online"); i++) await tick(5);
    assert.equal(FakeWS.all.length, n + 1, "reconnected");
    assert.equal(d.state, "online");
    assert.equal(seen, 2);
  } finally {
    off();
    d.close();
    console.error = real;
  }
});

test("past 64 KB the reassembly is dropped, and the rest of that message never comes out as a message", async () => {
  const d = await connect(opts());
  const ws = last();
  const got: unknown[] = [];
  d.on("message", (m) => got.push(m));
  for (let i = 0; i < 5; i++) ws.push(0x20, 0x01, 9, new Uint8Array(16 * 1024));
  ws.push(0x20, 0x00, 9, new Uint8Array(3)); // the tail of the refused message
  ws.push(0x20, 0x00, 10, new Uint8Array([7])); // control: the next message comes out
  assert.equal(got.length, 1);
  assert.deepEqual([...new Uint8Array(got[0] as ArrayBuffer)], [7]);
  d.close();
});

test("send with ack 'device' gives up with TIMEOUT when the device never confirms", async () => {
  const d = await connect(opts());
  await assert.rejects(d.send("x", { ack: "device", timeout: 20 }), (e: DevuiError) => e.code === "TIMEOUT");
  // control: without ack 'device' there is no deadline of the lib, the relay's ACK settles it
  const p = d.send("y");
  ack(last(), 2, 1);
  await p;
  d.close();
});

test("the secret of the fragment keeps its +, and goes percent-encoded", async () => {
  const g = globalThis as { location?: unknown };
  g.location = { hostname: "abc.localhost", host: "abc.localhost:1", protocol: "http:", hash: "#x=1&t=a+b%2Fc" };
  try {
    const d = await connect({ WebSocket: FakeWS, random: () => 0 });
    assert.equal(last().url, "ws://abc.localhost:1/_devui/ws?d=abc&t=a%2Bb%2Fc");
    d.close();
  } finally {
    delete g.location;
  }
});

test("a final code says why, and what was pending fails with CLOSED", async () => {
  const d = await connect(opts());
  const p = d.request("x");
  last().drop(4403);
  await assert.rejects(p, (e: DevuiError) => e.code === "CLOSED");
  assert.equal(d.closeReason, "revoked");
  assert.equal(d.state, "closed");
});

test("reassembly is keyed by (device, REPLY): a reply and a message crossed in pieces both come out whole (P12)", async () => {
  const d = await connect(opts());
  const ws = last();
  const got: unknown[] = [];
  d.on("message", (m) => got.push(m));
  const r = d.request("temp?");
  const enc = (s: string) => new TextEncoder().encode(s);
  ws.push(0x20, 0x04 | 0x01, 7, enc('{"broad":')); // the device's own message, in pieces
  ws.push(0x20, 0x04 | 0x40 | 0x01, 1, enc('{"t":')); // the reply to request 1 starts in the middle of it
  ws.push(0x20, 0x04, 7, enc("1}"));
  ws.push(0x20, 0x04 | 0x40, 1, enc("21}"));
  assert.deepEqual(got, [{ broad: 1 }]);
  assert.deepEqual(await r, { t: 21 });
  d.close();
});
