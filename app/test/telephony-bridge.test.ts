import test from "node:test";
import assert from "node:assert/strict";
import { TelephonyAiBridge, type TelephonyCallControl, type TelephonyConversation } from "../src/telephony-bridge.ts";
function fixture(options: { enabled?: boolean; inboundRouteConfirmed?: boolean; maxConcurrentCalls?: number } = {}) {
  const calls: string[] = [];
  const control: TelephonyCallControl = {
    answer: async id => { calls.push("answer:" + id); },
    play: async id => { calls.push("play:" + id); },
    handoff: async (id, queue) => { calls.push("handoff:" + id + ":" + queue); },
    hangup: async id => { calls.push("hangup:" + id); },
  };
  const conversation: TelephonyConversation = {
    greeting: async call => { calls.push("greeting:" + call.id); return new Uint8Array([1]); },
    processUtterance: async () => ({ type: "speak", audio: new Uint8Array([2]) }),
    close: async id => { calls.push("close:" + id); },
  };
  return { bridge: new TelephonyAiBridge(options, control, conversation), calls };
}
const call = (id: string) => ({ id, caller: null, destination: null, receivedAt: new Date(0).toISOString() });
test("disabled by default and does not answer", async () => { const { bridge, calls } = fixture(); assert.deepEqual(await bridge.accept(call("a")), { status: "disabled" }); assert.deepEqual(calls, []); });
test("does not answer until route is confirmed", async () => { const { bridge, calls } = fixture({ enabled: true }); assert.deepEqual(await bridge.accept(call("a")), { status: "route_unverified" }); assert.deepEqual(calls, []); });
test("answers only when both gates are enabled", async () => { const { bridge, calls } = fixture({ enabled: true, inboundRouteConfirmed: true }); assert.deepEqual(await bridge.accept(call("a")), { status: "accepted", callId: "a" }); assert.deepEqual(calls, ["answer:a", "greeting:a", "play:a"]); });
test("duplicate calls are not answered twice", async () => { const { bridge, calls } = fixture({ enabled: true, inboundRouteConfirmed: true }); await bridge.accept(call("a")); assert.deepEqual(await bridge.accept(call("a")), { status: "duplicate" }); assert.equal(calls.filter(x => x === "answer:a").length, 1); });
test("capacity overflow goes to human queue", async () => { const { bridge, calls } = fixture({ enabled: true, inboundRouteConfirmed: true, maxConcurrentCalls: 1 }); await bridge.accept(call("a")); assert.deepEqual(await bridge.accept(call("b")), { status: "capacity_exceeded", action: "handoff" }); assert.ok(calls.includes("handoff:b:human-general")); });
test("hangup closes conversation and releases capacity", async () => { const { bridge, calls } = fixture({ enabled: true, inboundRouteConfirmed: true, maxConcurrentCalls: 1 }); await bridge.accept(call("a")); await bridge.onHangup("a"); assert.equal(bridge.activeCalls, 0); assert.ok(calls.includes("close:a")); assert.deepEqual(await bridge.accept(call("a")), { status: "duplicate" }); });

test("initial AI greeting failures are handed to a human instead of dropping the caller", async () => {
  const calls: string[] = [];
  const control: TelephonyCallControl = {
    answer: async id => { calls.push("answer:" + id); },
    play: async id => { calls.push("play:" + id); },
    handoff: async (id, queue) => { calls.push("handoff:" + id + ":" + queue); },
    hangup: async id => { calls.push("hangup:" + id); },
  };
  const conversation: TelephonyConversation = {
    greeting: async () => { throw new Error("TTS unavailable"); },
    processUtterance: async () => ({ type: "hangup" }),
    close: async id => { calls.push("close:" + id); },
  };
  const bridge = new TelephonyAiBridge(
    { enabled: true, inboundRouteConfirmed: true, fallbackQueue: "human-primary" },
    control,
    conversation,
  );
  assert.deepEqual(await bridge.accept(call("greeting-failure")), { status: "failed_over", action: "handoff" });
  assert.ok(calls.includes("handoff:greeting-failure:human-primary"));
  assert.ok(calls.includes("close:greeting-failure"));
  assert.equal(calls.some((entry) => entry.startsWith("hangup:")), false);
  assert.equal(bridge.activeCalls, 0);
});

test("if both AI greeting and human failover fail, the call is safely hung up", async () => {
  const calls: string[] = [];
  const control: TelephonyCallControl = {
    answer: async () => undefined,
    play: async () => undefined,
    handoff: async () => { throw new Error("human routing unavailable"); },
    hangup: async id => { calls.push("hangup:" + id); },
  };
  const conversation: TelephonyConversation = {
    greeting: async () => { throw new Error("TTS unavailable"); },
    processUtterance: async () => ({ type: "hangup" }),
    close: async id => { calls.push("close:" + id); },
  };
  const bridge = new TelephonyAiBridge(
    { enabled: true, inboundRouteConfirmed: true },
    control,
    conversation,
  );
  await assert.rejects(() => bridge.accept(call("no-fallback")), /TTS unavailable/);
  assert.ok(calls.includes("hangup:no-fallback"));
  assert.ok(calls.includes("close:no-fallback"));
});
