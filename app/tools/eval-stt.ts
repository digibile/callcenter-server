// Measures a speech-to-text engine on YOUR audio, optionally after simulating the phone network (8 kHz G.711).
//   STT_URL=http://localhost:9000/transcribe node tools/eval-stt.ts ./samples [--telephone] [--law alaw] [--out result.json]
// ./samples holds pairs: name.wav + name.txt (the reference transcript). Settings (environment):
//   STT_URL (required)  STT_MODE=octet|multipart (default multipart)  STT_FILE_FIELD (default file)
//   STT_LANG (default fa)  STT_LANG_PARAM (default language; empty = not sent)  STT_TEXT_PATH (default text)
//   STT_EXTRA='{"model":"..."}'  STT_HEADERS='{"Authorization":"Bearer ..."}'
import { readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { HttpSttAdapter } from "../src/adapters.ts";
import { simulateTelephone } from "../src/audio-codec.ts";
import { cer, wer } from "../src/text-fa.ts";

const args = process.argv.slice(2);
const dir = args.find((a) => !a.startsWith("--") && args[args.indexOf(a) - 1] !== "--out" && args[args.indexOf(a) - 1] !== "--law");
const flag = (n: string) => args.includes(n), val = (n: string) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
const env = process.env;
if (!dir || !env.STT_URL) { console.error("usage: STT_URL=... node tools/eval-stt.ts <dir with .wav + .txt> [--telephone] [--law ulaw|alaw] [--out file.json]"); process.exit(2); }

const stt = new HttpSttAdapter({
  url: env.STT_URL, mode: env.STT_MODE === "octet" ? "octet" : "multipart", fileField: env.STT_FILE_FIELD,
  languageParam: env.STT_LANG_PARAM ?? "language", textPath: env.STT_TEXT_PATH,
  extraFields: env.STT_EXTRA ? JSON.parse(env.STT_EXTRA) : undefined, headers: env.STT_HEADERS ? JSON.parse(env.STT_HEADERS) : undefined,
});
const names = readdirSync(dir).filter((f) => f.endsWith(".wav")).sort().filter((f) => existsSync(join(dir, f.replace(/\.wav$/, ".txt"))));
if (!names.length) { console.error(`no name.wav + name.txt pairs in ${dir}`); process.exit(2); }

const law = val("--law") === "alaw" ? "alaw" : "ulaw", phone = flag("--telephone");
let eW = 0, nW = 0, eC = 0, nC = 0, failed = 0;
const lat: number[] = [], rows: object[] = [];
for (const n of names) {
  const ref = readFileSync(join(dir, n.replace(/\.wav$/, ".txt")), "utf8");
  let audio = new Uint8Array(readFileSync(join(dir, n)));
  if (phone) audio = simulateTelephone(audio, law);
  const t0 = performance.now();
  try {
    const r = await stt.transcribe(audio, env.STT_LANG ?? "fa");
    const ms = Math.round(performance.now() - t0), w = wer(ref, r.text), c = cer(ref, r.text);
    eW += w.errors; nW += w.length; eC += c.errors; nC += c.length; lat.push(ms);
    rows.push({ file: n, wer: +w.rate.toFixed(3), cer: +c.rate.toFixed(3), ms, hypothesis: r.text });
    console.log(`${n.padEnd(28)} WER ${(w.rate * 100).toFixed(1).padStart(5)}%  CER ${(c.rate * 100).toFixed(1).padStart(5)}%  ${ms} ms`);
  } catch (e) { failed++; rows.push({ file: n, error: (e as Error).message }); console.log(`${n.padEnd(28)} FAILED: ${(e as Error).message}`); }
}
lat.sort((a, b) => a - b);
const pct = (p: number) => (lat.length ? lat[Math.min(lat.length - 1, Math.floor(p * lat.length))] : null);
const summary = { files: names.length, failed, phoneSimulation: phone ? law : "off", wer: nW ? +(eW / nW).toFixed(4) : null, cer: nC ? +(eC / nC).toFixed(4) : null, latencyMsP50: pct(0.5), latencyMsP95: pct(0.95) };
console.log("\nSUMMARY", JSON.stringify(summary));
if (val("--out")) writeFileSync(val("--out")!, JSON.stringify({ summary, rows }, null, 2));
process.exit(failed ? 1 : 0);
