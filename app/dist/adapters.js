const pick = (obj, path) => path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);
export class HttpSttAdapter {
    c;
    constructor(c) { this.c = c; }
    async transcribe(audio, language) {
        const c = this.c, f = c.fetchImpl ?? fetch, lp = c.languageParam ?? "language";
        let url = c.url, body, headers = { ...(c.headers ?? {}) };
        if (c.mode === "multipart") {
            const fd = new FormData();
            fd.append(c.fileField ?? "file", new Blob([audio], { type: "audio/wav" }), "audio.wav");
            for (const [k, v] of Object.entries(c.extraFields ?? {}))
                fd.append(k, v);
            if (lp)
                fd.append(lp, language);
            body = fd;
        }
        else {
            if (lp)
                url += (url.includes("?") ? "&" : "?") + `${encodeURIComponent(lp)}=${encodeURIComponent(language)}`;
            body = audio;
            headers = { "Content-Type": "audio/wav", ...headers };
        }
        const res = await f(url, { method: "POST", headers, body, signal: AbortSignal.timeout(c.timeoutMs ?? 20_000) });
        if (!res.ok)
            throw new Error(`STT engine answered HTTP ${res.status}`);
        const j = await res.json();
        const text = pick(j, c.textPath ?? "text");
        if (typeof text !== "string")
            throw new Error(`STT response has no text at "${c.textPath ?? "text"}"`);
        const conf = c.confidencePath ? Number(pick(j, c.confidencePath)) : NaN;
        // an engine that reports no confidence is treated as 0.8: the conversation engine still hands over on misunderstanding
        return { text, confidence: Number.isFinite(conf) ? Math.max(0, Math.min(1, conf)) : 0.8 };
    }
}
/** Expects the response body to be a WAV file (16-bit PCM). Engines that return other formats need a small wrapper service. */
export class HttpTtsAdapter {
    c;
    constructor(c) { this.c = c; }
    async synthesize(text, language, voiceId) {
        const c = this.c, f = c.fetchImpl ?? fetch;
        const body = c.buildBody ? c.buildBody(text, language, voiceId) : { text, language, voice: voiceId };
        const res = await f(c.url, { method: "POST", headers: { "Content-Type": "application/json", ...(c.headers ?? {}) }, body: JSON.stringify(body), signal: AbortSignal.timeout(c.timeoutMs ?? 30_000) });
        if (!res.ok)
            throw new Error(`TTS engine answered HTTP ${res.status}`);
        return new Uint8Array(await res.arrayBuffer());
    }
}
