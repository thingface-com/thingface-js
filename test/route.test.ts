// The page's route (src/route.ts; proposal of 25/12/2026, §3; spec §12.1): the lib's side alone, through connect(), and
// against the simulator's host (sim/portal-route.js) with a browser's history that takes its time, in random orders.

import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRoute } from "../src/route.ts";
import { connect, DevuiError, route as pageRoute, type ConnectOptions, type PortLike, type Route, type WindowLike } from "../src/v1.ts";
import { createPortal } from "../sim/portal-core.js";
import { badRoute, createRouteHost, iconOf, PUSH_MAX, titleOf, TRAIL_MAX } from "../sim/portal-route.js";
import type { RouteMessage } from "../sim/portal-core.js";
import { FakeWS, tick, tlvs, u8 } from "./fake.ts";

const flush = (): Promise<void> => Promise.resolve();

/** A port whose other end is the test: `sent` is what the lib posted, `host(m)` is the host talking. */
function fakePort() {
  const fns = new Set<(ev: { data: unknown }) => void>();
  const sent: RouteMessage[] = [];
  const port: PortLike = {
    postMessage: (m) => void sent.push(structuredClone(m) as RouteMessage),
    addEventListener: (_t, f) => void fns.add(f),
    removeEventListener: (_t, f) => void fns.delete(f),
  };
  const host = (m: unknown): void => [...fns].forEach((f) => f({ data: m }));
  return { port, sent, host, say: (seen: number, route: string) => host({ type: "devui:route", v: 1, seen, route }) };
}

const make = (first = ""): [Route, (p: PortLike) => void] =>
  createRoute(first, (fn, r) => fn(r), () => new DevuiError("INVALID"));

function linked(first = "", seen = 0) {
  const [r, attach] = make(first);
  const p = fakePort();
  attach(p.port);
  p.say(seen, `/${r.current}`);
  return { r, attach, ...p };
}

test("rota: a do fragmento está lá antes do connect(), e a inválida abre a tela inicial", () => {
  assert.equal(make("/cameras/3")[0].current, "cameras/3");
  for (const bad of ["", "cameras", "//x", "/a b", "/a?b", "/a#b", "/a&b", "/a\\b", '/a"b', "/a<b", "/a`b", "/ã", "/a%2", "/a%zz", "/a\n", `/${"a".repeat(256)}`]) {
    assert.equal(make(bad)[0].current, "", JSON.stringify(bad));
  }
  assert.equal(make(`/${"a".repeat(255)}`)[0].current.length, 255);
  assert.equal(make("/c%C3%A2mera/~a.b_c-d:@!$()*+,;=")[0].current, "c%C3%A2mera/~a.b_c-d:@!$()*+,;=");
});

test("rota: o módulo lê route= do fragmento da página, decodificada uma vez", async () => {
  const g = globalThis as { location?: unknown };
  const before = g.location;
  g.location = { hash: `#theme=dark&route=${encodeURIComponent("/c%C3%A2meras/3")}` };
  try {
    const m = (await import(`${new URL("../src/v1.ts", import.meta.url).href}?rota=1`)) as { route: Route };
    assert.equal(m.route.current, "c%C3%A2meras/3");
  } finally {
    g.location = before;
  }
  assert.equal(pageRoute.current, "", "with no fragment, the page's first screen");
});

test("rota: go() muda na hora, avisa quem ouve e quem se desligou não ouve mais", () => {
  const [r] = make();
  const heard: string[] = [];
  const off = r.on((x) => heard.push(`${x}=${r.current}`));
  r.go("a");
  assert.equal(r.current, "a");
  assert.deepEqual(heard, ["a=a"], "before go() returns");
  r.go("a", { title: "A" });
  assert.equal(heard.length, 1, "the same route is no change");
  off();
  r.go("b");
  assert.equal(heard.length, 1);
});

test("rota: um ouvinte que navega dentro do aviso não deixa o seguinte com a rota velha", () => {
  const [r] = make();
  const heard: string[] = [];
  r.on((x) => {
    if (x === "login") r.go("inicio");
  });
  r.on((x) => heard.push(x));
  r.go("login");
  assert.deepEqual([r.current, heard], ["inicio", ["inicio"]]);
});

test("rota: go() com rota ou modo fora da forma lança INVALID e nada muda; o apóstrofo vira %27", () => {
  const { r, sent } = linked();
  for (const bad of ["//x", "//", "a b", "/a b", "ç", "a?b", "a#b", "a\\b", `${"a".repeat(256)}`, `/${"a".repeat(256)}`, null, 7]) assert.throws(() => r.go(bad as string), { code: "INVALID" });
  assert.throws(() => r.go("a", { mode: "pop" as "push" }), { code: "INVALID" });
  assert.equal(r.current, "");
  assert.equal(sent.length, 0);
  r.go(encodeURIComponent("caixa d'água"));
  assert.equal(r.current, "caixa%20d%27%C3%A1gua");
});

test("rota: a barra na frente é aceita e vale o mesmo; o fio tem sempre a barra, a página nunca", async () => {
  const { r, sent, say } = linked("/cameras/3");
  const heard: string[] = [];
  r.on((x) => heard.push(x));
  r.go("/cameras/3", { title: "Câmera 3" });
  assert.deepEqual([r.current, heard], ["cameras/3", []], "the same route, with the slash: only its name");
  await flush();
  for (const to of ["cameras/4", "/cameras/5", "", "x", "/", "y/"]) {
    r.go(to);
    await flush();
  }
  say(7, "/");
  say(7, "/alarmes");
  assert.deepEqual(sent.map((m) => m.route), ["/cameras/3", "/cameras/4", "/cameras/5", "/", "/x", "/", "/y/"]);
  assert.deepEqual(heard, ["cameras/4", "cameras/5", "", "x", "", "y/", "", "alarmes"]);
  assert.equal(r.current, "alarmes");
  r.go(r.current); // what it reads is what it takes
  assert.equal(r.current, "alarmes");
  r.go("a".repeat(255));
  r.go(`/${"b".repeat(255)}`);
  await flush();
  assert.deepEqual(sent.slice(-2).map((m) => m.route.length), [256, 256]);
});

/** The rule of the cloud and of `devui pack` (spec §13a; AbsoluteRef in the server's Dvu1.cs, absolute_ref in the SDK's
 * devui_pack.py): the first absolute path out of /_devui/ after a quote, `url(` or `=` of an attribute; null: none. */
function absoluteRef(text: string): string | null {
  const m = /(?:["'`]|url\([ \t\n\f\r]*|[ \t\n\f\r](?:src|href|action|formaction|poster|data|srcset)=)(\/(?!_devui\/)[\w.~%-][^"'`)> \t\n\f\r]*)/i.exec(text);
  return m ? (m[1] as string) : null;
}

test("rota: a nuvem aceita, numa interface, o código dos exemplos que falam de rota", () => {
  for (const bad of ["go('/cameras/3')", 'x === "/cameras"', "`/a${b}`", "url( /a.png)", "<img src=/a.png>"]) assert.ok(absoluteRef(bad), bad);
  for (const ok of ["import '/_devui/v1.js'", "go('cameras/3')", "x === '/'", "'/' + x", "'//x'", "</b>", "a /b/ c"]) assert.equal(absoluteRef(ok), null, ok);
  const read = (f: string): string => readFileSync(new URL(`../${f}`, import.meta.url), "utf8").replaceAll("\r\n", "\n");
  let calls = 0;
  for (const f of ["README.md", "sim/README.md"]) {
    const md = read(f);
    const blocks = [...md.matchAll(/^```(?:js|ts|html)\n([\s\S]*?)^```/gm)].map((m) => m[1] as string);
    // in the running text, the calls of the route; `go('/…')`, which it names as refused, is no path
    const spans = [...md.replace(/^```[\s\S]*?^```/gm, "").matchAll(/`([^`]+)`/g)].map((m) => m[1] as string).filter((s) => /\broute\b|\bgo\(/.test(s));
    for (const code of [...blocks, ...spans]) {
      calls += code.split(/\broute\?\.go\(/).length - 1;
      assert.equal(absoluteRef(code), null, `${f}: ${code}`);
    }
  }
  assert.ok(calls >= 3, `the examples of go() were read: ${calls}`);
  // and the comments that the editor shows, in the types
  assert.equal(absoluteRef((read("src/v1.ts").match(/\/\*\* Which screen of the page is open \(proposal[\s\S]*?\n}\n/) as RegExpMatchArray)[0].replace(/`/g, "")), null);
});

test("rota: sem anúncio (hospedeiro antigo, LAN), nada é postado e a rota vale na memória", async () => {
  const [r, attach] = make();
  const p = fakePort();
  attach(p.port);
  r.go("a");
  r.go("b", { mode: "back" });
  p.host({ type: "devui:user", locale: "en", theme: "dark", time_zone: "UTC" });
  await flush();
  assert.deepEqual([r.current, p.sent], ["b", []]);
});

test("rota: a mensagem tem a forma exata, e o host do simulador a aceita", async () => {
  const { r, sent } = linked();
  r.go("cameras/3", { title: "Câmera 3", icon: "icones/camera.png" });
  await flush();
  assert.deepEqual(sent, [{ type: "devui:route", v: 1, n: 1, route: "/cameras/3", mode: "push", title: "Câmera 3", icon: "icones/camera.png" }]);
  assert.equal(badRoute(sent[0] as unknown as Record<string, unknown>), null);
  r.go("x", { mode: "back" });
  await flush();
  assert.deepEqual(sent[1], { type: "devui:route", v: 1, n: 2, route: "/x", mode: "back", title: null, icon: null });
});

test("rota: título e ícone fora da forma viram null, na lib e no host, e a rota segue", async () => {
  const titles = ["", "   ", "a".repeat(61), "a\nb", "a\u202eb", "\u200fa", "a\u2066", "\ud800", "a\u2028b", 7, {}];
  const icons = ["", "/a.png", "a.svg", "a.png?x", "../a.png", "a/../b.png", "a/./b.png", "a//b.png", "_devui/a.png", ".well-known/a.png", "https://x/a.png", "a b.png", "ã.png", `${"a".repeat(97)}.png`, 7];
  const { r, sent } = linked();
  let k = 0;
  for (const title of titles) r.go(`t${k++}`, { title: title as string });
  for (const icon of icons) r.go(`i${k++}`, { icon: icon as string });
  await flush();
  assert.equal(sent.length, titles.length + icons.length);
  for (const m of sent) assert.deepEqual([m.title, m.icon], [null, null], m.route);
  for (const t of titles) assert.equal(titleOf(t), null);
  for (const i of icons) assert.equal(iconOf(i), null, String(i));
  r.go("ok", { title: "a".repeat(60), icon: "a/b-c_d.e/F.PNG" });
  await flush();
  assert.deepEqual([sent.at(-1)?.title, sent.at(-1)?.icon], ["a".repeat(60), "a/b-c_d.e/F.PNG"]);
  assert.deepEqual([titleOf("Câmera 👨‍👩‍👧"), iconOf(`${"a".repeat(96)}.png`)], ["Câmera 👨‍👩‍👧", `${"a".repeat(96)}.png`]);
});

test("rota: os go() do mesmo instante vão juntos, com cada passo na ordem", async () => {
  const { r, sent } = linked();
  r.go("a");
  r.go("a2", { mode: "replace" });
  r.go("a3", { mode: "replace", title: "A3" });
  r.go("b");
  r.go("c", { mode: "back" });
  r.go("d", { mode: "replace" });
  assert.equal(sent.length, 0);
  await flush();
  assert.deepEqual(sent.map((m) => [m.n, m.mode, m.route, m.title]), [
    [3, "push", "/a3", "A3"],
    [4, "push", "/b", null],
    [5, "back", "/c", null],
    [6, "replace", "/d", null],
  ]);
  r.go("e", { mode: "replace" });
  await flush();
  assert.equal(sent.at(-1)?.mode, "replace", "another instant joins nothing");
});

test("rota: a mesma rota de novo não abre passo", async () => {
  const { r, sent } = linked("/a");
  r.go("a", { title: "Nome" });
  await flush();
  assert.deepEqual(sent.map((m) => [m.mode, m.route, m.title]), [["replace", "/a", "Nome"]]);
});

test("rota: a que cruzou um go() no caminho é descartada; a que já o viu vale", async () => {
  const { r, sent, say } = linked("/a");
  const heard: string[] = [];
  r.on((x) => heard.push(x));
  r.go("b");
  await flush();
  say(0, "/z"); // the user's back, before the host saw n 1
  assert.equal(r.current, "b");
  say(1, "/a");
  assert.equal(r.current, "a");
  assert.deepEqual(heard, ["b", "a"]);
  assert.equal(sent.length, 1, "what the host says is never answered");
});

test("rota: a devui:route do host fora da forma não liga nem muda nada", async () => {
  const [r, attach] = make();
  const p = fakePort();
  attach(p.port);
  const ok = { type: "devui:route", v: 1, seen: 0, route: "/z" };
  for (const bad of [{ ...ok, extra: 1 }, { ...ok, v: 2 }, { ...ok, seen: -1 }, { ...ok, seen: 1.5 }, { ...ok, seen: "0" }, { ...ok, route: "z" }, { ...ok, route: null }, { type: "devui:route", v: 1, route: "/z" }, null, "x"]) p.host(bad);
  r.go("a");
  await flush();
  assert.deepEqual([r.current, p.sent], ["a", []]);
  p.host(ok);
  await flush();
  assert.deepEqual(p.sent.map((m) => [m.mode, m.route]), [["replace", "/a"]]);
});

test("rota: go() antes da porta vira um replace no anúncio, com o nome e o ícone", async () => {
  const [r, attach] = make("/a");
  r.go("b", { title: "B" });
  r.go("c", { title: "C", icon: "c.png" });
  const p = fakePort();
  attach(p.port);
  r.go("d", { title: "D", icon: "d.png" });
  p.say(0, "/a");
  assert.equal(r.current, "d", "the announced route is not applied");
  await flush();
  assert.deepEqual(p.sent, [{ type: "devui:route", v: 1, n: 1, route: "/d", mode: "replace", title: "D", icon: "d.png" }]);
  p.say(1, "/a");
  assert.equal(r.current, "a", "and from then on the history works");
});

test("rota: sem go() antes, o anúncio não manda nada (o nome do atalho fica) e a rota dele vale", async () => {
  const [r, attach] = make("/a");
  const p = fakePort();
  attach(p.port);
  p.say(0, "/atual");
  await flush();
  assert.deepEqual([r.current, p.sent], ["atual", []]);
});

test("rota: um go() antes do anúncio que só dá nome à tela não apaga a rota anunciada", async () => {
  // the page reloaded itself: the fragment has the route it was mounted with, and its first line names the screen
  const [r, attach] = make("/");
  const heard: string[] = [];
  r.on((x) => heard.push(x));
  r.go(r.current, { title: "Início" });
  const p = fakePort();
  attach(p.port);
  p.say(2, "/b");
  await flush();
  assert.deepEqual([r.current, heard, p.sent], ["b", ["b"], []], "the announced one, and the name of the other is dropped");
  r.go("c");
  await flush();
  assert.deepEqual(p.sent.map((m) => [m.n, m.mode, m.route, m.title]), [[3, "push", "/c", null]]);
  // announced with the same route: the name goes
  const [q, attachQ] = make("/b");
  q.go("b", { title: "B" });
  const p2 = fakePort();
  attachQ(p2.port);
  p2.say(2, "/b");
  await flush();
  assert.deepEqual(p2.sent.map((m) => [m.n, m.mode, m.route, m.title]), [[3, "replace", "/b", "B"]]);
  // one of them changed the route, before or after the name: the page's own wins
  for (const gos of [["/x", "/x"], ["/", "/x"], ["/x", "/"]]) {
    const [w, attachW] = make("/");
    for (const g of gos) w.go(g, { title: "W" });
    const p3 = fakePort();
    attachW(p3.port);
    p3.say(2, "/b");
    await flush();
    assert.deepEqual(p3.sent.map((m) => [m.n, m.mode, m.route, m.title]), [[3, "replace", gos[1], "W"]], gos.join(" "));
  }
});

test("rota: na porta reaberta, o nome que o host perdeu não desfaz o voltar; a troca de rota perdida vai", async () => {
  const { r, attach, say } = linked("/a");
  r.go("b");
  await flush();
  say(1, "/b");
  r.go("b", { title: "B" });
  await flush(); // n 2, lost with the port
  const p2 = fakePort();
  attach(p2.port);
  p2.say(1, "/a"); // and the user went back meanwhile
  await flush();
  assert.deepEqual([r.current, p2.sent], ["a", []]);
  r.go("c");
  r.go("c", { title: "C" });
  await flush();
  const p3 = fakePort();
  attach(p3.port);
  p3.say(1, "/a");
  await flush();
  assert.deepEqual([r.current, p3.sent.map((m) => [m.mode, m.route, m.title])], ["c", [["replace", "/c", "C"]]]);
  // a change no port was there for, and the replace that told it is lost too: it is still owed
  const [q, attachQ] = make("/a");
  q.go("d");
  for (let k = 0; k < 2; k++) {
    const p4 = fakePort();
    attachQ(p4.port);
    p4.say(0, "/a");
    await flush();
    assert.deepEqual([q.current, p4.sent.map((m) => [m.n, m.mode, m.route])], ["d", [[k + 1, "replace", "/d"]]]);
  }
});

test("rota: porta reaberta na mesma página: o que o host já viu não se repete, o que ele perdeu vai como replace", async () => {
  const { r, attach, say, port } = linked();
  r.go("a");
  await flush();
  // the host kept the count: it had seen it
  const p2 = fakePort();
  attach(p2.port);
  p2.say(1, "/a");
  await flush();
  assert.deepEqual(p2.sent, []);
  // the old port says nothing any more
  say(9, "/velha");
  assert.equal(r.current, "a");
  assert.ok(port);
  // lost on the way, and a go() with no port: one replace
  r.go("b");
  await flush();
  r.go("c");
  const p3 = fakePort();
  attach(p3.port);
  p3.say(1, "/a");
  await flush();
  assert.deepEqual(p3.sent.map((m) => [m.n, m.mode, m.route]), [[4, "replace", "/c"]]);
  // a host that starts its count over, with nothing owed: its routes are taken
  p3.say(4, "/c");
  const p4 = fakePort();
  attach(p4.port);
  p4.say(0, "/c");
  p4.say(0, "/a");
  await flush();
  assert.deepEqual([r.current, p4.sent], ["a", []]);
});

test("rota: a página que se recarregou conta a partir do que o host já viu", async () => {
  const { r, sent, say } = linked("/a", 7);
  r.go("b");
  await flush();
  assert.equal(sent[0]?.n, 8);
  say(7, "/z"); // was on its way when the page opened
  assert.equal(r.current, "b");
});

// ---- through connect(), on the app's bridge (the vault mode too)

const until = async (cond: () => boolean, what: string): Promise<void> => {
  for (let i = 0; i < 200 && !cond(); i++) await tick(5);
  assert.ok(cond(), what);
};

test("rota: pelo connect(), no cofre, a lib só fala de rota depois do anúncio, e a porta reaberta liga de novo", async () => {
  const msgs: Record<string, unknown>[] = [];
  const win = { addEventListener() {}, removeEventListener() {} } as unknown as WindowLike;
  win.parent = win;
  win.ReactNativeWebView = { postMessage: (t) => void msgs.push(JSON.parse(t)) };
  const host = (m: unknown): void => win.devuiHost?.(JSON.stringify(m));
  const routes = (): Record<string, unknown>[] => msgs.filter((m) => m.type === "devui:route");
  const o: ConnectOptions = {
    url: "wss://x.test/_devui/ws",
    WebSocket: FakeWS,
    window: win,
    welcomeMs: 1000,
    fetch: async () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ mode: "cloud", portalOrigins: ["https://app.test"] }) }),
  };
  const open = async (): Promise<{ close(): void }> => {
    msgs.length = 0;
    const p = connect(o);
    await until(() => msgs.some((m) => m.type === "devui:hello"), "devui:hello");
    host({ type: "devui:port" });
    host({ type: "devui:vault", v: 1 });
    host({ type: "devui:user", locale: "pt-BR", theme: "dark", time_zone: "UTC" });
    await until(() => msgs.some((m) => m.type === "devui:open"), "devui:open");
    host({ type: "devui:opened" });
    const body = tlvs([0x60, u8(1)], [0x77, u8(1)], [0x61, new Uint8Array(8)], [0x78, u8(1)]);
    const frame = new Uint8Array(8 + body.length);
    frame[0] = 0x70;
    frame[4] = 1;
    frame.set(body, 8);
    host({ type: "devui:frame", b64: Buffer.from(frame).toString("base64") });
    return p;
  };
  pageRoute.go("antes", { title: "Antes" });
  const a = await open();
  assert.deepEqual(routes(), [], "nothing before the announcement");
  host({ type: "devui:route", v: 1, seen: 0, route: "/" });
  await tick();
  assert.deepEqual(routes(), [{ type: "devui:route", v: 1, n: 1, route: "/antes", mode: "replace", title: "Antes", icon: null }]);
  host({ type: "devui:route", v: 1, seen: 1, route: "/volta" });
  assert.equal(pageRoute.current, "volta");
  a.close();
  const b = await open();
  host({ type: "devui:route", v: 1, seen: 1, route: "/volta" });
  pageRoute.go("depois");
  await tick();
  assert.deepEqual(routes().map((m) => [m.n, m.mode, m.route]), [[2, "push", "/depois"]]);
  b.close();
});

test("rota: com o canal pronto do aplicativo, porta, cofre, pessoa e rota chegam no mesmo instante, e a rota vale antes do canal", async () => {
  const msgs: Record<string, unknown>[] = [];
  const win = { addEventListener() {}, removeEventListener() {} } as unknown as WindowLike;
  win.parent = win;
  const host = (m: unknown): void => win.devuiHost?.(JSON.stringify(m));
  let atOpen = "";
  win.ReactNativeWebView = {
    postMessage(t) {
      const m = JSON.parse(t) as Record<string, unknown>;
      msgs.push(m);
      if (m.type === "devui:hello") {
        host({ type: "devui:port" });
        host({ type: "devui:vault", v: 1 });
        host({ type: "devui:user", locale: "pt-BR", theme: "dark", time_zone: "UTC" });
        host({ type: "devui:route", v: 1, seen: 40, route: "/atalho" });
      } else if (m.type === "devui:open") {
        // the channel was waiting, with its WELCOME: both at once
        atOpen = pageRoute.current;
        const body = tlvs([0x60, u8(1)], [0x77, u8(1)], [0x61, new Uint8Array(8)], [0x78, u8(1)]);
        const frame = new Uint8Array(8 + body.length);
        frame[0] = 0x70;
        frame[4] = 1;
        frame.set(body, 8);
        setTimeout(() => { // the bridge crosses to the app and back
          host({ type: "devui:opened" });
          host({ type: "devui:frame", b64: Buffer.from(frame).toString("base64") });
        }, 0);
      }
    },
  };
  pageRoute.go(pageRoute.current, { title: "Só o nome" });
  const heard: string[] = [];
  const off = pageRoute.on((r) => heard.push(r));
  const d = await connect({
    url: "wss://x.test/_devui/ws",
    WebSocket: FakeWS,
    window: win,
    welcomeMs: 1000,
    fetch: async () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ mode: "cloud", portalOrigins: [] }) }),
  });
  assert.deepEqual([atOpen, heard, d.user.theme], ["atalho", ["atalho"], "dark"]);
  pageRoute.go("dali");
  await tick();
  assert.deepEqual(msgs.filter((m) => m.type === "devui:route").map((m) => [m.n, m.mode, m.route]), [[41, "push", "/dali"]]);
  off();
  d.close();
});

// ---- the race: the lib and the simulator's host, with both ways and the browser's history taking their time

/** A browser's history whose go() lands later, when the test says so; `refuse` as WebKit past its writes. */
function fakeWindow(hash = "") {
  const pops = new Set<() => void>();
  const entries: { state: unknown; url: string }[] = [{ state: null, url: `/d${hash}` }];
  let pos = 0;
  let refusing = false;
  const here = (): { state: unknown; url: string } => entries[pos] as { state: unknown; url: string };
  const entry = (s: unknown, url: string | undefined): { state: unknown; url: string } => {
    if (refusing) throw new DOMException("too many", "SecurityError");
    return { state: structuredClone(s), url: url ?? here().url };
  };
  const w = {
    location: {
      pathname: "/d",
      search: "",
      get hash() {
        const u = here().url;
        return u.includes("#") ? u.slice(u.indexOf("#")) : "";
      },
    },
    history: {
      get state() {
        return structuredClone(here().state);
      },
      pushState(s: unknown, _t: string, url?: string) {
        const e = entry(s, url);
        entries.splice(++pos, entries.length, e);
      },
      replaceState(s: unknown, _t: string, url?: string) {
        entries[pos] = entry(s, url);
      },
      go: (d: number) => void travels.push(d),
    },
    addEventListener: (_t: string, f: () => void) => void pops.add(f),
    removeEventListener: (_t: string, f: () => void) => void pops.delete(f),
  };
  const travels: number[] = [];
  const pop = (): void => [...pops].forEach((f) => f());
  const land = (): void => {
    const d = travels.shift() as number;
    if (pos + d < 0 || pos + d >= entries.length) return; // as the browser: no event
    pos += d;
    pop();
  };
  const routeOf = (e: { state: unknown }): string => (e.state as { tf: { route: string } } | null)?.tf.route ?? "?";
  return {
    w,
    travels,
    land,
    at: () => routeOf(here()),
    room: () => [pos, entries.length - 1 - pos] as const,
    /** The user's own back or forward. */
    user: (d: number): void => (travels.push(d), land()),
    /** An address typed: an entry with no state. */
    type: (url: string): void => {
      entries.splice(++pos, entries.length, { state: null, url });
      pop();
    },
    url: () => here().url,
    /** Another page took the place of the entry: nothing of ours in it. */
    lose: (url: string): void => void (entries[pos] = { state: null, url }),
    refuse: (on: boolean) => void (refusing = on),
    /** Every entry's route, the current one with a star. */
    all: () => entries.map((e, i) => (i === pos ? "*" : "") + routeOf(e)).join(" "),
  };
}

/** A host on a fake window, with the clock 5 s ahead at each look, and what says a devui:route to it. */
function hostOn(b: ReturnType<typeof fakeWindow>, o: { url?: boolean; active?: () => boolean } = {}) {
  let t = 0;
  let n = 0;
  const host = createRouteHost({ window: b.w, active: () => true, now: () => (t += 5_000), ...o });
  const say = (mode: RouteMessage["mode"], route: string, title: string | null = null): void => host.receive({ type: "devui:route", v: 1, n: ++n, route, mode, title, icon: null });
  return { host, say };
}

function random(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** One random life of a page: go() in the three modes, the user's back and forward, the port opened again, the page
 * reloaded (with the route it was mounted with, and at times a name for it), F5, history.go() past its deadline, writes
 * refused. `blind`: a lib with no `seen` (it takes every route). Whether the page, the host and the history end at
 * the same route. */
async function life(seed: number, blind: boolean): Promise<string | null> {
  const rnd = random(seed);
  const pick = (n: number): number => Math.floor(rnd() * n);
  const b = fakeWindow();
  let clock = 0;
  const host0 = () => createRouteHost({ window: b.w, active: () => true, now: () => clock });
  let host = host0();
  let toHost: { p: number; m: RouteMessage }[] = [];
  let toPage: { p: number; m: unknown }[] = [];
  let portId = 0;
  let told = 0;
  let deliver: (m: unknown) => void = () => {};
  let first = host.current().route;
  let page = make(first);
  const open = (): void => {
    const p = fakePort();
    const id = ++portId;
    p.port.postMessage = (m) => {
      told = (m as RouteMessage).n;
      toHost.push({ p: id, m: structuredClone(m) as RouteMessage });
    };
    page[1](p.port);
    deliver = p.host;
    host.open((m) => toPage.push({ p: id, m }));
  };
  const step = async (k: number): Promise<void> => {
    clock += 200;
    const r = `/${"abcdefg"[pick(7)]}`;
    if (k < 4) page[0].go(r, { mode: (["push", "push", "replace", "back"] as const)[k] as "push" });
    else if (k === 4 && b.room()[0] > 0 && b.travels.length === 0) b.travels.push(-1);
    else if (k === 5 && b.room()[1] > 0 && b.travels.length === 0) b.travels.push(1);
    else if (k === 6 && b.travels.length > 0) b.land();
    else if (k === 7 && toHost.length > 0) {
      const x = toHost.shift() as { p: number; m: RouteMessage };
      if (x.p === portId) {
        assert.equal(badRoute(x.m as unknown as Record<string, unknown>), null);
        host.receive(x.m);
      }
    } else if (k === 8 && toPage.length > 0) {
      const x = toPage.shift() as { p: number; m: unknown };
      if (x.p === portId) deliver(blind ? { ...(x.m as object), seen: Math.max(told, (x.m as { seen: number }).seen) } : x.m);
    }
    await flush();
  };
  let refused = false;
  open();
  for (let i = 0; i < 40; i++) {
    const x = rnd();
    if (x < 0.03) open(); // a hello again of the same page
    else if (x < 0.05) {
      page = make(first); // the page reloaded itself
      if (rnd() < 0.5) page[0].go(first, { title: "T" });
      open();
    } else if (x < 0.07) mock.timers.tick(1_100);
    else if (x < 0.09) {
      refused = !refused;
      b.refuse(refused);
    } else if (x < 0.1) {
      host.close(); // F5
      host = host0();
      toHost = [];
      first = host.current().route;
      page = make(first);
      open();
    } else await step(pick(9));
  }
  b.refuse(false);
  for (let k = 0; k < 4; k++) {
    for (let i = 0; i < 400 && (toHost.length || toPage.length || b.travels.length); i++) await step(6 + (i % 3));
    mock.timers.tick(1500);
  }
  for (let i = 0; i < 60; i++) await step(6 + (i % 3));
  const out = [`/${page[0].current}`, host.current().route, b.at()];
  host.close();
  return new Set(out).size === 1 ? null : out.join(" ");
}

test("corrida: em ordens sorteadas, a página, o hospedeiro e o histórico terminam na mesma rota; sem o seen, não", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const bad: string[] = [];
    for (let s = 1; s <= 5000; s++) {
      const r = await life(s, false);
      if (r) bad.push(`${s}: ${r}`);
    }
    assert.deepEqual(bad.slice(0, 5), [], `${bad.length} divergências`);
    let blind = 0;
    for (let s = 1; s <= 500; s++) if (await life(s, true)) blind++;
    assert.ok(blind > 50, `o controle, uma lib sem o seen, diverge: ${blind} de 500`);
  } finally {
    mock.timers.reset();
  }
});

test("host: o portal do simulador anuncia a rota depois da porta, dá porta nova a cada hello e recusa a mensagem torta", async () => {
  const log: { text: string; refused: boolean }[] = [];
  const got: RouteMessage[] = [];
  const portal = createPortal({
    labelOrigin: "http://localhost:1",
    store: { get: () => undefined, set() {}, delete() {}, keys: () => [] },
    token: async () => ({ token: "a.b.c" }),
    log: (text, refused) => log.push({ text, refused }),
    routes: { open: (post) => post({ type: "devui:route", v: 1, seen: 0, route: "/a" }), receive: (m) => void got.push(m) },
  });
  const ports: MessagePort[] = [];
  const frame = { postMessage: (_d: unknown, _t: string, tr: unknown[] = []) => void ports.push(tr[0] as MessagePort) };
  try {
    portal.onMessage({ source: frame, origin: "null", data: { type: "devui:hello", v: 1 } }, frame);
    portal.onMessage({ source: frame, origin: "null", data: { type: "devui:hello", v: 1 } }, frame);
    assert.equal(ports.length, 2);
    const p = ports[1] as MessagePort;
    const heard: unknown[] = [];
    p.addEventListener("message", (e) => heard.push((e as MessageEvent).data));
    p.start();
    const ok = { type: "devui:route", v: 1, n: 1, route: "/b", mode: "push", title: null, icon: null };
    const bads = [{ ...ok, extra: 1 }, { ...ok, v: 2 }, { ...ok, n: 0 }, { ...ok, n: 2 ** 31 + 1 }, { ...ok, mode: "pop" }, { ...ok, route: "//b" }, { type: "devui:route", v: 1, n: 1, route: "/b", mode: "push" }];
    for (const m of [...bads, ok]) p.postMessage(m);
    await until(() => got.length > 0, "a mensagem na forma");
    assert.deepEqual([heard, got], [[{ type: "devui:route", v: 1, seen: 0, route: "/a" }], [ok]]);
    assert.equal(log.filter((e) => e.refused && /devui:route fora da forma/.test(e.text)).length, bads.length);
  } finally {
    for (const p of ports) p.close();
    portal.reset();
  }
});

// ---- the host's brakes (§3.5)

test("host: sem gesto, logo depois de um voltar ou acima do teto, o push vira replace; nada se perde", () => {
  const b = fakeWindow();
  let clock = 100_000;
  let active: boolean | undefined = true;
  const host = createRouteHost({ window: b.w, active: () => active, now: () => clock });
  let n = 0;
  const push = (route: string): void => host.receive({ type: "devui:route", v: 1, n: ++n, route, mode: "push", title: null, icon: null });
  push("/a");
  assert.deepEqual(b.room(), [1, 0]);
  active = false;
  push("/b");
  assert.deepEqual([b.at(), b.room()[0]], ["/b", 1]);
  active = undefined; // a browser that does not tell: only the ceiling
  push("/c");
  assert.equal(b.room()[0], 2);
  b.travels.push(-1);
  b.land();
  assert.equal(b.at(), "/b");
  push("/d");
  assert.deepEqual([b.at(), b.room()], ["/d", [1, 1]], "the forward step stays");
  clock += 1_000;
  for (let i = 0; i < 20; i++) push(`/p${i}`);
  assert.deepEqual([b.at(), b.room()[0]], ["/p19", 1 + PUSH_MAX - 2]);
  clock += 10_000;
  push("/fim");
  assert.equal(b.room()[0], 2 + PUSH_MAX - 2);
  host.close();
});

test("host: cada passo guarda o nome e o ícone: o voltar traz os dele, também depois do F5; replace e back trocam", () => {
  const b = fakeWindow();
  let t = 0;
  const o = { window: b.w, active: () => true, now: () => (t += 5_000) };
  let host = createRouteHost(o);
  const say = (n: number, mode: RouteMessage["mode"], route: string, title: string | null, icon: string | null = null): void => host.receive({ type: "devui:route", v: 1, n, route, mode, title, icon });
  say(1, "push", "/a", "A", "a.png");
  say(2, "push", "/b", "B");
  b.travels.push(-1);
  b.land();
  assert.deepEqual(host.current(), { route: "/a", title: "A", icon: "a.png" });
  host.close();
  host = createRouteHost(o);
  assert.deepEqual(host.current(), { route: "/a", title: "A", icon: "a.png" });
  assert.equal(host.fragment(), "route=%2Fa");
  say(1, "push", "/b", "B");
  say(2, "back", "/a", null);
  b.land();
  assert.deepEqual(host.current(), { route: "/a", title: null, icon: null });
  host.close();
});

test("host: o voltar da pessoa que cruza o back da interface não tira a tela do lugar pedido", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const b = fakeWindow();
    let t = 0;
    const host = createRouteHost({ window: b.w, active: () => true, now: () => (t += 5_000) });
    const said: unknown[] = [];
    host.open((m) => said.push(m));
    const say = (n: number, mode: RouteMessage["mode"], route: string): void => host.receive({ type: "devui:route", v: 1, n, route, mode, title: null, icon: null });
    ["/a", "/b", "/c"].forEach((r, k) => say(k + 1, "push", r)); // / a b c
    b.travels.push(-1); // the user's, first in the browser's queue
    say(4, "back", "/a");
    said.length = 0;
    b.land(); // at /b, by the user
    b.land(); // and ours from there: one too many
    assert.deepEqual([b.at(), said], ["/", []], "nothing told to the page while it is not settled");
    mock.timers.tick(200);
    b.land();
    assert.deepEqual([b.at(), b.room()], ["/a", [1, 2]]);
    assert.deepEqual(said, [{ type: "devui:route", v: 1, seen: 4, route: "/a" }]);
    host.close();
  } finally {
    mock.timers.reset();
  }
});

test("host: o back acha a rota depois do F5, também a que mudou atrás de um passo à frente", () => {
  const b = fakeWindow();
  const o = { window: b.w, active: () => true, now: (() => { let t = 0; return () => (t += 5_000); })() };
  let host = createRouteHost(o);
  let n = 0;
  const say = (mode: RouteMessage["mode"], route: string): void => host.receive({ type: "devui:route", v: 1, n: ++n, route, mode, title: null, icon: null });
  const user = (d: number): void => (b.travels.push(d), b.land());
  for (const r of ["/a", "/b", "/c"]) say("push", r); // / a b c
  user(-2);
  say("replace", "/a2"); // / a2 b c
  user(1);
  user(1);
  host.close();
  host = createRouteHost(o); // F5 at c
  say("back", "/a2");
  assert.deepEqual(b.travels, [-2]);
  b.land();
  assert.deepEqual([b.at(), b.room()], ["/a2", [1, 2]], "and the forward steps are still there");
  user(2);
  say("back", "/nunca");
  assert.deepEqual([b.travels, b.at(), b.room()], [[], "/nunca", [3, 0]], "not in the history: the current step becomes it");
  host.close();
});

test("host: a entrada sem estado de outra carga não empresta o número às de antes, que guardam a trilha delas", () => {
  const b = fakeWindow();
  const first = hostOn(b, { url: true });
  first.say("push", "/a");
  first.say("push", "/b");
  first.host.close();
  b.lose("/d#r=/b");
  const { host, say } = hostOn(b, { url: true });
  assert.equal(host.current().route, "/b");
  say("push", "/c");
  b.user(-2);
  assert.equal(host.current().route, "/a");
  say("back", "/");
  assert.deepEqual(b.travels, [-1], "a inicial está logo atrás: volta a ela, e não a escreve por cima");
  b.land();
  assert.deepEqual([b.at(), b.room()], ["/", [0, 3]]);
  host.close();
});

test("host: porta nova descarta a fila da anterior", async () => {
  const b = fakeWindow();
  const { host, say } = hostOn(b);
  host.open(() => {});
  say("push", "/lista");
  say("push", "/editor");
  say("back", "/lista");
  say("push", "/x"); // waits for the history.go()
  // the page reloads itself before it lands
  const [r, attach] = make("/");
  const p = fakePort();
  p.port.postMessage = (m) => host.receive(m as RouteMessage);
  attach(p.port);
  host.open(p.host);
  b.land();
  await flush();
  assert.deepEqual([r.current, host.current().route, b.all()], ["lista", "/lista", "/ */lista /editor"]);
  host.close();
});

test("host: com o back da interface a caminho, a rota atual já é a de destino", () => {
  const b = fakeWindow();
  const { host, say } = hostOn(b);
  say("push", "/lista");
  say("push", "/editor");
  say("back", "/lista", "Lista");
  const said: unknown[] = [];
  host.open((m) => said.push(m));
  const goal = { type: "devui:route", v: 1, seen: 3, route: "/lista" };
  assert.deepEqual([said, host.fragment(), host.current()], [[goal], "route=%2Flista", { route: "/lista", title: "Lista", icon: null }]);
  b.land();
  assert.deepEqual([said, b.all()], [[goal, goal], "/ */lista /editor"]);
  host.close();
});

test("host: a viagem que passa do prazo não é pedida de novo, e a chegada tardia não tira a tela do lugar", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const start = () => {
      const b = fakeWindow();
      let t = 0;
      const host = createRouteHost({ window: b.w, active: () => true, now: () => t });
      let n = 0;
      const say = (mode: RouteMessage["mode"], route: string): void => {
        t += 1_100;
        host.receive({ type: "devui:route", v: 1, n: ++n, route, mode, title: null, icon: null });
      };
      const said: string[] = [];
      host.open((m) => said.push((m as { route: string }).route));
      for (const r of ["/a", "/b", "/c"]) say("push", r);
      say("back", "/b");
      said.length = 0;
      mock.timers.tick(1_000);
      assert.deepEqual([b.travels, b.all(), said], [[-1], "/ /a /b */b", ["/b"]], "asked once; the current step became it");
      return { b, host, say, said, wait: (ms: number) => void (t += ms) };
    };
    // nothing else happened: it lands on the same screen
    const x = start();
    x.b.land();
    mock.timers.tick(5_000);
    assert.deepEqual([x.b.travels, x.b.all(), new Set(x.said)], [[], "/ /a */b /b", new Set(["/b"])]);
    x.host.close();
    // the page went on: undone
    const y = start();
    y.say("push", "/d");
    y.b.land();
    assert.deepEqual([y.b.travels, y.host.current().route], [[1], "/d"]);
    y.b.land();
    assert.deepEqual([y.b.all(), new Set(y.said)], ["/ /a /b /b */d", new Set(["/b", "/d"])]);
    y.b.user(-2); // and the user's own back is the user's again
    assert.deepEqual([y.b.travels, y.b.all(), y.said.at(-1)], [[], "/ /a */b /b /d", "/b"]);
    y.host.close();
    // it never came: 10 s later a back of the same size is the user's
    const z = start();
    z.b.travels.length = 0;
    z.say("replace", "/d");
    z.wait(10_000);
    z.b.user(-1);
    assert.deepEqual([z.b.travels, z.b.all(), z.said.at(-1)], [[], "/ /a */b /d", "/b"]);
    z.host.close();
  } finally {
    mock.timers.reset();
  }
});

test("host: o push ou o back da rota do passo atual vale replace, também o que a lib funde", async () => {
  const b = fakeWindow();
  const { host, say } = hostOn(b);
  const [r, attach] = make("/");
  const p = fakePort();
  attach(p.port);
  host.open(p.host);
  r.go("x");
  r.go("/", { mode: "replace", title: "Início" });
  await flush();
  assert.deepEqual(p.sent.map((m) => [m.mode, m.route]), [["push", "/"]], "the lib does send it");
  host.receive(p.sent[0] as RouteMessage);
  assert.deepEqual([b.all(), host.current().title], ["*/", "Início"]);
  say("push", "/a");
  say("push", "/b");
  say("replace", "/a"); // the limit of the web (§13q.5): two neighbours of one route
  say("back", "/a", "A");
  assert.deepEqual([b.travels, b.all(), host.current().title], [[], "/ /a */a", "A"], "not to the /a behind");
  host.close();
});

test("host: vizinhos com a mesma rota: na web o voltar gasta um passo sem mudar a tela, e tudo segue junto", () => {
  const b = fakeWindow();
  let gesture = true;
  const { host, say } = hostOn(b, { active: () => gesture });
  const [r, attach] = make("/");
  const p = fakePort();
  attach(p.port);
  host.open(p.host);
  say("push", "/a");
  say("push", "/b");
  gesture = false;
  say("push", "/a");
  assert.equal(b.all(), "/ /a */a");
  p.say(3, "/a");
  const heard: string[] = [];
  r.on((x) => heard.push(x));
  b.user(-1);
  assert.deepEqual([heard, b.all()], [[], "/ */a /a"]);
  b.user(-1);
  assert.deepEqual([heard, b.all()], [[""], "*/ /a /a"]);
  host.close();
});

test("host: com url, a rota vai e vem no endereço como #r=, some na inicial, e a inválida vale a inicial", () => {
  const b = fakeWindow("#x=1&r=/c%C3%A2mera/3");
  const { host, say } = hostOn(b, { url: true });
  assert.equal(host.current().route, "/c%C3%A2mera/3");
  say("push", "/a");
  assert.equal(b.url(), "/d#r=/a");
  say("replace", "/a2");
  assert.equal(b.url(), "/d#r=/a2");
  say("push", "/");
  assert.equal(b.url(), "/d", "not even the #");
  b.type("/d#r=/digitada");
  assert.deepEqual([host.current().route, b.room()[0]], ["/digitada", 3]);
  say("back", "/a2");
  assert.deepEqual(b.travels, [-2], "the typed one knows what is behind");
  b.land();
  b.type("/d#r=//x");
  assert.equal(host.current().route, "/");
  host.close();
  for (const bad of ["#r=//x", "#r=/a?b", "#r=/a%2", "#r=a", "#r=", "#rota=/a"]) {
    const h = hostOn(fakeWindow(bad), { url: true }).host;
    assert.equal(h.current().route, "/", bad);
    h.close();
  }
  // without it, the address is not read nor written
  const c = fakeWindow("#r=/a");
  const h = hostOn(c);
  assert.equal(h.host.current().route, "/");
  h.say("push", "/b");
  assert.equal(c.url(), "/d#r=/a");
  h.host.close();
});

test("host: a escrita recusada se repete até entrar, e o push recusado vira replace", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const b = fakeWindow();
    const { host, say } = hostOn(b, { url: true });
    say("push", "/a");
    b.refuse(true);
    say("push", "/b");
    assert.deepEqual([b.all(), host.current().route], ["/ */a", "/b"]);
    say("replace", "/b2");
    assert.deepEqual([b.all(), host.current().route], ["/ */a", "/b2"], "the host is already there");
    mock.timers.tick(3_000);
    assert.equal(b.all(), "/ */a");
    b.refuse(false);
    mock.timers.tick(1_000);
    assert.deepEqual([b.all(), b.url()], ["/ */b2", "/d#r=/b2"]);
    host.close();
  } finally {
    mock.timers.reset();
  }
});

test("host: o replace recusado não se perde quando a tela muda de passo antes de ele entrar", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    // a push right after
    const b = fakeWindow();
    const x = hostOn(b);
    x.say("push", "/a");
    b.refuse(true);
    x.say("replace", "/a2");
    b.refuse(false);
    x.say("push", "/b");
    assert.equal(b.all(), "/ /a2 */b");
    // the user's back: written when they come back to it
    b.refuse(true);
    x.say("replace", "/b2", "B2");
    b.refuse(false);
    b.user(-1);
    b.user(1);
    assert.deepEqual([b.all(), x.host.current()], ["/ /a2 */b2", { route: "/b2", title: "B2", icon: null }]);
    // a step that a push took away owes nothing to the one that took its place
    b.refuse(true);
    x.say("replace", "/b3");
    b.refuse(false);
    b.user(-1);
    x.say("push", "/c");
    b.user(-1);
    b.user(1);
    assert.equal(b.all(), "/ /a2 */c");
    x.host.close();
  } finally {
    mock.timers.reset();
  }
});

test("host: cada passo guarda só as 50 rotas de trás", () => {
  const b = fakeWindow();
  const { host, say } = hostOn(b);
  for (let i = 1; i <= TRAIL_MAX + 5; i++) say("push", `/p${i}`);
  const trail = (b.w.history.state as { tf: { trail: string[] } }).tf.trail;
  assert.deepEqual([trail.length, trail[0], trail.at(-1)], [50, "/p5", "/p54"]);
  say("back", "/p4");
  assert.deepEqual([b.travels, b.at()], [[], "/p4"], "past them, the current step becomes it");
  say("back", "/p5");
  assert.deepEqual(b.travels, [-50]);
  host.close();
});
