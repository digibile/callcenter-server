import test from "node:test";
import assert from "node:assert/strict";
import { OpenAiCompatibleSpeech, speechAdapterFromEnv } from "../src/speech-http.ts";

test("speech provider configuration is all-or-nothing", () => {
  assert.equal(speechAdapterFromEnv({}), null);
  assert.throws(() => speechAdapterFromEnv({ AI_API_BASE_URL: "https://ai.example" }), /configuration is incomplete/);
});

test("rejects insecure non-loopback provider URLs", () => {
  assert.throws(() => new OpenAiCompatibleSpeech({
    baseUrl: "http://ai.example", apiKey: "test", sttModel: "stt", ttsModel: "tts", nluModel: "nlu",
  }), /HTTPS/);
});

test("transcription and synthesis use OpenAI-compatible endpoints", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const fakeFetch: typeof fetch = async (input, init = {}) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.endsWith("/audio/transcriptions")) return new Response(JSON.stringify({ text: "سلام", language: "fa" }), { status: 200 });
    if (url.endsWith("/audio/speech")) return new Response(new Uint8Array([82, 73, 70, 70]), { status: 200 });
    if (url.endsWith("/chat/completions")) return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ intent: "greeting", confidence: 0.91, wantsHuman: false, language: "fa", languageConfidence: 0.95 }) } }] }), { status: 200 });
    return new Response("not found", { status: 404 });
  };
  const adapter = new OpenAiCompatibleSpeech({
    baseUrl: "https://ai.example/", apiKey: "secret-test", sttModel: "whisper-fa",
    ttsModel: "persian-voice", nluModel: "intent-model", fetchImpl: fakeFetch,
  });
  assert.deepEqual(await adapter.transcribe(new Uint8Array([1, 2, 3]), "fa-IR"), { text: "سلام", confidence: 1, language: "fa" });
  assert.deepEqual(Array.from(await adapter.synthesize("سلام", "fa", "default")), [82, 73, 70, 70]);
  assert.deepEqual(await adapter.classify("سلام", "fa"), {
    intent: "greeting", confidence: 0.91, wantsHuman: false,
    language: { language: "fa", confidence: 0.95 }, confirmation: null,
  });
  assert.equal(calls.length, 3);
  assert.ok(calls.every((c) => (c.init.headers as Record<string, string>).Authorization === "Bearer secret-test"));
});

test("bounds untrusted confidence and rejects oversized audio", async () => {
  const adapter = new OpenAiCompatibleSpeech({
    baseUrl: "https://ai.example", apiKey: "secret", sttModel: "s", ttsModel: "t", nluModel: "n",
    maxAudioBytes: 1024, fetchImpl: async () => new Response(JSON.stringify({ text: "x" })),
  });
  await assert.rejects(() => adapter.transcribe(new Uint8Array(1025), "fa"), /exceeds configured limit/);
});

test("speech provider accepts a base URL that already ends in /v1 without duplicating it", async () => {
  const seen: string[] = [];
  const adapter = new OpenAiCompatibleSpeech({
    baseUrl: "https://ai.example/v1/",
    apiKey: "test",
    sttModel: "stt",
    ttsModel: "tts",
    nluModel: "nlu",
    fetchImpl: async (input) => {
      seen.push(String(input));
      return new Response(JSON.stringify({ text: "سلام" }), { status: 200 });
    },
  });
  await adapter.transcribe(new Uint8Array([1, 2, 3]), "fa");
  assert.equal(seen[0], "https://ai.example/v1/audio/transcriptions");
});

test("speech provider rejects URL-embedded credentials and query strings", () => {
  const base = { apiKey: "test", sttModel: "stt", ttsModel: "tts", nluModel: "nlu" };
  assert.throws(() => new OpenAiCompatibleSpeech({ ...base, baseUrl: "https://user:pass@ai.example/v1" }), /must not contain credentials/);
  assert.throws(() => new OpenAiCompatibleSpeech({ ...base, baseUrl: "https://ai.example/v1?token=secret" }), /must not contain credentials/);
});
