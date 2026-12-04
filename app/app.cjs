"use strict";
// Startup file for cPanel "Setup Node.js App" (Phusion Passenger). It stays CommonJS (.cjs); the app itself is ES modules in dist/.
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const root = __dirname;
process.chdir(root);
try { process.loadEnvFile(path.join(root, ".env")); } catch (e) { if (e.code !== "ENOENT") console.error("could not read .env:", e.message); }
process.env.DATABASE_FILE = process.env.DATABASE_FILE || path.join(root, "data", "callcenter.db");
const [maj, min] = process.versions.node.split(".").map(Number);
if (maj < 22 || (maj === 22 && min < 13)) {
  console.error(`Node.js ${process.versions.node} is too old: this app needs 22.13 or newer (pick it in "Setup Node.js App").`);
  process.exit(1);
}
import(pathToFileURL(path.join(root, "dist", "main.js")).href).catch((e) => { console.error(e); process.exit(1); });
