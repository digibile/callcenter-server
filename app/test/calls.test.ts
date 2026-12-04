import { test } from "node:test";
import assert from "node:assert/strict";
import { assembleCalls, followUpRequired, tasksForMissedCalls } from "../src/calls.ts";
import type { StoredEvent } from "../src/webhook.ts";

let n = 0;
const ev = (o: Partial<StoredEvent>): StoredEvent => ({
  dedupeKey: String(n++), receivedAt: new Date("2025-11-16T10:30:00Z"), eventTime: null, raw: {}, callID: "c1",
  linkedId: "x1", eventType: "ringing", state: null, direction: "in", sourceNorm: "989301752648",
  destinationNorm: "982173076996", recFile: null, duration: null, sourceIp: null, ...o,
});
const t = (s: string) => new Date(s);

test("answered call: wait/talk seconds, recording, out-of-order input", () => {
  const [c] = assembleCalls([
    ev({ eventType: "hangup", eventTime: t("2025-11-16T10:20:50Z"), duration: 40, recFile: "r.mp3", state: "answered" }),
    ev({ eventType: "ringing", eventTime: t("2025-11-16T10:20:00Z") }),
    ev({ eventType: "answer", eventTime: t("2025-11-16T10:20:10Z"), state: "answered" }),
  ]);
  assert.equal(c.outcome, "answered");
  assert.equal(c.waitSeconds, 10);
  assert.equal(c.talkSeconds, 40);
  assert.equal(c.recFile, "r.mp3");
  assert.equal(c.eventCount, 3);
  assert.equal(followUpRequired(c), false);
});

test("unanswered inbound call needs follow-up; task is created once", () => {
  const calls = assembleCalls([
    ev({ eventType: "ringing", eventTime: t("2025-11-16T11:00:00Z") }),
    ev({ eventType: "hangup", eventTime: t("2025-11-16T11:00:30Z"), state: "missed" }),
  ]);
  assert.equal(calls[0].outcome, "missed");
  assert.equal(calls[0].waitSeconds, 30);
  const tasks = tasksForMissedCalls(calls, new Set());
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].customerNumber, "989301752648");
  assert.equal(tasksForMissedCalls(calls, new Set([calls[0].callKey])).length, 0);
});

test("in-progress call and outbound unanswered call need no task", () => {
  const live = assembleCalls([ev({ eventType: "ringing", callID: "a", linkedId: "L1" })]);
  assert.equal(live[0].outcome, "in_progress");
  const out = assembleCalls([
    ev({ callID: "b", linkedId: "L2", direction: "out", eventType: "ringing" }),
    ev({ callID: "b", linkedId: "L2", direction: "out", eventType: "hangup", state: "unanswered" }),
  ]);
  assert.equal(out[0].outcome, "unanswered");
  assert.equal(tasksForMissedCalls([...live, ...out], new Set()).length, 0);
});

test("falls back to callID when linkedId missing; separate calls stay separate", () => {
  const calls = assembleCalls([ev({ callID: "p", linkedId: null }), ev({ callID: "q", linkedId: null })]);
  assert.equal(calls.length, 2);
});
