// Build the stdio server to dist/ (plain ESM, runnable with `node dist/index.js`).
// Same approach as the SDK (see ../sdk-typescript/build.mjs): tsc with rewritten extensions; the
// SDK and the contracts are compiled in. The only runtime dependency is @modelcontextprotocol/sdk.
//
// Usage: node packages/mcp-server/build.mjs   (or npm run build:mcp from the root)
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { buildPackage } from "../sdk-typescript/build.mjs";

const dist = buildPackage({
  dir: dirname(fileURLToPath(import.meta.url)),
  entry: "mcp-server/src/index.js",
  shim: (e) => ({ js: `#!/usr/bin/env node\nimport "./${e}";\n`, dts: "export {};\n" }),
  executable: true,
});
console.log(`built ${dist}`);
