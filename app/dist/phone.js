// Normalises Iranian phone formats to the canonical "98..." digit form that
// the Novatel APIs use (e.g. 989301752648, 982173076996).
// Five-digit organisation short codes and internal extensions are returned as-is.
const FA = "۰۱۲۳۴۵۶۷۸۹";
const AR = "٠١٢٣٤٥٦٧٨٩";
export function toLatinDigits(s) {
    return s.replace(/[۰-۹٠-٩]/g, (c) => {
        const i = FA.indexOf(c);
        return String(i >= 0 ? i : AR.indexOf(c));
    });
}
export function normalizeIranPhone(input) {
    if (!input)
        return null;
    let d = toLatinDigits(input).replace(/[^\d+]/g, "");
    if (d.startsWith("+"))
        d = d.slice(1);
    if (d.startsWith("0098"))
        d = d.slice(2); // 0098... -> 98...
    if (d.startsWith("98") && d.length >= 11)
        return d;
    if (d.startsWith("0") && d.length >= 10)
        return "98" + d.slice(1);
    if (/^9\d{9}$/.test(d))
        return "98" + d; // mobile without leading 0
    if (/^[1-8]\d{9}$/.test(d))
        return "98" + d; // landline with area code, no 0
    if (/^\d{3,6}$/.test(d))
        return d; // short code / extension: keep
    return null;
}
/**
 * Normalises any caller number to digits with country code (no "+").
 * - "+" or "00" prefix: treated as international, digits kept (8-15 digits).
 * - No prefix: Iranian formats are tried first, then 11-15 digit numbers are assumed to
 *   already carry a country code. A bare national-format foreign number (no "+"/"00")
 *   cannot be resolved without knowing the country; Novatel normally sends full digits.
 */
export function normalizePhone(input) {
    if (!input)
        return null;
    const raw = toLatinDigits(input).trim();
    let d = raw.replace(/\D/g, "");
    if (raw.startsWith("+") || d.startsWith("00")) {
        if (d.startsWith("00"))
            d = d.slice(2);
        return d.length >= 8 && d.length <= 15 ? d : null;
    }
    const ir = normalizeIranPhone(raw);
    if (ir)
        return ir;
    return /^[1-9]\d{10,14}$/.test(d) ? d : null;
}
// Same line may appear as "982173076996" or "2173076996" across API responses.
export function sameNumber(a, b) {
    const na = normalizePhone(a);
    const nb = normalizePhone(b);
    return na !== null && na === nb;
}
