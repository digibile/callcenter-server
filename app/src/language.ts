export type LanguagePolicy = {
  default: string; // e.g. "fa"
  supported: string[]; // languages the organisation officially supports
  confirmBelow: number; // detection confidence under which the customer is asked to confirm
};

export type LanguageDecision =
  | { action: "proceed"; language: string; reason: string }
  | { action: "confirm"; language: string; reason: string } // ask: "Shall we continue in X?"
  | { action: "handoff"; reason: string }; // no operator language fits: route to a human

const primary = (l: string) => l.toLowerCase().split(/[-_]/)[0];

/** Picks the conversation language. Stored preference wins unless the caller clearly switches. */
export function chooseLanguage(p: {
  policy: LanguagePolicy;
  operatorLanguages: string[];
  customerPreferred?: string | null;
  detected?: { language: string; confidence: number } | null;
}): LanguageDecision {
  const allowed = p.operatorLanguages.map(primary).filter((l) => p.policy.supported.map(primary).includes(l));
  if (!allowed.length) return { action: "handoff", reason: "operator has no supported language" };
  const pref = p.customerPreferred ? primary(p.customerPreferred) : null;
  const det = p.detected ? { language: primary(p.detected.language), confidence: p.detected.confidence } : null;

  if (det && det.language !== pref) {
    if (!allowed.includes(det.language)) return { action: "handoff", reason: `unsupported language: ${det.language}` };
    return det.confidence >= p.policy.confirmBelow && !pref
      ? { action: "proceed", language: det.language, reason: "detected with high confidence" }
      : { action: "confirm", language: det.language, reason: pref ? "caller switched language" : "low detection confidence" };
  }
  if (pref && allowed.includes(pref)) return { action: "proceed", language: pref, reason: "stored customer preference" };
  const def = primary(p.policy.default);
  return { action: "proceed", language: allowed.includes(def) ? def : allowed[0], reason: "default language" };
}
