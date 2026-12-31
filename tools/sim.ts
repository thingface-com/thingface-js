// The npm package of the simulator, @thingface/devui-sim (F3 T14.6; scope §7.5, §12.4, D25). Ready to publish; the
// publication is TM.6's, by the maintainer's order, never from here. After `npm run build`:
//
//   1. dist/sim/ is the package: sim/package.json and sim/README.md, cli.js (sim/cli.ts with what it imports, in one
//      file, for node), v1.js, contract.js, phone.js, thing.js and bind.js (the lib of `npm run build`, as the platform serves it), the portal's page and
//      scripts, the example, LICENSE and NOTICE; its package.json has the lib's version and no dependency;
//   2. `npm pack --dry-run --json` must list exactly those files;
//   3. the tarball of `npm pack` is installed in an empty project (offline, no scripts), which then holds this package
//      and nothing else, with its bin; the installed simulator runs its own example (`--smoke`: it starts, serves the
//      lib and the portal, and exits 0).
//
// Exit 0 when all hold; 1 with what failed. Writes in dist/sim and in a temporary folder only.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (p: string): string => readFileSync(join(root, p), "utf8");
const NAME = "@thingface/devui-sim";
const problems: string[] = [];
const npmCli = process.env["npm_execpath"] ?? join(process.execPath, "..", "node_modules", "npm", "bin", "npm-cli.js");
const run = (args: string[], cwd: string, cmd = npmCli) => spawnSync(process.execPath, [cmd, ...args], { cwd, encoding: "utf8" });

if (!existsSync(join(root, "dist", "v1.js"))) {
  console.log("falta dist/v1.js: rode `npm run build` antes");
  process.exit(1);
}

// 1. the package's folder
const lib = JSON.parse(read("package.json")) as { version: string };
const pkg = JSON.parse(read("sim/package.json")) as Record<string, unknown>;
if (pkg["name"] !== NAME) problems.push(`sim/package.json: name ${String(pkg["name"])} != ${NAME}`);
if (pkg["version"] !== lib.version) problems.push(`sim/package.json: version ${String(pkg["version"])} != a da lib ${lib.version}`);
if (pkg["license"] !== "Apache-2.0") problems.push("sim/package.json: license deve ser Apache-2.0 (D25)");
for (const k of ["dependencies", "peerDependencies", "optionalDependencies", "bundleDependencies", "bundledDependencies", "scripts", "private"]) {
  if (k in pkg) problems.push(`sim/package.json: não pode ter "${k}" (sem dependências nem scripts de instalação)`);
}
const out = join(root, "dist", "sim");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const r = buildSync({
  entryPoints: [join(root, "sim", "cli.ts")],
  outfile: join(out, "cli.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  external: ["esbuild"], // only for the repository's run, from src/; the package has v1.js beside it
  legalComments: "none",
  logLevel: "warning",
});
if (r.errors.length > 0) problems.push("esbuild: o cli.js não saiu");
for (const f of ["v1.js", "contract.js", "phone.js", "thing.js", "bind.js"]) cpSync(join(root, "dist", f), join(out, f));
for (const f of ["package.json", "README.md", "portal.html", "portal.js", "portal-core.js", "portal-phone.js", "portal-route.js"]) cpSync(join(root, "sim", f), join(out, f));
cpSync(join(root, "sim", "example"), join(out, "example"), { recursive: true });
cpSync(join(root, "sim", "lib"), join(out, "lib"), { recursive: true });
const LIB = readdirSync(join(out, "lib")).flatMap((v) => readdirSync(join(out, "lib", v)).map((f) => `lib/${v}/${f}`));
cpSync(join(root, "LICENSE"), join(out, "LICENSE"));
cpSync(join(root, "NOTICE"), join(out, "NOTICE"));
const FILES = ["LICENSE", "NOTICE", "README.md", "bind.js", "cli.js", "contract.js", "example/app.js", "example/device.mjs", "example/index.html", ...LIB, "package.json", "phone.js",
  "portal-core.js", "portal-phone.js", "portal-route.js", "portal.html", "portal.js", "thing.js", "v1.js"].sort();

// 2. what npm would publish
const dry = run(["pack", "--dry-run", "--json", "--ignore-scripts"], out);
let listed: string[] = [];
try {
  const p = JSON.parse(dry.stdout) as { name: string; version: string; files: { path: string }[] }[];
  listed = (p[0]?.files ?? []).map((f) => f.path).sort();
  if (p[0]?.name !== NAME || p[0]?.version !== lib.version) problems.push(`npm pack: ${p[0]?.name}@${p[0]?.version}`);
} catch {
  problems.push(`npm pack --dry-run falhou (saída ${dry.status}):\n${dry.stdout}${dry.stderr}`);
}
if (JSON.stringify(listed) !== JSON.stringify(FILES)) {
  problems.push(`npm pack --dry-run: os arquivos são [${listed.join(", ")}], esperados [${FILES.join(", ")}]`);
}

// 3. installed from its tarball in an empty project, and run there
const tmp = mkdtempSync(join(tmpdir(), "devui-sim-"));
try {
  if (problems.length === 0) {
    const packed = run(["pack", "--json", "--ignore-scripts", "--pack-destination", tmp], out);
    const tgz = packed.status === 0 ? (JSON.parse(packed.stdout) as { filename: string }[])[0]?.filename : undefined;
    if (!tgz) problems.push(`npm pack falhou (saída ${packed.status}):\n${packed.stdout}${packed.stderr}`);
    else {
      const proj = join(tmp, "projeto");
      mkdirSync(proj);
      cpSync(join(root, "sim", "example"), join(proj, "ui"), { recursive: true });
      const inst = run(["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", "--save-dev", join(tmp, tgz)], proj);
      if (inst.status !== 0) problems.push(`npm install ${tgz} falhou:\n${inst.stdout}${inst.stderr}`);
      const mods = existsSync(join(proj, "node_modules")) ? readdirSync(join(proj, "node_modules")).filter((n) => !n.startsWith(".")) : [];
      const bins = existsSync(join(proj, "node_modules", ".bin")) ? readdirSync(join(proj, "node_modules", ".bin")) : [];
      if (JSON.stringify(mods) !== '["@thingface"]') problems.push(`node_modules do projeto: [${mods.join(", ")}]; esperado só @thingface/devui-sim`);
      if (!bins.includes("devui-sim")) problems.push(`node_modules/.bin sem devui-sim: [${bins.join(", ")}]`);
      const cli = join(proj, "node_modules", "@thingface", "devui-sim", "cli.js");
      const s = spawnSync(process.execPath, [cli, "ui", "--device", join("ui", "device.mjs"), "--smoke"], { cwd: proj, encoding: "utf8", timeout: 30_000 });
      if (s.status !== 0) problems.push(`devui-sim --smoke no projeto reprovou (saída ${s.status}):\n${s.stdout}${s.stderr}`);
      else console.log(`${tgz}: instalado num projeto vazio; ${s.stdout.trim()}`);
    }
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
for (const p of problems) console.log(p);
if (problems.length > 0) process.exit(1);
console.log(`ok: ${NAME}@${lib.version}, ${FILES.length} arquivos, sem dependências, em dist/sim`);
