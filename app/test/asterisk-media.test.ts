import test from "node:test";
import assert from "node:assert/strict";
import { AsteriskMediaSocket, type AsteriskSocketLike, UlawVoiceActivityDetector } from "../src/asterisk-media.ts";
import { encodeUlawSample } from "../src/voice-codec.ts";
class FakeSocket implements AsteriskSocketLike {
  readyState = 1;
  listeners = new Map<string, ((...args: unknown[]) => void)[]>();
  sent: (string | Uint8Array)[] = [];
  afterSend?: (data: string | Uint8Array) => void;
  on(event: string, listener: (...args: any[]) => void): this {
    const list = this.listeners.get(event) ?? []; list.push(listener); this.listeners.set(event, list); return this;
  }
  send(data: string | Uint8Array): void { this.sent.push(data); this.afterSend?.(data); }
  close(): void { this.readyState = 3; this.emit("close"); }
  emit(event: string, ...args: unknown[]): void { for (const fn of this.listeners.get(event) ?? []) fn(...args); }
  text(value: string): void { this.emit("message", value, false); }
  binary(value: Uint8Array): void { this.emit("message", value, true); }
}
function toneFrame(): Uint8Array {
  const out = new Uint8Array(160);
  for (let i = 0; i < out.length; i++) out[i] = encodeUlawSample(Math.round(10000 * Math.sin(2 * Math.PI * 440 * i / 8000)));
  return out;
}
const silence = new Uint8Array(160).fill(0xff);
test("VAD emits one utterance after trailing silence", () => {
  const utterances: Uint8Array[] = [];
  const vad = new UlawVoiceActivityDetector((audio) => utterances.push(audio), { minSpeechMs: 100, trailingSilenceMs: 120, preRollMs: 40 });
  for (let i = 0; i < 10; i++) vad.push(toneFrame());
  for (let i = 0; i < 10; i++) vad.push(silence);
  assert.equal(utterances.length, 1);
  assert.ok(utterances[0].length >= 1600 && utterances[0].length <= 3200);
});
test("VAD drops noise shorter than the minimum duration", () => {
  const utterances: Uint8Array[] = [];
  const vad = new UlawVoiceActivityDetector((audio) => utterances.push(audio), { minSpeechMs: 200, trailingSilenceMs: 100 });
  vad.push(toneFrame()); vad.push(toneFrame());
  for (let i = 0; i < 8; i++) vad.push(silence);
  assert.equal(utterances.length, 0);
});
test("media socket waits for MEDIA_START and buffers binary playback", async () => {
  const socket = new FakeSocket(), utterances: Uint8Array[] = [];
  const media = new AsteriskMediaSocket(socket, (audio) => utterances.push(audio));
  socket.text("MEDIA_START connection_id:demo channel:WebSocket/demo channel_id:demo format:ulaw optimal_frame_size:160 ptime:20");
  await media.waitUntilReady();
  const send = media.sendAudio(new Uint8Array(161).fill(0x7f));
  let stop: string | undefined;
  for (let attempt = 0; attempt < 20 && !stop; attempt++) {
    await new Promise((resolve) => setImmediate(resolve));
    stop = socket.sent.filter((item): item is string => typeof item === "string" && item.startsWith("STOP_MEDIA_BUFFERING ")).at(-1);
  }
  assert.equal(socket.sent[0], "START_MEDIA_BUFFERING");
  assert.ok(socket.sent[1] instanceof Uint8Array);
  assert.equal((socket.sent[1] as Uint8Array).length, 320);
  assert.ok(stop);
  socket.text("MEDIA_BUFFERING_COMPLETED " + stop.split(/\s+/)[1]);
  await send;
  media.close();
});
test("media socket rejects an unsupported codec", async () => {
  const socket = new FakeSocket(), media = new AsteriskMediaSocket(socket, () => undefined, { readyTimeoutMs: 1000 });
  socket.text("MEDIA_START channel:WebSocket/demo format:opus optimal_frame_size:40");
  await assert.rejects(() => media.waitUntilReady(), /format must be 8 kHz ulaw/);
});

test("manual input pause prevents overlapping caller turns", () => {
  const utterances: Uint8Array[] = [];
  const vad = new UlawVoiceActivityDetector((audio) => utterances.push(audio), { minSpeechMs: 100, trailingSilenceMs: 120 });
  vad.setPaused(true);
  for (let i = 0; i < 10; i++) vad.push(toneFrame());
  for (let i = 0; i < 10; i++) vad.push(silence);
  assert.equal(utterances.length, 0);
  vad.setPaused(false);
  for (let i = 0; i < 10; i++) vad.push(toneFrame());
  for (let i = 0; i < 10; i++) vad.push(silence);
  assert.equal(utterances.length, 1);
});

test("media socket reports transport failures to its runtime owner", async () => {
  const socket = new FakeSocket();
  const media = new AsteriskMediaSocket(socket, () => undefined);
  socket.text("MEDIA_START channel:WebSocket/demo format:ulaw optimal_frame_size:160");
  await media.waitUntilReady();
  let failure: Error | undefined;
  media.setFailureHandler((error) => { failure = error; });
  socket.emit("error", new Error("transport lost"));
  assert.match(failure?.message ?? "", /WebSocket error/);
});

test("media playback splits long speech into WebSocket-safe messages", async () => {
  const socket = new FakeSocket();
  const media = new AsteriskMediaSocket(socket, () => undefined, { completionTimeoutMs: 2000, maxOutputMs: 15000 });
  socket.text("MEDIA_START channel:WebSocket/demo format:ulaw optimal_frame_size:160");
  await media.waitUntilReady();
  const audio = new Uint8Array(90000).fill(0x7f);
  const send = media.sendAudio(audio);
  let stop: string | undefined;
  for (let attempt = 0; attempt < 20 && !stop; attempt++) {
    await new Promise((resolve) => setImmediate(resolve));
    stop = socket.sent.filter((item): item is string => typeof item === "string" && item.startsWith("STOP_MEDIA_BUFFERING ")).at(-1);
  }
  assert.equal(socket.sent[0], "START_MEDIA_BUFFERING");
  const chunks = socket.sent.filter((item) => item instanceof Uint8Array) as Uint8Array[];
  assert.equal(chunks.length, 3);
  assert.ok(chunks.every((chunk) => chunk.length <= 32000));
  assert.ok(stop);
  socket.text("MEDIA_BUFFERING_COMPLETED " + stop.split(/\s+/)[1]);
  await send;
  media.close();
});

test("media sender yields to and honors MEDIA_XOFF / MEDIA_XON", async () => {
  const socket = new FakeSocket();
  const media = new AsteriskMediaSocket(socket, () => undefined, { completionTimeoutMs: 2000, maxOutputMs: 15000 });
  socket.text("MEDIA_START channel:WebSocket/demo format:ulaw optimal_frame_size:160");
  await media.waitUntilReady();
  let flowControlTriggered = false;
  socket.afterSend = (data) => {
    if (!flowControlTriggered && data instanceof Uint8Array) {
      flowControlTriggered = true;
      socket.text("MEDIA_XOFF");
      setTimeout(() => socket.text("MEDIA_XON"), 35);
    }
  };
  const started = Date.now();
  const send = media.sendAudio(new Uint8Array(90000).fill(0x7f));
  let stop: string | undefined;
  for (let attempt = 0; attempt < 100 && !stop; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    stop = socket.sent.filter((item): item is string => typeof item === "string" && item.startsWith("STOP_MEDIA_BUFFERING ")).at(-1);
  }
  assert.equal(flowControlTriggered, true);
  assert.ok(Date.now() - started >= 20, "sender should pause while XOFF is active");
  assert.ok(stop);
  socket.text("MEDIA_BUFFERING_COMPLETED " + stop.split(/\s+/)[1]);
  await send;
  media.close();
});
