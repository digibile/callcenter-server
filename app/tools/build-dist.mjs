// Compiles src/*.ts to plain JavaScript in dist/ so the app runs on Node 22.13+ WITHOUT type-stripping flags
// (hosting panels such as cPanel often offer 22.x but not the newest patch). Usage: node tools/build-dist.mjs  (needs `typescript`)
import { readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
let ts;
for (const p of ["typescript", "/opt/npm-tools/node_modules/typescript/lib/typescript.js"]) { try { ts = require(p); break; } catch {} }
if (!ts) { console.error("typescript is required: npm i -D typescript"); process.exit(1); }

const out = join(root, "dist");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
let n = 0;
for (const f of readdirSync(join(root, "src")).filter((x) => x.endsWith(".ts"))) {
  let js = ts.transpileModule(readFileSync(join(root, "src", f), "utf8"), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, sourceMap: false } }).outputText;
  js = js.replace(/(from\s+|import\s*\(\s*)(["'])(\.\.?\/[^"']+)\.ts\2/g, "$1$2$3.js$2");
  if (/\.ts["']/.test(js)) throw new Error(`unrewritten .ts specifier left in ${f}`);
  writeFileSync(join(out, f.replace(/\.ts$/, ".js")), js);
  n++;
}
console.log(`dist/: ${n} files`);
