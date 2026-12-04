// Generates a sample of every AI operator's lines with a text-to-speech engine, plus an index.html to listen to them.
//   TTS_URL=http://localhost:9100/tts VOICES_FILE=voices.json node tools/gen-voices.ts ai-operator-voice-scripts.csv ./voices [--telephone]
// VOICES_FILE maps each operator to an engine voice id: {"ai-op-01":"voiceA", ...} or {"female":[10 ids],"male":[10 ids]} (assigned in order).
// Optional: TTS_HEADERS='{"Authorization":"..."}'  TTS_BODY='{"input":"{text}","lang":"{language}","voice":"{voice}"}' (default {text,language,voice}).
// The engine must answer with a WAV file. --telephone also writes what a caller hears after the phone network (8 kHz G.711).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HttpTtsAdapter } from "../src/adapters.ts";
import { simulateTelephone, wavDecode } from "../src/audio-codec.ts";
import { parseCsv } from "../src/csv.ts";

const [csvPath, outDir] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const phone = process.argv.includes("--telephone"), env = process.env;
if (!csvPath || !outDir || !env.TTS_URL || !env.VOICES_FILE) { console.error("usage: TTS_URL=... VOICES_FILE=voices.json node tools/gen-voices.ts <scripts.csv> <outDir> [--telephone]"); process.exit(2); }

const [head, ...rows] = parseCsv(readFileSync(csvPath, "utf8"));
const col = (n: string) => head.indexOf(n);
const need = ["operator_id", "name_fa", "name_en", "voice", "lang", "line_type", "text"].filter((n) => col(n) < 0);
if (need.length) { console.error(`CSV is missing columns: ${need.join(", ")}`); process.exit(2); }
const items = rows.map((r) => ({ op: r[col("operator_id")], nameFa: r[col("name_fa")], nameEn: r[col("name_en")], gender: r[col("voice")], lang: r[col("lang")], kind: r[col("line_type")], text: r[col("text")] }));

// voice assignment
const vf = JSON.parse(readFileSync(env.VOICES_FILE, "utf8")) as Record<string, string | string[]>;
const ops = [...new Set(items.map((i) => i.op))], gender = new Map(items.map((i) => [i.op, i.gender]));
const voiceOf = new Map<string, string>();
for (const op of ops) {
  const direct = vf[op];
  if (typeof direct === "string") { voiceOf.set(op, direct); continue; }
  const pool = vf[gender.get(op)!];
  if (Array.isArray(pool)) { const idx = ops.filter((o) => gender.get(o) === gender.get(op)).indexOf(op); if (pool[idx]) voiceOf.set(op, pool[idx]); }
}
const missing = ops.filter((o) => !voiceOf.has(o));
if (missing.length) { console.error(`no voice assigned for: ${missing.join(", ")}`); process.exit(2); }

const fill = (v: unknown, m: Record<string, string>): unknown => typeof v === "string" ? v.replace(/\{(text|language|voice)\}/g, (_, k) => m[k]) : Array.isArray(v) ? v.map((x) => fill(x, m)) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x, m)])) : v;
const tts = new HttpTtsAdapter({ url: env.TTS_URL, headers: env.TTS_HEADERS ? JSON.parse(env.TTS_HEADERS) : undefined, buildBody: env.TTS_BODY ? (text, language, voice) => fill(JSON.parse(env.TTS_BODY!), { text, language, voice }) : undefined });
mkdirSync(outDir, { recursive: true });
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
let failed = 0;
const byOp = new Map<string, string[]>();
for (const it of items) {
  const base = `${it.op}_${it.lang}_${it.kind}`;
  try {
    const wav = await tts.synthesize(it.text, it.lang, voiceOf.get(it.op)!);
    wavDecode(wav); // rejects anything that is not 16-bit PCM WAV
    writeFileSync(join(outDir, base + ".wav"), wav);
    if (phone) writeFileSync(join(outDir, base + ".phone.wav"), simulateTelephone(wav));
    const html = `<div class="l"><div>${esc(it.kind)} · ${esc(it.lang)}</div><div dir="auto">${esc(it.text)}</div><audio controls preload="none" src="${base}.wav"></audio>${phone ? `<audio controls preload="none" src="${base}.phone.wav"></audio><small>صدای تلفن</small>` : ""}</div>`;
    byOp.set(it.op, [...(byOp.get(it.op) ?? []), html]);
    console.log("ok ", base);
  } catch (e) { failed++; console.log("FAIL", base, (e as Error).message); }
}
const sections = ops.map((op) => { const f = items.find((i) => i.op === op)!; return `<section><h2>${esc(f.nameFa)} / ${esc(f.nameEn)} <small>${esc(op)} · ${f.gender === "female" ? "خانم" : "آقا"} · voice: ${esc(voiceOf.get(op)!)}</small></h2>${(byOp.get(op) ?? []).join("")}</section>`; }).join("\n");
writeFileSync(join(outDir, "index.html"), `<!doctype html><html lang="fa" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>نمونه صدای اپراتورها</title><style>body{font:15px/1.8 Tahoma,sans-serif;margin:16px;background:#f3f6fb;color:#14213a}section{background:#fff;border:1px solid #d9e1ee;border-radius:10px;padding:12px;margin:10px 0}.l{border-top:1px solid #eee;padding:6px 0}audio{display:block;max-width:100%;margin:4px 0}h2{font-size:17px;margin:0}small{color:#5a6781}</style><h1>نمونه صدای اپراتورها</h1>${sections}</html>`);
console.log(`\ndone: ${items.length - failed}/${items.length} lines -> ${outDir}/index.html`);
process.exit(failed ? 1 : 0);
