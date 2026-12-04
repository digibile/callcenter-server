import type { SttAdapter, TtsAdapter } from "./ai.ts";

// Generic HTTP adapters: they let any speech engine that exposes a REST endpoint (a self-hosted model server
// or a vendor API) plug into the conversation engine. Request/response shapes are configurable because
// engines differ; nothing here is specific to one provider.

type Common = { url: string; headers?: Record<string, string>; timeoutMs?: number; fetchImpl?: typeof fetch };

export type HttpSttConfig = Common & {
  mode: "octet" | "multipart"; // raw audio body, or multipart/form-data
  fileField?: string; // multipart: name of the audio field (default "file")
  extraFields?: Record<string, string>; // multipart: e.g. { model: "..." }
  languageParam?: string; // query/form parameter that carries the language (default "language"; "" = do not send)
  textPath?: string; // dot path of the transcript in the JSON response (default "text")
  confidencePath?: string; // optional dot path of a 0-1 confidence
};

const pick = (obj: unknown, path: string): unknown => path.split(".").reduce<any>((o, k) => (o == null ? undefined : o[k]), obj);

export class HttpSttAdapter implements SttAdapter {
  private c: HttpSttConfig;
  constructor(c: HttpSttConfig) { this.c = c; }
  async transcribe(audio: Uint8Array, language: string) {
    const c = this.c, f = c.fetchImpl ?? fetch, lp = c.languageParam ?? "language";
    let url = c.url, body: BodyInit, headers = { ...(c.headers ?? {}) };
    if (c.mode === "multipart") {
      const fd = new FormData();
      fd.append(c.fileField ?? "file", new Blob([new Uint8Array(audio).buffer], { type: "audio/wav" }), "audio.wav");
      for (const [k, v] of Object.entries(c.extraFields ?? {})) fd.append(k, v);
      if (lp) fd.append(lp, language);
      body = fd;
    } else {
      if (lp) url += (url.includes("?") ? "&" : "?") + `${encodeURIComponent(lp)}=${encodeURIComponent(language)}`;
      body = audio as unknown as BodyInit;
      headers = { "Content-Type": "audio/wav", ...headers };
    }
    const res = await f(url, { method: "POST", headers, body, signal: AbortSignal.timeout(c.timeoutMs ?? 20_000) });
    if (!res.ok) throw new Error(`STT engine answered HTTP ${res.status}`);
    const j = await res.json();
    const text = pick(j, c.textPath ?? "text");
    if (typeof text !== "string") throw new Error(`STT response has no text at "${c.textPath ?? "text"}"`);
    const conf = c.confidencePath ? Number(pick(j, c.confidencePath)) : NaN;
    // an engine that reports no confidence is treated as 0.8: the conversation engine still hands over on misunderstanding
    return { text, confidence: Number.isFinite(conf) ? Math.max(0, Math.min(1, conf)) : 0.8 };
  }
}

export type HttpTtsConfig = Common & {
  /** Builds the JSON request body for one utterance. Default: { text, language, voice }. */
  buildBody?: (text: string, language: string, voiceId: string) => unknown;
};

/** Expects the response body to be a WAV file (16-bit PCM). Engines that return other formats need a small wrapper service. */
export class HttpTtsAdapter implements TtsAdapter {
  private c: HttpTtsConfig;
  constructor(c: HttpTtsConfig) { this.c = c; }
  async synthesize(text: string, language: string, voiceId: string) {
    const c = this.c, f = c.fetchImpl ?? fetch;
    const body = c.buildBody ? c.buildBody(text, language, voiceId) : { text, language, voice: voiceId };
    const res = await f(c.url, { method: "POST", headers: { "Content-Type": "application/json", ...(c.headers ?? {}) }, body: JSON.stringify(body), signal: AbortSignal.timeout(c.timeoutMs ?? 30_000) });
    if (!res.ok) throw new Error(`TTS engine answered HTTP ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }
}
