import type { NluAdapter } from "./agent.ts";
import type { SttAdapter, TtsAdapter } from "./ai.ts";

type FetchLike = typeof fetch;

export type OpenAiSpeechConfig = {
  baseUrl: string;
  apiKey: string;
  sttModel: string;
  ttsModel: string;
  nluModel: string;
  timeoutMs?: number;
  maxAudioBytes?: number;
  fetchImpl?: FetchLike;
};

function required(value: string | undefined, name: string): string {
  const v = value?.trim();
  if (!v) throw new Error(`${name} is required`);
  return v;
}

function safeBaseUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost", "::1"].includes(url.hostname))) {
    throw new Error("Speech API must use HTTPS unless it is on loopback");
  }
  if (url.username || url.password || url.search || url.hash) throw new Error("Speech API URL must not contain credentials, query, or fragment");
  return url.toString().replace(/\/$/, "").replace(/\/v1$/i, "");
}

async function request(fetchImpl: FetchLike, url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) {
    // Do not echo provider response bodies: they can contain sensitive request metadata.
    throw new Error(`Speech provider returned HTTP ${response.status}`);
  }
  return response;
}

/** OpenAI-compatible speech and NLU adapter. It is opt-in and never enables call routing itself. */
export class OpenAiCompatibleSpeech implements SttAdapter, TtsAdapter, NluAdapter {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly maxAudioBytes: number;
  private readonly fetchImpl: FetchLike;
  private readonly config: OpenAiSpeechConfig;

  constructor(config: OpenAiSpeechConfig) {
    this.config = config;
    this.baseUrl = safeBaseUrl(required(config.baseUrl, "AI_API_BASE_URL"));
    this.apiKey = required(config.apiKey, "AI_API_KEY");
    required(config.sttModel, "AI_STT_MODEL");
    required(config.ttsModel, "AI_TTS_MODEL");
    required(config.nluModel, "AI_NLU_MODEL");
    this.timeoutMs = config.timeoutMs ?? 30_000;
    this.maxAudioBytes = config.maxAudioBytes ?? 12 * 1024 * 1024;
    this.fetchImpl = config.fetchImpl ?? fetch;
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 1000 || this.timeoutMs > 120_000) throw new Error("AI timeout must be between 1000 and 120000 ms");
    if (!Number.isInteger(this.maxAudioBytes) || this.maxAudioBytes < 1024 || this.maxAudioBytes > 25 * 1024 * 1024) throw new Error("AI audio limit must be between 1 KB and 25 MB");
  }

  private headers(extra: Record<string, string> = {}) {
    return { Authorization: `Bearer ${this.apiKey}`, ...extra };
  }

  async transcribe(audio: Uint8Array, language: string): Promise<{ text: string; confidence: number; language?: string }> {
    if (!audio.byteLength || audio.byteLength > this.maxAudioBytes) throw new Error("Input audio is empty or exceeds configured limit");
    const form = new FormData();
    form.set("file", new Blob([audio.slice().buffer as ArrayBuffer], { type: "audio/wav" }), "call.wav");
    form.set("model", this.config.sttModel);
    form.set("language", language.split(/[-_]/)[0]);
    form.set("response_format", "json");
    const response = await request(this.fetchImpl, `${this.baseUrl}/v1/audio/transcriptions`, {
      method: "POST", headers: this.headers(), body: form,
    }, this.timeoutMs);
    const data = await response.json() as { text?: unknown; language?: unknown };
    if (typeof data.text !== "string") throw new Error("Speech provider returned an invalid transcription");
    return { text: data.text, confidence: 1, ...(typeof data.language === "string" ? { language: data.language } : {}) };
  }

  async synthesize(text: string, _language: string, voiceId: string): Promise<Uint8Array> {
    if (!text.trim() || text.length > 6000) throw new Error("TTS text is empty or too long");
    const response = await request(this.fetchImpl, `${this.baseUrl}/v1/audio/speech`, {
      method: "POST",
      headers: this.headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({ model: this.config.ttsModel, input: text, voice: voiceId, response_format: "wav" }),
    }, this.timeoutMs);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (!bytes.byteLength || bytes.byteLength > this.maxAudioBytes) throw new Error("Speech provider returned empty or oversized audio");
    return bytes;
  }

  async classify(text: string, language: string): Promise<{ intent: string | null; confidence: number; wantsHuman?: boolean; language?: { language: string; confidence: number }; confirmation?: boolean | null }> {
    const response = await request(this.fetchImpl, `${this.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: this.headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        model: this.config.nluModel,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: "Classify the caller utterance. Return only JSON with keys intent (string|null), confidence (0..1), wantsHuman (boolean), language (string|null), languageConfidence (0..1), confirmation (boolean|null). Do not answer the caller. Use short stable intent identifiers. If uncertain, use null intent and low confidence." },
          { role: "user", content: JSON.stringify({ language, text }) },
        ],
      }),
    }, this.timeoutMs);
    const data = await response.json() as { choices?: { message?: { content?: unknown } }[] };
    const content = data.choices?.[0]?.message?.content;
    if (typeof content !== "string") throw new Error("NLU provider returned an invalid response");
    let parsed: Record<string, unknown>;
    try { parsed = JSON.parse(content) as Record<string, unknown>; } catch { throw new Error("NLU provider returned invalid JSON"); }
    const confidence = typeof parsed.confidence === "number" && Number.isFinite(parsed.confidence) ? Math.max(0, Math.min(1, parsed.confidence)) : 0;
    const detectedLanguage = typeof parsed.language === "string" ? parsed.language : null;
    const languageConfidence = typeof parsed.languageConfidence === "number" && Number.isFinite(parsed.languageConfidence) ? Math.max(0, Math.min(1, parsed.languageConfidence)) : 0;
    return {
      intent: typeof parsed.intent === "string" ? parsed.intent.slice(0, 80) : null,
      confidence,
      wantsHuman: parsed.wantsHuman === true,
      ...(detectedLanguage ? { language: { language: detectedLanguage.slice(0, 16), confidence: languageConfidence } } : {}),
      confirmation: typeof parsed.confirmation === "boolean" ? parsed.confirmation : null,
    };
  }
}

export function speechAdapterFromEnv(env: NodeJS.ProcessEnv = process.env): OpenAiCompatibleSpeech | null {
  const values = [env.AI_API_BASE_URL, env.AI_API_KEY, env.AI_STT_MODEL, env.AI_TTS_MODEL, env.AI_NLU_MODEL];
  if (values.every((v) => !v?.trim())) return null;
  if (values.some((v) => !v?.trim())) throw new Error("AI speech configuration is incomplete; configure base URL, API key, STT, TTS and NLU models together");
  return new OpenAiCompatibleSpeech({
    baseUrl: env.AI_API_BASE_URL!, apiKey: env.AI_API_KEY!,
    sttModel: env.AI_STT_MODEL!, ttsModel: env.AI_TTS_MODEL!, nluModel: env.AI_NLU_MODEL!,
    timeoutMs: env.AI_TIMEOUT_MS ? Number(env.AI_TIMEOUT_MS) : undefined,
    maxAudioBytes: env.AI_MAX_AUDIO_BYTES ? Number(env.AI_MAX_AUDIO_BYTES) : undefined,
  });
}
