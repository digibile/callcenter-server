import { test } from "node:test";
import assert from "node:assert/strict";
import { chooseLanguage } from "../src/language.ts";
import { isOpen, route, type BusinessHours } from "../src/routing.ts";
import { decideTurn, notConnectedStt, notConnectedTts, NotConnectedError, type ApprovedAnswer } from "../src/ai.ts";

const policy = { default: "fa", supported: ["fa", "en"], confirmBelow: 0.8 };
const ops = ["fa", "en"];

test("language: default, stored preference, detection, unsupported -> handoff", () => {
  assert.deepEqual(chooseLanguage({ policy, operatorLanguages: ops }), { action: "proceed", language: "fa", reason: "default language" });
  const preferred = chooseLanguage({ policy, operatorLanguages: ops, customerPreferred: "en-GB" });
  assert.equal(preferred.action, "proceed");
  if (preferred.action === "proceed") assert.equal(preferred.language, "en");
  assert.equal(chooseLanguage({ policy, operatorLanguages: ops, detected: { language: "en", confidence: 0.95 } }).action, "proceed");
  assert.equal(chooseLanguage({ policy, operatorLanguages: ops, detected: { language: "en", confidence: 0.5 } }).action, "confirm");
  assert.equal(chooseLanguage({ policy, operatorLanguages: ops, customerPreferred: "fa", detected: { language: "en", confidence: 0.9 } }).action, "confirm");
  assert.equal(chooseLanguage({ policy, operatorLanguages: ops, detected: { language: "ru", confidence: 0.99 } }).action, "handoff");
  assert.equal(chooseLanguage({ policy, operatorLanguages: ["de"] }).action, "handoff");
});

const hours: BusinessHours = { timeZone: "Asia/Tehran", weekly: { 6: [["08:00", "16:00"]], 0: [["08:00", "16:00"]] } };
test("business hours use the configured time zone", () => {
  // 2026-11-28 is a Saturday. 06:00Z = 09:30 in Tehran (UTC+3:30), 14:00Z = 17:30
  assert.equal(isOpen(hours, new Date("2026-11-28T06:00:00Z")), true);
  assert.equal(isOpen(hours, new Date("2026-11-28T14:00:00Z")), false);
  assert.equal(isOpen(hours, new Date("2026-11-27T06:00:00Z")), false); // Friday, not configured
});

const open = new Date("2026-11-28T06:00:00Z");
const base = { now: open, aiAvailable: true, hours } as const;
test("routing follows the brief's rules in priority order", () => {
  assert.equal(route({ ...base, intent: "services" }).action.type, "ai");
  assert.deepEqual(route({ ...base, intent: "complaint" }).action, { type: "human", queue: "human-complaints" });
  assert.equal(route({ ...base, intent: "services", wantsHuman: true }).ruleId, "wants-human");
  assert.equal(route({ ...base, aiAvailable: false }).ruleId, "ai-down");
  assert.equal(route({ ...base, aiConfidence: 0.3 }).ruleId, "low-confidence");
  assert.equal(route({ ...base, now: new Date("2026-11-28T14:00:00Z"), wantsHuman: true }).ruleId, "out-of-hours");
  assert.equal(route({ ...base, hours: null }).ruleId, "default");
});

const kb: ApprovedAnswer[] = [
  { id: "a1", intent: "services", language: "fa", text: "…", approved: true },
  { id: "a2", intent: "services", language: "en", text: "…", approved: false },
];
test("AI answers only from approved, same-language knowledge", () => {
  assert.equal(decideTurn({ intent: "services", confidence: 0.9, language: "fa", kb }).type, "answer");
  assert.equal(decideTurn({ intent: "services", confidence: 0.9, language: "en", kb }).type, "handoff"); // unapproved
  assert.equal(decideTurn({ intent: "services", confidence: 0.3, language: "fa", kb }).type, "handoff");
  assert.equal(decideTurn({ intent: "credit", confidence: 0.99, language: "fa", kb }).type, "handoff");
  assert.equal(decideTurn({ intent: null, confidence: 0.99, language: "fa", kb }).type, "handoff");
});
test("unconnected speech engines fail loudly, never fake output", async () => {
  await assert.rejects(notConnectedStt.transcribe(new Uint8Array(), "fa"), NotConnectedError);
  await assert.rejects(notConnectedTts.synthesize("x", "fa", "v"), NotConnectedError);
});
