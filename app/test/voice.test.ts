import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import type { AddressInfo } from "node:net";
import { alawDecode, alawEncode, resample, simulateTelephone, ulawDecode, ulawDecodeSample, ulawEncode, ulawEncodeSample, wavDecode, wavEncode } from "../src/audio-codec.ts";
import { cer, normalizeFa, wer } from "../src/text-fa.ts";
import { HttpSttAdapter, HttpTtsAdapter } from "../src/adapters.ts";
import { parseCsv } from "../src/csv.ts";

const tone = (hz: number, rate: number, secs: number, amp = 12000) => Int16Array.from({ length: Math.round(rate * secs) }, (_, i) => Math.round(amp * Math.sin((2 * Math.PI * hz * i) / rate)));
const rms = (p: Int16Array) => Math.sqrt(p.reduce((a, x) => a + x * x, 0) / p.length);

test("G.711: known values, round trip error, sign symmetry", () => {
  assert.equal(ulawEncodeSample(0), 0xff);
  assert.equal(ulawDecodeSample(0xff), 0);
  const src = tone(440, 8000, 0.2);
  for (const [enc, dec] of [[ulawEncode, ulawDecode], [alawEncode, alawDecode]] as const) {
    const back = dec(enc(src));
    let worst = 0;
    for (let i = 0; i < src.length; i++) if (Math.abs(src[i]) > 500) worst = Math.max(worst, Math.abs(back[i] - src[i]) / Math.abs(src[i]));
    assert.ok(worst < 0.07, `relative error ${worst}`); // G.711 quantisation stays within a few percent above low levels
  }
  assert.equal(ulawDecodeSample(ulawEncodeSample(-8000)) < 0, true);
});

test("WAV encode/decode round trip; non-PCM is rejected", () => {
  const pcm = tone(300, 16000, 0.1);
  const w = wavDecode(wavEncode(pcm, 16000));
  assert.equal(w.sampleRate, 16000);
  assert.deepEqual([...w.pcm], [...pcm]);
  assert.throws(() => wavDecode(new Uint8Array(100)), /not a WAV/);
  const bad = wavEncode(pcm, 16000); bad[20] = 3; // float format code
  assert.throws(() => wavDecode(bad), /only 16-bit PCM/);
});

test("resample keeps duration; a phone-band simulation removes content above 4 kHz but keeps speech band", () => {
  const up = resample(tone(1000, 8000, 0.5), 8000, 16000);
  assert.equal(up.length, 8000);
  const low = wavDecode(simulateTelephone(wavEncode(tone(1000, 16000, 0.5), 16000))).pcm;
  const high = wavDecode(simulateTelephone(wavEncode(tone(6000, 16000, 0.5), 16000))).pcm;
  assert.equal(low.length, 8000);
  assert.ok(rms(low) > 0.6 * rms(tone(1000, 16000, 0.5)), "1 kHz survives");
  assert.ok(rms(high) < 0.5 * rms(tone(6000, 16000, 0.5)), "6 kHz is attenuated");
});

test("Persian normalisation and error rates", () => {
  assert.equal(normalizeFa("كتاب‌های ۱۲۳ يك"), normalizeFa("کتاب های 123 یک")); // Arabic letters, ZWNJ, digits
  assert.equal(normalizeFa("سَلام، دنیا!"), "سلام دنیا");
  assert.equal(wer("سلام دنیا خوبی", "سلام دنیا خوبی").rate, 0);
  assert.equal(wer("سلام دنیا خوبی", "سلام دنیا").errors, 1);
  assert.ok(Math.abs(wer("سلام دنیا خوبی", "سلام دنیا").rate - 1 / 3) < 1e-9);
  assert.equal(wer("", "x").rate, 1);
  assert.ok(cer("سلام", "سلان").rate === 0.25);
});

test("CSV parser handles quotes, commas, BOM, CRLF", () => {
  assert.deepEqual(parseCsv('\uFEFFa,b\r\n1,"x, ""y"""\r\n2,\n'), [["a", "b"], ["1", 'x, "y"'], ["2", ""]]);
});

async function mock(handler: (req: Request, body: Buffer) => Response | Promise<Response>) {
  const srv = createServer(async (rq, rs) => {
    const chunks: Buffer[] = []; for await (const c of rq) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const r = await handler(new Request("http://x" + rq.url, { method: rq.method, headers: rq.headers as Record<string, string>, body: new Uint8Array(body).buffer }), body);
    rs.writeHead(r.status, Object.fromEntries(r.headers)); rs.end(Buffer.from(await r.arrayBuffer()));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, close: () => srv.close() };
}

test("HttpSttAdapter: octet and multipart modes, paths, errors", async () => {
  let seen = { ct: "", url: "", body: "" };
  const s = await mock((rq, b) => { seen = { ct: rq.headers.get("content-type") ?? "", url: rq.url, body: b.toString("latin1") }; return Response.json({ result: { transcript: "سلام" }, score: 0.9 }); });
  try {
    const a = new HttpSttAdapter({ url: s.url + "/stt", mode: "octet", textPath: "result.transcript", confidencePath: "score" });
    assert.deepEqual(await a.transcribe(new Uint8Array([1, 2, 3]), "fa"), { text: "سلام", confidence: 0.9 });
    assert.match(seen.url, /language=fa/);
    assert.equal(seen.ct, "audio/wav");
    const m = new HttpSttAdapter({ url: s.url + "/stt", mode: "multipart", fileField: "audio", extraFields: { model: "m1" }, textPath: "result.transcript" });
    assert.equal((await m.transcribe(new Uint8Array([9]), "en")).confidence, 0.8); // none reported -> default
    assert.match(seen.ct, /multipart\/form-data/);
    assert.ok(seen.body.includes('name="audio"') && seen.body.includes('name="model"') && seen.body.includes('name="language"'));
    await assert.rejects(new HttpSttAdapter({ url: s.url, mode: "octet", textPath: "nope.here" }).transcribe(new Uint8Array(), "fa"), /no text/);
  } finally { s.close(); }
  const bad = await mock(() => new Response("x", { status: 500 }));
  try { await assert.rejects(new HttpSttAdapter({ url: bad.url, mode: "octet" }).transcribe(new Uint8Array(), "fa"), /HTTP 500/); } finally { bad.close(); }
});

test("HttpTtsAdapter: default and custom bodies, errors", async () => {
  let got: any;
  const s = await mock((_, b) => { got = JSON.parse(b.toString()); return new Response(new Uint8Array(wavEncode(tone(200, 16000, 0.1), 16000)).buffer); });
  try {
    const a = new HttpTtsAdapter({ url: s.url });
    assert.equal(wavDecode(await a.synthesize("سلام", "fa", "v1")).sampleRate, 16000);
    assert.deepEqual(got, { text: "سلام", language: "fa", voice: "v1" });
    await new HttpTtsAdapter({ url: s.url, buildBody: (t, l, v) => ({ input: t, lang: l, speaker: v }) }).synthesize("x", "en", "v2");
    assert.deepEqual(got, { input: "x", lang: "en", speaker: "v2" });
  } finally { s.close(); }
  const bad = await mock(() => new Response("no", { status: 503 }));
  try { await assert.rejects(new HttpTtsAdapter({ url: bad.url }).synthesize("x", "fa", "v"), /HTTP 503/); } finally { bad.close(); }
});

// async on purpose: the mock server lives in THIS process, so a synchronous spawn would block its event loop and deadlock the request
const run = (script: string, args: string[], env: Record<string, string>) =>
  new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    const p = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", script, ...args], { env: { ...process.env, ...env } });
    let stdout = "", stderr = "";
    p.stdout.on("data", (d) => (stdout += d)); p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (status) => resolve({ status, stdout, stderr }));
  });

test("tools/eval-stt.ts reports WER/CER, supports the phone simulation, fails on engine errors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ev-"));
  const a = wavEncode(tone(300, 16000, 0.5), 16000), b = wavEncode(tone(300, 16000, 1), 16000);
  writeFileSync(join(dir, "a.wav"), a); writeFileSync(join(dir, "a.txt"), "سلام دنیا خوبی");
  writeFileSync(join(dir, "b.wav"), b); writeFileSync(join(dir, "b.txt"), "من اینجا هستم");
  const wavLen = (x: Uint8Array) => wavDecode(x).pcm.length;
  const s = await mock((_, body) => { const n = wavDecode(new Uint8Array(multipartFile(body))).pcm.length; return Response.json({ text: n === wavLen(a) ? "سلام دنیا خوبی" : "من اینجا" }); });
  try {
    for (const extra of [[], ["--telephone"]]) {
      const r = await run("tools/eval-stt.ts", [dir, ...extra, "--out", join(dir, "o.json")], { STT_URL: s.url });
      assert.equal(r.status, 0, r.stderr + r.stdout);
      const sum = JSON.parse(readFileSync(join(dir, "o.json"), "utf8")).summary;
      assert.equal(sum.files, 2);
      assert.ok(Math.abs(sum.wer - 1 / 6) < 1e-3, `WER ${sum.wer}`); // 1 missing word in 6
      assert.equal(sum.phoneSimulation, extra.length ? "ulaw" : "off");
    }
    assert.equal((await run("tools/eval-stt.ts", [dir], { STT_URL: s.url + "/x", STT_TEXT_PATH: "nope" })).status, 1);
    assert.equal((await run("tools/eval-stt.ts", [dir], {})).status, 2);
  } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
});
function multipartFile(body: Buffer): Buffer {
  const s = body.toString("latin1"), i = s.indexOf("RIFF");
  const end = s.lastIndexOf("\r\n--");
  return body.subarray(i, end);
}

test("tools/gen-voices.ts writes every line, assigns voices by gender, builds the listening page", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gv-"));
  const csv = "operator_id,name_fa,name_en,voice,role,lang,line_type,text\nai-op-01,سارا,Sara,female,general,fa,greeting,\"سلام، من سارا هستم\"\nai-op-01,سارا,Sara,female,general,en,greeting,\"Hello, this is Sara\"\nai-op-11,امیر,Amir,male,general,fa,greeting,سلام\n";
  writeFileSync(join(dir, "s.csv"), csv);
  writeFileSync(join(dir, "v.json"), JSON.stringify({ female: ["F1"], male: ["M1"] }));
  const used: string[] = [];
  const s = await mock((_, b) => { const j = JSON.parse(b.toString()); used.push(`${j.voice}:${j.language}`); return new Response(new Uint8Array(wavEncode(tone(200, 16000, 0.1), 16000)).buffer); });
  try {
    const r = await run("tools/gen-voices.ts", [join(dir, "s.csv"), join(dir, "out"), "--telephone"], { TTS_URL: s.url, VOICES_FILE: join(dir, "v.json") });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.deepEqual(used.sort(), ["F1:en", "F1:fa", "M1:fa"]);
    const files = readdirSync(join(dir, "out"));
    assert.equal(files.filter((f) => f.endsWith(".wav") && !f.endsWith(".phone.wav")).length, 3);
    assert.equal(files.filter((f) => f.endsWith(".phone.wav")).length, 3);
    const html = readFileSync(join(dir, "out", "index.html"), "utf8");
    assert.ok(html.includes("voice: F1") && html.includes("voice: M1") && html.includes("ai-op-01_fa_greeting.wav"));
    // not enough voices -> refuses before calling the engine
    writeFileSync(join(dir, "v2.json"), JSON.stringify({ female: ["F1"], male: [] }));
    used.length = 0;
    const bad = await run("tools/gen-voices.ts", [join(dir, "s.csv"), join(dir, "out2")], { TTS_URL: s.url, VOICES_FILE: join(dir, "v2.json") });
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /no voice assigned for: ai-op-11/);
    assert.equal(used.length, 0);
    assert.ok(!existsSync(join(dir, "out2")));
  } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
});
