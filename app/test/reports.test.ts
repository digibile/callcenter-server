import { test } from "node:test";
import assert from "node:assert/strict";
import { bootApp, ev } from "./helpers.ts";

async function seed(a: Awaited<ReturnType<typeof bootApp>>) {
  a.addUser("op1", "operator", "101"); a.addUser("op2", "operator", "102"); a.addUser("sup", "supervisor"); a.addUser("v1", "viewer");
  const call = async (key: string, to: string, day: string, secs: { ring: number; talk: number } | null, extra: object = {}) => {
    const base = { linkedId: key, callID: key, destination: to, ...extra };
    await a.hook(ev("ringing", `${day} 10:00:00Z`, base));
    if (secs) {
      await a.hook(ev("answer", `${day} 10:00:${String(secs.ring).padStart(2, "0")}Z`, { ...base, state: "answered" }));
      await a.hook(ev("hangup", `${day} 10:0${Math.floor((secs.ring + secs.talk) / 60)}:${String((secs.ring + secs.talk) % 60).padStart(2, "0")}Z`, { ...base, state: "answered" }));
    } else await a.hook(ev("hangup", `${day} 10:00:30Z`, { ...base, state: extra && (extra as any).direction === "out" ? "unanswered" : "missed" }));
  };
  await call("A", "101", "2025-11-16", { ring: 10, talk: 50 });
  await call("B", "101", "2025-11-16", null);
  await call("C", "102", "2025-11-17", { ring: 20, talk: 100 });
  await call("D", "102", "2025-11-17", null, { direction: "out", source: "102", destination: "09301752648" });
}

test("summary: totals, per-operator, per-day, filters, range validation", async () => {
  const a = await bootApp();
  try {
    await seed(a);
    const sup = await a.as("sup");
    const r = await (await sup("/api/reports/summary?from=2025-11-16&to=2025-11-17")).json();
    assert.equal(r.totals.calls, 4);
    assert.equal(r.totals.answered, 2);
    assert.equal(r.totals.missed, 2);
    assert.equal(r.totals.answerRate, 50);
    assert.equal(r.totals.inbound, 3);
    assert.equal(r.totals.outbound, 1);
    assert.equal(r.totals.avgWaitSeconds, 15); // answered calls only: (10 + 20) / 2
    assert.equal(r.totals.avgAbandonSeconds, 30); // unanswered calls: both rang 30 s
    assert.equal(r.totals.avgTalkSeconds, 75);
    assert.deepEqual(r.byDay.map((d: any) => [d.date, d.calls, d.answered, d.missed]), [["2025-11-16", 2, 1, 1], ["2025-11-17", 2, 1, 1]]);
    const op1 = r.byOperator.find((o: any) => o.name === "OP1");
    assert.deepEqual([op1.calls, op1.answered, op1.missed, op1.avgTalkSeconds], [2, 1, 1, 50]);
    assert.equal(r.byOperator.find((o: any) => o.name === "OP2").calls, 2); // C inbound + D outbound from extension 102
    assert.equal(r.followUp.open, 1); // only B (inbound, unanswered) needs follow-up; the unanswered OUTBOUND call D does not
  } finally { a.done(); }
});

test("summary filters by operator, outcome, direction and day", async () => {
  const a = await bootApp();
  try {
    await seed(a);
    const sup = await a.as("sup");
    const op2 = a.store.userAuth("op2")!.user.id;
    const g = async (qs: string) => (await (await sup("/api/reports/summary?" + qs)).json()).totals;
    assert.equal((await g(`from=2025-11-16&to=2025-11-17&operator=${op2}`)).calls, 2);
    assert.equal((await g("from=2025-11-16&to=2025-11-17&outcome=answered")).calls, 2);
    assert.equal((await g("from=2025-11-16&to=2025-11-17&direction=out")).calls, 1);
    assert.equal((await g("from=2025-11-16&to=2025-11-16")).calls, 2);
    assert.equal((await g("from=2025-12-01&to=2025-12-02")).calls, 0);
    assert.equal((await g("from=2025-12-01&to=2025-12-02")).answerRate, null);
    for (const bad of ["from=2025-11-17&to=2025-11-16", "from=nope", "from=2020-01-01&to=2025-01-01", "operator=zzz"]) assert.equal((await sup("/api/reports/summary?" + bad)).status, 400, bad);
  } finally { a.done(); }
});

test("CSV export: content, formula-injection guard, audit, permissions", async () => {
  const a = await bootApp();
  try {
    await seed(a);
    const sup = await a.as("sup"), op = await a.as("op1"), v = await a.as("v1");
    await sup("/api/customers", { method: "POST", body: JSON.stringify({ name: "=HYPERLINK(\"http://evil\")", phones: ["09388227018"] }) });
    const r = await sup("/api/reports/calls.csv?from=2025-11-16&to=2025-11-17");
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type")!, /text\/csv/);
    const text = await r.text();
    const lines = text.replace(/^\uFEFF/, "").trim().split("\r\n");
    assert.equal(lines.length, 5); // header + 4 calls
    assert.equal(lines[0], "start,from,to,direction,outcome,wait_seconds,talk_seconds,operator,customer");
    assert.ok(text.includes("'=HYPERLINK(\"\"http://evil\"\")")); // neutralised and quoted
    assert.ok(!/(^|,)=HYPERLINK/m.test(text));
    assert.ok(a.store.recentAudit(20).some((e) => e.action === "report.export" && (e.detail as any).rows === 4));
    assert.equal((await op("/api/reports/summary")).status, 403); // operators have no reports
    assert.equal((await v("/api/reports/summary")).status, 200); // viewers do
    assert.equal((await a.raw("/api/reports/summary")).status, 401);
  } finally { a.done(); }
});

test("healthz is public and reveals nothing", async () => {
  const a = await bootApp();
  try {
    const r = await a.raw("/healthz");
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { ok: true });
  } finally { a.done(); }
});
