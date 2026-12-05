import WebSocket from "ws";
import { AsteriskMediaSocket, type AsteriskSocketLike } from "./asterisk-media.ts";

type FetchLike = typeof fetch;
type WsFactory = (url: string, options: { headers: Record<string, string> }) => AsteriskSocketLike;
type AriChannel = { id: string; name?: string; caller?: { number?: string }; dialplan?: { exten?: string } };

export type AsteriskAriConfig = {
  baseUrl: string;
  username: string;
  password: string;
  appName: string;
  requestTimeoutMs?: number;
};

function normalizeBase(value: string): URL {
  const url = new URL(value);
  const local = ["127.0.0.1", "localhost", "::1"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new Error("Asterisk ARI must use HTTPS unless it is bound to loopback");
  }
  if (url.username || url.password || url.search || url.hash) throw new Error("Asterisk ARI URL must not contain credentials, query, or fragment");
  url.pathname = url.pathname.replace(/\/$/, "");
  if (!url.pathname.endsWith("/ari")) url.pathname += "/ari";
  return url;
}

/** Minimal authenticated ARI REST + event/media WebSocket client. It never changes dialplan routes. */
export class AsteriskAriClient {
  private readonly config: AsteriskAriConfig;
  private readonly fetchImpl: FetchLike;
  private readonly wsFactory: WsFactory;
  private readonly apiBase: URL;
  private readonly authHeader: string;
  private readonly timeoutMs: number;

  constructor(config: AsteriskAriConfig, deps: { fetchImpl?: FetchLike; wsFactory?: WsFactory } = {}) {
    this.config = config;
    this.apiBase = normalizeBase(config.baseUrl);
    if (!config.username.trim() || !config.password || !config.appName.trim()) throw new Error("Asterisk ARI username, password and app name are required");
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.wsFactory = deps.wsFactory ?? ((url, options) => new WebSocket(url, options) as unknown as AsteriskSocketLike);
    this.authHeader = "Basic " + Buffer.from(config.username + ":" + config.password).toString("base64");
    this.timeoutMs = config.requestTimeoutMs ?? 10000;
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 1000 || this.timeoutMs > 60000) throw new Error("ARI request timeout must be between 1000 and 60000 ms");
  }

  async getAsteriskVersion(): Promise<string> {
    const info = await this.request("GET", "asterisk/info") as { system?: { version?: unknown } };
    if (typeof info.system?.version !== "string") throw new Error("Asterisk ARI did not return a system version");
    return info.system.version;
  }

  async answerChannel(channelId: string): Promise<void> {
    await this.request("POST", `channels/${encodeURIComponent(channelId)}/answer`);
  }
  async hangupChannel(channelId: string): Promise<void> {
    await this.request("DELETE", `channels/${encodeURIComponent(channelId)}`, undefined, true);
  }
  async createMixingBridge(bridgeId: string): Promise<void> {
    await this.request("POST", "bridges", { type: "mixing,proxy_media", bridgeId });
  }
  async addChannelsToBridge(bridgeId: string, channelIds: string[]): Promise<void> {
    if (!channelIds.length || channelIds.length > 10) throw new Error("Bridge requires 1 to 10 channels");
    await this.request("POST", `bridges/${encodeURIComponent(bridgeId)}/addChannel`, { channel: channelIds.join(",") });
  }
  async destroyBridge(bridgeId: string): Promise<void> {
    await this.request("DELETE", `bridges/${encodeURIComponent(bridgeId)}`, undefined, true);
  }
  async createWebSocketExternalMedia(): Promise<AriChannel> {
    return await this.request("POST", "channels/externalMedia", {
      app: this.config.appName,
      external_host: "INCOMING",
      connection_type: "server",
      transport: "websocket",
      encapsulation: "none",
      format: "ulaw",
      direction: "both",
    }) as AriChannel;
  }
  async getMediaConnectionId(channelId: string): Promise<string> {
    const result = await this.request("GET", `channels/${encodeURIComponent(channelId)}/variable`, { variable: "MEDIA_WEBSOCKET_CONNECTION_ID" }) as { value?: unknown };
    if (typeof result.value !== "string" || !/^[0-9a-f-]{20,64}$/i.test(result.value)) throw new Error("Asterisk did not return a valid media WebSocket connection id");
    return result.value;
  }
  async continueChannel(channelId: string, context: string, extension: string, priority = 1): Promise<void> {
    if (!/^[A-Za-z0-9_.-]{1,80}$/.test(context) || !/^[A-Za-z0-9_*#.-]{1,80}$/.test(extension) || !Number.isInteger(priority) || priority < 1 || priority > 1000) {
      throw new Error("Invalid human handoff dialplan target");
    }
    await this.request("POST", `channels/${encodeURIComponent(channelId)}/continue`, { context, extension, priority: String(priority) });
  }

  async connectMedia(connectionId: string, onUtterance: (audio: Uint8Array) => void): Promise<AsteriskMediaSocket> {
    if (!/^[0-9a-f-]{20,64}$/i.test(connectionId)) throw new Error("Invalid media connection id");
    const httpBase = new URL(this.apiBase);
    const protocol = httpBase.protocol === "https:" ? "wss:" : "ws:";
    const socketUrl = `${protocol}//${httpBase.host}/media/${encodeURIComponent(connectionId)}`;
    const socket = this.wsFactory(socketUrl, { headers: { Authorization: this.authHeader } });
    const media = new AsteriskMediaSocket(socket, onUtterance);
    try { await media.waitUntilReady(); return media; }
    catch (error) { media.close(); throw error; }
  }

  openEvents(onEvent: (event: Record<string, unknown>) => void): Promise<AsteriskSocketLike> {
    const httpBase = new URL(this.apiBase);
    const protocol = httpBase.protocol === "https:" ? "wss:" : "ws:";
    const socketUrl = `${protocol}//${httpBase.host}${this.apiBase.pathname}/events?app=${encodeURIComponent(this.config.appName)}&subscribeAll=false`;
    const socket = this.wsFactory(socketUrl, { headers: { Authorization: this.authHeader } });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { socket.close(); reject(new Error("Asterisk ARI event WebSocket connection timed out")); }, 10000);
      socket.on("open", () => { clearTimeout(timer); resolve(socket); });
      socket.on("message", (raw, isBinary) => {
        if (isBinary) return;
        try {
          const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw as Uint8Array);
          const event = JSON.parse(text);
          if (event && typeof event === "object" && !Array.isArray(event)) onEvent(event as Record<string, unknown>);
        } catch { /* malformed event frames are ignored; no payload is logged */ }
      });
      socket.on("error", () => { clearTimeout(timer); reject(new Error("Asterisk ARI event WebSocket error")); });
      socket.on("close", () => { clearTimeout(timer); reject(new Error("Asterisk ARI event WebSocket closed before connecting")); });
    });
  }

  private async request(method: string, path: string, query?: Record<string, string>, allowNotFound = false): Promise<unknown> {
    const url = new URL(path, this.apiBase.href.replace(/\/$/, "") + "/");
    for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value);
    const response = await this.fetchImpl(url, {
      method,
      headers: { Authorization: this.authHeader, Accept: "application/json" },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (allowNotFound && response.status === 404) return undefined;
    if (!response.ok) throw new Error(`Asterisk ARI returned HTTP ${response.status} for ${method} ${path}`);
    if (response.status === 204) return undefined;
    const type = response.headers.get("content-type") ?? "";
    if (!type.includes("json")) return undefined;
    return await response.json() as unknown;
  }
}

/** chan_websocket media is available from these maintained Asterisk release lines. */
export function supportsAsteriskWebSocketMedia(version: string): boolean {
  const match = version.match(/(?:^|[^0-9])(\d+)\.(\d+)\.(\d+)/);
  if (!match) return false;
  const major = Number(match[1]), minor = Number(match[2]);
  if (major > 23) return true;
  if (major === 23) return true;
  if (major === 22) return minor >= 6;
  if (major === 21) return minor >= 11;
  if (major === 20) return minor >= 16;
  return false;
}
