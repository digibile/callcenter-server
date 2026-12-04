import { NovatelClient } from "./client.js";
import { createApp } from "./app.js";
import { dirname, join } from "node:path";
import { chmodSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { MemoryStore, SqliteStore } from "./store.js";
const env = process.env;
const dbFile = env.DATABASE_FILE ?? "./data/callcenter.db";
const novatel = env.NOVATEL_API_TOKEN
    ? new NovatelClient({ baseUrl: env.NOVATEL_API_BASE_URL ?? "https://matama-net.ir", token: env.NOVATEL_API_TOKEN, tenant: env.NOVATEL_TENANT ?? "" })
    : null;
const store = env.STORAGE === "memory" ? new MemoryStore() : new SqliteStore(dbFile);
let app;
try {
    app = createApp({
        store,
        audioDir: env.AUDIO_DIR ?? (env.STORAGE === "memory" ? undefined : dirname(dbFile) + "/audio"),
        webhook: { apiKey: env.WEBHOOK_API_KEY || undefined, allowedIps: env.WEBHOOK_ALLOWED_IPS?.split(",").map((s) => s.trim()).filter(Boolean) },
        novatel,
        bootstrapAdmin: env.ADMIN_USERNAME && env.ADMIN_PASSWORD ? { username: env.ADMIN_USERNAME, password: env.ADMIN_PASSWORD } : undefined,
        adminPhone: env.NOVATEL_ADMIN_PHONE,
        trustProxy: env.TRUST_PROXY === "1",
    });
}
catch (e) {
    console.error(e.message);
    process.exit(1);
}
const { server, purge, setupToken } = app;
setInterval(() => { try {
    purge();
}
catch (e) {
    console.error("purge failed", e);
} }, 24 * 3600_000).unref(); // retention policy, daily
// First run without an admin from the environment: setup mode. The one-time token is shown ONLY on the server.
const tokenFile = join(dirname(env.STORAGE === "memory" ? "./data/x" : dbFile), "SETUP_TOKEN.txt");
const t = setupToken();
if (t) {
    mkdirSync(dirname(tokenFile), { recursive: true });
    writeFileSync(tokenFile, t + "\n");
    try {
        chmodSync(tokenFile, 0o600);
    }
    catch { /* best effort */ }
    console.log(`SETUP MODE: open the site, then enter the setup token found in ${tokenFile} (also printed here): ${t}`);
    const timer = setInterval(() => { if (!setupToken()) {
        try {
            if (existsSync(tokenFile))
                unlinkSync(tokenFile);
        }
        catch { /* ignore */ }
        clearInterval(timer);
    } }, 3000);
    timer.unref();
}
const port = Number(env.PORT ?? env.WEBHOOK_PORT ?? 8080);
// Under Phusion Passenger (cPanel "Setup Node.js App") the web server owns the port: listen on its socket instead of a TCP port.
const underPassenger = !!(env.IN_PASSENGER || env.PASSENGER_APP_ENV);
const onListening = () => console.log(`call center on :${port} (storage: ${store.kind}, Novatel env ${novatel ? "configured" : "not set"}${t ? ", SETUP MODE" : ""})`);
if (underPassenger)
    server.listen("passenger", onListening);
else
    server.listen(port, env.HOST ?? "127.0.0.1", onListening);
