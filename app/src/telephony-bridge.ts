/**
 * Provider-neutral call coordinator for the future Asterisk/Novatel media adapter.
 * This does not register SIP users, answer calls, or change DID routing.
 */
export type InboundTelephonyCall = { id: string; caller: string | null; destination: string | null; receivedAt: string };
export type BridgeDecision =
  | { status: "disabled" | "route_unverified" | "duplicate" }
  | { status: "capacity_exceeded"; action: "handoff" }
  | { status: "failed_over"; action: "handoff" }
  | { status: "accepted"; callId: string };
export interface TelephonyCallControl {
  answer(callId: string): Promise<void>;
  play(callId: string, audio: Uint8Array): Promise<void>;
  handoff(callId: string, queue: string): Promise<void>;
  hangup(callId: string): Promise<void>;
}
export interface TelephonyConversation {
  greeting(call: InboundTelephonyCall): Promise<Uint8Array>;
  processUtterance(call: InboundTelephonyCall, audio: Uint8Array): Promise<
    | { type: "speak"; audio: Uint8Array }
    | { type: "handoff"; queue: string; audio?: Uint8Array }
    | { type: "hangup" }
  >;
  close(callId: string): Promise<void>;
}
/** Lifecycle coordinator. RTP, VAD, STT/TTS streaming and ARI remain adapter components. */
export class TelephonyAiBridge {
  private readonly options: { enabled?: boolean; inboundRouteConfirmed?: boolean; maxConcurrentCalls?: number; fallbackQueue?: string };
  private readonly control: TelephonyCallControl;
  private readonly conversation: TelephonyConversation;
  private readonly active = new Map<string, InboundTelephonyCall>();
  private readonly completed = new Set<string>();
  constructor(
    options: { enabled?: boolean; inboundRouteConfirmed?: boolean; maxConcurrentCalls?: number; fallbackQueue?: string },
    control: TelephonyCallControl,
    conversation: TelephonyConversation,
  ) { this.options = options; this.control = control; this.conversation = conversation; }
  async accept(call: InboundTelephonyCall): Promise<BridgeDecision> {
    if (this.options.enabled !== true) return { status: "disabled" };
    if (this.options.inboundRouteConfirmed !== true) return { status: "route_unverified" };
    if (this.active.has(call.id) || this.completed.has(call.id)) return { status: "duplicate" };
    const max = this.options.maxConcurrentCalls ?? 5;
    if (!Number.isInteger(max) || max < 1 || max > 100) throw new Error("maxConcurrentCalls must be an integer from 1 to 100");
    if (this.active.size >= max) {
      await this.control.handoff(call.id, this.options.fallbackQueue ?? "human-general");
      return { status: "capacity_exceeded", action: "handoff" };
    }
    this.active.set(call.id, call);
    try {
      await this.control.answer(call.id);
      await this.control.play(call.id, await this.conversation.greeting(call));
      return { status: "accepted", callId: call.id };
    } catch (error) {
      this.active.delete(call.id);
      let handedOff = false;
      try {
        await this.control.handoff(call.id, this.options.fallbackQueue ?? "human-general");
        handedOff = true;
      } catch {
        try { await this.control.hangup(call.id); } catch { /* best effort final cleanup */ }
      }
      try { await this.conversation.close(call.id); } catch { /* best effort cleanup */ }
      if (handedOff) {
        this.completed.add(call.id);
        return { status: "failed_over", action: "handoff" };
      }
      throw error;
    }
  }
  async onUtterance(callId: string, audio: Uint8Array): Promise<"spoken" | "handed_off" | "hung_up" | "ignored"> {
    const call = this.active.get(callId);
    if (!call) return "ignored";
    const result = await this.conversation.processUtterance(call, audio);
    if (result.type === "speak") { await this.control.play(callId, result.audio); return "spoken"; }
    if (result.type === "handoff") { if (result.audio?.byteLength) await this.control.play(callId, result.audio); await this.control.handoff(callId, result.queue); await this.finish(callId); return "handed_off"; }
    await this.control.hangup(callId); await this.finish(callId); return "hung_up";
  }
  async onHangup(callId: string): Promise<void> {
    if (this.active.has(callId)) await this.finish(callId); else this.completed.add(callId);
  }
  private async finish(callId: string): Promise<void> {
    this.active.delete(callId); this.completed.add(callId); await this.conversation.close(callId);
  }
  get activeCalls(): number { return this.active.size; }
}
