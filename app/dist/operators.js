// AI operator profiles: configuration only. A profile is "draft" until a real SIP identity
// (see the Novatel IP Phone guide) and real STT/TTS engines are attached.
export const ROLE_LABELS = {
    general: { fa: "اپراتور هوشمند عمومی", en: "General assistant" },
    services: { fa: "اپراتور هوشمند خدمات", en: "Services assistant" },
    followup: { fa: "اپراتور هوشمند پیگیری", en: "Follow-up assistant" },
    support: { fa: "اپراتور هوشمند پشتیبانی", en: "Support assistant" },
};
const mk = (n, fa, en, voiceGender, role) => ({
    id: `ai-op-${String(n).padStart(2, "0")}`,
    displayName: { fa, en },
    voiceGender,
    role,
    defaultLanguage: "fa",
    languages: ["fa", "en"], // proposed default; extend once the foreign-customer languages are confirmed
    status: "draft",
    aiDisclosure: true,
    sip: null,
    stt: null,
    tts: null,
});
/** 10 female + 10 male voice personas; roles follow the project brief. */
export const AI_OPERATOR_SEED = [
    mk(1, "سارا", "Sara", "female", "general"),
    mk(2, "مریم", "Maryam", "female", "general"),
    mk(3, "نگار", "Negar", "female", "general"),
    mk(4, "الهام", "Elham", "female", "services"),
    mk(5, "ریحانه", "Reyhaneh", "female", "services"),
    mk(6, "نیلوفر", "Niloufar", "female", "services"),
    mk(7, "آرزو", "Arezoo", "female", "followup"),
    mk(8, "پریسا", "Parisa", "female", "followup"),
    mk(9, "سمیرا", "Samira", "female", "support"),
    mk(10, "یاسمن", "Yasaman", "female", "support"),
    mk(11, "امیر", "Amir", "male", "general"),
    mk(12, "علی", "Ali", "male", "general"),
    mk(13, "رضا", "Reza", "male", "general"),
    mk(14, "حسین", "Hossein", "male", "services"),
    mk(15, "مهدی", "Mahdi", "male", "services"),
    mk(16, "پویا", "Pouya", "male", "services"),
    mk(17, "کیان", "Kian", "male", "followup"),
    mk(18, "آرش", "Arash", "male", "followup"),
    mk(19, "سینا", "Sina", "male", "support"),
    mk(20, "بابک", "Babak", "male", "support"),
];
/** Returns a list of problems; empty means valid. */
export function validateOperators(list) {
    const errs = [];
    const ids = new Set(), fa = new Set(), en = new Set();
    for (const o of list) {
        if (ids.has(o.id))
            errs.push(`duplicate id ${o.id}`);
        if (fa.has(o.displayName.fa) || en.has(o.displayName.en))
            errs.push(`duplicate name ${o.id}`);
        ids.add(o.id);
        fa.add(o.displayName.fa);
        en.add(o.displayName.en);
        if (!o.languages.includes(o.defaultLanguage))
            errs.push(`${o.id}: defaultLanguage not in languages`);
        if (o.aiDisclosure !== true)
            errs.push(`${o.id}: aiDisclosure must be true`);
        if (o.status === "active" && (!o.sip || !o.stt || !o.tts))
            errs.push(`${o.id}: active requires sip, stt and tts`);
    }
    return errs;
}
