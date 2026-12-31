// The schemas of esquema-2.vec as the module the generator writes (casa.js), for the tests of the codec, of `thing` and of the
// page's attributes.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Version, type Schema } from "../src/schema.ts";

export type Json = Record<string, unknown>;
export interface CanonValue {
  name: string;
  type: string;
  to?: number;
  optional?: boolean;
  scale?: number;
  values?: string[];
  min?: number | string | null;
  max?: number | string | null;
  null?: boolean;
  set?: number;
  from?: number;
  count?: number;
  fixed?: boolean;
  fields?: CanonValue[];
}
interface CanonAction {
  name: string;
  to: number;
  params: CanonValue[];
  returns?: CanonValue[];
  refuse?: string[];
  role?: number;
  from?: number;
  timeout?: number;
  once?: boolean;
  reads?: boolean;
}
export interface Canon {
  name: string;
  version: number;
  fields: CanonValue[];
  actions: CanonAction[];
  refuse: string[];
  screen: unknown;
  history: unknown;
}

export const unhex = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, "hex"));
export const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");

// The module the generator writes, from the canonical JSON (its shape is in src/schema.ts).

/** What is not the default. */
const less = (o: Json, defaults: Json): Json => Object.fromEntries(Object.entries(o).filter(([k, v]) => v !== undefined && v !== null && JSON.stringify(v) !== JSON.stringify(defaults[k])));
const LIMITS: Record<string, [number, number]> = {
  int8: [-128, 127], uint8: [0, 255], int16: [-32768, 32767], uint16: [0, 65535], int32: [-(2 ** 31), 2 ** 31 - 1], uint32: [0, 2 ** 32 - 1],
  decimal: [-32767, 32767], decimal32: [-(2 ** 31 - 1), 2 ** 31 - 1],
};
function valueOf(f: CanonValue, field: boolean): unknown[] {
  const range = LIMITS[f.type];
  /** min and max as the person wrote them: in the canonical form they are of the wire, and of a float the 4 bytes. */
  const bound = (w: number | string | null | undefined, i: 0 | 1): number | undefined =>
    typeof w === "string" ? Buffer.from(w, "hex").readFloatLE(0) : range && typeof w === "number" && w !== range[i] ? w / (f.scale ?? 1) : undefined;
  const more = less({ set: f.set, from: f.from, null: f.null, min: bound(f.min, 0), max: bound(f.max, 1) }, { set: 0, from: 3, null: false });
  const extra = f.fields ? [f.count, f.fixed ? 1 : 0, f.fields.map((x) => valueOf(x, false))] : f.scale ?? f.values ?? (f.type === "text" || f.type === "bytes" ? f.max : null);
  return [f.name, f.type, field ? f.to : f.optional ? 1 : 0, extra, ...(Object.keys(more).length ? [more] : [])];
}
export function moduleOf(c: Canon, hash: string): Schema {
  const params = (fs: CanonValue[] = []): unknown[] => fs.map((f) => valueOf(f, false));
  const m: Schema = {
    format: 2,
    name: c.name,
    versions: {
      [c.version]: {
        hash,
        fields: c.fields.map((f) => valueOf(f, true)),
        refuse: c.refuse,
        actions: c.actions.map((a) => {
          const more = less({ role: a.role, from: a.from, returns: params(a.returns), refuse: a.refuse, timeout: a.timeout, once: a.once, reads: a.reads },
            { role: 2, from: 3, returns: [], refuse: [], timeout: 10000, once: false, reads: false });
          return [a.name, a.to, params(a.params), ...(Object.keys(more).length ? [more] : [])];
        }),
        historyOnly: c.fields.some((f) => f.to === 2),
        screen: c.screen,
        history: c.history,
      },
    },
  };
  return JSON.parse(JSON.stringify(m)) as Schema; // data only: the cloud gives a version as JSON
}

// The vectors.

/** The lines each record may have: another one, or another record, is something this test does not know. */
export const WORDS: Record<string, string[]> = {
  schema: ["source", "canon", "hash", "sizes", "refuse"],
  reader: ["schema", "read", "expect"],
  request: ["schema", "write", "who", "bytes", "reply", "handler"],
  emit: ["schema", "write", "bytes"],
  reply: ["schema", "action", "values", "bytes"],
  compat: ["old", "new", "expect"],
};
export const blocks = readFileSync(new URL("./vectors/esquema-2.vec", import.meta.url), "utf8").split("\n").filter((l) => l && !l.startsWith("#"))
  .join("\n").split(/\nend(?:\n|$)/).filter(Boolean).map((b) => b.split("\n").map((l) => {
    const t = l.trim();
    const i = t.indexOf(" ");
    return i < 0 ? [t, ""] as const : [t.slice(0, i), t.slice(i + 1)] as const;
  }));
export const of = (kind: string) => blocks.filter((b) => b[0]?.[0] === kind).map((b) => ({ name: b[0]?.[1] as string, lines: b.slice(1), get: (k: string) => b.slice(1).find(([w]) => w === k)?.[1] }));
export type Rec = ReturnType<typeof of>[number];
export const need = (r: Rec, k: string): string => {
  const x = r.get(k);
  assert.ok(x !== undefined, `${r.name}: ${k}`);
  return x;
};
export const schemas = new Map(of("schema").filter((s) => s.get("canon")).map((s) => [s.name, { c: JSON.parse(need(s, "canon")) as Canon, hash: need(s, "hash"), text: need(s, "canon") }]));
export const schemaOf = (name: string): { c: Canon; module: Schema; version: Version } => {
  const x = schemas.get(name);
  assert.ok(x, name);
  const module = moduleOf(x.c, x.hash);
  return { c: x.c, module, version: new Version(x.c.version, module.versions[x.c.version]) };
};

/** The module of a schema of the vectors with units and names for the person, which the canonical form does not have. */
export function titled(name: string, more: { [field: string]: { unit?: string; label?: string } }): Schema {
  const { module } = schemaOf(name);
  for (const v of Object.values(module.versions)) {
    v.fields = v.fields.map((f) => {
      const x = more[f[0] as string];
      return x ? [...f.slice(0, 4), { ...(f[4] as Json | undefined), ...x }] : f;
    });
  }
  return module;
}
export const CASA = titled("casa", { temperatura: { unit: "°C" } });
