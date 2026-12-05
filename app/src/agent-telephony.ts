import { audioTurn, type ConversationSession, type NluAdapter } from "./agent.ts";
import type { SttAdapter, TtsAdapter } from "./ai.ts";
import type { InboundTelephonyCall, TelephonyConversation } from "./telephony-bridge.ts";
import { pcmWavToUlaw, ulawToPcmWav } from "./voice-codec.ts";

function joinAudio(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, part) => n + part.byteLength, 0);
  if (!total || total > 2 * 1024 * 1024) throw new Error("Combined speech output is empty or too large");
  const output = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) { output.set(part, offset); offset += part.byteLength; }
  return output;
}

/** Adapts the approved-answer conversation engine to the live telephony lifecycle. */
export class AgentTelephonyConversation implements TelephonyConversation {
  private readonly options: {
    session: ConversationSession;
    stt: SttAdapter;
    nlu: NluAdapter;
    tts: TtsAdapter;
    voiceId: string;
    language: string;
  };

  constructor(options: {
    session: ConversationSession;
    stt: SttAdapter;
    nlu: NluAdapter;
    tts: TtsAdapter;
    voiceId: string;
    language: string;
  }) { this.options = options; }

  async greeting(_call: InboundTelephonyCall): Promise<Uint8Array> {
    const actions = this.options.session.start();
    const wavParts: Uint8Array[] = [];
    for (const action of actions) {
      if (action.type === "speak") wavParts.push(await this.options.tts.synthesize(action.text, action.language, this.options.voiceId));
    }
    return joinAudio(wavParts.map(pcmWavToUlaw));
  }

  async processUtterance(_call: InboundTelephonyCall, audio: Uint8Array): Promise<
    | { type: "speak"; audio: Uint8Array }
    | { type: "handoff"; queue: string; audio?: Uint8Array }
    | { type: "hangup" }
  > {
    try {
      const result = await audioTurn({
        session: this.options.session,
        stt: this.options.stt,
        nlu: this.options.nlu,
        tts: this.options.tts,
        voiceId: this.options.voiceId,
        audio: ulawToPcmWav(audio),
        language: this.options.language,
      });
      const audioParts = result.spoken.map((part) => pcmWavToUlaw(part.audio));
      const handoff = result.actions.find((action) => action.type === "handoff");
      if (handoff?.type === "handoff") {
        return { type: "handoff", queue: handoff.queue, ...(audioParts.length ? { audio: joinAudio(audioParts) } : {}) };
      }
      return audioParts.length ? { type: "speak", audio: joinAudio(audioParts) } : { type: "hangup" };
    } catch {
      // A provider or codec fault must not leave the caller in a silent AI loop.
      return { type: "handoff", queue: "human-general" };
    }
  }

  async close(_callId: string): Promise<void> {
    // Session state is per-call and contains no long-lived resources.
  }
}
