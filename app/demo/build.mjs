// Builds call-center-demo.html: a single file that runs the app's dashboard and operator panel in the browser.
// Usage: node demo/build.mjs [output.html]   (needs the `typescript` package: npm i -D typescript)
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url)), root = join(here, "..");
const require = createRequire(import.meta.url);
let ts;
for (const p of ["typescript", "/opt/npm-tools/node_modules/typescript/lib/typescript.js"]) { try { ts = require(p); break; } catch {} }
if (!ts) { console.error("typescript is required to build the demo"); process.exit(1); }

const ORDER = ["phone", "auth", "webhook", "calls", "reports", "routing", "language", "ai", "operators", "audio", "settings", "agent"];
const stub = (names) => `const {${names.map((n) => n.trim()).join(",")}} = new Proxy({}, { get: (_, k) => () => { throw new Error(String(k) + " is not available in the browser demo"); } });`;

function convert(name) {
  let code = ts.transpileModule(readFileSync(join(root, "src", name + ".ts"), "utf8"), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
  code = code.replace(/^import\s+\{([^}]*)\}\s+from\s+"([^"]+)";?\s*$/gm, (_, names, from) => {
    if (from.startsWith("node:")) return stub(names.split(","));
    const dep = from.replace("./", "").replace(".ts", "");
    return `const {${names.split(",").map((n) => n.trim().replace(/^(\w+)\s+as\s+(\w+)$/, "$1: $2")).join(", ")}} = M.${dep};`;
  });
  code = code.replace(/^import\s+"[^"]+";?\s*$/gm, "");
  const exported = [];
  code = code.replace(/^export\s+(?:async\s+)?(function|class|const|let)\s+([A-Za-z_$][\w$]*)/gm, (m, kind, n) => { exported.push(n); return m.replace(/^export\s+/, ""); });
  if (/^export\s/m.test(code) || /^import\s/m.test(code)) throw new Error(`unhandled import/export in ${name}`);
  return `M.${name} = (() => {\n${code}\nreturn { ${exported.join(", ")} };\n})();`;
}

const bundle = "const M = {};\n" + ORDER.map(convert).join("\n");
const page = (f) => readFileSync(join(root, "public", f), "utf8").replace(/<\/script/g, "<\\/script");
const shell = readFileSync(join(here, "shell.html"), "utf8")
  .replace("/*BUNDLE*/", () => bundle.replace(/<\/script/g, "<\\/script"))
  .replace("/*BACKEND*/", () => readFileSync(join(here, "backend.js"), "utf8").replace(/<\/script/g, "<\\/script"))
  .replace("/*PAGE_DASH*/", () => page("dashboard.html"))
  .replace("/*PAGE_PANEL*/", () => page("panel.html"));
const out = process.argv[2] ?? join(root, "call-center-demo.html");
writeFileSync(out, shell);
console.log(`demo written: ${out} (${Math.round(shell.length / 1024)} KB)`);
