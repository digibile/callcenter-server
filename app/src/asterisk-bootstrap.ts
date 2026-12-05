import { AsteriskAriClient } from "./asterisk-ari.ts";
import { AsteriskAiRuntime } from "./asterisk-runtime.ts";
import { AgentTelephonyConversation } from "./agent-telephony.ts";
import { ConversationSession } from "./agent.ts";
import { speechAdapterFromEnv } from "./speech-http.ts";
import { AI_OPERATOR_SEED } from "./operators.ts";
import { DEFAULT_LANGUAGE_POLICY } from "./settings.ts";
import type { AppStore } from "./store.ts";
import type { LanguagePolicy } from "./language.ts";

export type AsteriskBootstrapResult =
  | { status: "disabled"; reason: string }
  | { status: "ready"; runtime: AsteriskAiRuntime };

function value(env: NodeJS.ProcessEnv, key: string): string {
  const v = env[key]?.trim();
  if (!v) throw new Error(`Missing ${key}`);
  return v;
}
function integer(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${key} must be an integer from ${min} to ${max}`);
  return n;
}

/**
 * Builds the optional live-call runtime only when both independent production gates
 * are explicitly enabled. It reads only approved answers from the existing store.
 */
export function createAsteriskAiBootstrap(
  store: Pick<AppStore, "kbList" | "settingGet">,
  env: NodeJS.ProcessEnv = process.env,
): AsteriskBootstrapResult {
  const enabled = env.ASTERISK_AI_ENABLED === "1";
  const routeConfirmed = env.ASTERISK_INBOUND_ROUTE_CONFIRMED === "1";
  if (!enabled) return { status: "disabled", reason: "ASTERISK_AI_ENABLED is not enabled" };
  if (!routeConfirmed) return { status: "disabled", reason: "inbound route has not been explicitly confirmed" };

  const ariBaseUrl = value(env, "ASTERISK_ARI_BASE_URL");
  const ariUsername = value(env, "ASTERISK_ARI_USERNAME");
  const ariPassword = value(env, "ASTERISK_ARI_PASSWORD");
  const applicationName = env.ASTERISK_ARI_APP_NAME?.trim() || "callcenter-ai";
  const inboundEndpointName = env.ASTERISK_INBOUND_ENDPOINT?.trim() || "novatel-endpoint";
  const humanContext = value(env, "ASTERISK_HUMAN_CONTEXT");
  const humanExtension = value(env, "ASTERISK_HUMAN_EXTENSION");
  const speech = speechAdapterFromEnv(env);
  if (!speech) throw new Error("Persian STT/TTS/NLU provider is not configured");

  const languagePolicy = (store.settingGet("languagePolicy") ?? DEFAULT_LANGUAGE_POLICY) as LanguagePolicy;
  if (!languagePolicy || !Array.isArray(languagePolicy.supported) || !languagePolicy.supported.includes("fa")) {
    throw new Error("Persian must be enabled in the saved language policy before live AI calls can start");
  }
  const kb = store.kbList()
    .filter((entry) => entry.status === "approved")
    .map((entry) => ({ id: entry.id, intent: entry.intent, language: entry.language.split(/[-_]/)[0].toLowerCase(), text: entry.text, approved: true }));
  if (!kb.some((entry) => entry.language.split(/[-_]/)[0] === "fa")) {
    throw new Error("At least one approved Persian knowledge-base answer is required");
  }

  const operatorId = env.ASTERISK_AI_OPERATOR_ID?.trim() || "ai-op-01";
  const seed = AI_OPERATOR_SEED.find((operator) => operator.id === operatorId);
  if (!seed || !seed.languages.includes("fa")) throw new Error("ASTERISK_AI_OPERATOR_ID must identify an operator profile that supports Persian");
  const operator = { ...seed, stt: value(env, "AI_STT_MODEL"), tts: value(env, "AI_TTS_MODEL") };
  const voiceId = env.AI_TTS_VOICE_ID?.trim() || "default";
  const orgName = env.AI_ORG_NAME?.trim() || "سازمان";

  const ari = new AsteriskAriClient({
    baseUrl: ariBaseUrl,
    username: ariUsername,
    password: ariPassword,
    appName: applicationName,
    requestTimeoutMs: integer(env, "ASTERISK_ARI_TIMEOUT_MS", 10000, 1000, 60000),
  });
  const runtime = new AsteriskAiRuntime({
    ari,
    config: {
      enabled,
      inboundRouteConfirmed: routeConfirmed,
      applicationName,
      inboundEndpointName,
      maxConcurrentCalls: integer(env, "ASTERISK_AI_MAX_CALLS", 5, 1, 100),
      humanHandoff: {
        context: humanContext,
        extension: humanExtension,
        priority: integer(env, "ASTERISK_HUMAN_PRIORITY", 1, 1, 1000),
      },
    },
    createConversation: () => new AgentTelephonyConversation({
      session: new ConversationSession({
        operator,
        policy: languagePolicy,
        kb,
        orgName,
        customerPreferredLanguage: "fa",
        handoffQueue: "human-general",
      }),
      stt: speech,
      nlu: speech,
      tts: speech,
      voiceId,
      language: "fa",
    }),
  });
  return { status: "ready", runtime };
}
