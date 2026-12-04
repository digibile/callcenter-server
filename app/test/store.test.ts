import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore, SqliteStore, DuplicateError } from "../src/store.ts";
import type { StoredEvent } from "../src/webhook.ts";

const ev = (k: string): StoredEvent => ({
  dedupeKey: k, receivedAt: new Date("2025-11-16T10:30:00Z"), eventTime: new Date("2025-11-16T10:20:00Z"), raw: { a: 1 },
  callID: "c1", linkedId: "x1", eventType: "ringing", state: null, direction: "in", sourceNorm: "98930", destinationNorm: "98217",
  recFile: null, duration: null, sourceIp: null,
});

test("events: atomic dedupe, dates revived; tasks never overwritten; audit order", async () => {
  const s = new MemoryStore();
  assert.equal(await s.insertIfNew(ev("k1")), true);
  assert.equal(await s.insertIfNew(ev("k1")), false);
  assert.equal(await s.insertIfNew(ev("k2")), true);
  const l = s.list();
  assert.equal(l.length, 2);
  assert.ok(l[0].receivedAt instanceof Date && l[0].eventTime instanceof Date);
  assert.deepEqual(l[0].raw, { a: 1 });
  const t = { callKey: "x1", customerNumber: "98930", lineNumber: "98217", status: "open" as const, createdAt: new Date() };
  s.addTasks([t]); s.addTasks([{ ...t, status: "done" }]);
  assert.equal(s.listTasks().length, 1);
  assert.equal(s.listTasks()[0].status, "open");
  assert.equal(s.setTaskStatus("x1", "done")?.status, "done");
  assert.equal(s.setTaskStatus("nope", "done"), null);
  s.appendAudit({ at: "t1", action: "a", detail: { n: 1 } }); s.appendAudit({ at: "t2", action: "b" });
  assert.deepEqual(s.recentAudit(10).map((e) => e.action), ["a", "b"]);
});

test("users: unique case-insensitively; sessions expire and die with inactive users", () => {
  const s = new MemoryStore();
  const u = s.userCreate({ username: "Ali", displayName: "Ali", role: "operator", extension: "101", passHash: "h" });
  assert.throws(() => s.userCreate({ username: "ALI", displayName: "x", role: "viewer", extension: null, passHash: "h" }), DuplicateError);
  s.sessionCreate("th", u.id, new Date(Date.now() + 60_000));
  assert.equal(s.sessionUser("th")?.id, u.id);
  s.sessionCreate("old", u.id, new Date(Date.now() - 1000));
  assert.equal(s.sessionUser("old"), null);
  s.userUpdate(u.id, { active: false });
  assert.equal(s.sessionUser("th"), null);
});

test("customers: phone uniqueness is enforced atomically, search escapes wildcards", () => {
  const s = new MemoryStore();
  const a = s.customerCreate({ name: "A_B", phones: ["98930"], note: "" });
  assert.throws(() => s.customerCreate({ name: "C", phones: ["98931", "98930"], note: "" }), DuplicateError);
  assert.equal(s.customerByPhone("98931"), null); // the failed create left nothing behind
  assert.equal(s.customerSearch("A_B", 10).length, 1);
  assert.equal(s.customerSearch("%", 10).length, 0);
  assert.equal(s.customerUpdate(a.id, { phones: ["98932"] })?.phones[0], "98932");
  assert.equal(s.customerByPhone("98930"), null);
});

test("SqliteStore survives a restart (events, users, customers, notes)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cc-"));
  try {
    const file = join(dir, "sub", "cc.db");
    const a = new SqliteStore(file);
    await a.insertIfNew(ev("k1"));
    const u = a.userCreate({ username: "ali", displayName: "Ali", role: "operator", extension: null, passHash: "h" });
    const c = a.customerCreate({ name: "علی", phones: ["98930"], note: "n" });
    a.noteAdd({ callKey: "x1", customerId: c.id, userId: u.id, text: "t", outcome: "resolved" });
    a.close();
    const b = new SqliteStore(file);
    assert.equal(b.list().length, 1);
    assert.equal(await b.insertIfNew(ev("k1")), false);
    assert.equal(b.userCount(), 1);
    assert.equal(b.customerByPhone("98930")?.name, "علی");
    assert.equal(b.notesForCustomer(c.id)[0].userName, "Ali");
    b.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
