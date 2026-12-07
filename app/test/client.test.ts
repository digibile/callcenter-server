import { test } from "node:test";
import assert from "node:assert/strict";
import { NovatelClient, NovatelApiError, parseEpochSeconds, isUsableJwtEnvelope } from "../src/client.ts";

type Call = { url: string; init: RequestInit };
function fake(responses: Array<Response | Error>) {
  const calls: Call[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = responses.shift()!;
    if (r instanceof Error) throw r;
    return r;
  }) as unknown as typeof fetch;
  return { calls, f };
}
const mkClient = (f: typeof fetch) => new NovatelClient({ baseUrl: "https://matama-net.ir/", token: "TKN", tenant: "t1", fetchImpl: f, maxRetries: 2 });
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status });

test("cdrLogs uses documented path and raw Authorization token", async () => {
  const { calls, f } = fake([json({ ok: 1 })]);
  await mkClient(f).cdrLogs({ from_date: "2024-06-10 00:00:00", to_date: "2024-06-11 00:00:00" }, 0);
  assert.equal(calls[0].url, "https://matama-net.ir/cdr/api/v2/cdr/cdrLogs/t1/0");
  assert.equal((calls[0].init.headers as Record<string, string>).Authorization, "TKN");
});
test("upstream HTTP errors expose safe origin and request metadata without response body", async () => {
  const marker = "PRIVATE_CALLER_DATA";
  const { f } = fake([new Response(marker, { status: 404, headers: { "content-type": "application/json", "x-request-id": "req-123" } })]);
  await assert.rejects(mkClient(f).missedCalls({ from_date: "a", to_date: "b" }), (e: unknown) => {
    assert.ok(e instanceof NovatelApiError);
    assert.equal(e.status, 404);
    assert.equal(e.origin, "https://matama-net.ir");
    assert.equal(e.endpoint, "/api/v1/cdr/canceled/noanswer/cumulative/0");
    assert.equal(e.contentType, "application/json");
    assert.equal(e.requestId, "req-123");
    assert.equal(e.message.includes(marker), false);
    return true;
  });
});

test("missed calls uses the exact documented path without /cdr prefix and raw JWT authorization", async () => {
  const { calls, f } = fake([json({ TotalCount: [], Data: [] })]);
  await mkClient(f).missedCalls({ from_date: "a", to_date: "b" }, 20);
  assert.equal(calls[0].url, "https://matama-net.ir/api/v1/cdr/canceled/noanswer/cumulative/20");
  assert.equal((calls[0].init.headers as Record<string, string>).Authorization, "TKN");
});
test("click2dial body", async () => {
  const { calls, f } = fake([new Response("ok")]);
  await mkClient(f).click2dial({ from: "101", to: "989301752648", admin: "982100000000" });
  assert.equal(calls[0].url, "https://matama-net.ir/ipbx/api/v1/click2dial/dial");
  assert.deepEqual(JSON.parse(calls[0].init.body as string), { from: "101", to: "989301752648", admin: "982100000000" });
});
test("retries 5xx then succeeds; no retry on 401", async () => {
  const a = fake([json({}, 500), json({}, 503), json([{ x: 1 }])]);
  assert.deepEqual(await mkClient(a.f).voicemailBoxes(), [{ x: 1 }]);
  assert.equal(a.calls.length, 3);
  const b = fake([json({}, 401), json({})]);
  await assert.rejects(mkClient(b.f).voicemailBoxes(), (e: unknown) => e instanceof NovatelApiError && e.status === 401);
  assert.equal(b.calls.length, 1);
});
test("gives up after maxRetries without logging upstream response bodies", async () => {
  const marker = "UPSTREAM_SECRET_RESPONSE";
  const { calls, f } = fake([new Response(marker, { status: 500 }), new Response(marker, { status: 500 }), new Response(marker, { status: 500 })]);
  const original = console.error;
  const logged: string[] = [];
  console.error = (...args: unknown[]) => logged.push(args.map(String).join(" "));
  try {
    await assert.rejects(mkClient(f).operatorStats({ from_date: "a", to_date: "b" }));
  } finally {
    console.error = original;
  }
  assert.equal(calls.length, 3);
  assert.equal(logged.some((line) => line.includes(marker)), false);
});
test("recording path is encoded; epoch exponent parsed", async () => {
  const { calls, f } = fake([new Response("mp3", { headers: { "content-type": "audio/mpeg" } })]);
  const r = await mkClient(f).downloadRecording("89ef297c.mp3");
  assert.equal(calls[0].url, "https://matama-net.ir/ipbx/api/v1/download/89ef297c.mp3");
  assert.equal(r.contentType, "audio/mpeg");
  assert.equal(parseEpochSeconds("1.780230272e+09"), 1780230272);
});

test("JWT envelope validation rejects malformed, expired and not-yet-active tokens", () => {
  const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const valid = `e30.${b64({ exp: 2000, iat: 1000 })}.signature`;
  assert.equal(isUsableJwtEnvelope(valid, 1500), true);
  assert.equal(isUsableJwtEnvelope(valid, 2000), false);
  assert.equal(isUsableJwtEnvelope(`e30.${b64({ nbf: 2000 })}.signature`, 1500), false);
  assert.equal(isUsableJwtEnvelope("opaque-api-key", 1500), false);
  assert.equal(isUsableJwtEnvelope(`e30.not-json.signature`, 1500), false);
  assert.equal(isUsableJwtEnvelope(`e30.${b64({})}.signature `, 1500), false);
});
