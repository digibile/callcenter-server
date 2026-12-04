import { test } from "node:test";
import assert from "node:assert/strict";
import { ConversationSession, audioTurn, type AgentConfig, type NluResult } from "../src/agent.ts";
import { AI_OPERATOR_SEED } from "../src/operators.ts";
import { DEFAULT_LANGUAGE_POLICY } from "../src/settings.ts";
import { notConnectedStt, NotConnectedError } from "../src/ai.ts";

const op = AI_OPERATOR_SEED[0]; // Sara, fa+en
const kb = [
  { id: "svc-fa", intent: "services", language: "fa", text: "خدمات ما شامل ... است", approved: true },
  { id: "svc-en", intent: "services", language: "en", text: "Our services include ...", approved: true },
  { id: "pend-fa", intent: "followup", language: "fa", text: "پیش‌نویس", approved: false },
];
const mk = (o: Partial<AgentConfig> = {}) => new ConversationSession({ operator: op, policy: DEFAULT_LANGUAGE_POLICY, kb, orgName: "ACME", ...o });
const say = (over: Partial<NluResult>): NluResult => ({ text: "x", intent: "services", confidence: 0.9, ...over });
const kinds = (a: ReturnType<ConversationSession["handle"]>) => a.map((x) => (x.type === "speak" ? x.kind : x.type));

test("greeting discloses the AI, uses the operator name and organisation; recording notice only when configured", () => {
  const a = mk().start();
  assert.equal(a.length, 1);
  assert.match((a[0] as any).text, /سارا.*ACME.*هوش مصنوعی/);
  const b = mk({ recordingNotice: { fa: "این مکالمه ضبط می‌شود." } }).start();
  assert.deepEqual(kinds(b), ["greeting", "recording_notice"]);
  const en = mk({ customerPreferredLanguage: "en" }).start();
  assert.match((en[0] as any).text, /Sara.*AI assistant/);
});

test("answers only from approved knowledge in the caller's language", () => {
  const s = mk();
  s.start();
  const a = s.handle(say({}));
  assert.deepEqual([a[0].type, (a[0] as any).answerId], ["speak", "svc-fa"]);
  assert.equal(s.summary().outcome, "resolved_by_ai");
  // a draft answer is never spoken
  const s2 = mk();
  s2.start();
  assert.deepEqual(kinds(s2.handle(say({ intent: "followup" }))), ["handoff_notice", "handoff"]);
});

test("sensitive topics and explicit requests go straight to a human", () => {
  for (const u of [say({ intent: "credit", confidence: 0.99 }), say({ wantsHuman: true })]) {
    const s = mk();
    s.start();
    const a = s.handle(u);
    assert.deepEqual(kinds(a), ["handoff_notice", "handoff"]);
    assert.equal(s.summary().outcome, "handed_to_human");
  }
  const s = mk();
  s.start();
  assert.equal((s.handle(say({ intent: "credit" })).at(-1) as any).reason, "sensitive topic");
});

test("misunderstanding: reprompt once, then hand over; success resets the counter", () => {
  const s = mk();
  s.start();
  assert.deepEqual(kinds(s.handle(say({ confidence: 0.2 }))), ["reprompt"]);
  assert.deepEqual(kinds(s.handle(say({}))), ["answer"]); // understood: counter reset
  assert.deepEqual(kinds(s.handle(say({ confidence: 0.2 }))), ["reprompt"]);
  assert.deepEqual(kinds(s.handle(say({ intent: null }))), ["handoff_notice", "handoff"]);
});

test("silence: reprompt, then hand over", () => {
  const s = mk();
  s.start();
  assert.deepEqual(kinds(s.handle(say({ text: "  " }))), ["reprompt"]);
  assert.equal((s.handle(say({ text: "" })).at(-1) as any).reason, "no input");
});

test("language switch needs confirmation when detection is uncertain, then answers in the new language", () => {
  const s = mk();
  s.start();
  const ask = s.handle(say({ language: { language: "en", confidence: 0.5 } }));
  assert.equal(ask[0].type === "speak" && ask[0].kind, "confirm_language");
  assert.match((ask[0] as any).text, /continue in English/);
  assert.equal(s.summary().language, "fa"); // not switched yet
  const a = s.handle(say({ confirmation: true, language: { language: "en", confidence: 0.9 } }));
  assert.equal((a[0] as any).answerId, "svc-en");
  assert.equal(s.summary().language, "en");
  // declining keeps the current language
  const s2 = mk();
  s2.start();
  s2.handle(say({ language: { language: "en", confidence: 0.5 } }));
  const b = s2.handle(say({ confirmation: false }));
  assert.equal((b[0] as any).answerId, "svc-fa");
});

test("a language the operator or the phrase table cannot handle -> human, never improvised speech", () => {
  const s = mk();
  s.start();
  const a = s.handle(say({ language: { language: "ru", confidence: 0.99 } }));
  assert.deepEqual(kinds(a), ["handoff_notice", "handoff"]);
  assert.match((a.at(-1) as any).reason, /unsupported language/);
  const arabic = mk({ operator: { ...op, languages: ["fa", "en", "ar"] }, policy: { ...DEFAULT_LANGUAGE_POLICY, supported: ["fa", "en", "ar"] } });
  arabic.start();
  const b = arabic.handle(say({ language: { language: "ar", confidence: 0.99 } })); // allowed by policy but no built-in phrases
  assert.equal(b.at(-1)?.type, "handoff");
});

test("turn limit and disabled operator", () => {
  const s = mk({ maxTurns: 2 });
  s.start();
  s.handle(say({})); s.handle(say({}));
  assert.equal((s.handle(say({})).at(-1) as any).reason, "max turns reached");
  assert.deepEqual(s.handle(say({})), []); // finished sessions ignore input
  const d = mk({ operator: { ...op, status: "disabled" } });
  assert.equal(d.start().at(-1)?.type, "handoff");
});

test("transcript and summary are complete", () => {
  const s = mk();
  s.start();
  s.handle(say({ text: "درباره خدمات بگویید" }));
  const sum = s.summary();
  assert.equal(sum.turns, 1);
  assert.deepEqual(sum.answerIds, ["svc-fa"]);
  assert.deepEqual(sum.transcript.map((t) => t.who), ["ai", "caller", "ai"]);
});

test("audioTurn wires STT -> NLU -> guard -> TTS; unconnected engines fail loudly", async () => {
  const s = mk();
  s.start();
  const r = await audioTurn({
    session: s, voiceId: "v1", language: "fa", audio: new Uint8Array([1]),
    stt: { transcribe: async () => ({ text: "خدمات", confidence: 0.9 }) },
    nlu: { classify: async () => ({ intent: "services", confidence: 0.95 }) },
    tts: { synthesize: async (text, lang, voice) => new TextEncoder().encode(`${lang}/${voice}/${text}`) },
  });
  assert.equal(r.spoken.length, 1);
  assert.match(new TextDecoder().decode(r.spoken[0].audio), /^fa\/v1\/خدمات ما/);
  await assert.rejects(audioTurn({ session: mk(), voiceId: "v", language: "fa", audio: new Uint8Array(), stt: notConnectedStt, nlu: { classify: async () => ({ intent: null, confidence: 0 }) }, tts: { synthesize: async () => new Uint8Array() } }), NotConnectedError);
});

import { bootApp } from "./helpers.ts";
test("simulator API: uses the stored policy and approved knowledge, sessions are private and flagged as simulation", async () => {
  const a = await bootApp();
  try {
    a.addUser("op1", "operator"); a.addUser("op2", "operator"); a.addUser("v1", "viewer");
    const admin = await a.as("root"), op1 = await a.as("op1"), op2 = await a.as("op2"), v = await a.as("v1");
    const e = (await (await admin("/api/kb", { method: "POST", body: JSON.stringify({ intent: "services", language: "fa", text: "پاسخ رسمی" }) })).json()).entry;
    await admin(`/api/kb/${e.id}/approve`, { method: "POST" });
    const post = (f: typeof op1, b: object) => f("/api/ai/sim", { method: "POST", body: JSON.stringify(b) });
    assert.equal((await post(v, {})).status, 403);
    const start = await (await post(op1, { operatorId: "ai-op-11" })).json();
    assert.equal(start.summary.simulation, true);
    assert.match(start.actions[0].text, /امیر.*هوش مصنوعی/); // operator 11 = Amir, discloses it is AI
    const turn = await (await post(op1, { sessionId: start.sessionId, utterance: { text: "خدمات؟", intent: "services", confidence: 0.9 } })).json();
    assert.equal(turn.actions[0].text, "پاسخ رسمی");
    assert.equal(turn.summary.outcome, "resolved_by_ai");
    assert.equal((await post(op2, { sessionId: start.sessionId, utterance: { text: "x", intent: null, confidence: 0.5 } })).status, 404); // not theirs
    assert.equal((await post(op1, { sessionId: start.sessionId, utterance: { text: "x", confidence: 7 } })).status, 400);
    const credit = await (await post(op1, { sessionId: start.sessionId, utterance: { text: "وام؟", intent: "credit", confidence: 0.99 } })).json();
    assert.equal(credit.actions.at(-1).type, "handoff");
    assert.equal(credit.summary.outcome, "handed_to_human");
  } finally { a.done(); }
});
