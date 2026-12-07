import type {
  CdrFilter,
  Click2DialRequest,
  MissedCallFilter,
  MissedCallResponse,
  OperatorStatsFilter,
  VoicemailBox,
  VoicemailMessage,
} from "./types.ts";

export type ClientConfig = {
  baseUrl: string; // e.g. https://matama-net.ir
  token: string;
  tenant: string;
  timeoutMs?: number;
  maxRetries?: number;
  fetchImpl?: typeof fetch; // injectable for tests
};

export class NovatelApiError extends Error {
  status: number;
  endpoint: string;
  origin: string;
  contentType: string | null;
  requestId: string | null;
  constructor(status: number, endpoint: string, message: string, origin = "", contentType: string | null = null, requestId: string | null = null) {
    super(`Novatel API ${status} at ${endpoint}: ${message}`);
    this.name = "NovatelApiError";
    this.status = status;
    this.endpoint = endpoint;
    this.origin = origin;
    this.contentType = contentType;
    this.requestId = requestId;
  }
}

const enc = encodeURIComponent;
const isRetriable = (status: number) => status === 429 || status >= 500;

/**
 * Checks only the local JWT envelope before choosing a credential source.
 * This does not verify the signature; Matama remains the authority for that.
 */
export function isUsableJwtEnvelope(value: string | undefined, nowSeconds = Math.floor(Date.now() / 1000)): boolean {
  if (!value || value !== value.trim() || /\\s/.test(value)) return false;
  const parts = value.split(".");
  if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part))) return false;
  try {
    const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    if (!claims || typeof claims !== "object" || Array.isArray(claims)) return false;
    if (claims.exp !== undefined && (!Number.isFinite(Number(claims.exp)) || Number(claims.exp) <= nowSeconds)) return false;
    if (claims.nbf !== undefined && (!Number.isFinite(Number(claims.nbf)) || Number(claims.nbf) > nowSeconds)) return false;
    return true;
  } catch {
    return false;
  }
}

// Only network errors, 429 and 5xx are retried; other 4xx (401/403/404) never are.
export class NovatelClient {
  private baseUrl: string;
  private token: string;
  private tenant: string;
  private timeoutMs: number;
  private maxRetries: number;
  private fetchImpl: typeof fetch;

  constructor(cfg: ClientConfig) {
    this.baseUrl = cfg.baseUrl.replace(/\/+$/, "");
    this.token = cfg.token;
    this.tenant = cfg.tenant;
    this.timeoutMs = cfg.timeoutMs ?? 15_000;
    this.maxRetries = cfg.maxRetries ?? 2;
    this.fetchImpl = cfg.fetchImpl ?? globalThis.fetch;
  }

  private async request(method: "GET" | "POST", path: string, body?: unknown): Promise<Response> {
    const url = `${this.baseUrl}${path}`;
    let last: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        const res = await this.fetchImpl(url, {
          method,
          headers: {
            // Matama support confirmed the token is sent raw, without the Bearer scheme.
            Authorization: this.token,
            "Content-Type": "application/json",
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (res.ok) return res;
        // Keep upstream response bodies out of logs and UI: they can contain caller data or provider internals.
        const err = new NovatelApiError(
          res.status,
          path,
          `upstream returned HTTP ${res.status}`,
          new URL(url).origin,
          res.headers.get("content-type"),
          res.headers.get("x-request-id") ?? res.headers.get("request-id"),
        );
        if (!isRetriable(res.status)) throw err;
        last = err;
      } catch (e) {
        if (e instanceof NovatelApiError && !isRetriable(e.status)) {
          console.error("[matama-api] request rejected", JSON.stringify({
            method, origin: e.origin, endpoint: path, status: e.status,
            contentType: e.contentType, requestId: e.requestId, attempt: attempt + 1,
            tenantConfigured: Boolean(this.tenant),
          }));
          throw e;
        }
        last = e;
      }
      if (attempt < this.maxRetries) await new Promise((r) => setTimeout(r, 200 * 2 ** attempt));
    }
    console.error("[matama-api] request failed after retries", JSON.stringify({
      method,
      origin: last instanceof NovatelApiError ? last.origin : new URL(url).origin,
      endpoint: path,
      status: last instanceof NovatelApiError ? last.status : null,
      contentType: last instanceof NovatelApiError ? last.contentType : null,
      requestId: last instanceof NovatelApiError ? last.requestId : null,
      tenantConfigured: Boolean(this.tenant),
      errorName: last instanceof Error ? last.name : "UnknownError",
      attempts: this.maxRetries + 1,
    }));
    throw last;
  }

  private async json<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    return (await (await this.request(method, path, body)).json()) as T;
  }

  /** POST /cdr/api/v2/cdr/cdrLogs/{tenant}/{offset}. The response schema is undocumented, so unknown. */
  cdrLogs(filter: CdrFilter, offset = 0): Promise<unknown> {
    return this.json("POST", `/cdr/api/v2/cdr/cdrLogs/${enc(this.tenant)}/${offset}`, filter);
  }

  /** POST /cdr/api/v2/cdr/cdrFullLogs/{tenant}/{offset} (advanced report). */
  cdrFullLogs(filter: CdrFilter, offset = 0): Promise<unknown> {
    return this.json("POST", `/cdr/api/v2/cdr/cdrFullLogs/${enc(this.tenant)}/${offset}`, filter);
  }

  /** POST /cdr/api/v1/cdr/operator/stats */
  operatorStats(filter: OperatorStatsFilter): Promise<unknown> {
    return this.json("POST", "/cdr/api/v1/cdr/operator/stats", filter);
  }

  /** POST /api/v1/cdr/canceled/noanswer/cumulative/{offset}, exactly as documented (no /cdr prefix). */
  missedCalls(filter: MissedCallFilter, offset = 0): Promise<MissedCallResponse> {
    return this.json("POST", `/api/v1/cdr/canceled/noanswer/cumulative/${offset}`, filter);
  }

  /** POST /ipbx/api/v1/click2dial/dial. The response format is undocumented, so raw text is returned. */
  async click2dial(req: Click2DialRequest): Promise<string> {
    return (await this.request("POST", "/ipbx/api/v1/click2dial/dial", req)).text();
  }

  /** GET /ipbx/api/v1/download/{rec_path}. Returns the MP3 stream. Callers must enforce authorization and audit. */
  async downloadRecording(recPath: string): Promise<{ body: ReadableStream<Uint8Array> | null; contentType: string }> {
    const safePath = recPath.split("/").map((part) => {
      if (!part || part === "." || part === "..") throw new Error("invalid recording path");
      return enc(part);
    }).join("/");
    const res = await this.request("GET", `/ipbx/api/v1/download/${safePath}`);
    return { body: res.body, contentType: res.headers.get("content-type") ?? "audio/mpeg" };
  }

  /** GET /voice-mail. The official guide specifies this relative path on baseUrl_stage. */
  voicemailBoxes(): Promise<VoicemailBox[]> {
    return this.json("GET", "/voice-mail");
  }

  /** GET /ipbx/api/v1/voice-mail/{voicemail_uuid}/message */
  voicemailMessages(voicemailUuid: string): Promise<VoicemailMessage[]> {
    return this.json("GET", `/ipbx/api/v1/voice-mail/${enc(voicemailUuid)}/message`);
  }
}

/** Voicemail created_epoch can arrive as "1.780230272e+09". */
export function parseEpochSeconds(v: string | number): number {
  return Math.round(Number(v));
}
