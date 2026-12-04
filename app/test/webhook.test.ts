import { test } from "node:test";
import assert from "node:assert/strict";
import { WebhookProcessor, dedupeKey, orderEvents, parseEventTime } from "../src/webhook.ts";
import { InMemoryEventStore } from "../src/server.ts";

const KEY = "test-key";
const body = {
  callID: "12345", source: "09301752648", destination: "982173076996", direction: "in",
  linkedId: "cid-1", duration: 0, eventTime: "2025-11-16 10:20:00Z", eventType: "ringing",
};
const mk = () => { const store = new InMemoryEventStore(); return { store, p: new WebhookProcessor({ apiKey: KEY }, store) }; };

test("rejects missing/wrong ApiKey", async () => {
  const { p, store } = mk();
  assert.equal((await p.handle({ headers: {}, body })).status, 401);
  assert.equal((await p.handle({ headers: { apikey: "nope" }, body })).status, 401);
  assert.equal(store.events.size, 0);
});
test("rejects invalid payload", async () => {
  const { p } = mk();
  assert.equal((await p.handle({ headers: { apikey: KEY }, body: { callID: "1", eventType: "bogus" } })).status, 400);
  assert.equal((await p.handle({ headers: { apikey: KEY }, body: null })).status, 400);
});
test("stores raw + normalised, then dedupes", async () => {
  const { p, store } = mk();
  const r1 = await p.handle({ headers: { apikey: KEY }, body });
  assert.deepEqual(r1, { status: 200, body: { ok: true, duplicate: false } });
  const r2 = await p.handle({ headers: { apikey: KEY }, body });
  assert.equal(r2.body.duplicate, true);
  assert.equal(store.events.size, 1);
  const ev = [...store.events.values()][0];
  assert.equal(ev.sourceNorm, "989301752648");
  assert.deepEqual(ev.raw, body);
});
test("different eventType is a distinct event", () => {
  assert.notEqual(dedupeKey(body as never), dedupeKey({ ...body, eventType: "answer" } as never));
});
test("IP allowlist", async () => {
  const store = new InMemoryEventStore();
  const p = new WebhookProcessor({ apiKey: KEY, allowedIps: ["1.2.3.4"] }, store);
  assert.equal((await p.handle({ headers: { apikey: KEY }, body, sourceIp: "9.9.9.9" })).status, 403);
  assert.equal((await p.handle({ headers: { apikey: KEY }, body, sourceIp: "1.2.3.4" })).status, 200);
});
test("storage failure -> 500", async () => {
  const p = new WebhookProcessor({ apiKey: KEY }, { insertIfNew: async () => { throw new Error("db down"); } });
  assert.equal((await p.handle({ headers: { apikey: KEY }, body })).status, 500);
});
test("orders out-of-order events", () => {
  const t = (s: string) => parseEventTime(s);
  const r = new Date();
  const out = orderEvents([
    { eventType: "hangup" as const, eventTime: t("2025-11-16 10:21:00Z"), receivedAt: r },
    { eventType: "ringing" as const, eventTime: t("2025-11-16 10:20:00Z"), receivedAt: r },
    { eventType: "answer" as const, eventTime: t("2025-11-16 10:20:00Z"), receivedAt: r },
  ]);
  assert.deepEqual(out.map((e) => e.eventType), ["ringing", "answer", "hangup"]);
});

test("foreign caller number is normalised, not dropped", async () => {
  const { p, store } = mk();
  await p.handle({ headers: { apikey: KEY }, body: { ...body, source: "+44 20 7946 0958", callID: "f1" } });
  assert.equal([...store.events.values()][0].sourceNorm, "442079460958");
});
