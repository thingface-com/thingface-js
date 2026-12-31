#!/usr/bin/env node
// devui-sim: runs a bundle against a simulated device and cloud, on this machine, with no board (F3 T14.6).
import { parseArgs } from "node:util";
import { startSimulator, type Role } from "./server.ts";

const USAGE = `uso: devui-sim [pasta-do-bundle] [opções]

  pasta-do-bundle       a pasta com o index.html (padrão: a atual)
  --device <arquivo>    o script do dispositivo (export default function (device) { … }); sem ele, um eco
  --schema <arquivo>    uma placa sem script, pelo esquema: o casa.js que o devui schema gen escreve
  --port <n>            a porta (padrão 8787; 0 = uma livre)
  --role <papel>        owner | operator | reader (padrão owner)
  --offline             o dispositivo começa offline
  --max-frame <B>       MAX_RX_FRAME do dispositivo (padrão 1024)
  --max-msg <B>         MAX_RX_MSG do dispositivo (padrão 4096)
  --sessions <n>        quantas abas o dispositivo atende (padrão 4)
  --no-reload           bundle mudou: só o EVENT update, sem recarregar a moldura
  --phone <recursos>    um celular simulado: alarm,location=granted,… (sem estado: ask); sem ele, como no portal
  --smoke               sobe, confere a lib e o env pelo HTTP e sai (0 = ok)
`;

let a;
try {
  a = parseArgs({
    allowPositionals: true,
    options: {
      device: { type: "string" },
      schema: { type: "string" },
      port: { type: "string" },
      role: { type: "string" },
      offline: { type: "boolean" },
      "max-frame": { type: "string" },
      "max-msg": { type: "string" },
      sessions: { type: "string" },
      phone: { type: "string" },
      "no-reload": { type: "boolean" },
      smoke: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
} catch (e) {
  console.error(`${(e as Error).message}\n\n${USAGE}`);
  process.exit(2);
}
const v = a.values;
if (v.help) {
  console.log(USAGE);
  process.exit(0);
}
const int = (s: string | undefined, name: string): number | undefined => {
  if (s === undefined) return undefined;
  const n = Number(s);
  if (!Number.isInteger(n) || n < 0) {
    console.error(`--${name}: ${s} não é um inteiro`);
    process.exit(2);
  }
  return n;
};
if (v.role !== undefined && !["owner", "operator", "reader"].includes(v.role)) {
  console.error(`--role: ${v.role} (owner, operator ou reader)`);
  process.exit(2);
}
const opts: Parameters<typeof startSimulator>[0] = { bundle: a.positionals[0] ?? "." };
const set = <K extends keyof typeof opts>(k: K, x: (typeof opts)[K] | undefined): void => {
  if (x !== undefined) opts[k] = x;
};
set("device", v.device);
set("schema", v.schema);
set("port", int(v.port, "port"));
set("role", v.role as Role | undefined);
set("maxFrame", int(v["max-frame"], "max-frame"));
set("maxMsg", int(v["max-msg"], "max-msg"));
set("sessions", int(v.sessions, "sessions"));
if (v.phone !== undefined) opts.phone = Object.fromEntries(v.phone.split(",").filter(Boolean).map((x) => [...x.split("="), "ask"].slice(0, 2)));
if (v.offline) opts.online = false;
if (v["no-reload"]) opts.reload = false;
if (v.smoke) {
  opts.quiet = true;
  opts.port ??= 0;
}

try {
  const sim = await startSimulator(opts);
  if (v.smoke) {
    const lib = await fetch(`${sim.label}/_devui/v1.js`);
    const env = await fetch(`${sim.portal}`);
    const text = await lib.text();
    const ok = lib.ok && /connect/.test(text) && env.ok;
    console.log(ok ? `ok: lib de ${text.length} B e portal no ar` : `falhou: lib ${lib.status}, portal ${env.status}`);
    await sim.close();
    process.exitCode = ok ? 0 : 1; // no process.exit: on Windows it can catch the watcher still closing (libuv)
  } else {
    console.log(`\n  abra ${sim.portal}\n  (a moldura carrega ${sim.frameUrl})\n`);
    const stop = (): void => {
      void sim.close();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  }
} catch (e) {
  console.error(`devui-sim: ${(e as Error).message}`);
  process.exit(1);
}
