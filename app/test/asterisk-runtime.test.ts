import test from "node:test";
import assert from "node:assert/strict";
import { AsteriskAiRuntime } from "../src/asterisk-runtime.ts";
import type { AsteriskAriClient } from "../src/asterisk-ari.ts";

function fakeAri(version = "22.8.0") {
  const calls: string[] = [];
  const ari = {
    getAsteriskVersion: async () => version,
    openEvents: async (handler: (event: Record<string, unknown>) => void) => {
      (ari as any).handler = handler;
      return { readyState: 1, on: () => ({}), send: () => undefined, close: () => undefined } as any;
    },
    createMixingBridge: async (id: string) => { calls.push("bridge:" + id); },
    createWebSocketExternalMedia: async () => ({ id: "external-1" }),
    getMediaConnectionId: async () => "123e4567-e89b-12d3-a456-426614174000",
    connectMedia: async (_id: string, _onAudio: (audio: Uint8Array) => void) => ({ sendAudio: async () => undefined, pauseInput: () => undefined, setFailureHandler: (handler: (error: Error) => void) => { (ari as any).mediaFailure = handler; }, close: () => calls.push("media-close") }),
    addChannelsToBridge: async (_id: string, _channels: string[]) => { calls.push("add-channels"); },
    answerChannel: async (id: string) => { calls.push("answer:" + id); },
    hangupChannel: async (id: string) => { calls.push("hangup:" + id); },
    destroyBridge: async (id: string) => { calls.push("destroy:" + id); },
    continueChannel: async (id: string, context: string, extension: string) => { calls.push("continue:" + id + ":" + context + ":" + extension); },
    handler: undefined as ((event: Record<string, unknown>) => void) | undefined,
    mediaFailure: undefined as ((error: Error) => void) | undefined,
  };
  return { ari, calls };
}
const callEvent = (type: string, id = "call-1") => ({
  type,
  channel: { id, name: "PJSIP/novatel-endpoint-00000001", caller: { number: "1001" }, dialplan: { exten: "02100000000" } },
});

test("runtime is disabled unless both explicit gates are true", async () => {
  const { ari } = fakeAri();
  const runtime = new AsteriskAiRuntime({
    ari: ari as unknown as AsteriskAriClient,
    config: { enabled: true, inboundRouteConfirmed: false, applicationName: "callcenter-ai", inboundEndpointName: "novatel-endpoint" },
    createConversation: () => ({ greeting: async () => new Uint8Array([0xff]), processUtterance: async () => ({ type: "hangup" }), close: async () => undefined }),
  });
  assert.equal(await runtime.start(), false);
});
test("runtime refuses Asterisk versions without WebSocket media", async () => {
  const { ari } = fakeAri("20.15.0");
  const runtime = new AsteriskAiRuntime({
    ari: ari as unknown as AsteriskAriClient,
    config: { enabled: true, inboundRouteConfirmed: true, applicationName: "callcenter-ai", inboundEndpointName: "novatel-endpoint" },
    createConversation: () => ({ greeting: async () => new Uint8Array([0xff]), processUtterance: async () => ({ type: "hangup" }), close: async () => undefined }),
  });
  await assert.rejects(() => runtime.start(), /chan_websocket media requires/);
});
test("runtime only accepts the configured Novatel endpoint and releases call resources", async () => {
  const { ari, calls } = fakeAri();
  const runtime = new AsteriskAiRuntime({
    ari: ari as unknown as AsteriskAriClient,
    config: { enabled: true, inboundRouteConfirmed: true, applicationName: "callcenter-ai", inboundEndpointName: "novatel-endpoint", humanHandoff: { context: "from-human", extension: "100" } },
    createConversation: () => ({ greeting: async () => new Uint8Array([0xff]), processUtterance: async () => ({ type: "hangup" }), close: async () => undefined }),
  });
  assert.equal(await runtime.start(), true);
  ari.handler?.(callEvent("StasisStart"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(runtime.activeCalls, 1);
  assert.ok(calls.includes("answer:call-1"));
  ari.handler?.(callEvent("StasisEnd"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(runtime.activeCalls, 0);
  assert.ok(calls.includes("media-close"));
  assert.ok(calls.some((entry) => entry.startsWith("destroy:cc-")));
  await runtime.stop();
});

test("runtime cleans up an incoming channel that hangs up during Asterisk resource setup", async () => {
  const { ari, calls } = fakeAri();
  let releaseBridge: (() => void) | undefined;
  let externalCreated = false;
  const gate = new Promise<void>((resolve) => { releaseBridge = resolve; });
  ari.createMixingBridge = async (id: string) => { calls.push("bridge-start:" + id); await gate; calls.push("bridge-ready:" + id); };
  ari.createWebSocketExternalMedia = async () => { externalCreated = true; return { id: "external-1" }; };
  const runtime = new AsteriskAiRuntime({
    ari: ari as unknown as AsteriskAriClient,
    config: { enabled: true, inboundRouteConfirmed: true, applicationName: "callcenter-ai", inboundEndpointName: "novatel-endpoint", humanHandoff: { context: "from-human", extension: "100" } },
    createConversation: () => ({ greeting: async () => new Uint8Array([0xff]), processUtterance: async () => ({ type: "hangup" }), close: async () => undefined }),
  });
  assert.equal(await runtime.start(), true);
  ari.handler?.(callEvent("StasisStart"));
  await new Promise((resolve) => setImmediate(resolve));
  ari.handler?.(callEvent("StasisEnd"));
  await new Promise((resolve) => setImmediate(resolve));
  releaseBridge?.();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(externalCreated, false);
  assert.equal(runtime.activeCalls, 0);
  assert.ok(calls.some((entry) => entry.startsWith("destroy:cc-")));
  await runtime.stop();
});

test("runtime transfers to the configured human route when media socket fails", async () => {
  const { ari, calls } = fakeAri();
  const runtime = new AsteriskAiRuntime({
    ari: ari as unknown as AsteriskAriClient,
    config: { enabled: true, inboundRouteConfirmed: true, applicationName: "callcenter-ai", inboundEndpointName: "novatel-endpoint", humanHandoff: { context: "from-human", extension: "100" } },
    createConversation: () => ({ greeting: async () => new Uint8Array([0xff]), processUtterance: async () => ({ type: "hangup" }), close: async () => undefined }),
  });
  assert.equal(await runtime.start(), true);
  ari.handler?.(callEvent("StasisStart"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(runtime.activeCalls, 1);
  ari.mediaFailure?.(new Error("simulated media loss"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(runtime.activeCalls, 0);
  assert.ok(calls.includes("continue:call-1:from-human:100"));
  assert.ok(calls.includes("media-close"));
  await runtime.stop();
});
