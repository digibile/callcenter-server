import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createApp } from "../src/app.ts";
import { NovatelClient } from "../src/client.ts";
import { hashPassword, type Role } from "../src/auth.ts";
import { MemoryStore, type AppStore } from "../src/store.ts";

export const HK = "hook-key";
export const PW = "correct-horse-1";

export const fakeNovatel = (seen: { url: string; body?: string }[]) =>
  new NovatelClient({
    baseUrl: "https://novatel.test", token: "T", tenant: "t1", maxRetries: 0,
    fetchImpl: (async (url: string, init: RequestInit) => {
      seen.push({ url, body: init.body as string | undefined });
      if (url.includes("noanswer")) return new Response(JSON.stringify({ TotalCount: [{ Count: 1 }], Data: [{ caller: "989388227018" }] }));
      if (url.includes("/cdr/api/v2/cdr/cdrLogs/") || url.includes("/cdr/api/v2/cdr/cdrFullLogs/")) return new Response(JSON.stringify({ ok: true }));
      if (url.endsWith("/voice-mail")) return new Response(JSON.stringify([{ voicemail_uuid: "11111111-1111-4111-8111-111111111111", voicemail_id: "100" }]));
      if (url.endsWith("/message")) return new Response(JSON.stringify([{ voicemail_message_uuid: "22222222-2222-4222-8222-222222222222", caller_id_number: "989388227018" }]));
      if (url.includes("click2dial")) return new Response("ok");
      if (url.includes("/download/")) return new Response("MP3DATA", { headers: { "content-type": "audio/mpeg" } });
      return new Response("{}", { status: 404 });
    }) as typeof fetch,
  });

export async function bootApp(o: { novatel?: boolean; store?: AppStore; extra?: Partial<Parameters<typeof createApp>[0]> } = {}) {
  const seen: { url: string; body?: string }[] = [];
  const dir = mkdtempSync(join(tmpdir(), "cc-"));
  const { server, store } = createApp({
    webhook: { apiKey: HK }, novatel: o.novatel ? fakeNovatel(seen) : null, adminPhone: "982100000000",
    bootstrapAdmin: { username: "root", password: PW }, store: o.store ?? new MemoryStore(), audioDir: dir, ...o.extra,
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const raw = (p: string, init: RequestInit = {}, token?: string) =>
    fetch(base + p, { ...init, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json", ...(init.headers ?? {}) } });
  const login = async (username: string, password = PW) => {
    const r = await raw("/api/login", { method: "POST", body: JSON.stringify({ username, password }) });
    return r.ok ? ((await r.json()).token as string) : null;
  };
  const addUser = (username: string, role: Role, extension: string | null = null) =>
    store.userCreate({ username, displayName: username.toUpperCase(), role, extension, passHash: hashPassword(PW) });
  /** returns an authenticated fetch for the user */
  const as = async (username: string) => {
    const t = (await login(username))!;
    return (p: string, init: RequestInit = {}) => raw(p, init, t);
  };
  const hook = (b: unknown, key = HK) => {
    const eventType = b && typeof b === "object" ? (b as { eventType?: string }).eventType : undefined;
    const endpoint = eventType === "answer" ? "Answer" : eventType === "hangup" ? "Endcall" : "Call";
    return raw("/api/navatel/Voip/" + endpoint, { method: "POST", body: JSON.stringify(b), headers: { ApiKey: key } });
  };
  const done = () => { server.close(); rmSync(dir, { recursive: true, force: true }); };
  return { base, raw, login, addUser, as, hook, store, seen, dir, done };
}

export const ev = (type: string, time: string, extra: object = {}) => ({
  callID: "c1", linkedId: "x1", source: "09388227018", destination: "982173076996", direction: "in", eventType: type, eventTime: time, ...extra,
});
