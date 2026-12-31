// What the platform serves at /_devui/ (scope §7.5): v1.js with what it imports in one file, minified, no comments,
// no dependencies at run time. The types (.d.ts) come from tsc -p tsconfig.types.json.
import { buildSync } from "esbuild";

const r = buildSync({
  entryPoints: ["src/v1.ts", "src/index.ts", "src/direct.ts", "src/contract.ts", "src/phone.ts", "src/thing.ts", "src/bind.ts"],
  outdir: "dist",
  bundle: true,
  minify: true,
  format: "esm",
  target: "es2022",
  legalComments: "none",
  logLevel: "warning",
});
if (r.errors.length > 0) process.exit(1);
