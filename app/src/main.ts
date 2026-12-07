import { NovatelClient, isUsableJwtEnvelope } from "./client.ts";
import { randomBytes } from "node:crypto";
import { hashPassword } from "./auth.ts";
import { createApp } from "./app.ts";
import { dirname, join } from "node:path";
import { chmodSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { MemoryStore, SqliteStore } from "./store.ts";
import { createAsteriskAiBootstrap } from "./asterisk-bootstrap.ts";

const env = process.env;
const dbFile = env.DATABASE_FILE ?? "./data/callcenter.db";
const superadminPassword = env.SUPERADMIN_PASSWORD;
if (superadminPassword !== undefined && (superadminPassword.length < 10 || superadminPassword.length > 128)) {
  console.error("SUPERADMIN_PASSWORD must be 10 to 128 characters.");
  process.exit(1);
}
// A malformed/stale environment token must not shadow a valid credential saved in the dashboard.
const envNovatelToken = env.NOVATEL_API_TOKEN;
const useEnvironmentNovatelToken = isUsableJwtEnvelope(envNovatelToken);
if (envNovatelToken && !useEnvironmentNovatelToken) {
  console.warn("[matama-config] NOVATEL_API_TOKEN is not a usable JWT envelope; falling back to dashboard connection settings.");
}
const novatel = useEnvironmentNovatelToken
  ? new NovatelClient({ baseUrl: env.NOVATEL_API_BASE_URL ?? "https://matama-net.ir", token: envNovatelToken!, tenant: env.NOVATEL_TENANT ?? "matama.sgas.ir" })
  : null;
const store = env.STORAGE === "memory" ? new MemoryStore() : new SqliteStore(dbFile);
let app: ReturnType<typeof createApp>;
try {
  app = createApp({
    store,
    audioDir: env.AUDIO_DIR ?? (env.STORAGE === "memory" ? undefined : dirname(dbFile) + "/audio"),
    webhook: { apiKey: env.WEBHOOK_API_KEY || undefined, allowedIps: env.WEBHOOK_ALLOWED_IPS?.split(",").map((s) => s.trim()).filter(Boolean) },
    novatel,
    bootstrapAdmin: superadminPassword
      ? { username: "superadmin", password: superadminPassword, role: "superadmin" }
      : env.ADMIN_USERNAME && env.ADMIN_PASSWORD ? { username: env.ADMIN_USERNAME, password: env.ADMIN_PASSWORD } : undefined,
    adminPhone: env.NOVATEL_ADMIN_PHONE,
    trustProxy: env.TRUST_PROXY === "1",
    requireCaptcha: true,
  });
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
const { server, purge, setupToken } = app;

// Live Asterisk/AI answering is optional and fail-closed. It starts only when both
// explicit feature gates, the human fallback, an AI provider, and approved Persian KB exist.
let asteriskAiRuntime: { stop(): Promise<void>; start(): Promise<boolean> } | null = null;
try {
  const bootstrap = createAsteriskAiBootstrap(store, env);
  if (bootstrap.status === "ready") {
    asteriskAiRuntime = bootstrap.runtime;
    void bootstrap.runtime.start().then((started) => {
      if (started) console.log("[asterisk-ai] ARI media runtime connected");
    }).catch((error) => {
      console.error("[asterisk-ai] runtime not started:", (error as Error).message);
      const runtime = asteriskAiRuntime;
      asteriskAiRuntime = null;
      if (runtime) void runtime.stop().catch(() => undefined);
    });
  } else if (env.ASTERISK_AI_ENABLED === "1") {
    console.error("[asterisk-ai] runtime remains disabled:", bootstrap.reason);
  }
} catch (error) {
  console.error("[asterisk-ai] configuration rejected; call routing remains unchanged:", (error as Error).message);
}
let shutdownStarted = false;
const stopAsteriskAi = () => {
  if (shutdownStarted) return;
  shutdownStarted = true;
  // Do not let long-lived dashboard/SSE connections block a systemd restart.
  const forceExit = setTimeout(() => process.exit(0), 25000);
  forceExit.unref();
  const closeHttpServer = () => {
    server.close(() => {
      clearTimeout(forceExit);
      process.exit(0);
    });
    server.closeAllConnections?.();
  };
  const runtime = asteriskAiRuntime;
  asteriskAiRuntime = null;
  if (runtime) void runtime.stop().catch(() => undefined).finally(closeHttpServer);
  else closeHttpServer();
};
process.once("SIGTERM", stopAsteriskAi);
process.once("SIGINT", stopAsteriskAi);

// Existing installations can set SUPERADMIN_PASSWORD in the process environment to
// create or rotate the dedicated superadmin credential. The secret is never written to disk or logged.
if (store.userCount() > 0) {
  const existingSuperadmin = store.userAuth("superadmin");
  if (existingSuperadmin) {
    store.userUpdate(existingSuperadmin.user.id, {
      role: "superadmin",
      ...(superadminPassword ? { passHash: hashPassword(superadminPassword), active: true } : {}),
    });
    if (superadminPassword) store.sessionsDeleteForUser(existingSuperadmin.user.id);
  } else {
    const password = superadminPassword ?? randomBytes(24).toString("base64url");
    store.userCreate({ username: "superadmin", displayName: "سوپرادمین", role: "superadmin", extension: null, passHash: hashPassword(password) });
    if (!superadminPassword) {
      const credentialsFile = join(dirname(dbFile), "SUPERADMIN_CREDENTIALS.txt");
      mkdirSync(dirname(credentialsFile), { recursive: true });
      writeFileSync(credentialsFile, "username=superadmin\npassword=" + password + "\n", { flag: "wx", mode: 0o600 });
      try { chmodSync(credentialsFile, 0o600); } catch { /* best effort */ }
      console.log("SUPERADMIN CREATED: one-time credentials are stored in " + credentialsFile);
    } else {
      console.log("SUPERADMIN CREATED using the configured environment secret.");
    }
  }
}
setInterval(() => { try { purge(); } catch (e) { console.error("purge failed", e); } }, 24 * 3600_000).unref(); // retention policy, daily

// First run without an admin from the environment: setup mode. The one-time token is shown ONLY on the server.
const tokenFile = join(dirname(env.STORAGE === "memory" ? "./data/x" : dbFile), "SETUP_TOKEN.txt");
const t = setupToken();
if (t) {
  mkdirSync(dirname(tokenFile), { recursive: true });
  writeFileSync(tokenFile, t + "\n");
  try { chmodSync(tokenFile, 0o600); } catch { /* best effort */ }
  console.log(`SETUP MODE: open the site and enter the one-time token stored in ${tokenFile}.`);
  const timer = setInterval(() => { if (!setupToken()) { try { if (existsSync(tokenFile)) unlinkSync(tokenFile); } catch { /* ignore */ } clearInterval(timer); } }, 3000);
  timer.unref();
}
const port = Number(env.PORT ?? env.WEBHOOK_PORT ?? 8080);
// Under Phusion Passenger (cPanel "Setup Node.js App") the web server owns the port: listen on its socket instead of a TCP port.
const underPassenger = !!(env.IN_PASSENGER || env.PASSENGER_APP_ENV);
const onListening = () => console.log(`call center on :${port} (storage: ${store.kind}, Novatel env ${novatel ? "configured" : "not set"}${t ? ", SETUP MODE" : ""})`);
if (underPassenger) server.listen("passenger", onListening); else server.listen(port, env.HOST ?? "127.0.0.1", onListening);
