import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createApp } from "../src/app.ts";
import { MemoryStore } from "../src/store.ts";
import { PW, ev } from "./helpers.ts";

async function boot(extra: Parameters<typeof createApp>[0] = {}) {
  const dir = mkdtempSync(join(tmpdir(), "su-"));
  const app = createApp({ store: new MemoryStore(), audioDir: dir, ...extra });
  await new Promise<void>((r) => app.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const raw = (p: string, init: RequestInit = {}, token?: string) => fetch(base + p, { ...init, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(init.headers ?? {}) } });
  return { ...app, base, raw, done: () => { app.server.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("setup mode: only the setup page and /api/setup answer; wrong token is refused and throttled", async () => {
  const a = await boot();
  try {
    const token = a.setupToken()!;
    assert.ok(token);
    for (const p of ["/", "/panel", "/dashboard", "/setup"]) assert.match(await (await fetch(a.base + p)).text(), /راه‌اندازی اولیه/); // everything shows the wizard
    assert.equal((await a.raw("/api/calls")).status, 503);
    assert.equal((await a.raw("/api/login", { method: "POST", body: "{}" })).status, 503);
    assert.equal((await a.raw("/healthz")).status, 200);
    const post = (b: object) => a.raw("/api/setup", { method: "POST", body: JSON.stringify(b) });
    assert.equal((await post({ token: "nope", username: "admin", password: PW })).status, 403);
    assert.equal((await post({ username: "admin", password: PW })).status, 403); // missing token
    for (let i = 0; i < 4; i++) await post({ token: "bad" + i, username: "admin", password: PW });
    assert.equal((await post({ token, username: "admin", password: PW })).status, 429); // 5 wrong attempts lock this client, even with the right token
  } finally { a.done(); }
});

test("setup flow creates the admin, generates the webhook key once, then locks the wizard", async () => {
  const a = await boot();
  try {
    const token = a.setupToken()!, post = (b: object) => a.raw("/api/setup", { method: "POST", body: JSON.stringify(b) });
    assert.equal((await post({ token, username: "a", password: PW })).status, 400); // username too short
    assert.equal((await post({ token, username: "admin", password: "short" })).status, 400);
    const ok = await (await post({ token, username: "admin", displayName: "مدیرکل", password: PW })).json();
    assert.equal(ok.ok, true);
    assert.equal(a.store.userList()[0]?.role, "superadmin");
    assert.match(ok.webhookKey, /^[0-9a-f]{48}$/);
    assert.equal(ok.webhookPath, "/api/navatel/Voip/Call");
    assert.equal(a.setupToken(), null); // the token is gone
    assert.equal((await post({ token, username: "evil", password: PW })).status, 401); // no second admin: now a normal (unauthenticated) API
    assert.equal(a.store.userCount(), 1);
    assert.match(await (await fetch(a.base + "/")).text(), /مرکز تماس هوشمند/); // dashboard instead of wizard
    // the new admin can log in and the generated webhook key is accepted
    const login = await (await a.raw("/api/login", { method: "POST", body: JSON.stringify({ username: "admin", password: PW }) })).json();
    assert.ok(login.token);
    const hook = (key: string) => a.raw("/api/navatel/Voip/Call", { method: "POST", body: JSON.stringify(ev("ringing", "2025-11-16 10:20:00Z")), headers: { ApiKey: key } });
    assert.equal((await hook(ok.webhookKey)).status, 200);
    assert.equal((await hook("wrong")).status, 401);
    assert.ok(a.store.recentAudit(10).some((e) => e.action === "setup.complete"));
  } finally { a.done(); }
});

test("before setup the webhook refuses everything (no key exists yet)", async () => {
  const a = await boot();
  try {
    const r = await a.raw("/api/navatel/Voip/Call", { method: "POST", body: JSON.stringify(ev("ringing", "2025-11-16 10:20:00Z")), headers: { ApiKey: "anything" } });
    assert.equal(r.status, 503);
  } finally { a.done(); }
});

test("connection settings: admin only, token never returned, validation, rotate key, test against a fake Novatel", async () => {
  const calls: string[] = [];
  const fakeFetch = (async (url: string) => { calls.push(url); return url.includes("noanswer") || url.includes("cdrLogs") ? new Response(JSON.stringify({ TotalCount: [], Data: [] })) : new Response("{}", { status: 404 }); }) as typeof fetch;
  const a = await boot({ novatelFetch: fakeFetch });
  try {
    const token = a.setupToken()!;
    await a.raw("/api/setup", { method: "POST", body: JSON.stringify({ token, username: "admin", password: PW }) });
    const t = (await (await a.raw("/api/login", { method: "POST", body: JSON.stringify({ username: "admin", password: PW }) })).json()).token as string;
    a.store.userCreate({ username: "sup", displayName: "S", role: "supervisor", extension: null, passHash: (await import("../src/auth.ts")).hashPassword(PW) });
    const st = (await (await a.raw("/api/login", { method: "POST", body: JSON.stringify({ username: "sup", password: PW }) })).json()).token as string;
    assert.equal((await a.raw("/api/connection", {}, st)).status, 403);
    const c0 = await (await a.raw("/api/connection", {}, t)).json();
    assert.equal(c0.novatel.source, "none");
    assert.equal(c0.webhook.source, "settings");
    assert.equal((await a.raw("/api/missed", {}, t)).status, 503); // not connected yet
    assert.equal((await a.raw("/api/connection/test", { method: "POST" }, t)).status, 503);
    const put = (b: object) => a.raw("/api/connection", { method: "PUT", body: JSON.stringify(b) }, t);
    assert.equal((await put({ baseUrl: "ftp://x" })).status, 400);
    assert.equal((await put({ baseUrl: "http://evil.example" })).status, 400); // plain http only for localhost
    assert.equal((await put({ baseUrl: "https://novatel.test", token: "abc" })).status, 400);
    assert.equal((await put({ baseUrl: "https://novatel.test", token: "has space 123" })).status, 400);
    assert.equal((await put({ baseUrl: "https://novatel.test", tenant: "bad tenant!" })).status, 400);
    assert.equal((await put({ baseUrl: "https://novatel.test", token: "SECRET-TOKEN-1234", tenant: "t1", adminPhone: "+98 21 7307 6996" })).status, 200);
    const c1 = await (await a.raw("/api/connection", {}, t)).json();
    assert.equal(c1.novatel.tokenHint, "••••1234");
    assert.equal(c1.novatel.adminPhone, "982173076996");
    assert.ok(!JSON.stringify(c1).includes("SECRET-TOKEN"), "the token is never sent back");
    assert.equal((await put({ tenant: "t2" })).status, 200); // omitting the token keeps the saved one
    assert.equal((await (await a.raw("/api/connection", {}, t)).json()).novatel.tokenHint, "••••1234");
    assert.deepEqual(await (await a.raw("/api/connection/test", { method: "POST" }, t)).json(), { ok: true, checks: { cdrLogs: true, cdrFullLogs: true } });
    assert.ok(calls.some((u) => u.startsWith("https://novatel.test/cdr/api/v2/cdr/cdrLogs/t2/0")));
    assert.ok(calls.some((u) => u.startsWith("https://novatel.test/cdr/api/v2/cdr/cdrFullLogs/t2/0")));
    assert.equal((await a.raw("/api/missed", {}, t)).status, 200); // saved connection is live without a restart
    assert.equal((await (await a.raw("/api/status", {}, t)).json()).clickToDialConfigured, true);
    const k0 = c0.webhook.key, k1 = (await (await a.raw("/api/connection/webhook-key", { method: "POST" }, t)).json()).key;
    assert.notEqual(k0, k1);
    const hook = (key: string) => a.raw("/api/navatel/Voip/Call", { method: "POST", body: JSON.stringify(ev("ringing", "2025-11-16 10:20:00Z")), headers: { ApiKey: key } });
    assert.equal((await hook(k0)).status, 401); // old key stops working immediately
    assert.equal((await hook(k1)).status, 200);
    const log = a.store.recentAudit(30);
    assert.ok(log.some((e) => e.action === "connection.update") && log.some((e) => e.action === "webhook.key.rotate"));
    assert.ok(!JSON.stringify(log).includes("SECRET-TOKEN"), "the token is never written to the audit log");
  } finally { a.done(); }
});

test("environment values win: the dashboard cannot override them", async () => {
  const a = await boot({ webhook: { apiKey: "env-key-1234567890" }, novatel: null, bootstrapAdmin: { username: "root", password: PW }, novatelFetch: (async () => new Response("{}")) as typeof fetch });
  try {
    const t = (await (await a.raw("/api/login", { method: "POST", body: JSON.stringify({ username: "root", password: PW }) })).json()).token as string;
    assert.equal((await a.raw("/api/connection/webhook-key", { method: "POST" }, t)).status, 409);
    const c = await (await a.raw("/api/connection", {}, t)).json();
    assert.deepEqual([c.webhook.source, c.webhook.key], ["env", "env-key-1234567890"]); // only the superadmin session can copy the active key
  } finally { a.done(); }
});
