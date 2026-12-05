import test from "node:test";
import assert from "node:assert/strict";
import { AsteriskAriClient, supportsAsteriskWebSocketMedia } from "../src/asterisk-ari.ts";
import type { AsteriskSocketLike } from "../src/asterisk-media.ts";

class FakeSocket implements AsteriskSocketLike {
  readyState = 1;
  listeners = new Map<string, ((...args: unknown[]) => void)[]>();
  on(event: string, listener: (...args: any[]) => void): this {
    const list = this.listeners.get(event) ?? []; list.push(listener); this.listeners.set(event, list); return this;
  }
  send(): void {}
  close(): void { this.readyState = 3; }
  emit(event: string, ...args: unknown[]): void { for (const fn of this.listeners.get(event) ?? []) fn(...args); }
}
test("ARI refuses remote plaintext and URL-embedded credentials", () => {
  const base = { username: "ari", password: "secret", appName: "callcenter-ai" };
  assert.throws(() => new AsteriskAriClient({ ...base, baseUrl: "http://pbx.example:8088/ari" }), /HTTPS/);
  assert.throws(() => new AsteriskAriClient({ ...base, baseUrl: "http://ari:secret@127.0.0.1:8088/ari" }), /must not contain credentials/);
});
test("ARI creates websocket ExternalMedia with duplex ulaw parameters", async () => {
  let requested = "";
  const client = new AsteriskAriClient({
    baseUrl: "http://127.0.0.1:8088/ari", username: "ari", password: "secret", appName: "callcenter-ai",
  }, { fetchImpl: async (input, init) => {
    requested = String(input);
    assert.equal(init?.method, "POST");
    return new Response(JSON.stringify({ id: "external-1", name: "WebSocket/external-1" }), { status: 200, headers: { "content-type": "application/json" } });
  } });
  const result = await client.createWebSocketExternalMedia();
  const url = new URL(requested);
  assert.equal(result.id, "external-1");
  assert.equal(url.searchParams.get("transport"), "websocket");
  assert.equal(url.searchParams.get("encapsulation"), "none");
  assert.equal(url.searchParams.get("format"), "ulaw");
  assert.equal(url.searchParams.get("direction"), "both");
  assert.equal(url.searchParams.get("external_host"), "INCOMING");
});
test("ARI media connector uses authenticated root-level media endpoint", async () => {
  let actualUrl = "";
  const client = new AsteriskAriClient({
    baseUrl: "http://127.0.0.1:8088/ari", username: "ari", password: "secret", appName: "callcenter-ai",
  }, { wsFactory: (url) => {
    actualUrl = url;
    const socket = new FakeSocket();
    queueMicrotask(() => socket.emit("message", "MEDIA_START connection_id:123e4567-e89b-12d3-a456-426614174000 channel:WebSocket/test format:ulaw optimal_frame_size:160 ptime:20", false));
    return socket;
  } });
  const media = await client.connectMedia("123e4567-e89b-12d3-a456-426614174000", () => undefined);
  assert.equal(actualUrl, "ws://127.0.0.1:8088/media/123e4567-e89b-12d3-a456-426614174000");
  media.close();
});
test("ARI REST errors do not expose provider response bodies", async () => {
  const client = new AsteriskAriClient({
    baseUrl: "http://127.0.0.1:8088/ari", username: "ari", password: "secret", appName: "callcenter-ai",
  }, { fetchImpl: async () => new Response("sensitive internal details", { status: 403 }) });
  await assert.rejects(() => client.answerChannel("abc"), (error: Error) => {
    assert.match(error.message, /HTTP 403/);
    assert.doesNotMatch(error.message, /sensitive/);
    return true;
  });
});

test("Asterisk WebSocket media version preflight follows release thresholds", () => {
  assert.equal(supportsAsteriskWebSocketMedia("Asterisk 20.15.2"), false);
  assert.equal(supportsAsteriskWebSocketMedia("20.16.0"), true);
  assert.equal(supportsAsteriskWebSocketMedia("21.10.9"), false);
  assert.equal(supportsAsteriskWebSocketMedia("21.11.0"), true);
  assert.equal(supportsAsteriskWebSocketMedia("22.5.9"), false);
  assert.equal(supportsAsteriskWebSocketMedia("22.6.0"), true);
  assert.equal(supportsAsteriskWebSocketMedia("23.0.0"), true);
  assert.equal(supportsAsteriskWebSocketMedia("19.8.0"), false);
});
