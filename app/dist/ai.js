// Provider-independent seams for the speech and conversation engines. No provider is bound yet.
export class NotConnectedError extends Error {
    constructor(what) {
        super(`${what} is not connected yet`);
        this.name = "NotConnectedError";
    }
}
export const notConnectedStt = { transcribe: async () => { throw new NotConnectedError("Speech-to-text engine"); } };
export const notConnectedTts = { synthesize: async () => { throw new NotConnectedError("Text-to-speech engine"); } };
/** Intents the AI must never answer or decide itself (financial or legal commitments). */
export const SENSITIVE_INTENTS = ["payment", "credit", "legal_commitment"];
export function decideTurn(p) {
    const { intent, confidence, language, kb } = p;
    if (!intent)
        return { type: "handoff", reason: "intent not understood" };
    if ((p.sensitiveIntents ?? SENSITIVE_INTENTS).includes(intent))
        return { type: "handoff", reason: "sensitive topic" };
    if (confidence < (p.threshold ?? 0.6))
        return { type: "handoff", reason: "low confidence" };
    const hit = kb.find((a) => a.approved && a.intent === intent && a.language === language);
    return hit ? { type: "answer", answerId: hit.id, text: hit.text } : { type: "handoff", reason: "no approved answer in this language" };
}
