// Telephony audio helpers: G.711 (µ-law / A-law) <-> 16-bit PCM, resampling and WAV wrapping.
// Novatel's guide lists g711 ulaw (preferred), g711 alaw and opus; calls are 8 kHz. Speech engines usually want 16 kHz+ WAV.
const BIAS = 0x84, CLIP = 32635;
export function ulawEncodeSample(s) {
    const sign = s < 0 ? 0x80 : 0;
    let m = Math.min(Math.abs(s), CLIP) + BIAS;
    let exp = 7;
    for (let mask = 0x4000; (m & mask) === 0 && exp > 0; exp--, mask >>= 1) { /* find segment */ }
    return ~(sign | (exp << 4) | ((m >> (exp + 3)) & 0x0f)) & 0xff;
}
export function ulawDecodeSample(u) {
    u = ~u & 0xff;
    const t = (((u & 0x0f) << 3) + BIAS) << ((u & 0x70) >> 4);
    return u & 0x80 ? BIAS - t : t - BIAS;
}
export function alawEncodeSample(s) {
    const sign = s >= 0 ? 0x80 : 0;
    let m = s >= 0 ? s : -s - 1;
    if (m > 32767)
        m = 32767;
    let exp = 7;
    for (let mask = 0x4000; (m & mask) === 0 && exp > 0; exp--, mask >>= 1) { /* find segment */ }
    const mant = exp === 0 ? (m >> 4) & 0x0f : (m >> (exp + 3)) & 0x0f;
    return ((sign | (exp << 4) | mant) ^ 0x55) & 0xff;
}
export function alawDecodeSample(a) {
    a ^= 0x55;
    const exp = (a & 0x70) >> 4;
    let t = (a & 0x0f) << 4;
    t = exp === 0 ? t + 8 : (t + 0x108) << (exp - 1);
    return a & 0x80 ? t : -t;
}
export const ulawDecode = (b) => Int16Array.from(b, ulawDecodeSample);
export const ulawEncode = (p) => Uint8Array.from(p, ulawEncodeSample);
export const alawDecode = (b) => Int16Array.from(b, alawDecodeSample);
export const alawEncode = (p) => Uint8Array.from(p, alawEncodeSample);
/** Linear-interpolation resampler; when downsampling, a moving average first limits aliasing. Fine for speech, not for music. */
export function resample(pcm, from, to) {
    if (from === to || pcm.length === 0)
        return Int16Array.from(pcm);
    let src = pcm;
    if (to < from) {
        const w = Math.max(1, Math.round(from / to)), sm = new Float64Array(pcm.length);
        for (let i = 0; i < pcm.length; i++) {
            let acc = 0, n = 0;
            for (let k = -(w >> 1); k < w - (w >> 1); k++) {
                const j = i + k;
                if (j >= 0 && j < pcm.length) {
                    acc += pcm[j];
                    n++;
                }
            }
            sm[i] = acc / n;
        }
        src = sm;
    }
    const out = new Int16Array(Math.max(1, Math.floor((pcm.length * to) / from))), ratio = from / to;
    for (let i = 0; i < out.length; i++) {
        const x = i * ratio, i0 = Math.floor(x), i1 = Math.min(i0 + 1, src.length - 1), f = x - i0;
        out[i] = Math.max(-32768, Math.min(32767, Math.round(src[i0] * (1 - f) + src[i1] * f)));
    }
    return out;
}
export function wavEncode(pcm, sampleRate) {
    const out = new Uint8Array(44 + pcm.length * 2), v = new DataView(out.buffer);
    const tag = (o, s) => { for (let i = 0; i < 4; i++)
        out[o + i] = s.charCodeAt(i); };
    tag(0, "RIFF");
    v.setUint32(4, 36 + pcm.length * 2, true);
    tag(8, "WAVE");
    tag(12, "fmt ");
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, 1, true);
    v.setUint32(24, sampleRate, true);
    v.setUint32(28, sampleRate * 2, true);
    v.setUint16(32, 2, true);
    v.setUint16(34, 16, true);
    tag(36, "data");
    v.setUint32(40, pcm.length * 2, true);
    for (let i = 0; i < pcm.length; i++)
        v.setInt16(44 + i * 2, pcm[i], true);
    return out;
}
/** Reads 16-bit PCM WAV (mono, or stereo mixed to mono). Other encodings are rejected explicitly. */
export function wavDecode(b) {
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const tag = (o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
    if (b.length < 44 || tag(0) !== "RIFF" || tag(8) !== "WAVE")
        throw new Error("not a WAV file");
    let o = 12, fmt = null;
    while (o + 8 <= b.length) {
        const id = tag(o), size = v.getUint32(o + 4, true);
        if (id === "fmt ")
            fmt = { code: v.getUint16(o + 8, true), ch: v.getUint16(o + 10, true), rate: v.getUint32(o + 12, true), bits: v.getUint16(o + 22, true) };
        if (id === "data") {
            if (!fmt)
                throw new Error("WAV data before fmt");
            if (fmt.code !== 1 || fmt.bits !== 16)
                throw new Error(`unsupported WAV (format ${fmt.code}, ${fmt.bits} bit): only 16-bit PCM`);
            const n = Math.floor(Math.min(size, b.length - o - 8) / (2 * fmt.ch)), pcm = new Int16Array(n);
            for (let i = 0; i < n; i++) {
                let acc = 0;
                for (let c = 0; c < fmt.ch; c++)
                    acc += v.getInt16(o + 8 + (i * fmt.ch + c) * 2, true);
                pcm[i] = Math.round(acc / fmt.ch);
            }
            return { sampleRate: fmt.rate, pcm };
        }
        o += 8 + size + (size & 1);
    }
    throw new Error("WAV has no data chunk");
}
/** What a caller's audio looks like after the phone network: downsample to 8 kHz, G.711 round trip, back up. */
export function simulateTelephone(wav, law = "ulaw") {
    const { sampleRate, pcm } = wavDecode(wav), narrow = resample(pcm, sampleRate, 8000);
    const coded = law === "ulaw" ? ulawDecode(ulawEncode(narrow)) : alawDecode(alawEncode(narrow));
    return wavEncode(resample(coded, 8000, sampleRate), sampleRate);
}
