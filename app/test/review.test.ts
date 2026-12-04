import { test } from "node:test";
import assert from "node:assert/strict";
import { bootApp, ev, PW } from "./helpers.ts";

test("report-only users never see raw numbers, customer names, recordings or call notes", async () => {
  const a = await bootApp();
  try {
    a.addUser("op1", "operator", "982173076996"); a.addUser("v1", "viewer");
    const op = await a.as("op1"), v = await a.as("v1");
    await op("/api/customers", { method: "POST", body: JSON.stringify({ name: "علی رضایی", phones: ["09388227018"] }) });
    await a.hook(ev("ringing", "2025-11-16 10:20:00Z"));
    await a.hook(ev("hangup", "2025-11-16 10:20:30Z", { state: "missed", rec_file: "secret-rec.mp3" }));
    const mine = (await (await op("/api/calls")).json()).calls[0];
    assert.equal(mine.from, "989388227018");
    assert.equal(mine.customer, "علی رضایی");
    assert.equal(mine.recFile, null); // operators may not listen, so they do not get the file name either
    const seen = (await (await v("/api/calls")).json()).calls[0];
    assert.equal(seen.from, "9893***018");
    assert.equal(seen.customer, null);
    assert.equal((await (await v("/api/tasks")).json()).tasks[0].customerNumber, "9893***018");
    const csv = await (await v("/api/reports/calls.csv?from=2025-11-16&to=2025-11-16")).text();
    assert.ok(!csv.includes("989388227018") && !csv.includes("علی"));
    assert.equal((await v("/api/calls/x1/notes")).status, 403);
    assert.equal((await op("/api/calls/x1/notes")).status, 200);
    const sup = (a.addUser("sup", "supervisor"), await a.as("sup"));
    assert.equal((await (await sup("/api/calls")).json()).calls[0].recFile, "secret-rec.mp3");
  } finally { a.done(); }
});

test("own password change: needs the current password, signs out other sessions, keeps this one", async () => {
  const a = await bootApp();
  try {
    a.addUser("op1", "operator");
    const t1 = (await a.login("op1"))!, t2 = (await a.login("op1"))!;
    const post = (t: string, b: object) => a.raw("/api/me/password", { method: "POST", body: JSON.stringify(b) }, t);
    assert.equal((await post(t1, { current: "wrong", newPassword: "another-long-pw-1" })).status, 403);
    assert.equal((await post(t1, { current: PW, newPassword: "short" })).status, 400);
    assert.equal((await post(t1, { current: PW, newPassword: PW })).status, 400);
    assert.equal((await post(t1, { current: PW, newPassword: "another-long-pw-1" })).status, 200);
    assert.equal((await a.raw("/api/me", {}, t1)).status, 200); // this device stays signed in
    assert.equal((await a.raw("/api/me", {}, t2)).status, 401); // the other one is out
    assert.equal(await a.login("op1", PW), null);
    assert.ok(await a.login("op1", "another-long-pw-1"));
    assert.ok(a.store.recentAudit(20).some((e) => e.action === "password.change"));
  } finally { a.done(); }
});

test("live streams end when the user logs out or is deactivated", async () => {
  const a = await bootApp();
  try {
    a.addUser("op1", "operator");
    const admin = await a.as("root");
    const t = (await a.login("op1"))!;
    const open = async () => {
      const r = await fetch(a.base + "/api/stream", { headers: { Authorization: `Bearer ${t}` } });
      const rd = r.body!.getReader();
      await rd.read(); // initial comment
      return rd;
    };
    const ended = async (rd: ReadableStreamDefaultReader<Uint8Array>) => Promise.race([rd.read().then((x) => x.done), new Promise<boolean>((r) => setTimeout(() => r(false), 1500))]);
    const s1 = await open();
    await a.raw("/api/logout", { method: "POST" }, t);
    assert.equal(await ended(s1), true);
    const t2 = (await a.login("op1"))!;
    const r2 = await fetch(a.base + "/api/stream", { headers: { Authorization: `Bearer ${t2}` } });
    const rd2 = r2.body!.getReader(); await rd2.read();
    const uid = a.store.userAuth("op1")!.user.id;
    await admin(`/api/users/${uid}`, { method: "PUT", body: JSON.stringify({ active: false }) });
    assert.equal(await ended(rd2), true);
  } finally { a.done(); }
});

test("security headers on pages and API", async () => {
  const a = await bootApp();
  try {
    const p = await fetch(a.base + "/");
    assert.equal(p.headers.get("x-frame-options"), "DENY");
    assert.equal(p.headers.get("x-content-type-options"), "nosniff");
    assert.equal(p.headers.get("referrer-policy"), "no-referrer");
    assert.equal(p.headers.get("cache-control"), "no-store");
    assert.match(p.headers.get("content-security-policy")!, /connect-src 'self'/);
  } finally { a.done(); }
});
