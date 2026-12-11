// Build: plain ESM JavaScript plus .d.ts in dist/, runnable with plain `node`, no bundler.
//
// tsc compiles the package together with the contracts it imports (rootDir is packages/), and
// rewriteRelativeImportExtensions turns "./x.ts" into "./x.js" in the JavaScript. tsc leaves ".ts"
// specifiers in declaration files, so this script rewrites those too, then writes dist/index.js and
// dist/index.d.ts as stable entry points into the compiled tree:
//
//   dist/index.js                      -> ./sdk-typescript/src/index.js
//   dist/sdk-typescript/src/*.js|d.ts
//   dist/contracts/src/*.js|d.ts       (the contracts, compiled in; no runtime dependency)
//
// Usage: node packages/sdk-typescript/build.mjs   (or npm run build:sdk from the root)
import { execFileSync } from "node:child_process";
import { chmodSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

function tscPath() {
  const pkg = require.resolve("typescript/package.json");
  const bin = JSON.parse(readFileSync(pkg, "utf8")).bin.tsc;
  return join(dirname(pkg), bin);
}

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

/**
 * @param {{ dir: string, entry: string, shim: (entry: string) => { js: string, dts: string }, executable?: boolean }} o
 *   dir: package directory; entry: compiled entry relative to dist (e.g. "sdk-typescript/src/index.js")
 */
export function buildPackage(o) {
  const dist = join(o.dir, "dist");
  rmSync(dist, { recursive: true, force: true });
  execFileSync(process.execPath, [tscPath(), "-p", join(o.dir, "tsconfig.build.json")], { stdio: "inherit" });
  for (const f of walk(dist)) {
    if (!f.endsWith(".d.ts")) continue;
    const src = readFileSync(f, "utf8");
    const fixed = src.replace(/(from\s+["']|import\(["'])(\.{1,2}\/[^"']+)\.ts(["'])/g, "$1$2.js$3");
    if (fixed !== src) writeFileSync(f, fixed);
  }
  const { js, dts } = o.shim(o.entry);
  writeFileSync(join(dist, "index.js"), js);
  writeFileSync(join(dist, "index.d.ts"), dts);
  if (o.executable) chmodSync(join(dist, "index.js"), 0o755);
  return dist;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dist = buildPackage({
    dir: dirname(fileURLToPath(import.meta.url)),
    entry: "sdk-typescript/src/index.js",
    shim: (e) => ({ js: `export * from "./${e}";\n`, dts: `export * from "./${e}";\n` }),
  });
  console.log(`built ${dist}`);
}
