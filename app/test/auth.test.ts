import { test } from "node:test";
import assert from "node:assert/strict";
import { bootApp, HK, ev, PW } from "./helpers.ts";
import { can, hashPassword, verifyPassword } from "../src/auth.ts";

test("password hashing", () => {
  const h = hashPassword("secret-pass-123");
  assert.ok(verifyPassword("secret-pass-123", h));
  assert.ok(!verifyPassword("secret-pass-124", h));
  assert.notEqual(hashPassword("x"), hashPassword("x")); // salted
});

test("role matrix", () => {
  assert.ok(can("admin", "users.manage") && !can("supervisor", "users.manage"));
  assert.ok(can("supervisor", "kb.approve") && !can("operator", "kb.approve"));
  assert.ok(can("operator", "click2dial") && !can("viewer", "click2dial"));
  assert.ok(!can("operator", "recordings.listen"));
});

test("login, session, logout; bad credentials; webhook key is separate", async () => {
  const a = await bootApp();
  try {
    assert.equal((await a.raw("/api/calls")).status, 401);
    assert.equal(await a.login("root", "wrong-password"), null);
    assert.equal(await a.login("nobody"), null);
    const t = await a.login("root");
    assert.ok(t && t.length > 30);
    const me = await (await a.raw("/api/me", {}, t!)).json();
    assert.equal(me.user.role, "superadmin");
    assert.equal(me.user.passHash, undefined); // never leaked
    assert.equal((await a.raw("/api/logout", { method: "POST" }, t!)).status, 200);
    assert.equal((await a.raw("/api/me", {}, t!)).status, 401); // session is dead
    // a session token must not open the webhook
    const t2 = (await a.login("root"))!;
    assert.equal((await a.hook(ev("ringing", "2025-11-16 10:20:00Z"), t2)).status, 401);
    assert.equal((await a.hook(ev("ringing", "2025-11-16 10:20:00Z"), HK)).status, 200);
  } finally { a.done(); }
});

test("numeric CAPTCHA is required and each challenge is single-use", async () => {
  const a = await bootApp({ extra: { requireCaptcha: true } });
  try {
    const challenge = await (await a.raw("/api/captcha")).json() as { id: string; svg: string };
    const answer = [...challenge.svg.matchAll(/<text[^>]*>([0-9])<\\/text>/g)].map((m) => m[1]).join("");
    assert.match(answer, /^\\d{5}$/);
    const login = () => a.raw("/api/login", { method: "POST", body: JSON.stringify({ username: "root", password: PW, captchaId: challenge.id, captcha: answer }) });
    assert.equal((await login()).status, 200);
    assert.equal((await login()).status, 400);
  } finally { a.done(); }
});

test("repeated failures are throttled", async () => {
  const a = await bootApp();
  try {
    for (let i = 0; i < 10; i++) await a.login("root", "bad-password-" + i);
    assert.equal((await a.raw("/api/login", { method: "POST", body: JSON.stringify({ username: "root", password: PW }) })).status, 429);
  } finally { a.done(); }
});

test("user management: admin only, deactivation kills sessions, last admin is protected", async () => {
  const a = await bootApp();
  try {
    a.addUser("sup", "supervisor");
    const admin = await a.as("root"), sup = await a.as("sup");
    assert.equal((await sup("/api/users")).status, 403);
    const bad = await admin("/api/users", { method: "POST", body: JSON.stringify({ username: "op1", displayName: "Op", role: "operator", password: "short" }) });
    assert.equal(bad.status, 400);
    const ok = await admin("/api/users", { method: "POST", body: JSON.stringify({ username: "op1", displayName: "Op One", role: "operator", extension: "101", password: "long-enough-pw1" }) });
    assert.equal(ok.status, 201);
    const u = (await ok.json()).user;
    assert.equal(u.extension, "101");
    assert.equal((await admin("/api/users", { method: "POST", body: JSON.stringify({ username: "OP1", displayName: "x", role: "operator", password: "long-enough-pw1" }) })).status, 409); // case-insensitive
    const opT = (await a.login("op1", "long-enough-pw1"))!;
    assert.equal((await a.raw("/api/me", {}, opT)).status, 200);
    await admin(`/api/users/${u.id}`, { method: "PUT", body: JSON.stringify({ active: false }) });
    assert.equal((await a.raw("/api/me", {}, opT)).status, 401);
    assert.equal(await a.login("op1", "long-enough-pw1"), null);
    const rootId = a.store.userAuth("root")!.user.id;
    assert.equal((await admin(`/api/users/${rootId}`, { method: "PUT", body: JSON.stringify({ role: "operator" }) })).status, 409);
  } finally { a.done(); }
});

test("createApp without any user enters setup mode; a too-short bootstrap password still throws", async () => {
  const { createApp } = await import("../src/app.ts");
  const a = createApp({ webhook: { apiKey: "k" }, novatel: null });
  assert.match(a.setupToken()!, /^[A-Za-z0-9]{24}$/);
  a.server.close();
  assert.throws(() => createApp({ webhook: { apiKey: "k" }, novatel: null, bootstrapAdmin: { username: "a", password: "short" } }), /at least 10/);
});

test("client IP: X-Forwarded-For is ignored unless trustProxy; with it the proxy-appended (last) entry is used", async () => {
  const body = ev("ringing", "2025-11-16 10:20:00Z");
  const direct = await bootApp({ extra: { webhook: { apiKey: HK, allowedIps: ["5.6.7.8"] } } });
  try {
    const r = await direct.raw("/api/navatel/Voip/Call", { method: "POST", body: JSON.stringify(body), headers: { ApiKey: HK, "X-Forwarded-For": "5.6.7.8" } });
    assert.equal(r.status, 403); // forged header does not help when the proxy is not trusted
  } finally { direct.done(); }
  const proxied = await bootApp({ extra: { trustProxy: true, webhook: { apiKey: HK, allowedIps: ["5.6.7.8"] } } });
  try {
    const call = (xff: string) => proxied.raw("/api/navatel/Voip/Call", { method: "POST", body: JSON.stringify(body), headers: { ApiKey: HK, "X-Forwarded-For": xff } });
    assert.equal((await call("5.6.7.8")).status, 200);
    assert.equal((await call("5.6.7.8, 9.9.9.9")).status, 403); // the last entry is what the proxy saw; earlier ones are client-supplied
    assert.equal((await call("1.1.1.1, 5.6.7.8")).status, 200);
    // login throttling counts per real client, not per proxy
    const login = (xff: string) => proxied.raw("/api/login", { method: "POST", body: JSON.stringify({ username: "root", password: "wrong-password" }), headers: { "X-Forwarded-For": xff } });
    for (let i = 0; i < 10; i++) await login("7.7.7.7");
    assert.equal((await login("7.7.7.7")).status, 429);
    assert.equal((await login("8.8.8.8")).status, 401); // another client is unaffected
  } finally { proxied.done(); }
});

test("login throttle is per user AND per client: one account can be locked, the others keep working; a flood from one client is capped", async () => {
  const a = await bootApp();
  try {
    a.addUser("op1", "operator"); a.addUser("op2", "operator");
    const bad = (u: string) => a.raw("/api/login", { method: "POST", body: JSON.stringify({ username: u, password: "wrong-password-1" }) });
    for (let i = 0; i < 10; i++) await bad("op1");
    assert.equal((await bad("op1")).status, 429); // op1 is locked for this client...
    assert.ok(await a.login("op2")); // ...but op2 still logs in
    // many different usernames from the same client: the per-client bucket (30) closes the door
    for (let i = 0; i < 30; i++) await bad("user" + i);
    assert.equal((await a.raw("/api/login", { method: "POST", body: JSON.stringify({ username: "op2", password: PW }) })).status, 429);
  } finally { a.done(); }
});
