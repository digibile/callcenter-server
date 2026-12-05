import { randomUUID } from "node:crypto";
import { decodeUlawByte } from "./voice-codec.ts";

export type AsteriskMediaEvent = {
  event?: string; format?: string; optimal_frame_size?: number; ptime?: number;
  correlation_id?: string; channel_id?: string;
};
export interface AsteriskSocketLike {
  readyState: number;
  on(event: string, listener: (...args: any[]) => void): this;
  send(data: string | Uint8Array, callback?: (error?: Error) => void): void;
  close(): void;
}
function join(parts: Uint8Array[]): Uint8Array {
  const size = parts.reduce((sum, part) => sum + part.length, 0), out = new Uint8Array(size);
  let offset = 0; for (const part of parts) { out.set(part, offset); offset += part.length; } return out;
}
function asBytes(data: unknown): Uint8Array {
  if (data instanceof Uint8Array) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (Array.isArray(data)) return join(data.map((part) => asBytes(part)));
  throw new Error("Unsupported Asterisk media frame");
}
function parseTextEvent(text: string): AsteriskMediaEvent {
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) {
    try {
      const p = JSON.parse(trimmed) as Record<string, unknown>;
      return {
        event: typeof p.event === "string" ? p.event : undefined,
        format: typeof p.format === "string" ? p.format : undefined,
        optimal_frame_size: typeof p.optimal_frame_size === "number" ? p.optimal_frame_size : undefined,
        ptime: typeof p.ptime === "number" ? p.ptime : undefined,
        correlation_id: typeof p.correlation_id === "string" ? p.correlation_id : undefined,
        channel_id: typeof p.channel_id === "string" ? p.channel_id : undefined,
      };
    } catch { throw new Error("Asterisk sent an invalid media control message"); }
  }
  const [event, ...tokens] = trimmed.split(/\s+/), fields: Record<string, string> = {};
  for (const token of tokens) { const i = token.indexOf(":"); if (i > 0) fields[token.slice(0, i)] = token.slice(i + 1); }
  return {
    event, format: fields.format,
    optimal_frame_size: fields.optimal_frame_size ? Number(fields.optimal_frame_size) : undefined,
    ptime: fields.ptime ? Number(fields.ptime) : undefined,
    correlation_id: fields.correlation_id ?? tokens.find((x) => x.includes("-")),
    channel_id: fields.channel_id,
  };
}

/** VAD for 8 kHz, 20 ms G.711 mu-law frames. */
export class UlawVoiceActivityDetector {
  private carry = new Uint8Array(0);
  private preRoll: Uint8Array[] = [];
  private active: Uint8Array[] = [];
  private silentFrames = 0;
  private speechFrames = 0;
  private paused = false;
  private readonly frameBytes = 160;
  private readonly preRollFrames: number;
  private readonly minSpeechFrames: number;
  private readonly trailingSilenceFrames: number;
  private readonly maxSpeechFrames: number;
  private readonly rmsThreshold: number;
  private readonly onUtterance: (audio: Uint8Array) => void;

  constructor(
    onUtterance: (audio: Uint8Array) => void,
    options: { rmsThreshold?: number; preRollMs?: number; minSpeechMs?: number; trailingSilenceMs?: number; maxSpeechMs?: number } = {},
  ) {
    this.onUtterance = onUtterance;
    this.rmsThreshold = options.rmsThreshold ?? 420;
    this.preRollFrames = Math.max(0, Math.min(20, Math.ceil((options.preRollMs ?? 160) / 20)));
    this.minSpeechFrames = Math.max(1, Math.min(100, Math.ceil((options.minSpeechMs ?? 220) / 20)));
    this.trailingSilenceFrames = Math.max(5, Math.min(100, Math.ceil((options.trailingSilenceMs ?? 500) / 20)));
    this.maxSpeechFrames = Math.max(50, Math.min(750, Math.ceil((options.maxSpeechMs ?? 12000) / 20)));
  }
  setPaused(paused: boolean): void { this.paused = paused; if (paused) this.reset(); }
  push(chunk: Uint8Array): void {
    if (this.paused || !chunk.length) return;
    if (chunk.length > 64 * 1024) throw new Error("Asterisk media frame chunk exceeds 64 KB");
    const combined = new Uint8Array(this.carry.length + chunk.length);
    combined.set(this.carry); combined.set(chunk, this.carry.length);
    let offset = 0;
    while (offset + this.frameBytes <= combined.length) {
      this.processFrame(combined.slice(offset, offset + this.frameBytes)); offset += this.frameBytes;
    }
    this.carry = combined.slice(offset);
  }
  reset(): void {
    this.carry = new Uint8Array(0); this.preRoll = []; this.active = [];
    this.silentFrames = 0; this.speechFrames = 0;
  }
  private isSpeech(frame: Uint8Array): boolean {
    let squareSum = 0;
    for (const byte of frame) { const sample = decodeUlawByte(byte); squareSum += sample * sample; }
    return Math.sqrt(squareSum / frame.length) >= this.rmsThreshold;
  }
  private processFrame(frame: Uint8Array): void {
    const speech = this.isSpeech(frame);
    if (!this.active.length) {
      this.preRoll.push(frame); if (this.preRoll.length > this.preRollFrames) this.preRoll.shift();
      if (!speech) return;
      this.active = [...this.preRoll]; this.speechFrames = 1; this.silentFrames = 0; return;
    }
    this.active.push(frame);
    if (speech) { this.speechFrames++; this.silentFrames = 0; } else this.silentFrames++;
    if (this.speechFrames >= this.maxSpeechFrames) this.emit(this.active);
    else if (this.silentFrames >= this.trailingSilenceFrames) {
      const keep = Math.min(5, this.silentFrames);
      this.emit(this.active.slice(0, Math.max(0, this.active.length - this.silentFrames + keep)));
    }
  }
  private emit(frames: Uint8Array[]): void {
    if (this.speechFrames >= this.minSpeechFrames && frames.length) this.onUtterance(join(frames));
    this.reset();
  }
}

/** Client-side adapter for Asterisk chan_websocket media using raw ulaw binary frames. */
export class AsteriskMediaSocket {
  private started = false;
  private closed = false;
  private frameSize = 160;
  private canSend = true;
  private manualInputPaused = false;
  private playbackPaused = false;
  private pendingCompletions = new Map<string, { resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private readyResolve!: () => void;
  private readyReject!: (error: Error) => void;
  private readonly ready: Promise<void>;
  private sendQueue: Promise<void> = Promise.resolve();
  private readonly vad: UlawVoiceActivityDetector;
  private failureHandler?: (error: Error) => void;
  private readonly socket: AsteriskSocketLike;
  private readonly options: { readyTimeoutMs?: number; completionTimeoutMs?: number; maxOutputMs?: number };
  constructor(
    socket: AsteriskSocketLike,
    onUtterance: (audio: Uint8Array) => void,
    options: { readyTimeoutMs?: number; completionTimeoutMs?: number; maxOutputMs?: number } = {},
  ) {
    this.socket = socket;
    this.options = options;
    this.ready = new Promise<void>((resolve, reject) => { this.readyResolve = resolve; this.readyReject = reject; });
    this.vad = new UlawVoiceActivityDetector(onUtterance);
    socket.on("message", (data, isBinary) => this.handleMessage(data, isBinary));
    socket.on("error", () => this.fail(new Error("Asterisk media WebSocket error")));
    socket.on("close", () => this.fail(new Error("Asterisk media WebSocket closed")));
    const timer = setTimeout(() => this.fail(new Error("Asterisk MEDIA_START timed out")), options.readyTimeoutMs ?? 10000);
    this.ready.then(() => clearTimeout(timer), () => clearTimeout(timer));
  }
  async waitUntilReady(): Promise<void> { await this.ready; }
  setFailureHandler(handler: (error: Error) => void): void {
    this.failureHandler = handler;
    if (this.closed) handler(new Error("Asterisk media WebSocket is already closed"));
  }
  pauseInput(paused: boolean): void {
    this.manualInputPaused = paused;
    this.vad.setPaused(this.closed || this.manualInputPaused || this.playbackPaused);
  }
  async sendAudio(audio: Uint8Array): Promise<void> {
    if (!audio.length || audio.length > (this.options.maxOutputMs ?? 15000) * 8) throw new Error("AI response audio is empty or exceeds 15-second media limit");
    const operation = this.sendQueue.then(async () => {
      await this.ready;
      if (this.closed || this.socket.readyState !== 1) throw new Error("Asterisk media WebSocket is not open");
      const waitUntil = Date.now() + 10000;
      while (!this.canSend) {
        if (this.closed || Date.now() >= waitUntil) throw new Error("Asterisk media flow control did not resume");
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
      }
      this.playbackPaused = true;
      this.vad.setPaused(true);
      const id = randomUUID(), length = Math.ceil(audio.length / this.frameSize) * this.frameSize;
      const padded = new Uint8Array(length); padded.fill(0xff); padded.set(audio);
      try {
        this.socket.send("START_MEDIA_BUFFERING");
        const completed = new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => { this.pendingCompletions.delete(id); reject(new Error("Asterisk media buffering did not complete")); }, this.options.completionTimeoutMs ?? 45000);
          this.pendingCompletions.set(id, { resolve, reject, timer });
        });
        // Asterisk's WebSocket implementation caps a single message at about 65.5 KB.
        // Send smaller chunks and honor MEDIA_XOFF / MEDIA_XON between chunks.
        const maxMessageBytes = 32000;
        for (let offset = 0; offset < padded.length; offset += maxMessageBytes) {
          const waitUntil = Date.now() + 10000;
          while (!this.canSend) {
            if (this.closed || Date.now() >= waitUntil) throw new Error("Asterisk media flow control did not resume");
            await new Promise<void>((resolve) => setTimeout(resolve, 20));
          }
          if (this.closed || this.socket.readyState !== 1) throw new Error("Asterisk media WebSocket closed during playback");
          this.socket.send(padded.subarray(offset, Math.min(offset + maxMessageBytes, padded.length)));
          // Yield so MEDIA_XOFF / MEDIA_XON events can be processed before the next chunk.
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        this.socket.send("STOP_MEDIA_BUFFERING " + id);
        await completed;
      } catch (error) {
        const pending = this.pendingCompletions.get(id);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingCompletions.delete(id);
          pending.reject(error instanceof Error ? error : new Error("Asterisk media playback failed"));
        }
        throw error;
      } finally {
        this.playbackPaused = false;
        this.vad.setPaused(this.closed || this.manualInputPaused);
      }
    });
    this.sendQueue = operation.catch(() => undefined);
    await operation;
  }
  close(): void {
    if (this.closed) return;
    this.closed = true; this.vad.reset();
    for (const item of this.pendingCompletions.values()) { clearTimeout(item.timer); item.reject(new Error("Asterisk media WebSocket closed")); }
    this.pendingCompletions.clear();
    try { this.socket.close(); } catch { /* best effort */ }
  }
  private handleMessage(data: unknown, isBinary: boolean): void {
    if (this.closed) return;
    if (isBinary) {
      if (this.started) { try { this.vad.push(asBytes(data)); } catch { this.fail(new Error("Invalid binary Asterisk media frame")); } }
      return;
    }
    const text = typeof data === "string" ? data : new TextDecoder().decode(asBytes(data));
    let event: AsteriskMediaEvent;
    try { event = parseTextEvent(text); } catch (error) { this.fail(error as Error); return; }
    if (event.event === "MEDIA_START") {
      if (event.format !== "ulaw" || (event.optimal_frame_size !== undefined && event.optimal_frame_size !== 160)) {
        this.fail(new Error("Asterisk media format must be 8 kHz ulaw with 160-byte frames")); return;
      }
      this.frameSize = event.optimal_frame_size ?? 160; this.started = true; this.readyResolve();
    } else if (event.event === "MEDIA_XOFF") this.canSend = false;
    else if (event.event === "MEDIA_XON") this.canSend = true;
    else if (event.event === "MEDIA_BUFFERING_COMPLETED") {
      const id = event.correlation_id, item = id ? this.pendingCompletions.get(id) : undefined;
      if (item) { clearTimeout(item.timer); this.pendingCompletions.delete(id!); item.resolve(); }
    } else if (event.event === "HANGUP") this.fail(new Error("Asterisk ended the media channel"));
  }
  private fail(error: Error): void {
    if (this.closed) return;
    this.closed = true; this.vad.reset();
    if (!this.started) this.readyReject(error);
    for (const item of this.pendingCompletions.values()) { clearTimeout(item.timer); item.reject(error); }
    this.pendingCompletions.clear();
    try { this.socket.close(); } catch { /* best effort */ }
    this.failureHandler?.(error);
  }
}
