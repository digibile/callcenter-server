import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { bootApp } from "./helpers.ts";
import { detectAudio } from "../src/audio.ts";

const mp3 = () => Buffer.concat([Buffer.from("ID3"), Buffer.alloc(40, 1)]);
const wav = () => Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WAVE"), Buffer.alloc(20)]);

test("detectAudio sniffs content, not the claimed type", () => {
  assert.equal(detectAudio(mp3())?.ext, "mp3");
  assert.equal(detectAudio(wav())?.ext, "wav");
  assert.equal(detectAudio(Buffer.from("#!/bin/sh\necho pwned\n....")), null);
});

test("knowledge base: draft -> approve -> edit resets to draft -> AI guard uses only approved; roles enforced", async () => {
  const a = await bootApp();
  try {
    a.addUser("sup", "supervisor"); a.addUser("op1", "operator");
    const sup = await a.as("sup"), op = await a.as("op1");
    assert.equal((await op("/api/kb", { method: "POST", body: JSON.stringify({ intent: "services", language: "fa", text: "x" }) })).status, 403);
    const c = await (await sup("/api/kb", { method: "POST", body: JSON.stringify({ intent: "services", language: "fa", text: "متن تأییدشده" }) })).json();
    const id = c.entry.id;
    assert.equal(c.entry.status, "draft");
    const decide = async (language: string) => (await (await op("/api/ai/decide", { method: "POST", body: JSON.stringify({ intent: "services", confidence: 0.9, language }) })).json()).decision;
    assert.equal((await decide("fa")).type, "handoff"); // a draft is not usable
    assert.equal((await op(`/api/kb/${id}/approve`, { method: "POST" })).status, 403); // operators cannot approve
    assert.equal((await sup(`/api/kb/${id}/approve`, { method: "POST" })).status, 200);
    assert.equal((await sup(`/api/kb/${id}/approve`, { method: "POST" })).status, 409);
    assert.deepEqual(await decide("fa"), { type: "answer", answerId: id, text: "متن تأییدشده" });
    assert.equal((await decide("en")).type, "handoff");
    const up = await (await sup(`/api/kb/${id}`, { method: "PUT", body: JSON.stringify({ text: "متن جدید" }) })).json();
    assert.equal(up.entry.status, "draft");
    assert.equal(up.entry.version, 2);
    assert.equal((await decide("fa")).type, "handoff"); // edited text must be re-approved
    assert.deepEqual((await (await sup(`/api/kb/${id}/history`)).json()).history.map((x: any) => x.text), ["متن تأییدشده"]);
    assert.equal((await sup("/api/kb", { method: "POST", body: JSON.stringify({ intent: "Bad Intent!", language: "fa", text: "x" }) })).status, 400);
    await sup(`/api/kb/${id}/approve`, { method: "POST" });
    await sup(`/api/kb/${id}/retire`, { method: "POST" });
    assert.equal((await decide("fa")).type, "handoff");
  } finally { a.done(); }
});

test("audio library: upload, versions, activate, validation, roles", async () => {
  const a = await bootApp();
  try {
    a.addUser("sup", "supervisor"); a.addUser("op1", "operator");
    const sup = await a.as("sup"), op = await a.as("op1");
    const up = (f: typeof sup, qs: string, body: Buffer) => f("/api/audio?" + qs, { method: "POST", body: new Uint8Array(body).buffer, headers: { "Content-Type": "application/octet-stream" } });
    assert.equal((await up(op, "title=W&category=greeting&language=fa", mp3())).status, 403);
    assert.equal((await up(sup, "title=Welcome&category=greeting&language=fa", Buffer.from("not audio at all, really"))).status, 415);
    assert.equal((await up(sup, "title=&category=greeting&language=fa", mp3())).status, 400);
    assert.equal((await up(sup, "title=X&category=nope&language=fa", mp3())).status, 400);
    const r = await up(sup, "title=Welcome&category=greeting&language=fa", mp3());
    assert.equal(r.status, 201);
    const m = (await r.json()).audio;
    assert.equal(m.version, 1);
    assert.equal(m.active, false);
    const v2 = (await (await up(sup, `replace=${m.id}`, wav())).json()).audio;
    assert.equal(v2.version, 2);
    assert.equal(v2.mime, "audio/wav");
    const f1 = await op(`/api/audio/${m.id}/file?v=1`); // operators may listen
    assert.equal(f1.headers.get("content-type"), "audio/mpeg");
    assert.equal((await f1.arrayBuffer()).byteLength, mp3().length);
    assert.equal((await sup(`/api/audio/${m.id}/file?v=9`)).status, 404);
    assert.equal((await op(`/api/audio/${m.id}/active`, { method: "POST", body: JSON.stringify({ active: true }) })).status, 403);
    assert.equal((await (await sup(`/api/audio/${m.id}/active`, { method: "POST", body: JSON.stringify({ active: true }) })).json()).audio.active, true);
    const list = await (await sup("/api/audio")).json();
    assert.equal(list.audio.length, 1);
    assert.ok(list.categories.includes("out_of_hours"));
    assert.ok(existsSync(join(a.dir, `${m.id}-v1.mp3`)) && existsSync(join(a.dir, `${m.id}-v2.wav`))); // old version kept
  } finally { a.done(); }
});
