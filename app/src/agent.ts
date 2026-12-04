import { chooseLanguage, type LanguagePolicy } from "./language.ts";
import { decideTurn, type ApprovedAnswer, type SttAdapter, type TtsAdapter } from "./ai.ts";
import type { AiOperatorProfile } from "./operators.ts";

// Conversation engine for an AI operator. It decides WHAT to say or do; speech engines and the
// language model are plugged in through adapters, so no provider is bound here.

/** What the language-understanding component returns for one caller utterance. */
export type NluResult = {
  text: string; // transcript; empty = silence
  intent: string | null;
  confidence: number; // 0-1, confidence in the intent
  wantsHuman?: boolean; // caller asked for a person
  language?: { language: string; confidence: number }; // detected language of the utterance
  confirmation?: boolean | null; // answer to a "continue in X?" question (true/false), null if not an answer
};
export interface NluAdapter {
  classify(text: string, language: string): Promise<Omit<NluResult, "text">>;
}

export type Action =
  | { type: "speak"; kind: "greeting" | "recording_notice" | "answer" | "confirm_language" | "reprompt" | "handoff_notice"; language: string; text: string; answerId?: string }
  | { type: "handoff"; reason: string; queue: string };

type Phrases = { greeting: (name: string, org: string) => string; reprompt: string; handoff: string; confirm: (langName: string) => string };
const NAMES: Record<string, string> = { fa: "فارسی", en: "English" };
/** Built-in phrases. A language without an entry here cannot be spoken: the operator hands the call to a human instead. */
export const PHRASES: Record<string, Phrases> = {
  fa: {
    greeting: (n, org) => `سلام، من ${n} هستم، دستیار هوشمند ${org}. من یک سیستم هوش مصنوعی‌ام.`,
    reprompt: "متأسفم، متوجه نشدم. لطفاً دوباره و واضح‌تر بفرمایید.",
    handoff: "برای این موضوع بهتر است با یکی از همکاران ما صحبت کنید. لطفاً چند لحظه منتظر بمانید تا تماس را منتقل کنم.",
    confirm: (l) => `می‌خواهید مکالمه را به زبان ${l} ادامه دهیم؟`,
  },
  en: {
    greeting: (n, org) => `Hello, this is ${n}, the AI assistant of ${org}. I am an automated system.`,
    reprompt: "Sorry, I did not catch that. Could you please say it again?",
    handoff: "For this, it is best to speak with one of our colleagues. Please hold for a moment while I transfer your call.",
    confirm: (l) => `Would you like to continue in ${l}?`,
  },
};
const FALLBACK_ORG: Record<string, string> = { fa: "سازمان", en: "our organization" };

export type AgentConfig = {
  operator: AiOperatorProfile;
  policy: LanguagePolicy;
  kb: ApprovedAnswer[];
  orgName?: string;
  recordingNotice?: Record<string, string>; // only spoken if the organisation configured it (policy not decided by this code)
  customerPreferredLanguage?: string | null;
  confidenceThreshold?: number; // default 0.6
  maxFailures?: number; // consecutive misunderstandings before a human is called (default 2)
  maxTurns?: number; // default 20
  handoffQueue?: string; // default "human-general"
};

export type SessionSummary = {
  outcome: "in_progress" | "resolved_by_ai" | "handed_to_human";
  handoffReason: string | null;
  language: string;
  turns: number;
  answerIds: string[];
  transcript: { who: "ai" | "caller"; text: string; language: string }[];
};

export class ConversationSession {
  private c: AgentConfig;
  private lang: string;
  private pendingLang: string | null = null;
  private turns = 0;
  private failures = 0;
  private silences = 0;
  private done = false;
  private handoffReason: string | null = null;
  private answers: string[] = [];
  private log: SessionSummary["transcript"] = [];

  constructor(c: AgentConfig) {
    this.c = c;
    const langs = c.operator.languages.filter((l) => c.policy.supported.includes(l) && PHRASES[l]);
    const pref = c.customerPreferredLanguage;
    this.lang = pref && langs.includes(pref) ? pref : langs.includes(c.policy.default) ? c.policy.default : langs[0] ?? c.policy.default;
  }

  private say(kind: Extract<Action, { type: "speak" }>["kind"], text: string, language = this.lang, answerId?: string): Action {
    this.log.push({ who: "ai", text, language });
    return { type: "speak", kind, language, text, ...(answerId ? { answerId } : {}) };
  }
  private handoff(reason: string): Action[] {
    this.done = true;
    this.handoffReason = reason;
    const p = PHRASES[this.lang];
    return [...(p ? [this.say("handoff_notice", p.handoff)] : []), { type: "handoff", reason, queue: this.c.handoffQueue ?? "human-general" }];
  }

  /** First actions of the call: greeting that discloses the AI, then the recording notice if configured. */
  start(): Action[] {
    const p = PHRASES[this.lang];
    if (!p || this.c.operator.status === "disabled") return this.handoff("operator cannot speak any supported language");
    const name = this.c.operator.displayName[this.lang as "fa" | "en"] ?? this.c.operator.displayName.en;
    const out = [this.say("greeting", p.greeting(name, this.c.orgName ?? FALLBACK_ORG[this.lang] ?? "our organization"))];
    const rn = this.c.recordingNotice?.[this.lang];
    if (rn) out.push(this.say("recording_notice", rn));
    return out;
  }

  /** Processes one caller utterance (already transcribed and classified). */
  handle(u: NluResult): Action[] {
    if (this.done) return [];
    this.turns++;
    this.log.push({ who: "caller", text: u.text, language: this.lang });
    if (this.turns > (this.c.maxTurns ?? 20)) return this.handoff("max turns reached");
    const p = PHRASES[this.lang];

    if (!u.text.trim()) {
      if (++this.silences >= 2) return this.handoff("no input");
      return [this.say("reprompt", p.reprompt)];
    }
    this.silences = 0;

    if (this.pendingLang) {
      const target = this.pendingLang;
      this.pendingLang = null;
      if (u.confirmation === true) this.lang = target; // otherwise stay in the current language
    } else if (u.language && u.language.language.split(/[-_]/)[0] !== this.lang) {
      const d = chooseLanguage({ policy: this.c.policy, operatorLanguages: this.c.operator.languages.filter((l) => PHRASES[l]), customerPreferred: this.c.customerPreferredLanguage, detected: u.language });
      if (d.action === "handoff") return this.handoff(d.reason);
      if (d.action === "confirm" && d.language !== this.lang) {
        this.pendingLang = d.language;
        return [this.say("confirm_language", PHRASES[d.language].confirm(NAMES[d.language] ?? d.language), d.language)];
      }
      if (d.action === "proceed") this.lang = d.language;
    }

    if (u.wantsHuman) return this.handoff("caller asked for a person");
    const dec = decideTurn({ intent: u.intent, confidence: u.confidence, language: this.lang, kb: this.c.kb, threshold: this.c.confidenceThreshold });
    if (dec.type === "answer") {
      this.failures = 0;
      this.answers.push(dec.answerId);
      return [this.say("answer", dec.text, this.lang, dec.answerId)];
    }
    // not understood: ask again, but only up to the limit; every other reason goes to a human at once
    if (dec.reason === "low confidence" || dec.reason === "intent not understood") {
      if (++this.failures >= (this.c.maxFailures ?? 2)) return this.handoff(dec.reason);
      return [this.say("reprompt", PHRASES[this.lang].reprompt)];
    }
    return this.handoff(dec.reason);
  }

  summary(): SessionSummary {
    return {
      outcome: this.handoffReason ? "handed_to_human" : this.answers.length ? "resolved_by_ai" : "in_progress",
      handoffReason: this.handoffReason, language: this.lang, turns: this.turns, answerIds: [...this.answers], transcript: [...this.log],
    };
  }
}

/** One full audio turn: speech -> text -> understanding -> decision -> speech. Providers are injected. */
export async function audioTurn(p: { session: ConversationSession; stt: SttAdapter; nlu: NluAdapter; tts: TtsAdapter; voiceId: string; audio: Uint8Array; language: string }) {
  const heard = await p.stt.transcribe(p.audio, p.language);
  const understood = await p.nlu.classify(heard.text, p.language);
  const actions = p.session.handle({ ...understood, text: heard.text });
  const spoken: { action: Extract<Action, { type: "speak" }>; audio: Uint8Array }[] = [];
  for (const a of actions) if (a.type === "speak") spoken.push({ action: a, audio: await p.tts.synthesize(a.text, a.language, p.voiceId) });
  return { actions, spoken };
}
