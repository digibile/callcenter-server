// Persian text normalisation and error rates for comparing speech-recognition output with a reference transcript.

const DIGITS: Record<string, string> = { "۰": "0", "۱": "1", "۲": "2", "۳": "3", "۴": "4", "۵": "5", "۶": "6", "۷": "7", "۸": "8", "۹": "9", "٠": "0", "١": "1", "٢": "2", "٣": "3", "٤": "4", "٥": "5", "٦": "6", "٧": "7", "٨": "8", "٩": "9" };

export function normalizeFa(s: string): string {
  return s
    .replace(/[۰-۹٠-٩]/g, (c) => DIGITS[c])
    .replace(/ي|ى/g, "ی").replace(/ك/g, "ک").replace(/ۀ|ة/g, "ه")
    .replace(/[\u064B-\u065F\u0670\u0640]/g, "") // diacritics, dagger alef, tatweel
    .replace(/[\u200c\u200d\u200f\u200e]/g, " ") // ZWNJ etc.: engines disagree on it, so compare as a space
    .replace(/[\p{P}\p{S}]/gu, " ")
    .toLowerCase().replace(/\s+/g, " ").trim();
}

function distance<T>(a: T[], b: T[]): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return dp[a.length][b.length];
}

export type ErrorRate = { errors: number; length: number; rate: number };
const rate = (errors: number, length: number): ErrorRate => ({ errors, length, rate: length ? errors / length : errors ? 1 : 0 });

export function wer(reference: string, hypothesis: string): ErrorRate {
  const r = normalizeFa(reference).split(" ").filter(Boolean), h = normalizeFa(hypothesis).split(" ").filter(Boolean);
  return rate(distance(r, h), r.length);
}
export function cer(reference: string, hypothesis: string): ErrorRate {
  const r = [...normalizeFa(reference).replace(/ /g, "")], h = [...normalizeFa(hypothesis).replace(/ /g, "")];
  return rate(distance(r, h), r.length);
}
