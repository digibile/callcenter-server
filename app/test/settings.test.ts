import { test } from "node:test";
import assert from "node:assert/strict";
import { validateSetting } from "../src/settings.ts";
import { bootApp, ev } from "./helpers.ts";

const ok = (k: any, v: unknown) => assert.equal(validateSetting(k, v).ok, true, JSON.stringify(v));
const no = (k: any, v: unknown, re: RegExp) => { const r = validateSetting(k, v); assert.equal(r.ok, false, JSON.stringify(v)); assert.match((r as any).error, re); };

test("businessHours validation", () => {
  ok("businessHours", { timeZone: "Asia/Tehran", weekly: { 6: [["08:00", "12:00"], ["13:00", "16:00"]], 0: [["08:00", "16:00"]] } });
  ok("businessHours", { timeZone: "Asia/Tehran", weekly: {} }); // closed all week is legal (explicitly configured)
  no("businessHours", { timeZone: "Mars/Base", weekly: {} }, /time zone/);
  no("businessHours", { timeZone: "Asia/Tehran", weekly: { 9: [["08:00", "09:00"]] } }, /invalid day/);
  no("businessHours", { timeZone: "Asia/Tehran", weekly: { 1: [["8:00", "09:00"]] } }, /HH:mm/);
  no("businessHours", { timeZone: "Asia/Tehran", weekly: { 1: [["10:00", "09:00"]] } }, /before/);
  no("businessHours", { timeZone: "Asia/Tehran", weekly: { 1: [["08:00", "12:00"], ["11:00", "13:00"]] } }, /overlap/);
  no("businessHours", "nope", /needs/);
});

test("routingRules validation", () => {
  const rule = { id: "svc", priority: 5, match: { intent: ["services"] }, action: { type: "ai", role: "services" } };
  ok("routingRules", [rule, { id: "ooh", priority: 100, match: { outOfHours: true }, action: { type: "out_of_hours" } }]);
  no("routingRules", [], /1-50/);
  no("routingRules", [rule, rule], /duplicate/);
  no("routingRules", [{ ...rule, id: "Bad ID" }], /id must/);
  no("routingRules", [{ ...rule, priority: 5000 }], /priority/);
  no("routingRules", [{ ...rule, match: { weird: true } }], /unknown condition/);
  no("routingRules", [{ ...rule, match: { wantsHuman: "yes" } }], /true\/false/);
  no("routingRules", [{ ...rule, action: { type: "ai", role: "boss" } }], /AI role/);
  no("routingRules", [{ ...rule, action: { type: "human", queue: "Bad Queue" } }], /queue/);
  no("routingRules", [{ ...rule, action: { type: "teleport" } }], /action type/);
});

test("languagePolicy and retention validation", () => {
  ok("languagePolicy", { default: "fa", supported: ["fa", "en", "ar"], confirmBelow: 0.7 });
  no("languagePolicy", { default: "fa", supported: ["en"], confirmBelow: 0.7 }, /among/);
  no("languagePolicy", { default: "fa", supported: ["fa"], confirmBelow: 2 }, /between/);
  ok("retention", { eventsDays: 365, auditDays: null });
  ok("retention", {});
  no("retention", { eventsDays: 5 }, /30-3650/);
  no("retention", { auditDays: 30 }, /90-3650/);
});

test("settings API: roles, persistence, reset, rules drive the routing test", async () => {
  const a = await bootApp();
  try {
    a.addUser("sup", "supervisor"); a.addUser("op1", "operator");
    const admin = await a.as("root"), sup = await a.as("sup"), op = await a.as("op1");
    assert.equal((await op("/api/settings")).status, 403);
    const s0 = await (await sup("/api/settings")).json();
    assert.equal(s0.businessHours, null); // nothing assumed
    assert.equal(s0.routingRulesAreDefault, true);
    assert.equal((await sup("/api/settings/businessHours", { method: "PUT", body: "{}" })).status, 403); // supervisors can view, not change
    // before hours are configured, nothing is "out of hours"
    const t0 = await (await sup("/api/routing/test", { method: "POST", body: JSON.stringify({ intent: "services", at: "2026-11-28T20:00:00Z" }) })).json();
    assert.deepEqual([t0.ruleId, t0.businessHoursConfigured, t0.usingDefaultRules], ["services", false, true]);
    assert.equal((await admin("/api/settings/businessHours", { method: "PUT", body: JSON.stringify({ timeZone: "Asia/Tehran", weekly: { 6: [["08:00", "16:00"]] } }) })).status, 200);
    const open = await (await sup("/api/routing/test", { method: "POST", body: JSON.stringify({ intent: "services", at: "2026-11-28T06:00:00Z" }) })).json(); // Sat 09:30 Tehran
    const closed = await (await sup("/api/routing/test", { method: "POST", body: JSON.stringify({ intent: "services", at: "2026-11-28T14:00:00Z" }) })).json(); // Sat 17:30 Tehran
    assert.equal(open.ruleId, "services");
    assert.equal(closed.ruleId, "out-of-hours");
    // custom rules replace the defaults
    const custom = [{ id: "everything-to-humans", priority: 1, match: {}, action: { type: "human", queue: "vip" } }];
    assert.equal((await admin("/api/settings/routingRules", { method: "PUT", body: JSON.stringify(custom) })).status, 200);
    const t1 = await (await sup("/api/routing/test", { method: "POST", body: JSON.stringify({ intent: "services", at: "2026-11-28T06:00:00Z" }) })).json();
    assert.deepEqual(t1.action, { type: "human", queue: "vip" });
    assert.equal((await admin("/api/settings/routingRules", { method: "PUT", body: JSON.stringify([{ id: "x", priority: 1, match: {}, action: { type: "nope" } }]) })).status, 400);
    assert.equal((await admin("/api/settings/nonsense", { method: "PUT", body: "{}" })).status, 404);
    const reset = await (await admin("/api/settings/routingRules", { method: "DELETE" })).json();
    assert.equal(reset.routingRulesAreDefault, true);
    assert.equal((await sup("/api/routing/test", { method: "POST", body: JSON.stringify({ at: "garbage" }) })).status, 400);
    assert.ok(a.store.recentAudit(30).some((e) => e.action === "settings.update" && (e.detail as any).by === "root"));
  } finally { a.done(); }
});

test("retention purge removes only expired events/audit and is admin-only", async () => {
  const a = await bootApp();
  try {
    a.addUser("sup", "supervisor");
    const admin = await a.as("root"), sup = await a.as("sup");
    await a.hook(ev("ringing", "2025-11-16 10:20:00Z")); // received "now"
    // an old event, as if received 400 days ago
    await a.store.insertIfNew({ dedupeKey: "old", receivedAt: new Date(Date.now() - 400 * 86_400_000), eventTime: null, raw: {}, callID: "old", linkedId: "old", eventType: "ringing", state: null, direction: "in", sourceNorm: null, destinationNorm: null, recFile: null, duration: null, sourceIp: null });
    a.store.appendAudit({ at: new Date(Date.now() - 500 * 86_400_000).toISOString(), action: "ancient" });
    assert.equal(a.store.list().length, 2);
    assert.deepEqual(await (await admin("/api/admin/purge", { method: "POST" })).json(), { purged: { events: 0, audit: 0 } }); // no policy yet: nothing is deleted
    assert.equal((await sup("/api/admin/purge", { method: "POST" })).status, 403);
    assert.equal((await admin("/api/settings/retention", { method: "PUT", body: JSON.stringify({ eventsDays: 365, auditDays: 365 }) })).status, 200);
    assert.deepEqual(await (await admin("/api/admin/purge", { method: "POST" })).json(), { purged: { events: 1, audit: 1 } });
    assert.equal(a.store.list().length, 1);
    assert.equal(a.store.list()[0].callID, "c1");
    assert.ok(a.store.recentAudit(50).some((e) => e.action === "retention.purge")); // the purge itself is audited
    assert.ok(!a.store.recentAudit(50).some((e) => e.action === "ancient"));
  } finally { a.done(); }
});
