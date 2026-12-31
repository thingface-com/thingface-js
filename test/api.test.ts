// The v1 API against the table of scope §7.5 and the reservations of §15.2 (T10.4). The types are checked by
// `npm run typecheck` (a line that no longer matches the table fails to compile); the values, here.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  connect,
  type CloseReason,
  type Device,
  type DbAggregated,
  type DbChanged,
  type DbError,
  type DbFound,
  type DbInserted,
  type DbTable,
  type DeviceDb,
  type DeviceStorage,
  type DevuiError,
  type Env,
  type Message,
  type MessageMeta,
  type Role,
  type State,
  type Transport,
  type Update,
  type User,
} from "../src/v1.ts";
import { FakeWS, opts } from "./fake.ts";

/** Compiles only when A and B are the same type. */
type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const same = <A, B>(ok: Same<A, B>) => ok;

// `s.state`, `s.on('state')`: connecting, online, offline, reconnecting, closed (revoked, unlinked, blocked, logout)
same<State, "connecting" | "online" | "offline" | "reconnecting" | "closed">(true);
same<Extract<CloseReason, "revoked" | "unlinked" | "blocked" | "logout">, "revoked" | "unlinked" | "blocked" | "logout">(true);
// T2.3 (decision of 15/10): the plan's ceiling of tabs is a close reason of its own, for the page to say so
same<Extract<CloseReason, "session_limit">, "session_limit">(true);
same<Device["state"], State>(true);
same<Device["closeReason"], CloseReason | null>(true);
// `s.on('message', fn)`: fn(data, meta); `s.on('update')`; the last overload, `s.on('user')` (T22.4)
same<Parameters<Device["on"]>, ["user", (u: User) => void]>(true);
same<MessageMeta, { state: boolean }>(true);
// `s.send(data, { ack })` resolves with nothing; `s.request(data, { timeout })` with the answer
same<ReturnType<Device["send"]>, Promise<void>>(true);
same<Parameters<Device["send"]>[1], { ack?: "relay" | "device"; timeout?: number } | undefined>(true);
same<ReturnType<Device["request"]>, Promise<Message>>(true);
same<Parameters<Device["request"]>[1], { timeout?: number } | undefined>(true);
same<DevuiError["code"], string>(true);
// `s.lastKnown`: { data, at } or null (D20)
same<Device["lastKnown"], { data: Message; at: number } | null>(true);
// `s.user`: { id, role, canSend, locale, theme, timeZone } (timeZone: T22.4)
same<keyof User, "id" | "role" | "canSend" | "locale" | "theme" | "timeZone">(true);
same<User["timeZone"], string | null>(true);
same<Role, "owner" | "operator" | "reader">(true);
// §15.2: `s.device(alias)` with the same shape, `s.devices`, `s.transport`, and the mode of /_devui/env
same<Device["device"], (alias: string) => Device | null>(true);
same<Device["devices"], readonly string[]>(true);
same<Device["transport"], Transport>(true);
same<Transport, "cloud" | "local">(true);
same<Env["mode"], Transport>(true);
// `connect()` resolves with the session
same<ReturnType<typeof connect>, Promise<Device>>(true);
// contrato-2.md: `connect(schema)` gives what the schema declares, one for each alias on an app's page, and nothing else changes
interface CasaThing { state: { temperatura: number | null } }
const bySchema = (s: { readonly __thing?: CasaThing }) => [connect(s), connect({ a: s }), connect({}), connect({ device: "a" })] as const;
same<ReturnType<typeof bySchema>, readonly [Promise<CasaThing>, Promise<{ a: CasaThing | null }>, Promise<Device>, Promise<Device>]>(true);
// decision of 16/10: `s.storage`, kept by the portal (an addition to the table of §7.5)
same<Device["storage"], DeviceStorage>(true);
same<keyof DeviceStorage, "get" | "set" | "delete" | "keys">(true);
same<ReturnType<DeviceStorage["get"]>, Promise<unknown>>(true);
same<Parameters<DeviceStorage["set"]>, [key: string, value: unknown]>(true);
same<ReturnType<DeviceStorage["set"]>, Promise<void>>(true);
same<ReturnType<DeviceStorage["delete"]>, Promise<void>>(true);
same<ReturnType<DeviceStorage["keys"]>, Promise<string[]>>(true);
// P82 (T17.4): `s.db`, the account's simple database through the portal (an addition, as `s.storage`)
same<Device["db"], DeviceDb>(true);
same<keyof DeviceDb, "table" | "account">(true);
same<DeviceDb["account"], { table(name: string): DbTable }>(true);
same<keyof DbTable, "insert" | "update" | "updateWhere" | "delete" | "deleteWhere" | "find" | "aggregate">(true);
same<ReturnType<DbTable["insert"]>, Promise<DbInserted>>(true);
same<Parameters<DbTable["insert"]>[1], { opId?: string } | undefined>(true);
same<ReturnType<DbTable["update"]>, Promise<{ ok: true }>>(true);
same<ReturnType<DbTable["updateWhere"]>, Promise<DbChanged>>(true);
same<ReturnType<DbTable["deleteWhere"]>, Promise<DbChanged>>(true);
same<ReturnType<DbTable["find"]>, Promise<DbFound>>(true);
same<ReturnType<DbTable["aggregate"]>, Promise<DbAggregated>>(true);
same<Pick<DbError, "error" | "field" | "why" | "status" | "retryAfterMs" | "code">, { readonly error: string; readonly field: string | undefined; readonly why: string; readonly status: number; readonly retryAfterMs: number | undefined; readonly code: string }>(true);

test("the reservations of §15.2 in the F1: lastKnown null, transport cloud, no other device", async () => {
  const d = await connect(opts());
  assert.equal(d.lastKnown, null);
  assert.equal(d.transport, "cloud");
  assert.deepEqual(d.devices, []);
  assert.equal(d.device("cozinha"), null);
  d.close();
  assert.ok(FakeWS.all.length > 0);
});

test("the device field of the envelope: what the page sends goes with device 0 (§12)", async () => {
  const d = await connect(opts());
  const ws = FakeWS.all[FakeWS.all.length - 1] as FakeWS;
  d.send("x").catch(() => {});
  assert.equal(ws.frames()[0]?.session, 0);
  d.close();
});
