import { randomUUID } from "node:crypto";
import { AsteriskAriClient, supportsAsteriskWebSocketMedia } from "./asterisk-ari.ts";
import type { AsteriskSocketLike } from "./asterisk-media.ts";
import { TelephonyAiBridge, type InboundTelephonyCall, type TelephonyConversation } from "./telephony-bridge.ts";

export type AsteriskAiRuntimeConfig = {
  enabled: boolean;
  inboundRouteConfirmed: boolean;
  applicationName: string;
  inboundEndpointName: string;
  maxConcurrentCalls?: number;
  humanHandoff?: { context: string; extension: string; priority?: number };
};

type ActiveCall = {
  call: InboundTelephonyCall;
  bridgeId: string;
  externalMediaId?: string;
  media?: { sendAudio(audio: Uint8Array): Promise<void>; close(): void };
  coordinator?: TelephonyAiBridge;
  closing: boolean;
};

type AriEventSocket = AsteriskSocketLike;

function validName(value: string): boolean {
  return /^[A-Za-z0-9_.-]{1,80}$/.test(value);
}

/**
 * Opt-in ARI runtime. It only handles calls explicitly sent to the configured Stasis app
 * from the named Novatel PJSIP endpoint. It never writes PJSIP config or changes DID routing.
 */
export class AsteriskAiRuntime {
  private readonly ari: AsteriskAriClient;
  private readonly config: AsteriskAiRuntimeConfig;
  private readonly createConversation: (call: InboundTelephonyCall) => TelephonyConversation;
  private readonly onError: (message: string) => void;
  private readonly calls = new Map<string, ActiveCall>();
  private eventSocket?: AriEventSocket;
  private started = false;

  constructor(options: {
    ari: AsteriskAriClient;
    config: AsteriskAiRuntimeConfig;
    createConversation: (call: InboundTelephonyCall) => TelephonyConversation;
    onError?: (message: string) => void;
  }) {
    this.ari = options.ari;
    this.config = options.config;
    this.createConversation = options.createConversation;
    this.onError = options.onError ?? (() => undefined);
    const max = configMax(options.config.maxConcurrentCalls);
    if (!validName(options.config.applicationName) || !validName(options.config.inboundEndpointName)) throw new Error("Invalid Asterisk application or endpoint name");
    if (options.config.humanHandoff && (!validName(options.config.humanHandoff.context) || !/^[A-Za-z0-9_*#.-]{1,80}$/.test(options.config.humanHandoff.extension))) {
      throw new Error("Invalid human handoff dialplan target");
    }
    void max;
  }

  async start(): Promise<boolean> {
    if (this.started) return true;
    if (this.config.enabled !== true || this.config.inboundRouteConfirmed !== true) return false;
    const version = await this.ari.getAsteriskVersion();
    if (!supportsAsteriskWebSocketMedia(version)) {
      throw new Error("Asterisk chan_websocket media requires 20.16+, 21.11+, 22.6+ or 23+; detected version is unsupported");
    }
    this.eventSocket = await this.ari.openEvents((event) => this.handleEvent(event));
    this.eventSocket.on("close", () => {
      this.started = false;
      this.onError("Asterisk ARI event connection closed");
      void this.fallbackAll();
    });
    this.eventSocket.on("error", () => {
      this.onError("Asterisk ARI event connection failed");
      void this.fallbackAll();
    });
    this.started = true;
    return true;
  }

  async stop(): Promise<void> {
    this.started = false;
    try { this.eventSocket?.close(); } catch { /* best effort */ }
    this.eventSocket = undefined;
    await this.fallbackAll();
  }

  get activeCalls(): number { return this.calls.size; }

  private handleEvent(event: Record<string, unknown>): void {
    const type = event.type;
    const channel = event.channel as { id?: unknown; name?: unknown; caller?: { number?: unknown }; dialplan?: { exten?: unknown } } | undefined;
    if (!channel || typeof channel.id !== "string") return;
    if (type === "StasisStart") void this.acceptChannel(channel).catch(() => this.fallbackChannel(channel.id as string));
    else if (type === "StasisEnd") void this.finishChannel(channel.id);
  }

  private async acceptChannel(channel: { id?: unknown; name?: unknown; caller?: { number?: unknown }; dialplan?: { exten?: unknown } }): Promise<void> {
    if (!this.started || typeof channel.id !== "string" || typeof channel.name !== "string") return;
    const expectedPrefix = "PJSIP/" + this.config.inboundEndpointName + "-";
    if (!channel.name.startsWith(expectedPrefix) || this.calls.has(channel.id)) return;

    const max = configMax(this.config.maxConcurrentCalls);
    const call: InboundTelephonyCall = {
      id: channel.id,
      caller: typeof channel.caller?.number === "string" ? channel.caller.number.slice(0, 40) : null,
      destination: typeof channel.dialplan?.exten === "string" ? channel.dialplan.exten.slice(0, 80) : null,
      receivedAt: new Date().toISOString(),
    };
    if (this.calls.size >= max) { await this.fallbackChannel(call.id); return; }

    const active: ActiveCall = { call, bridgeId: "cc-" + randomUUID(), closing: false };
    this.calls.set(call.id, active);
    try {
      await this.ari.createMixingBridge(active.bridgeId);
      const external = await this.ari.createWebSocketExternalMedia();
      if (typeof external.id !== "string" || !external.id) throw new Error("Asterisk did not create an ExternalMedia channel");
      active.externalMediaId = external.id;
      const connectionId = await this.ari.getMediaConnectionId(external.id);
      active.media = await this.ari.connectMedia(connectionId, (audio) => {
        const coordinator = active.coordinator;
        if (!coordinator || active.closing) return;
        void coordinator.onUtterance(call.id, audio).catch(() => this.fallbackSession(active));
      });
      if (active.closing) return;
      const control = {
        answer: (id: string) => this.ari.answerChannel(id),
        play: async (id: string, audio: Uint8Array) => {
          if (id !== call.id || !active.media || active.closing) throw new Error("Call media session is not ready");
          await active.media.sendAudio(audio);
        },
        handoff: async (id: string) => {
          if (id !== call.id) throw new Error("Call id mismatch during handoff");
          await this.releaseMediaResources(active);
          if (this.config.humanHandoff) {
            await this.ari.continueChannel(id, this.config.humanHandoff.context, this.config.humanHandoff.extension, this.config.humanHandoff.priority ?? 1);
          } else {
            await this.ari.hangupChannel(id);
          }
        },
        hangup: (id: string) => this.ari.hangupChannel(id),
      };
      active.coordinator = new TelephonyAiBridge(
        { enabled: true, inboundRouteConfirmed: true, maxConcurrentCalls: 1 },
        control,
        this.createConversation(call),
      );
      await this.ari.addChannelsToBridge(active.bridgeId, [call.id, external.id]);
      if (active.closing) return;
      await active.coordinator.accept(call);
    } catch (error) {
      this.onError("Asterisk call setup failed; using safe fallback");
      await this.fallbackSession(active);
    }
  }

  private async finishChannel(channelId: string): Promise<void> {
    const active = this.calls.get(channelId);
    if (!active) return;
    try { await active.coordinator?.onHangup(channelId); } catch { /* cleanup continues */ }
    await this.releaseMediaResources(active);
  }

  private async fallbackChannel(channelId: string): Promise<void> {
    try {
      if (this.config.humanHandoff) await this.ari.continueChannel(channelId, this.config.humanHandoff.context, this.config.humanHandoff.extension, this.config.humanHandoff.priority ?? 1);
      else await this.ari.hangupChannel(channelId);
    } catch { /* channel may already have left Stasis */ }
  }

  private async fallbackSession(active: ActiveCall): Promise<void> {
    if (active.closing) return;
    const callId = active.call.id;
    try { await active.coordinator?.onHangup(callId); } catch { /* best effort */ }
    await this.releaseMediaResources(active);
    await this.fallbackChannel(callId);
  }

  private async fallbackAll(): Promise<void> {
    await Promise.all([...this.calls.values()].map((active) => this.fallbackSession(active)));
  }

  private async releaseMediaResources(active: ActiveCall): Promise<void> {
    if (active.closing) return;
    active.closing = true;
    this.calls.delete(active.call.id);
    try { active.media?.close(); } catch { /* best effort */ }
    if (active.externalMediaId) {
      try { await this.ari.hangupChannel(active.externalMediaId); } catch { /* best effort */ }
    }
    try { await this.ari.destroyBridge(active.bridgeId); } catch { /* best effort */ }
  }
}

function configMax(value: number | undefined): number {
  const max = value ?? 5;
  if (!Number.isInteger(max) || max < 1 || max > 100) throw new Error("maxConcurrentCalls must be an integer from 1 to 100");
  return max;
}
