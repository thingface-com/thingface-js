// The page's tests against what the platform serves: a copy of test/ where src/v1.ts only re-exports dist/v1.js (the
// minified bundle of `npm run build`). A minifier that changed the lib's behaviour fails here. Exit 1 on a failure.
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "devui-dist-"));
try {
  cpSync(join(root, "src"), join(tmp, "src"), { recursive: true });
  cpSync(join(root, "test"), join(tmp, "test"), { recursive: true });
  cpSync(join(root, "sim"), join(tmp, "sim"), { recursive: true }); // the contract's encoder, which its tests use
  writeFileSync(join(tmp, "src", "v1.ts"), `export * from ${JSON.stringify(pathToFileURL(join(root, "dist", "v1.js")).href)};\n`);
  writeFileSync(join(tmp, "src", "direct.ts"), `export * from ${JSON.stringify(pathToFileURL(join(root, "dist", "direct.js")).href)};\n`);
  writeFileSync(join(tmp, "src", "contract.ts"), `export * from ${JSON.stringify(pathToFileURL(join(root, "dist", "contract.js")).href)};\n`);
  writeFileSync(join(tmp, "src", "thing.ts"), `export * from ${JSON.stringify(pathToFileURL(join(root, "dist", "thing.js")).href)};\n`);
  writeFileSync(join(tmp, "src", "bind.ts"), `export * from ${JSON.stringify(pathToFileURL(join(root, "dist", "bind.js")).href)};\n`);
  writeFileSync(join(tmp, "src", "phone.ts"), `export * from ${JSON.stringify(pathToFileURL(join(root, "dist", "phone.js")).href)};\n`);
  const tests = ["test/v1.test.ts", "test/f1.test.ts", "test/api.test.ts", "test/vault-lib.test.ts", "test/direct.test.ts", "test/contract.test.ts", "test/thing.test.ts", "test/bind.test.ts", "test/phone.test.ts"];
  const r = spawnSync(process.execPath, ["--test", "--test-timeout=10000", ...tests], { cwd: tmp, stdio: "inherit" });
  process.exit(r.status ?? 1);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
