// The lock of the frozen v1 API (F1 T14.7, decision of 16/10; scope §7.5, §13.2, §15.2, D21). After `npm run build`,
// dist/v1.d.ts against api/v1.d.ts, by tools/api-compat.ts: nothing of api/v1.d.ts is removed nor changes; only
// compatible additions go in. A break needs a v2 (/_devui/v2.js), with the migration path, while the v1 stays.
//
//   npm run api               exit 1 on a removal, a change or an addition that breaks, saying which; an addition
//                             passes, and is listed
//   npm run api -- --accept   copies dist/v1.d.ts to api/v1.d.ts only when nothing breaks: it records the additions
//                             (and the comments), so they are locked too; the package of the types (npm run types)
//                             takes only an api/v1.d.ts equal to the build
//   --built PATH --frozen PATH  other files (the tests use copies)
import { copyFileSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { compare } from "./api-compat.ts";

const args = process.argv.slice(2);
const opt = (name: string, def: string): string => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? (args[i + 1] as string) : fileURLToPath(new URL(def, import.meta.url));
};
const builtPath = opt("--built", "../dist/v1.d.ts");
const frozenPath = opt("--frozen", "../api/v1.d.ts");
const read = (p: string) => readFileSync(p, "utf8").replaceAll("\r\n", "\n");
const built = read(builtPath);
const frozen = read(frozenPath);

const { breaks, additions } = compare(frozen, built);
for (const b of breaks) console.log(b);
if (breaks.length > 0) {
  console.log(`REPROVADO: ${breaks.length} quebra(s) da API v1 congelada (api/v1.d.ts); uma quebra pede a v2 ` +
    `(README, "Frozen v1 API")`);
  process.exitCode = 1;
} else if (args.includes("--accept")) {
  copyFileSync(builtPath, frozenPath);
  console.log(`api/v1.d.ts atualizado com o build: ${additions.length} adição(ões) registrada(s)`);
} else {
  for (const a of additions) console.log(`adição: ${a}`);
  console.log(
    built === frozen
      ? "api/v1.d.ts confere com o build"
      : `compatível com a API v1 congelada; ${additions.length} adição(ões) e o texto ainda fora do api/v1.d.ts ` +
          "(npm run api -- --accept os registra; o pacote dos tipos pede o api/v1.d.ts igual ao build)",
  );
}
