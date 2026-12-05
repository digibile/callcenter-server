import test from "node:test";
import assert from "node:assert/strict";
import { decodeUlawByte, encodeUlawSample, pcmWavToUlaw, ulawToPcmWav } from "../src/voice-codec.ts";
import { AgentTelephonyConversation } from "../src/agent-telephony.ts";
import { ConversationSession } from "../src/agent.ts";
import { AI_OPERATOR_SEED } from "../src/operators.ts";

test("G.711 mu-law encode/decode remains bounded and round-trips common samples", () => {
  for (const value of [-30000, -12000, -1000, 0, 1000, 12000, 30000]) {
    const encoded = encodeUlawSample(value);
    const decoded = decodeUlawByte(encoded);
    assert.ok(decoded >= -32768 && decoded <= 32767);
    assert.ok(Math.abs(decoded - value) < 5000);
  }
});

test("mu-law audio is wrapped as valid 8 kHz PCM16 WAV and converted back", () => {
  const source = new Uint8Array(160).fill(0xff);
  const wav = ulawToPcmWav(source);
  assert.equal(new TextDecoder().decode(wav.subarray(0, 4)), "RIFF");
  assert.equal(new DataView(wav.buffer).getUint32(24, true), 8000);
  assert.equal(pcmWavToUlaw(wav).length, source.length);
});

function makeSession(wantsHuman = false) {
  return new ConversationSession({
    operator: { ...AI_OPERATOR_SEED[0], status: "active" },
    policy: { default: "fa", supported: ["fa"], confirmBelow: 0.8 },
    kb: [{ id: "hello", intent: "greeting", language: "fa", text: "سلام، خوش آمدید", approved: true }],
    orgName: "آزمایش",
  });
}

test("agent adapter speaks a Persian greeting and processes audio through injected adapters", async () => {
  const seen: Uint8Array[] = [];
  const wavReply = ulawToPcmWav(new Uint8Array(160).fill(0xff));
  const adapter = new AgentTelephonyConversation({
    session: makeSession(),
    stt: { transcribe: async audio => { seen.push(audio); return { text: "سلام", confidence: 1, language: "fa" }; } },
    nlu: { classify: async () => ({ intent: "greeting", confidence: 0.95 }) },
    tts: { synthesize: async () => wavReply },
    voiceId: "fa-test",
    language: "fa",
  });
  const call = { id: "c1", caller: null, destination: null, receivedAt: new Date(0).toISOString() };
  const greeting = await adapter.greeting(call);
  assert.equal(greeting.length, 160);
  const turn = await adapter.processUtterance(call, new Uint8Array(160).fill(0xff));
  assert.equal(turn.type, "speak");
  assert.equal(seen.length, 1);
  assert.equal(new TextDecoder().decode(seen[0].subarray(0, 4)), "RIFF");
});

test("agent adapter includes synthesized handoff notice before transfer", async () => {
  const wavReply = ulawToPcmWav(new Uint8Array(160).fill(0xff));
  const adapter = new AgentTelephonyConversation({
    session: makeSession(),
    stt: { transcribe: async () => ({ text: "اپراتور انسانی", confidence: 1 }) },
    nlu: { classify: async () => ({ intent: null, confidence: 0, wantsHuman: true }) },
    tts: { synthesize: async () => wavReply },
    voiceId: "fa-test",
    language: "fa",
  });
  const result = await adapter.processUtterance({ id: "c2", caller: null, destination: null, receivedAt: new Date(0).toISOString() }, new Uint8Array(160).fill(0xff));
  assert.equal(result.type, "handoff");
  if (result.type === "handoff") assert.ok(result.audio?.length);
});
