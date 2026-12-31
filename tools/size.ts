// The lib as the platform serves it (dist/, after `npm run build`): gzip size of /_devui/v1.js and of every module it
// imports, against the 12 KB ceiling (scope §7.5; 6 KB until the decision of 15/10, 8 KB until the simple database's s.db,
// P82 T17.4, 10/11, then 9 KB; 12 KB by a decision of 07/12/2026, when s.files left 4 bytes of room). Exit 1
// above it.
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { buildSync } from "esbuild";

const GOAL = 12 * 1024;
const seen = new Set<string>();
let total = 0;
const visit = (f: string): void => {
  if (seen.has(f)) return;
  seen.add(f);
  const src = readFileSync(new URL(`../dist/${f}`, import.meta.url));
  const gz = gzipSync(src, { level: 9 }).length;
  total += gz;
  console.log(`${f}: ${gz} B com gzip`);
  for (const m of src.toString("utf8").matchAll(/\bfrom\s*["']\.\/([\w.-]+\.js)["']/g)) visit(m[1] as string);
};
visit("v1.js");
console.log(`total: ${total} B com gzip (teto ${GOAL} B)`);
// The direct channel (src/direct.ts, §13p, P90) is loaded only by the page that calls `direct()`: outside the ceiling, with one of
// its own.
const DIRECT = 6 * 1024;
const direct = gzipSync(readFileSync(new URL("../dist/direct.js", import.meta.url)), { level: 9 }).length;
console.log(`direct.js (à parte, só para quem chama direct()): ${direct} B com gzip (teto ${DIRECT} B)`);
// The binary contract and the history (src/contract.ts, P95), loaded only by the page that calls `contract()` or `history()`.
const CONTRACT = 6 * 1024;
const contract = gzipSync(readFileSync(new URL("../dist/contract.js", import.meta.url)), { level: 9 }).length;
console.log(`contract.js (à parte, só para quem chama contract() ou history()): ${contract} B com gzip (teto ${CONTRACT} B)`);
// The schema (src/thing.ts, with the codec of src/schema.ts), loaded only by `connect(schema)`; and the page's attributes
// (src/bind.ts), only when the page has one. On the board's own page both count in its flash.
const THING = 10 * 1024;
const thing = gzipSync(readFileSync(new URL("../dist/thing.js", import.meta.url)), { level: 9 }).length;
console.log(`thing.js (à parte, só para quem passa um esquema ao connect()): ${thing} B com gzip (teto ${THING} B)`);
const BIND = 3.5 * 1024;
const bind = gzipSync(readFileSync(new URL("../dist/bind.js", import.meta.url)), { level: 9 }).length;
console.log(`bind.js (à parte, só com atributos tf na página): ${bind} B com gzip (teto ${BIND} B)`);
// The calls of the phone's features (src/phone.ts, P96), loaded only in the app, by the page of a product that declares one.
const PHONE = 3 * 1024;
const phone = gzipSync(readFileSync(new URL("../dist/phone.js", import.meta.url)), { level: 9 }).length;
console.log(`phone.js (à parte, só no aplicativo, com um recurso do celular declarado): ${phone} B com gzip (teto ${PHONE} B)`);
// The vault mode's cipher (src/vault.ts, P79 §6.4) is the portal's, never the page's: outside v1.js and its ceiling,
// measured apart, minified as the lib is.
const vault = buildSync({ entryPoints: ["src/vault.ts"], bundle: true, minify: true, format: "esm", target: "es2022", legalComments: "none", write: false });
console.log(`vault.js (à parte, fora do teto; a moldura do portal): ${gzipSync(vault.outputFiles[0]?.contents ?? new Uint8Array(), { level: 9 }).length} B com gzip`);
process.exit(total > GOAL || direct > DIRECT || contract > CONTRACT || thing > THING || bind > BIND || phone > PHONE ? 1 : 0);
