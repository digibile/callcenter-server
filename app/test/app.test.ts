test("connection test verifies both documented CDR history endpoints without importing guessed schemas", async () => {
  const a = await bootApp({ novatel: true });
  try {
    const admin = await a.as("root");
    const response = await admin("/api/connection/test", { method: "POST" });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, checks: { cdrLogs: true, cdrFullLogs: true } });
    assert.ok(a.seen.some((x) => x.url.includes("/cdr/api/v2/cdr/cdrLogs/")));
    assert.ok(a.seen.some((x) => x.url.includes("/cdr/api/v2/cdr/cdrFullLogs/")));
  } finally { a.done(); }
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { bootApp, ev } from "./helpers.ts";

test("Matama webhook browser GETs return 405 while POST ApiKey authentication remains enforced", async () => {
  const a = await bootApp();
  try {
    const paths = ["/api/navatel/Voip/Call", "/api/navatel/Voip/Answer", "/api/navatel/Voip/Endcall"];
    for (const path of paths) {
      const get = await a.raw(path);
      assert.equal(get.status, 405);
      assert.equal(get.headers.get("allow"), "POST");
      assert.deepEqual(await get.json(), { ok: false, error: "method_not_allowed", allowedMethod: "POST", detail: "This endpoint accepts Matama webhook POST deliveries only." });
      const post = await a.raw(path, { method: "POST", body: JSON.stringify({ eventType: "ringing" }), headers: { ApiKey: "wrong-key" } });
      assert.equal(post.status, 401);
    }
  } finally { a.done(); }
});

test("webhook events become calls with operator/customer attribution, stats and one follow-up task", async () => {
  const a = await bootApp();
  try {
    a.addUser("op1", "operator", "982173076996");
    const op = await a.as("op1");
    await (await a.as("root"))("/api/customers", { method: "POST", body: JSON.stringify({ name: "علی رضایی", phones: ["09388227018"] }) });
    assert.equal((await a.hook(ev("ringing", "2025-11-16 10:20:00Z"))).status, 200);
    assert.equal((await a.hook(ev("hangup", "2025-11-16 10:20:20Z", { state: "missed" }))).status, 200);
    assert.equal((await (await a.hook(ev("hangup", "2025-11-16 10:20:20Z", { state: "missed" }))).json()).duplicate, true);
    const { calls } = await (await op("/api/calls")).json();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].outcome, "missed");
    assert.equal(calls[0].waitSeconds, 20);
    assert.equal(calls[0].customer, "علی رضایی"); // phone matched to a customer
    assert.equal(calls[0].operator, "OP1"); // destination == extension (assumption, documented in code)
    const { tasks } = await (await op("/api/tasks")).json();
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].customerNumber, "989388227018");
    const t = await (await op("/api/tasks/x1", { method: "POST", body: JSON.stringify({ assignToMe: true, status: "done" }) })).json();
    assert.equal(t.task.status, "done");
    assert.equal(t.task.assignedTo, a.store.userAuth("op1")!.user.id);
    assert.equal((await op("/api/tasks/x1", { method: "POST", body: JSON.stringify({ status: "x" }) })).status, 400);
    assert.equal((await (await op("/api/status")).json()).webhookEvents, 2);
    const webhookAudit = a.store.recentAudit(20).filter((e) => e.action === "webhook.received");
    assert.equal(webhookAudit.length, 3); // ringing, hangup, and duplicate delivery are all visible
    assert.equal((webhookAudit[2].detail as any).duplicate, true);
    assert.equal(JSON.stringify(webhookAudit).includes("09388227018"), false); // audit metadata never stores caller numbers
    assert.ok(a.store.recentAudit(20).some((e) => e.action === "task.status" && (e.detail as any).by === "op1"));
  } finally { a.done(); }
});

test("customers: create/search/update, phone normalisation, duplicates, history", async () => {
  const a = await bootApp();
  try {
    a.addUser("op1", "operator"); a.addUser("v1", "viewer");
    const op = await a.as("op1"), v = await a.as("v1");
    assert.equal((await v("/api/customers?q=ab")).status, 403);
    const c = await op("/api/customers", { method: "POST", body: JSON.stringify({ name: "Sara", phones: ["+44 20 7946 0958", "۰۹۳۰۱۷۵۲۶۴۸"], note: "VIP" }) });
    assert.equal(c.status, 201);
    const cust = (await c.json()).customer;
    assert.deepEqual(cust.phones, ["442079460958", "989301752648"]);
    assert.equal((await op("/api/customers", { method: "POST", body: JSON.stringify({ name: "Other", phones: ["09301752648"] }) })).status, 409);
    assert.equal((await op("/api/customers", { method: "POST", body: JSON.stringify({ name: "NoPhone", phones: [] }) })).status, 400);
    assert.equal((await op("/api/customers", { method: "POST", body: JSON.stringify({ name: "Bad", phones: ["abc"] }) })).status, 400);
    const byPhone = await (await op("/api/customers?q=09301752648")).json();
    assert.equal(byPhone.customers[0].id, cust.id);
    assert.equal((await (await op("/api/customers?q=sar")).json()).customers.length, 1);
    assert.equal((await (await op("/api/customers?q=a")).json()).customers.length, 0); // too short
    const up = await (await op(`/api/customers/${cust.id}`, { method: "PUT", body: JSON.stringify({ name: "Sara K", note: "VIP+" }) })).json();
    assert.equal(up.customer.name, "Sara K");
    assert.equal((await op("/api/customers/nope")).status, 404);
  } finally { a.done(); }
});

test("call notes: outcome required, needs_followup creates an assigned task, customer history shows it", async () => {
  const a = await bootApp();
  try {
    a.addUser("op1", "operator"); a.addUser("v1", "viewer");
    const op = await a.as("op1"), v = await a.as("v1");
    const cust = (await (await op("/api/customers", { method: "POST", body: JSON.stringify({ name: "علی", phones: ["09388227018"] }) })).json()).customer;
    await a.hook(ev("ringing", "2025-11-16 10:20:00Z"));
    await a.hook(ev("answer", "2025-11-16 10:20:05Z", { state: "answered" }));
    await a.hook(ev("hangup", "2025-11-16 10:21:05Z", { state: "answered" }));
    const post = (b: object, f = op) => f("/api/calls/x1/notes", { method: "POST", body: JSON.stringify(b) });
    assert.equal((await post({ text: "x" })).status, 400);
    assert.equal((await post({ text: "x", outcome: "bogus" })).status, 400);
    assert.equal((await post({ text: "x", outcome: "other", customerId: "nope" })).status, 400);
    assert.equal((await post({ text: "ok", outcome: "other" }, v)).status, 403);
    assert.equal((await op("/api/calls/zzz/notes", { method: "POST", body: JSON.stringify({ text: "x", outcome: "other" }) })).status, 404);
    assert.equal((await post({ text: "مشتری مدارک را می‌فرستد", outcome: "needs_followup", customerId: cust.id })).status, 201);
    const { tasks } = await (await op("/api/tasks")).json();
    assert.equal(tasks.length, 1); // an ANSWERED call gets a task only because the operator asked for follow-up
    assert.equal(tasks[0].assignedName, "OP1");
    const detail = await (await op(`/api/customers/${cust.id}`)).json();
    assert.equal(detail.notes.length, 1);
    assert.equal(detail.calls.length, 1);
    assert.equal((await v("/api/calls/x1/notes")).status, 403); // notes are customer data: report-only users cannot read them
    assert.equal((await (await op("/api/calls/x1/notes")).json()).notes[0].outcome, "needs_followup");
  } finally { a.done(); }
});

test("screen-pop: ringing inbound call is pushed to the operator owning the extension, with the customer", async () => {
  const a = await bootApp();
  try {
    a.addUser("op1", "operator", "982173076996"); a.addUser("op2", "operator", "555");
    const [t1, t2] = await Promise.all([a.login("op1"), a.login("op2")]);
    await (await a.as("op1"))("/api/customers", { method: "POST", body: JSON.stringify({ name: "علی", phones: ["09388227018"] }) });
    const read = async (token: string, ms = 600) => {
      const ac = new AbortController();
      const r = await fetch(a.base + "/api/stream", { headers: { Authorization: `Bearer ${token}` }, signal: ac.signal });
      const reader = r.body!.getReader(), dec = new TextDecoder();
      let buf = "";
      const pump = (async () => { try { for (;;) { const { done, value } = await reader.read(); if (done) break; buf += dec.decode(value, { stream: true }); } } catch {} })();
      return { stop: async () => { await new Promise((x) => setTimeout(x, ms)); ac.abort(); await pump; return buf; } };
    };
    const s1 = await read(t1!), s2 = await read(t2!);
    await a.hook(ev("ringing", "2025-11-16 10:20:00Z"));
    const [b1, b2] = await Promise.all([s1.stop(), s2.stop()]);
    assert.match(b1, /event: incoming/);
    const payload = JSON.parse(/event: incoming\ndata: (.*)\n/.exec(b1)![1]);
    assert.equal(payload.customer.name, "علی");
    assert.equal(payload.from, "989388227018");
    assert.doesNotMatch(b2, /event: incoming/); // not their extension
    assert.match(b2, /data: changed/);
  } finally { a.done(); }
});

test("presence is per user and visible to the team", async () => {
  const a = await bootApp();
  try {
    a.addUser("op1", "operator", "101");
    const op = await a.as("op1");
    assert.equal((await op("/api/me/presence", { method: "PUT", body: JSON.stringify({ status: "flying" }) })).status, 400);
    await op("/api/me/presence", { method: "PUT", body: JSON.stringify({ status: "available" }) });
    const { presence } = await (await op("/api/presence")).json();
    assert.equal(presence.find((p: any) => p.name === "OP1").status, "available");
    assert.equal(presence.find((p: any) => p.name === "root").status, "offline");
  } finally { a.done(); }
});

test("without Novatel config, Novatel endpoints say not_connected (no fake data)", async () => {
  const a = await bootApp();
  try {
    const admin = await a.as("root");
    for (const [p, o] of [["/api/missed", {}], ["/api/click2dial", { method: "POST", body: "{}" }], ["/api/recordings/a.mp3", {}]] as const) {
      const r = await admin(p, o);
      assert.equal(r.status, 503, p);
      assert.equal((await r.json()).error, "not_connected");
    }
  } finally { a.done(); }
});

test("superadmin can copy the active environment webhook key; other roles cannot read it", async () => {
  const a = await bootApp();
  try {
    const root = await a.as("root");
    const rootConnection = await (await root("/api/connection")).json() as any;
    assert.equal(rootConnection.webhook.key, "hook-key");
    a.addUser("admin1", "admin");
    const admin = await a.as("admin1");
    const adminConnection = await (await admin("/api/connection")).json() as any;
    assert.equal(adminConnection.webhook.key, null);
    assert.equal(adminConnection.webhook.source, "env");
  } finally { a.done(); }
});

test("stored webhook URL is migrated to the Matama API origin while preserving the configured tenant ID", async () => {
  const { MemoryStore } = await import("../src/store.ts");
  const store = new MemoryStore();
  store.settingSet("novatel", {
    baseUrl: "https://parskalas.ir",
    token: "test-token-value",
    tenant: "982153467",
    adminPhone: "989127070757",
  });
  const a = await bootApp({ store });
  try {
    const admin = await a.as("root");
    const connection = await (await admin("/api/connection")).json() as any;
    assert.equal(connection.novatel.baseUrl, "https://matama-net.ir");
    assert.equal(connection.novatel.tenant, "982153467");
    assert.equal(store.settingGet("novatel")?.baseUrl, "https://matama-net.ir");
    assert.equal(store.settingGet("novatel")?.tenant, "982153467");
    const rejected = await admin("/api/connection", { method: "PUT", body: JSON.stringify({
      baseUrl: "https://parskalas.ir", tenant: "matama.sgas.ir", adminPhone: "989127070757",
    }) });
    assert.equal(rejected.status, 400);
    assert.match((await rejected.json() as any).error, /webhook receiver/i);
  } finally { a.done(); }
});

test("lifecycle endpoint is authoritative when Matama omits or varies eventType", async () => {
  const a = await bootApp();
  try {
    const admin = await a.as("root");
    const payload = { callID: "route-authority-1", linkedId: "route-authority-1", source: "09388227018", destination: "982173076996", direction: "in", eventTime: "2026-12-06 10:00:00Z" };
    const ringing = await a.raw("/api/navatel/Voip/Call", { method: "POST", body: JSON.stringify({ ...payload, eventType: "hangup" }), headers: { ApiKey: "hook-key" } });
    assert.equal(ringing.status, 200);
    const answer = await a.raw("/api/navatel/Voip/Answer", { method: "POST", body: JSON.stringify(payload), headers: { ApiKey: "hook-key" } });
    assert.equal(answer.status, 200);
    const end = await a.raw("/api/navatel/Voip/Endcall", { method: "POST", body: JSON.stringify({ ...payload, state: "answered", eventTime: "2026-12-06 10:01:00Z" }), headers: { ApiKey: "hook-key" } });
    assert.equal(end.status, 200);
    const { calls } = await (await admin("/api/calls")).json() as any;
    assert.equal(calls.length, 1);
    assert.equal(calls[0].outcome, "answered");
  } finally { a.done(); }
});

test("Matama 404 diagnostics are visible in the admin response and persistent audit log", async () => {
  const a = await bootApp({ extra: {
    novatelFetch: (async () => new Response("PRIVATE_PROVIDER_BODY", {
      status: 404,
      headers: { "content-type": "application/json", "x-request-id": "matama-req-404" },
    })) as typeof fetch,
  } });
  try {
    const admin = await a.as("root");
    assert.equal((await admin("/api/connection", { method: "PUT", body: JSON.stringify({
      baseUrl: "https://matama-net.ir", tenant: "982153467", adminPhone: "989127070757", token: "test-token-value",
    }) })).status, 200);
    const response = await admin("/api/connection/test", { method: "POST", body: "{}" });
    assert.equal(response.status, 200);
    const result = await response.json() as any;
    assert.equal(result.ok, false);
    assert.equal(result.status, 404);
    assert.equal(result.diagnostic.origin, "https://matama-net.ir");
    assert.equal(result.diagnostic.endpoint, "/cdr/api/v2/cdr/cdrLogs/982153467/0");
    assert.equal(result.diagnostic.requestId, "matama-req-404");
    assert.equal(result.diagnostic.tenantConfigured, true);
    assert.equal(JSON.stringify(result).includes("PRIVATE_PROVIDER_BODY"), false);
    const audit = a.store.recentAudit(20).find((e) => e.action === "matama.connection.test.failed");
    assert.ok(audit);
    assert.equal((audit!.detail as any).status, 404);
    assert.equal((audit!.detail as any).requestId, "matama-req-404");
    assert.equal(JSON.stringify(audit).includes("test-token-value"), false);
  } finally { a.done(); }
});

test("voicemail boxes and messages are available only to recording-authorized users and audited", async () => {
  const a = await bootApp({ novatel: true });
  try {
    a.addUser("op1", "operator");
    a.addUser("sup", "supervisor");
    const op = await a.as("op1"), sup = await a.as("sup");
    assert.equal((await op("/api/voicemail")).status, 403);
    const boxes = await sup("/api/voicemail");
    assert.equal(boxes.status, 200);
    assert.equal((await boxes.json() as any).boxes[0].voicemail_id, "100");
    const messages = await sup("/api/voicemail/11111111-1111-4111-8111-111111111111/messages");
    assert.equal(messages.status, 200);
    assert.equal((await messages.json() as any).messages[0].caller_id_number, "989388227018");
    assert.equal((await sup("/api/voicemail/not-a-uuid/messages")).status, 404);
    assert.ok(a.seen.some((c) => c.url === "https://novatel.test/voice-mail"));
    assert.ok(a.seen.some((c) => c.url.endsWith("/ipbx/api/v1/voice-mail/11111111-1111-4111-8111-111111111111/message")));
    const audit = a.store.recentAudit(20);
    assert.ok(audit.some((e) => e.action === "voicemail.boxes.view"));
    assert.ok(audit.some((e) => e.action === "voicemail.messages.view"));
  } finally { a.done(); }
});

test("with Novatel: operator dials from OWN extension; recordings need permission and are audited", async () => {
  const a = await bootApp({ novatel: true });
  try {
    a.addUser("op1", "operator", "101"); a.addUser("op2", "operator"); a.addUser("sup", "supervisor");
    const op = await a.as("op1"), noExt = await a.as("op2"), sup = await a.as("sup");
    assert.equal((await (await op("/api/missed")).json()).Data[0].caller, "989388227018");
    assert.equal((await op("/api/click2dial", { method: "POST", body: JSON.stringify({ to: "09301752648", from: "999" }) })).status, 200);
    assert.deepEqual(JSON.parse(a.seen.find((c) => c.url.includes("click2dial"))!.body!), { from: "101", to: "989301752648", admin: "982100000000" }); // "from" in the body is ignored
    assert.equal((await noExt("/api/click2dial", { method: "POST", body: JSON.stringify({ to: "09301752648", from: "999" }) })).status, 400); // cannot spoof another number
    assert.equal((await op("/api/click2dial", { method: "POST", body: JSON.stringify({ to: "abc" }) })).status, 400);
    assert.equal((await sup("/api/click2dial", { method: "POST", body: JSON.stringify({ to: "09301752648", from: "777" }) })).status, 200);
    assert.equal((await op("/api/recordings/abc-123.mp3")).status, 403);
    const rec = await sup("/api/recordings/abc-123.mp3");
    assert.equal(rec.status, 200);
    assert.equal(await rec.text(), "MP3DATA");
    assert.equal((await sup("/api/recordings/..%2Fsecret")).status, 400);
    assert.ok(a.store.recentAudit(50).some((e) => e.action === "recording.download" && (e.detail as any).by === "sup"));
  } finally { a.done(); }
});

test("pages are served", async () => {
  const a = await bootApp();
  try {
    for (const p of ["/", "/panel"]) {
      const r = await fetch(a.base + p);
      assert.equal(r.status, 200);
      assert.match(r.headers.get("content-security-policy") ?? "", /default-src 'self'/);
    }
  } finally { a.done(); }
});


test("Matama CDR sync preserves unknown provider payloads and is restricted to settings admins", async () => {
  const requests: string[] = [];
  const a = await bootApp({ extra: {
    novatelFetch: (async (url: string | URL | Request) => {
      requests.push(String(url));
      return new Response(JSON.stringify({ opaqueProviderEnvelope: [{ providerField: "kept-as-is" }] }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }) as typeof fetch,
  } });
  try {
    const admin = await a.as("root");
    await admin("/api/connection", { method: "PUT", body: JSON.stringify({
      baseUrl: "https://matama-net.ir", tenant: "tenant-a", adminPhone: "982100000000", token: "test-token-value",
    }) });
    const invalid = await admin("/api/cdr/sync", { method: "POST", body: JSON.stringify({ from: "2026-02-31", to: "2026-03-01" }) });
    assert.equal(invalid.status, 400);
    const synced = await admin("/api/cdr/sync", { method: "POST", body: JSON.stringify({ from: "2026-12-01", to: "2026-12-02", offsets: [0, 25] }) });
    assert.equal(synced.status, 200);
    const result = await synced.json() as any;
    assert.equal(result.ok, true);
    assert.equal(result.savedPages, 4);
    assert.equal(result.schemaStatus, "raw_payload_preserved_unmapped");
    assert.equal(requests.length, 4);
    const repeated = await admin("/api/cdr/sync", { method: "POST", body: JSON.stringify({ from: "2026-12-01", to: "2026-12-02", offsets: [0, 25] }) });
    assert.equal(repeated.status, 200);
    assert.equal((await repeated.json() as any).savedPages, 4);
    const overlappingRange = await admin("/api/cdr/history?from=2026-12-02&to=2026-12-03");
    assert.equal((await overlappingRange.json() as any).count, 4);
    const history = await admin("/api/cdr/history?from=2026-12-01&to=2026-12-02");
    assert.equal(history.status, 200);
    const pages = await history.json() as any;
    assert.equal(pages.count, 4);
    assert.deepEqual(pages.pages[0].payload, { opaqueProviderEnvelope: [{ providerField: "kept-as-is" }] });
    a.addUser("supervisor1", "supervisor");
    const supervisor = await a.as("supervisor1");
    assert.equal((await supervisor("/api/cdr/history")).status, 403);
    assert.equal((await supervisor("/api/cdr/sync", { method: "POST", body: JSON.stringify({ from: "2026-12-01", to: "2026-12-02" }) })).status, 403);
  } finally { a.done(); }
});
