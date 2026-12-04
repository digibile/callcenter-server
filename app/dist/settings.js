export const SETTING_KEYS = ["businessHours", "routingRules", "languagePolicy", "retention"];
export const DEFAULT_LANGUAGE_POLICY = { default: "fa", supported: ["fa", "en"], confirmBelow: 0.8 };
const bad = (error) => ({ ok: false, error });
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const isInt = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
/** Validates and normalises one setting. Nothing is stored unless this says ok. */
export function validateSetting(key, v) {
    if (key === "businessHours") {
        if (!isObj(v) || typeof v.timeZone !== "string" || !isObj(v.weekly))
            return bad("businessHours needs timeZone and weekly");
        try {
            new Intl.DateTimeFormat("en", { timeZone: v.timeZone });
        }
        catch {
            return bad("unknown time zone");
        }
        const weekly = {};
        for (const [d, ivs] of Object.entries(v.weekly)) {
            if (!/^[0-6]$/.test(d) || !Array.isArray(ivs) || ivs.length > 4)
                return bad(`invalid day "${d}"`);
            let prevEnd = "";
            for (const iv of ivs) {
                if (!Array.isArray(iv) || iv.length !== 2 || !HHMM.test(iv[0]) || !HHMM.test(iv[1]))
                    return bad(`day ${d}: times must be HH:mm`);
                if (iv[0] >= iv[1])
                    return bad(`day ${d}: start must be before end`);
                if (iv[0] < prevEnd)
                    return bad(`day ${d}: intervals overlap or are unsorted`);
                prevEnd = iv[1];
            }
            if (ivs.length)
                weekly[Number(d)] = ivs;
        }
        return { ok: true, value: { timeZone: v.timeZone, weekly } };
    }
    if (key === "routingRules") {
        if (!Array.isArray(v) || v.length < 1 || v.length > 50)
            return bad("routingRules must be a list of 1-50 rules");
        const ids = new Set();
        const out = [];
        for (const r of v) {
            if (!isObj(r) || typeof r.id !== "string" || !/^[a-z0-9-]{2,40}$/.test(r.id))
                return bad("rule id must be 2-40 chars of a-z, 0-9, -");
            if (ids.has(r.id))
                return bad(`duplicate rule id ${r.id}`);
            ids.add(r.id);
            if (!isInt(r.priority, -1000, 1000))
                return bad(`${r.id}: priority must be an integer between -1000 and 1000`);
            if (!isObj(r.match) || !isObj(r.action))
                return bad(`${r.id}: match and action are required`);
            const m = r.match, allowed = ["intent", "wantsHuman", "outOfHours", "aiUnavailable", "lowConfidence"];
            for (const k of Object.keys(m))
                if (!allowed.includes(k))
                    return bad(`${r.id}: unknown condition "${k}"`);
            for (const k of ["wantsHuman", "outOfHours", "aiUnavailable", "lowConfidence"])
                if (k in m && typeof m[k] !== "boolean")
                    return bad(`${r.id}: ${k} must be true/false`);
            if ("intent" in m && (!Array.isArray(m.intent) || m.intent.length < 1 || m.intent.length > 10 || !m.intent.every((x) => typeof x === "string" && /^[a-z_]{2,30}$/.test(x))))
                return bad(`${r.id}: intent must be 1-10 names like "services"`);
            const a = r.action;
            if (a.type === "ai") {
                if (!["general", "services", "followup", "support"].includes(String(a.role)))
                    return bad(`${r.id}: unknown AI role`);
            }
            else if (a.type === "human") {
                if (typeof a.queue !== "string" || !/^[a-z0-9-]{2,40}$/.test(a.queue))
                    return bad(`${r.id}: human queue name is invalid`);
            }
            else if (a.type !== "out_of_hours")
                return bad(`${r.id}: unknown action type`);
            out.push({ id: r.id, priority: r.priority, match: m, action: a });
        }
        return { ok: true, value: out };
    }
    if (key === "languagePolicy") {
        const L = /^[a-z]{2}$/;
        if (!isObj(v) || typeof v.default !== "string" || !L.test(v.default) || !Array.isArray(v.supported) || v.supported.length < 1 || v.supported.length > 20 || !v.supported.every((x) => typeof x === "string" && L.test(x)))
            return bad("languagePolicy needs a 2-letter default and a list of 2-letter supported languages");
        if (!v.supported.includes(v.default))
            return bad("the default language must be among the supported ones");
        if (typeof v.confirmBelow !== "number" || v.confirmBelow < 0 || v.confirmBelow > 1)
            return bad("confirmBelow must be between 0 and 1");
        return { ok: true, value: { default: v.default, supported: [...new Set(v.supported)], confirmBelow: v.confirmBelow } };
    }
    if (key === "retention") {
        if (!isObj(v))
            return bad("retention must be an object");
        const e = v.eventsDays ?? null, a = v.auditDays ?? null;
        if (e !== null && !isInt(e, 30, 3650))
            return bad("eventsDays must be empty or 30-3650");
        if (a !== null && !isInt(a, 90, 3650))
            return bad("auditDays must be empty or 90-3650");
        return { ok: true, value: { eventsDays: e, auditDays: a } };
    }
    return bad("unknown setting");
}
