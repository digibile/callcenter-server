// Audio library rules: allowed categories (from the project brief) and content sniffing.
// Which audio formats Novatel can actually play into a call is NOT documented; MP3/WAV are accepted for storage only.
export const AUDIO_CATEGORIES = [
    "greeting", "org_intro", "services_intro", "loan_terms", "required_documents", "faq",
    "announcement", "hold", "closing", "out_of_hours", "campaign",
];
/** Detects MP3 or WAV by magic bytes; anything else is rejected, whatever the client claims. */
export function detectAudio(b) {
    if (b.length < 12)
        return null;
    const s = (i, n) => String.fromCharCode(...b.slice(i, i + n));
    if (s(0, 4) === "RIFF" && s(8, 4) === "WAVE")
        return { mime: "audio/wav", ext: "wav" };
    if (s(0, 3) === "ID3" || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0))
        return { mime: "audio/mpeg", ext: "mp3" };
    return null;
}
