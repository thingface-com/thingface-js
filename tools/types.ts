// The npm package of the types, @thingface/devui (F2 T12.6; scope §7.5, D25): only v1.d.ts, no code, no dependencies.
// Ready to publish; the publication is TM.6's, by the maintainer's order, never from here. After `npm run build`:
//
//   1. dist/v1.d.ts must be api/v1.d.ts, byte for byte (stricter than tools/api.ts, which lets a compatible addition
//      pass): the package carries the types the lib has, so an addition goes to api/v1.d.ts first
//      (`npm run api -- --accept`, which refuses a break of the frozen v1), before any package is made;
//   2. dist/types/ is the package: types/package.json and types/README.md, v1.d.ts, LICENSE and NOTICE; its
//      package.json has the lib's version (package.json, src/index.ts), no dependency of any kind, no script, no entry
//      point of code;
//   3. `npm pack --dry-run --json` must list exactly those five files (npm's own view of what it would publish);
//   4. the tarball of `npm pack` is installed in an empty project (npm install <file>, offline, no scripts), which
//      must then hold this package and nothing else, and tsc (the lib's) checks a page against it two ways
//      (types/consumer: the URL /_devui/v1.js mapped by `paths`, and the package's name under NodeNext), with
//      @ts-expect-error lines that fail tsc if the types were missing.
//
// Exit 0 when all hold; 1 with what failed. Writes in dist/types and in a temporary folder only.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (p: string): string => readFileSync(join(root, p), "utf8").replaceAll("\r\n", "\n");
const NAME = "@thingface/devui";
const FILES = ["LICENSE", "NOTICE", "README.md", "package.json", "v1.d.ts"];
const problems: string[] = [];

// npm itself: the one that runs this script (`npm run types`), else the one beside node
const npmCli = process.env["npm_execpath"] ?? join(process.execPath, "..", "node_modules", "npm", "bin", "npm-cli.js");
const run = (args: string[], cwd: string, cmd = npmCli) =>
  spawnSync(process.execPath, [cmd, ...args], { cwd, encoding: "utf8" });

// 1. the frozen API
if (!existsSync(join(root, "dist", "v1.d.ts"))) {
  console.log("falta dist/v1.d.ts: rode `npm run build` antes");
  process.exit(1);
}
const built = read("dist/v1.d.ts");
if (built !== read("api/v1.d.ts")) {
  console.log("dist/v1.d.ts difere de api/v1.d.ts (npm run api diz onde; uma adição compatível entra com " +
    "npm run api -- --accept): o pacote dos tipos não sai de uma API diferente da registrada");
  process.exit(1);
}

// 2. the package's folder
const lib = JSON.parse(read("package.json")) as { version: string };
const m = /export const VERSION = "([^"]+)"/.exec(read("src/index.ts"));
const pkg = JSON.parse(read("types/package.json")) as Record<string, unknown>;
if (pkg["name"] !== NAME) problems.push(`types/package.json: name ${String(pkg["name"])} != ${NAME}`);
if (pkg["version"] !== lib.version) problems.push(`types/package.json: version ${String(pkg["version"])} != a da lib ${lib.version}`);
if (!m || m[1] !== lib.version) problems.push(`src/index.ts: VERSION ${m?.[1]} != package.json ${lib.version}`);
if (pkg["license"] !== "Apache-2.0") problems.push("types/package.json: license deve ser Apache-2.0 (D25)");
for (const k of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies", "bundleDependencies",
  "bundledDependencies", "scripts", "main", "module", "browser", "bin", "private", "workspaces"]) {
  if (k in pkg) problems.push(`types/package.json: não pode ter "${k}" (só tipos, sem dependências nem código)`);
}
const exp = JSON.stringify(pkg["exports"]);
if (pkg["types"] !== "./v1.d.ts" || exp !== JSON.stringify({ ".": { types: "./v1.d.ts" }, "./package.json": "./package.json" })) {
  problems.push(`types/package.json: types e exports devem apontar só para ./v1.d.ts (exports ${exp})`);
}
const out = join(root, "dist", "types");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync(join(root, "types", "package.json"), join(out, "package.json"));
cpSync(join(root, "types", "README.md"), join(out, "README.md"));
cpSync(join(root, "LICENSE"), join(out, "LICENSE"));
cpSync(join(root, "NOTICE"), join(out, "NOTICE"));
writeFileSync(join(out, "v1.d.ts"), built);

// 3. what npm would publish
const dry = run(["pack", "--dry-run", "--json", "--ignore-scripts"], out);
let listed: string[] = [];
try {
  const r = JSON.parse(dry.stdout) as { name: string; version: string; files: { path: string }[] }[];
  listed = (r[0]?.files ?? []).map((f) => f.path).sort();
  if (r[0]?.name !== NAME || r[0]?.version !== lib.version) problems.push(`npm pack: ${r[0]?.name}@${r[0]?.version}`);
} catch {
  problems.push(`npm pack --dry-run falhou (saída ${dry.status}):\n${dry.stdout}${dry.stderr}`);
}
if (JSON.stringify(listed) !== JSON.stringify(FILES)) {
  problems.push(`npm pack --dry-run: os arquivos são [${listed.join(", ")}], esperados [${FILES.join(", ")}]`);
}
const code = listed.filter((f) => /\.(c|m)?(j|t)sx?$/.test(f) && !f.endsWith(".d.ts"));
if (code.length > 0) problems.push(`npm pack: código no pacote: ${code.join(", ")}`);

// 4. installed from its tarball in an empty project, and a page checked against it
const tmp = mkdtempSync(join(tmpdir(), "devui-types-"));
try {
  if (problems.length === 0) {
    const packed = run(["pack", "--json", "--ignore-scripts", "--pack-destination", tmp], out);
    const tgz = packed.status === 0 ? (JSON.parse(packed.stdout) as { filename: string }[])[0]?.filename : undefined;
    if (!tgz) {
      problems.push(`npm pack falhou (saída ${packed.status}):\n${packed.stdout}${packed.stderr}`);
    } else {
      const proj = join(tmp, "consumidor");
      cpSync(join(root, "types", "consumer"), proj, { recursive: true });
      writeFileSync(join(proj, "package.json"), JSON.stringify({ name: "consumidor", private: true, type: "module" }));
      const inst = run(["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", "--save-dev",
        join(tmp, tgz)], proj);
      if (inst.status !== 0) problems.push(`npm install ${tgz} falhou:\n${inst.stdout}${inst.stderr}`);
      const mods = existsSync(join(proj, "node_modules")) ?
        readdirSync(join(proj, "node_modules")).filter((n) => !n.startsWith(".")) : [];
      const scoped = mods.includes("@thingface") ? readdirSync(join(proj, "node_modules", "@thingface")) : [];
      if (JSON.stringify(mods) !== '["@thingface"]' || JSON.stringify(scoped) !== '["devui"]') {
        problems.push(`node_modules do consumidor: [${mods.join(", ")}] / @thingface: [${scoped.join(", ")}]; ` +
          "esperado só @thingface/devui");
      }
      const tsc = join(root, "node_modules", "typescript", "bin", "tsc");
      for (const cfg of ["tsconfig.json", "tsconfig.node.json"]) {
        const r = run(["-p", cfg], proj, tsc);
        if (r.status !== 0) problems.push(`tsc -p ${cfg} no consumidor reprovou:\n${r.stdout}${r.stderr}`);
      }
      if (problems.length === 0) console.log(`${tgz}: instalado num projeto vazio, e a página confere com os tipos`);
    }
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
for (const p of problems) console.log(p);
if (problems.length > 0) process.exit(1);
console.log(`ok: ${NAME}@${lib.version}, ${FILES.length} arquivos (${FILES.join(", ")}), sem dependências, em dist/types`);
