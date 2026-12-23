// The lock of the frozen v1 API (F1 T14.7, decision of 16/10): tools/api-compat.ts, behind `npm run api`, on copies
// of api/v1.d.ts. Each break must fail and each compatible addition must pass; each fault is planted by a replacement
// that must hit exactly once, so a control that stopped planting anything fails instead of passing for nothing.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compare, items } from "../tools/api-compat.ts";

const FROZEN = readFileSync(new URL("../api/v1.d.ts", import.meta.url), "utf8").replaceAll("\r\n", "\n");

const plant = (old: string, now: string): string => {
  assert.equal(FROZEN.split(old).length - 1, 1, `o controle não planta: ${old}`);
  return FROZEN.replace(old, now);
};
const breaks = (built: string, key: string) => {
  const v = compare(FROZEN, built);
  assert.ok(v.breaks.some((b) => b.includes(key)), `esperava ${key} entre as quebras: ${JSON.stringify(v)}`);
};
const passes = (built: string, key?: string) => {
  const v = compare(FROZEN, built);
  assert.deepEqual(v.breaks, []);
  if (key) assert.ok(v.additions.some((a) => a.includes(key)), `esperava a adição ${key}: ${JSON.stringify(v)}`);
  return v;
};

test("api/v1.d.ts: the items of the §7.5 table are in the lock", () => {
  const keys = new Set(items(FROZEN).map((i) => i.key));
  for (const k of ["connect", "Device.state", "Device.on", "Device.send", "Device.request", "Device.lastKnown",
    "Device.user", "Device.storage", "Device.device", "Device.devices", "Device.transport", "CloseReason", "Code"]) {
    assert.ok(keys.has(k), k);
  }
  assert.ok(!keys.has("Device.#private"), "the #private of tsc is not an item");
  assert.deepEqual(compare(FROZEN, FROZEN), { breaks: [], additions: [] });
});

test("the three controls of T14.7: a rename and a parameter fail, a new function passes", () => {
  breaks(plant("export declare function connect(", "export declare function open("), "removido: connect");
  breaks(plant("request(data: Message, opts?: {", "request(data: string, opts?: {"), "mudou: Device.request");
  passes(plant("export declare function connect(opts?: ConnectOptions): Promise<Device>;",
    "export declare function connect(opts?: ConnectOptions): Promise<Device>;\n" +
    "export declare function disconnect(): void;"), "disconnect");
});

test("the rest of what breaks", () => {
  breaks(plant("    get canDirect(): boolean;\n    close(): void;\n", "    get canDirect(): boolean;\n"), "removido: Device.close");
  breaks(plant("send(data: Message, opts?: {\n        ack?: \"relay\" | \"device\";",
    "send(data: Message, opts?: {\n        ack?: \"relay\";"), "mudou: Device.send");
  breaks(plant("export declare class DevuiError extends Error {", "export declare class DevuiError {"),
    "mudou: DevuiError");
  breaks(plant("\"revoked\" | \"unlinked\" | \"blocked\"", "\"revoked\" | \"blocked\""), "mudou: CloseReason");
  breaks(plant("\"offline\" | \"reconnecting\"", "\"offline\""), "mudou: State");
  breaks(plant("\"owner\" | \"operator\" | \"reader\";", "\"owner\" | \"reader\";"), "mudou: Role");
  breaks(plant("    maxMsg?: number;\n}", "    maxMsg?: number;\n    region: string;\n}"),
    "adição que quebra: ConnectOptions.region");
  breaks(plant("    on(ev: \"update\", fn: (u: Update) => void): () => void;\n", ""), "removido: Device.on");
});

test("what passes: new members, a new overload, a union widened, comments, reformatting", () => {
  passes(plant("    get canDirect(): boolean;\n    close(): void;\n", "    get canDirect(): boolean;\n    close(): void;\n    readonly rtt: number | null;\n"), "Device.rtt");
  passes(plant("    maxMsg?: number;\n}", "    maxMsg?: number;\n    region?: string;\n}"), "ConnectOptions.region");
  passes(plant("    timeZone: string | null;\n}", "    timeZone: string | null;\n    name: string;\n}"), "User.name");
  passes(plant("    on(ev: \"update\", fn: (u: Update) => void): () => void;\n",
    "    on(ev: \"update\", fn: (u: Update) => void): () => void;\n" +
    "    on(ev: \"presence\", fn: (p: Presence) => void): () => void;\n"), "presence");
  passes(plant("| \"closed\" | \"session_limit\";", "| \"closed\" | \"session_limit\" | \"suspended\";"), "suspended");
  // the four unions are open (decision of 16/10): a state and a role widen as the close reason and the code do
  passes(plant("\"offline\" | \"reconnecting\" | \"closed\";", "\"offline\" | \"reconnecting\" | \"closed\" | \"sleeping\";"), "sleeping");
  passes(plant("\"owner\" | \"operator\" | \"reader\";", "\"owner\" | \"operator\" | \"reader\" | \"installer\";"),
    "installer");
  const v = passes(plant("/** The device's answer, or TIMEOUT. */", "/** The device's answer (reworded), or TIMEOUT. */"));
  assert.deepEqual(v.additions, []);
  assert.deepEqual(passes(plant("    get canDirect(): boolean;\n    close(): void;", "    get canDirect(): boolean;\n    close( ):   void;")).additions, []);
});

// T22.4 (10/11, scope 2026-11-10-fuso-e-preferencias-na-ui §2.4): `User.timeZone` and `on("user")` went into the lock
// as an addition. From the lock before them, the build of today has exactly those two additions and no break; and with
// them locked, taking either out or changing its shape breaks.
const TZ_DOC = /\n {4}\/\*\* The account's time zone[\s\S]*?\*\/\n {4}timeZone: string \| null;/;
const ON_USER = /\n {4}\/\*\* The locale, the theme or the time zone of `user` changed[\s\S]*?\*\/\n {4}on\(ev: "user", fn: \(u: User\) => void\): \(\) => void;/;

test("T22.4: User.timeZone and on('user') are the only additions over the lock before them, and both are locked", () => {
  assert.ok(TZ_DOC.test(FROZEN) && ON_USER.test(FROZEN), "both in api/v1.d.ts");
  const before = FROZEN.replace(TZ_DOC, "").replace(ON_USER, "");
  assert.notEqual(before, FROZEN);
  const v = compare(before, FROZEN);
  assert.deepEqual(v.breaks, []);
  assert.deepEqual(v.additions.map((a) => a.split(":")[0]).sort(), ["Device.on", "User.timeZone"]);
  // locked: a removal or a change of either breaks
  breaks(FROZEN.replace(TZ_DOC, ""), "removido: User.timeZone");
  breaks(plant("    timeZone: string | null;", "    timeZone: string;"), "mudou: User.timeZone");
  breaks(plant("    timeZone: string | null;", "    timezone: string | null;"), "removido: User.timeZone");
  breaks(FROZEN.replace(ON_USER, ""), "removido: Device.on");
  breaks(plant('on(ev: "user", fn: (u: User) => void)', 'on(ev: "user", fn: (u: Presence) => void)'), "mudou: Device.on");
});

// The review of 16/10: the cases of the list of T14.7 that the planting above did not reach, on small files when
// api/v1.d.ts has no declaration of that kind (a constant, an enum, a generic, an export list).
const pair = (frozen: string, built: string, key: string, want: "breaks" | "passes") => {
  const v = compare(frozen, built);
  if (want === "breaks") assert.ok(v.breaks.some((b) => b.includes(key)), `esperava ${key} entre as quebras: ${JSON.stringify(v)}`);
  else assert.deepEqual(v.breaks, [], `esperava passar: ${key}`);
};

test("a value changed in a constant or an enum breaks, also inside a string literal", () => {
  pair('export declare const V = "devui 1";\n', 'export declare const V = "devui  1";\n', "mudou: V", "breaks");
  pair("export declare const N = 1;\n", "export declare const N = 2;\n", "mudou: N", "breaks");
  pair("export declare enum E {\n    A = 0,\n    B = 1\n}\n", "export declare enum E {\n    A = 0,\n    B = 2\n}\n", "E", "breaks");
  breaks(plant("send(data: Message, opts?: {\n        ack?: \"relay\" | \"device\";",
    "send(data: Message, opts?: {\n        ack?: \"relay \" | \"device\";"), "mudou: Device.send");
});

test("a new required parameter, an optional member made required, readonly taken off, a generic, a rename", () => {
  breaks(plant("    get canDirect(): boolean;\n    close(): void;\n", "    get canDirect(): boolean;\n    close(force: boolean): void;\n"), "mudou: Device.close");
  breaks(plant("    device?: string;\n", "    device: string;\n"), "mudou: ConnectOptions.device");
  breaks(plant("    readonly storage: DeviceStorage;\n", "    storage: DeviceStorage;\n"), "mudou: Device.storage");
  breaks(plant("    get(key: string): Promise<unknown>;\n", "    get<T>(key: string): Promise<T>;\n"),
    "mudou: DeviceStorage.get");
  pair("export type G<T> = T | null;\n", "export type G<T extends string> = T | null;\n", "mudou: G", "breaks");
  pair("declare function a(): void;\nexport { a };\n", "declare function a(): void;\nexport { a as b };\n", "removido", "breaks");
});

test("a required member is new in an interface the page hands to the lib, however it reaches the lib", () => {
  const R0 = "export interface Retry {\n    max?: number;\n}\n";
  const R1 = "export interface Retry {\n    max?: number;\n    base: number;\n}\n";
  const via = [
    "export interface Opts {\n    retry?: Retry;\n}\nexport declare function connect(opts?: Opts): void;\n",
    "export declare function connect(opts?: {\n    retry?: Retry;\n}): void;\n",
    "export declare function connect(opts?: Readonly<Retry>): void;\n",
    "export declare function connect(opts?: Retry | null): void;\n",
    "export type Alias = Retry;\nexport declare function connect(opts?: Alias): void;\n",
    "export interface Opts {\n    pick?: () => Retry;\n}\nexport declare function connect(opts?: Opts): void;\n",
    "export interface Box {\n    put(r: Retry): void;\n}\nexport declare function box(): Box;\n",
  ];
  for (const v of via) pair(R0 + v, R1 + v, "adição que quebra: Retry.base", "breaks");
  // what the lib hands to the page gains a required member compatibly, also as the argument of a callback
  const out = "export declare function on(fn: (r: Retry) => void): Promise<Retry>;\n";
  pair(R0 + out, R1 + out, "Retry.base", "passes");
  passes(plant("    range: string | null;\n}", "    range: string | null;\n    size: number;\n}"), "Update.size");
});

test("--accept takes an addition and refuses a break, leaving api/v1.d.ts as it was", () => {
  const dir = mkdtempSync(join(tmpdir(), "devui-api-"));
  try {
    const frozen = join(dir, "v1.d.ts");
    const built = join(dir, "built.d.ts");
    const run = () => spawnSync(process.execPath, [fileURLToPath(new URL("../tools/api.ts", import.meta.url)),
      "--accept", "--built", built, "--frozen", frozen], { encoding: "utf8" });
    writeFileSync(frozen, FROZEN);
    writeFileSync(built, plant("    get canDirect(): boolean;\n    close(): void;\n", "    get canDirect(): boolean;\n"));
    const no = run();
    assert.equal(no.status, 1, no.stdout + no.stderr);
    assert.equal(readFileSync(frozen, "utf8"), FROZEN);
    const added = plant("    get canDirect(): boolean;\n    close(): void;\n", "    get canDirect(): boolean;\n    close(): void;\n    readonly rtt: number | null;\n");
    writeFileSync(built, added);
    const yes = run();
    assert.equal(yes.status, 0, yes.stdout + yes.stderr);
    assert.equal(readFileSync(frozen, "utf8"), added);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
