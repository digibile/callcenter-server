export class NovatelApiError extends Error {
    status;
    endpoint;
    constructor(status, endpoint, message) {
        super(`Novatel API ${status} at ${endpoint}: ${message}`);
        this.name = "NovatelApiError";
        this.status = status;
        this.endpoint = endpoint;
    }
}
const enc = encodeURIComponent;
const isRetriable = (status) => status === 429 || status >= 500;
// Only network errors, 429 and 5xx are retried; other 4xx (401/403/404) never are.
export class NovatelClient {
    baseUrl;
    token;
    tenant;
    timeoutMs;
    maxRetries;
    fetchImpl;
    constructor(cfg) {
        this.baseUrl = cfg.baseUrl.replace(/\/+$/, "");
        this.token = cfg.token;
        this.tenant = cfg.tenant;
        this.timeoutMs = cfg.timeoutMs ?? 15_000;
        this.maxRetries = cfg.maxRetries ?? 2;
        this.fetchImpl = cfg.fetchImpl ?? globalThis.fetch;
    }
    async request(method, path, body) {
        const url = `${this.baseUrl}${path}`;
        let last;
        for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
            try {
                const res = await this.fetchImpl(url, {
                    method,
                    headers: {
                        // The guide shows the raw token in Authorization (no "Bearer" prefix).
                        Authorization: this.token,
                        "Content-Type": "application/json",
                    },
                    body: body === undefined ? undefined : JSON.stringify(body),
                    signal: AbortSignal.timeout(this.timeoutMs),
                });
                if (res.ok)
                    return res;
                const err = new NovatelApiError(res.status, path, (await res.text().catch(() => "")).slice(0, 300));
                if (!isRetriable(res.status))
                    throw err;
                last = err;
            }
            catch (e) {
                if (e instanceof NovatelApiError && !isRetriable(e.status))
                    throw e;
                last = e;
            }
            if (attempt < this.maxRetries)
                await new Promise((r) => setTimeout(r, 200 * 2 ** attempt));
        }
        throw last;
    }
    async json(method, path, body) {
        return (await (await this.request(method, path, body)).json());
    }
    /** POST /cdr/api/v2/cdr/cdrLogs/{tenant}/{offset}. The response schema is undocumented, so unknown. */
    cdrLogs(filter, offset = 0) {
        return this.json("POST", `/cdr/api/v2/cdr/cdrLogs/${enc(this.tenant)}/${offset}`, filter);
    }
    /** POST /cdr/api/v2/cdr/cdrFullLogs/{tenant}/{offset} (advanced report). */
    cdrFullLogs(filter, offset = 0) {
        return this.json("POST", `/cdr/api/v2/cdr/cdrFullLogs/${enc(this.tenant)}/${offset}`, filter);
    }
    /** POST /cdr/api/v1/cdr/operator/stats */
    operatorStats(filter) {
        return this.json("POST", "/cdr/api/v1/cdr/operator/stats", filter);
    }
    /** POST /api/v1/cdr/canceled/noanswer/cumulative/{offset} (no /cdr prefix, per the guide). */
    missedCalls(filter, offset = 0) {
        return this.json("POST", `/api/v1/cdr/canceled/noanswer/cumulative/${offset}`, filter);
    }
    /** POST /ipbx/api/v1/click2dial/dial. The response format is undocumented, so raw text is returned. */
    async click2dial(req) {
        return (await this.request("POST", "/ipbx/api/v1/click2dial/dial", req)).text();
    }
    /** GET /ipbx/api/v1/download/{rec_path}. Returns the MP3 stream. Callers must enforce authorization and audit. */
    async downloadRecording(recPath) {
        const safePath = recPath.split("/").map((part) => {
            if (!part || part === "." || part === "..")
                throw new Error("invalid recording path");
            return enc(part);
        }).join("/");
        const res = await this.request("GET", `/ipbx/api/v1/download/${safePath}`);
        return { body: res.body, contentType: res.headers.get("content-type") ?? "audio/mpeg" };
    }
    /** GET /voice-mail. The official guide specifies this relative path on baseUrl_stage. */
    voicemailBoxes() {
        return this.json("GET", "/voice-mail");
    }
    /** GET /ipbx/api/v1/voice-mail/{voicemail_uuid}/message */
    voicemailMessages(voicemailUuid) {
        return this.json("GET", `/ipbx/api/v1/voice-mail/${enc(voicemailUuid)}/message`);
    }
}
/** Voicemail created_epoch can arrive as "1.780230272e+09". */
export function parseEpochSeconds(v) {
    return Math.round(Number(v));
}
