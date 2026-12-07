import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFileSync, writeFileSync, mkdirSync, createReadStream, existsSync } from "node:fs";
import { join } from "node:path";
import { randomUUID, randomBytes, randomInt, createHash, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { NovatelApiError, NovatelClient } from "./client.ts";
import { WebhookProcessor, type WebhookConfig } from "./webhook.ts";
import { MemoryStore, DuplicateError, type AppStore, type NoteOutcome, type User } from "./store.ts";
import { assembleCalls, tasksForMissedCalls, type FollowUpTask } from "./calls.ts";
import { AI_OPERATOR_SEED } from "./operators.ts";
import { normalizePhone } from "./phone.ts";
import { decideTurn, type ApprovedAnswer } from "./ai.ts";
import { AUDIO_CATEGORIES, detectAudio, type AudioMeta } from "./audio.ts";
import { can, hashPassword, newToken, PERMISSIONS, tokenHash, verifyPassword, type Permission, type Role } from "./auth.ts";
import type { WebhookPayload } from "./types.ts";
import { DEFAULT_LANGUAGE_POLICY, SETTING_KEYS, validateSetting, type Retention, type SettingKey } from "./settings.ts";
import { ConversationSession, type NluResult } from "./agent.ts";
import { summarize } from "./reports.ts";
import { DEFAULT_RULES, route, type BusinessHours, type RoutingRule } from "./routing.ts";

export type AppConfig = {
  /** Webhook settings. `apiKey` from the environment wins; otherwise the key stored by the setup wizard / dashboard is used. */
  webhook?: { apiKey?: string; allowedIps?: string[] };
  /** Novatel client from the environment. When absent, the connection saved in the dashboard (Settings) is used; if neither exists Novatel endpoints answer 503 "not_connected". */
  novatel?: NovatelClient | null;
  novatelFetch?: typeof fetch; // tests only: fetch used for the dashboard-configured connection
  adminPhone?: string; // PBX admin phone used by click-to-dial (environment value wins over the saved one)
  bootstrapAdmin?: { username: string; password: string; role?: Role }; // created only when there are no users yet
  timeZone?: string;
  audioDir?: string; // default ./data/audio
  store?: AppStore; // defaults to MemoryStore (lost on restart); use SqliteStore for durability
  rateLimitPerMinute?: number;
  requireCaptcha?: boolean;
  /** Behind a reverse proxy (nginx/Caddy) set true: the client IP is then the LAST X-Forwarded-For entry (the one the proxy appended). Never enable when the app is directly reachable, or the header can be forged. */
  trustProxy?: boolean;
  sessionHours?: number;
  dashboardHtmlPath?: string;
  panelHtmlPath?: string;
  setupHtmlPath?: string;
};

const ROLES: Role[] = ["superadmin", "admin", "supervisor", "operator", "viewer"];
const OUTCOMES: NoteOutcome[] = ["resolved", "needs_followup", "transferred", "no_answer", "wrong_number", "other"];
const PRESENCE = ["available", "busy", "break", "offline"] as const;
const LANG = /^[a-z]{2}(-[A-Za-z]{2})?$/;

export function createApp(cfg: AppConfig): { server: Server; store: AppStore; purge: () => { events: number; audit: number }; setupToken: () => string | null } {
  const store: AppStore = cfg.store ?? new MemoryStore();
  // First start: either an admin comes from the environment, or the app enters SETUP MODE: it serves only the setup page and
  // creates the first admin when the visitor presents a one-time token that exists only on the server (data/SETUP_TOKEN.txt + console).
  let setupToken: string | null = null;
  if (store.userCount() === 0) {
    const b = cfg.bootstrapAdmin;
    if (b) {
      if (b.password.length < 10) throw new Error("bootstrapAdmin password must be at least 10 characters");
      store.userCreate({ username: b.username, displayName: b.username, role: b.role ?? "superadmin", extension: null, passHash: hashPassword(b.password) });
    } else setupToken = newToken().replace(/[-_]/g, "").slice(0, 24);
  }
  const eq = (a: string, b: string) => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
  const tz = cfg.timeZone ?? "Asia/Tehran";
  const getWebhookKey = () => cfg.webhook?.apiKey || (store.settingGet("webhookKey") as string | null);
  const hook = new WebhookProcessor({ apiKey: getWebhookKey, allowedIps: cfg.webhook?.allowedIps }, store);
  // Novatel connection: environment first, otherwise what the admin saved in the dashboard
  type Conn = { baseUrl: string; token: string; tenant: string; adminPhone: string };
  const storedConn = (): Conn | null => {
    const c = store.settingGet("novatel") as Conn | null;
    if (!c) return null;
    // parskalas.ir is the public webhook receiver, never the upstream Matama API.
    // Earlier production diagnostics confirmed matama-net.ir as the API origin.
    const rawBaseUrl = String(c.baseUrl ?? "").replace(/\/+$/, "");
    const baseUrl = rawBaseUrl.toLowerCase() === "https://parskalas.ir" ? "https://matama-net.ir" : rawBaseUrl;
    // Preserve the tenant identifier configured by the account owner; numeric tenant IDs are valid configuration values.
    const tenant = c.tenant || "matama.sgas.ir";
    const migrated = { ...c, baseUrl: baseUrl || "https://matama-net.ir", tenant };
    if (migrated.baseUrl !== c.baseUrl || migrated.tenant !== c.tenant) store.settingSet("novatel", migrated);
    return migrated;
  };
  let cachedNv: { sig: string; client: NovatelClient } | null = null;
  const novatel = (): NovatelClient | null => {
    if (cfg.novatel) return cfg.novatel;
    const c = storedConn();
    if (!c?.token) return null;
    const sig = JSON.stringify([c.baseUrl, c.token, c.tenant]);
    if (!cachedNv || cachedNv.sig !== sig) cachedNv = { sig, client: new NovatelClient({ baseUrl: c.baseUrl, token: c.token, tenant: c.tenant, fetchImpl: cfg.novatelFetch }) };
    return cachedNv.client;
  };
  const adminPhone = () => cfg.adminPhone || storedConn()?.adminPhone || undefined;
  const bus = new EventEmitter();
  const streams = new Map<ServerResponse, User>();
  const presence = new Map<string, { status: string; at: string }>();
  const hits = new Map<string, { n: number; reset: number }>();
  const fails = new Map<string, { n: number; reset: number }>();
  const captchaChallenges = new Map<string, { answer: string; expiresAt: number; ip: string }>();
  const limit = cfg.rateLimitPerMinute ?? 240;
  const audioDir = cfg.audioDir ?? "./data/audio";
  const dashPath = cfg.dashboardHtmlPath ?? new URL("../public/dashboard.html", import.meta.url).pathname;
  const panelPath = cfg.panelHtmlPath ?? new URL("../public/panel.html", import.meta.url).pathname;
  const setupPath = cfg.setupHtmlPath ?? new URL("../public/setup.html", import.meta.url).pathname;

  const log = (user: User | null, action: string, detail?: unknown) =>
    store.appendAudit({ at: new Date().toISOString(), action, detail: { by: user?.username ?? null, ...(detail as object) } });
  const json = (res: ServerResponse, status: number, body: unknown) =>
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }).end(JSON.stringify(body));
  const calls = () => assembleCalls(store.list()).sort((a, b) => (b.startedAt?.getTime() ?? 0) - (a.startedAt?.getTime() ?? 0));
  const syncTasks = () => {
    store.addTasks(tasksForMissedCalls(calls(), new Set(store.listTasks().map((t) => t.callKey))));
    return store.listTasks();
  };
  // ASSUMPTION (confirm with Novatel): inbound calls reach the operator's extension as `to`; outbound calls leave from it as `from`.
  const opKey = (c: { direction: string | null; from: string | null; to: string | null }) => (c.direction === "out" ? c.from : c.to);
  const stamp = (d: Date) =>
    new Intl.DateTimeFormat("sv-SE", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).format(d);

  const readRaw = (req: IncomingMessage, max: number) =>
    new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on("data", (c: Buffer) => { size += c.length; if (size > max) { reject(new Error("too large")); req.destroy(); } else chunks.push(c); });
      req.on("end", () => resolve(Buffer.concat(chunks)));
      req.on("error", reject);
    });
  const readBody = async (req: IncomingMessage) => {
    const raw = await readRaw(req, 64 * 1024);
    try { return JSON.parse(raw.toString("utf8") || "null"); } catch { throw new Error("bad json"); }
  };

  /** Applies the retention setting. Returns how many rows were removed (0 when no retention is configured). */
  const purge = () => {
    const rt = store.settingGet("retention") as Retention | null;
    const before = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    const out = { events: rt?.eventsDays ? store.purgeEventsBefore(before(rt.eventsDays)) : 0, audit: rt?.auditDays ? store.purgeAuditBefore(before(rt.auditDays)) : 0 };
    if (out.events || out.audit) log(null, "retention.purge", out);
    return out;
  };

  // simulator sessions (the tester plays the speech/NLU part); in memory only, expire after 30 minutes
  const sims = new Map<string, { s: ConversationSession; owner: string; at: number }>();

  const heartbeat = setInterval(() => {
    streams.forEach((_, s) => s.write(": ping\n\n"));
    const t = Date.now();
    for (const m of [hits, fails]) for (const [k, v] of m) if (v.reset < t) m.delete(k); // keep the abuse-tracking maps from growing forever
  }, 25_000);
  heartbeat.unref();
  const closeStreams = (userId: string) => { for (const [s, u] of [...streams]) if (u.id === userId) { streams.delete(s); s.end(); } };
  const mask = (n: string | null) => (n ? (n.length > 6 ? `${n.slice(0, 4)}***${n.slice(-3)}` : "***") : n);
  bus.on("change", () => streams.forEach((_, s) => s.write("data: changed\n\n")));
  const incoming = (payload: object, toExt: string | null) => {
    const targets = [...streams].filter(([, u]) => u.extension && u.extension === toExt);
    const list = targets.length ? targets : [...streams].filter(([, u]) => u.role !== "viewer");
    for (const [s] of list) s.write(`event: incoming\ndata: ${JSON.stringify(payload)}\n\n`);
  };

  const server = createServer(async (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    const url = new URL(req.url ?? "/", "http://x");
    const path = url.pathname;
    const xff = String(req.headers["x-forwarded-for"] ?? "").split(",").map((x) => x.trim()).filter(Boolean);
    const ip = (cfg.trustProxy && xff.length ? xff[xff.length - 1] : req.socket.remoteAddress) ?? "";
    try {
      // A webhook URL opened directly in a browser is a GET, not a provider delivery.
      // Return a clear method response instead of a misleading ApiKey "unauthorized".
      const webhookPaths = ["/api/navatel/Voip/Call", "/api/navatel/Voip/Answer", "/api/navatel/Voip/Endcall"];
      if (webhookPaths.includes(path) && req.method !== "POST") {
        res.setHeader("Allow", "POST");
        return json(res, 405, { ok: false, error: "method_not_allowed", allowedMethod: "POST", detail: "This endpoint accepts Matama webhook POST deliveries only." });
      }
      // ---- Matama webhooks: three lifecycle URLs, one shared ApiKey ----
      const webhookEvent = req.method === "POST" ? ({
        "/api/navatel/Voip/Call": "ringing",
        "/api/navatel/Voip/Answer": "answer",
        "/api/navatel/Voip/Endcall": "hangup",
      } as const)[path as "/api/navatel/Voip/Call" | "/api/navatel/Voip/Answer" | "/api/navatel/Voip/Endcall"] : undefined;
      if (webhookEvent) {
        let body: unknown;
        try { body = await readBody(req); } catch { return json(res, 400, { ok: false, error: "invalid body" }); }
        // The endpoint itself is authoritative for lifecycle type; providers may omit or vary eventType in JSON.
        const normalizedBody = body && typeof body === "object" && !Array.isArray(body)
          ? { ...(body as Record<string, unknown>), eventType: webhookEvent }
          : body;
        const r = await hook.handle({ headers: req.headers, body: normalizedBody, sourceIp: ip });
        const hookPayload = normalizedBody && typeof normalizedBody === "object" ? normalizedBody as Partial<WebhookPayload> : null;
        // Audit delivery metadata only. Never persist ApiKey headers, phone numbers, or the raw webhook body here.
        log(null, r.body.ok ? "webhook.received" : "webhook.rejected", {
          status: r.status,
          duplicate: Boolean(r.body.duplicate),
          error: r.body.error ?? null,
          eventType: hookPayload && ["ringing", "answer", "hangup"].includes(String(hookPayload.eventType)) ? hookPayload.eventType : null,
          direction: hookPayload?.direction ?? null,
          sourceIp: ip || null,
        });
        if (r.body.ok && !r.body.duplicate) {
          syncTasks();
          const b = normalizedBody as WebhookPayload;
          if (b.eventType === "ringing" && b.direction === "in") {
            const from = b.source ? normalizePhone(b.source) : null;
            incoming({ callKey: b.linkedId ?? b.callID, from, to: b.destination ? normalizePhone(b.destination) : null, customer: from ? store.customerByPhone(from) : null, at: new Date().toISOString() }, b.destination ? normalizePhone(b.destination) : null);
          }
          bus.emit("change");
        }
        return json(res, r.status, r.body);
      }
      // ---- pages ----
      if (req.method === "GET" && (path === "/" || path === "/dashboard" || path === "/panel" || path === "/setup")) {
        const page = readFileSync(setupToken !== null || path === "/setup" ? setupPath : path === "/panel" ? panelPath : dashPath); // read first: a missing file must not leave a half-sent response
        res.writeHead(200, { "Cache-Control": "no-store", "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; media-src 'self' blob:; connect-src 'self'" });
        return void res.end(page);
      }
      if (req.method === "GET" && path === "/healthz") return json(res, 200, { ok: true });
      if (req.method === "GET" && path === "/api/captcha") {
        const stamp = Date.now();
        for (const [id, item] of captchaChallenges) if (item.expiresAt < stamp) captchaChallenges.delete(id);
        if (captchaChallenges.size > 5000) captchaChallenges.clear();
        const id = randomBytes(18).toString("base64url");
        const answer = String(randomInt(10000, 100000));
        const bars = Array.from({ length: 7 }, (_, i) => '<path d="M' + (i * 22) + ' ' + randomInt(5, 48) + ' l' + randomInt(18, 38) + ' ' + randomInt(-8, 8) + '" stroke="#64748b" stroke-opacity=".35" stroke-width="1.5"/>').join("");
        const digits = [...answer].map((d, i) => '<text x="' + (20 + i * 27) + '" y="' + randomInt(35, 54) + '" transform="rotate(' + randomInt(-12, 13) + ' ' + (20 + i * 27) + ' 34)" font-size="29" font-family="monospace" font-weight="700" fill="#172554">' + d + '</text>').join("");
        const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="150" height="62" viewBox="0 0 150 62"><rect width="150" height="62" rx="9" fill="#e2e8f0"/>' + bars + digits + '</svg>';
        captchaChallenges.set(id, { answer, expiresAt: stamp + 180000, ip });
        return json(res, 200, { id, svg });
      }
      if (setupToken !== null && path.startsWith("/api/")) {
        if (req.method !== "POST" || path !== "/api/setup") return json(res, 503, { error: "setup_required" });
        const f = fails.get("setup:" + ip), nowMs = Date.now();
        if (f && f.reset > nowMs && f.n >= 5) return json(res, 429, { error: "too_many_attempts" });
        const b = (await readBody(req).catch(() => null)) as { token?: string; username?: string; displayName?: string; password?: string } | null;
        if (!b || !eq(String(b.token ?? ""), setupToken)) {
          const cur = f && f.reset > nowMs ? f : { n: 0, reset: nowMs + 10 * 60_000 };
          cur.n++; fails.set("setup:" + ip, cur);
          return json(res, 403, { error: "wrong_setup_token" });
        }
        if (!/^[A-Za-z0-9._-]{3,40}$/.test(b.username ?? "") || String(b.password ?? "").length < 10 || String(b.password).length > 128) return json(res, 400, { error: "invalid admin (username 3-40 chars; password 10-128 chars)" });
        if (store.userCount() > 0) return json(res, 409, { error: "already_set_up" });
        const u = store.userCreate({ username: b.username!, displayName: String(b.displayName || b.username).trim().slice(0, 80), role: "superadmin", extension: null, passHash: hashPassword(b.password!) });
        if (!getWebhookKey()) store.settingSet("webhookKey", randomBytes(24).toString("hex"));
        setupToken = null;
        log(u, "setup.complete");
        return json(res, 200, { ok: true, webhookKey: cfg.webhook?.apiKey ? null : getWebhookKey(), webhookPath: "/api/navatel/Voip/Call" });
      }
      if (!path.startsWith("/api/")) return void res.writeHead(404).end();

      // ---- rate limit + login ----
      const now = Date.now();
      const h = hits.get(ip);
      if (!h || h.reset < now) hits.set(ip, { n: 1, reset: now + 60_000 });
      else if (++h.n > limit) return json(res, 429, { error: "rate_limited" });

      if (req.method === "POST" && path === "/api/login") {
        const b = (await readBody(req).catch(() => null)) as { username?: string; password?: string; captchaId?: string; captcha?: string } | null;
        if (cfg.requireCaptcha) {
          const challenge = captchaChallenges.get(String(b?.captchaId ?? ""));
          captchaChallenges.delete(String(b?.captchaId ?? ""));
          if (!challenge || challenge.expiresAt < now || challenge.ip !== ip || !eq(String(b?.captcha ?? ""), challenge.answer)) {
            return json(res, 400, { error: "captcha_invalid" });
          }
        }
        // two buckets: per (client, username) and per client. On shared hosting the client IP may be unknown ("" for everyone),
        // so a single per-IP bucket would let one attacker lock all users out; the per-user bucket keeps that damage to one account.
        const kUser = `${ip}|${String(b?.username ?? "").toLowerCase().slice(0, 40)}`;
        const over = (k: string, lim: number) => { const f = fails.get(k); return !!f && f.reset > now && f.n >= lim; };
        if (over(kUser, 10) || over(ip, 30)) return json(res, 429, { error: "too_many_attempts" });
        const a = b?.username && b.password ? store.userAuth(b.username) : null;
        // verify against a dummy hash when the user is unknown, so timing does not reveal valid usernames
        const ok = a ? verifyPassword(b!.password!, a.passHash) && a.user.active : (verifyPassword(b?.password ?? "", "scrypt$00$00"), false);
        if (!ok || !a) {
          for (const k of [kUser, ip]) { const f0 = fails.get(k), cur = f0 && f0.reset > now ? f0 : { n: 0, reset: now + 10 * 60_000 }; cur.n++; fails.set(k, cur); }
          store.appendAudit({ at: new Date().toISOString(), action: "login.failed", detail: { username: b?.username ?? null, ip } });
          return json(res, 401, { error: "invalid_credentials" });
        }
        const token = newToken();
        store.sessionCreate(tokenHash(token), a.user.id, new Date(now + (cfg.sessionHours ?? 12) * 3600_000));
        log(a.user, "login");
        return json(res, 200, { token, user: a.user, permissions: PERMISSIONS[a.user.role] });
      }

      // ---- everything else needs a session ----
      const bearer = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ""))?.[1];
      const user = bearer ? store.sessionUser(tokenHash(bearer)) : null;
      if (!user) return json(res, 401, { error: "unauthorized" });
      const must = (p: Permission) => can(user.role, p) || (json(res, 403, { error: "forbidden", need: p }), false);

      if (req.method === "POST" && path === "/api/logout") { store.sessionDelete(tokenHash(bearer!)); presence.delete(user.id); closeStreams(user.id); return json(res, 200, { ok: true }); }
      if (req.method === "GET" && path === "/api/me") return json(res, 200, { user, permissions: PERMISSIONS[user.role], presence: presence.get(user.id) ?? null });
      if (req.method === "POST" && path === "/api/me/password") {
        const b = (await readBody(req)) as { current?: string; newPassword?: string } | null;
        const a = store.userAuth(user.username);
        if (!b || !a || !verifyPassword(String(b.current ?? ""), a.passHash)) return json(res, 403, { error: "wrong_current_password" });
        if (String(b.newPassword ?? "").length < 10 || b.newPassword === b.current) return json(res, 400, { error: "new password must be at least 10 characters and different" });
        store.userUpdate(user.id, { passHash: hashPassword(String(b.newPassword)) });
        store.sessionsDeleteForUserExcept(user.id, tokenHash(bearer!)); // other devices are signed out, this one stays
        for (const [s, u] of [...streams]) if (u.id === user.id) { streams.delete(s); s.end(); }
        log(user, "password.change");
        return json(res, 200, { ok: true });
      }
      if (req.method === "PUT" && path === "/api/me/presence") {
        const b = (await readBody(req)) as { status?: string } | null;
        if (!b || !(PRESENCE as readonly string[]).includes(String(b.status))) return json(res, 400, { error: "invalid status" });
        presence.set(user.id, { status: b.status!, at: new Date().toISOString() });
        bus.emit("change");
        return json(res, 200, { ok: true });
      }
      if (req.method === "GET" && path === "/api/presence") {
        if (!must("operators.view")) return;
        return json(res, 200, { presence: store.userList().filter((u) => u.active && u.role !== "viewer").map((u) => ({ id: u.id, name: u.displayName, role: u.role, extension: u.extension, status: presence.get(u.id)?.status ?? "offline", at: presence.get(u.id)?.at ?? null })) });
      }

      // ---- users (admin) ----
      if (path === "/api/users" && req.method === "GET") { if (!must("users.manage")) return; return json(res, 200, { users: store.userList() }); }
      if (path === "/api/users" && req.method === "POST") {
        if (!must("users.manage")) return;
        const b = (await readBody(req)) as Record<string, any> | null;
        const ext = b?.extension ? String(b.extension) : null;
        if (!b || !/^[A-Za-z0-9._-]{3,40}$/.test(b.username ?? "") || !String(b.displayName ?? "").trim() || !ROLES.includes(b.role) || String(b.password ?? "").length < 10 || (ext && !/^\d{2,15}$/.test(ext)))
          return json(res, 400, { error: "invalid user (username 3-40 chars, password at least 10, role, optional numeric extension)" });
        try {
          const u = store.userCreate({ username: b.username, displayName: String(b.displayName).trim(), role: b.role, extension: ext, passHash: hashPassword(b.password) });
          log(user, "user.create", { id: u.id, role: u.role });
          return json(res, 201, { user: u });
        } catch (e) { if (e instanceof DuplicateError) return json(res, 409, { error: "username taken" }); throw e; }
      }
      const um = /^\/api\/users\/([\w-]+)$/.exec(path);
      if (um && req.method === "PUT") {
        if (!must("users.manage")) return;
        const target = store.userGet(um[1]);
        if (!target) return json(res, 404, { error: "not_found" });
        const b = (await readBody(req)) as Record<string, any> | null;
        const p: Parameters<AppStore["userUpdate"]>[1] = {};
        if (b?.displayName !== undefined) p.displayName = String(b.displayName).trim();
        if (b?.role !== undefined) { if (!ROLES.includes(b.role)) return json(res, 400, { error: "invalid role" }); p.role = b.role; }
        if (b?.extension !== undefined) { if (b.extension && !/^\d{2,15}$/.test(String(b.extension))) return json(res, 400, { error: "invalid extension" }); p.extension = b.extension ? String(b.extension) : null; }
        if (b?.active !== undefined) p.active = !!b.active;
        if (b?.password !== undefined) { if (String(b.password).length < 10) return json(res, 400, { error: "password too short" }); p.passHash = hashPassword(String(b.password)); }
        const privileged = (role: Role) => role === "superadmin" || role === "admin";
        const losesAdmin = privileged(target.role) && ((p.role && !privileged(p.role)) || p.active === false);
        if (losesAdmin && store.userList().filter((u) => privileged(u.role) && u.active).length <= 1) return json(res, 409, { error: "at least one active administrator is required" });
        const u = store.userUpdate(target.id, p);
        if (p.active === false || p.passHash || p.role) { store.sessionsDeleteForUser(target.id); closeStreams(target.id); }
        log(user, "user.update", { id: target.id, fields: Object.keys(p) });
        return json(res, 200, { user: u });
      }

      // ---- status, calls, tasks ----
      if (req.method === "GET" && path === "/api/status") {
        if (!must("calls.view")) return;
        const evs = store.list();
        return json(res, 200, {
          novatelConfigured: !!novatel(), clickToDialConfigured: !!(novatel() && adminPhone()),
          webhookEvents: evs.length, lastEventAt: evs.reduce<Date | null>((m, e) => (!m || e.receivedAt > m ? e.receivedAt : m), null),
          storage: store.kind, timeZone: tz,
        });
      }
      if (req.method === "GET" && path === "/api/calls") {
        if (!must("calls.view")) return;
        const byExt = new Map(store.userList().filter((u) => u.extension).map((u) => [u.extension!, u.displayName]));
        const pii = user.role !== "viewer"; // report-only users see masked numbers and no customer names
        return json(res, 200, { calls: calls().slice(0, 200).map((c) => ({ ...c, from: pii ? c.from : mask(c.from), recFile: can(user.role, "recordings.listen") ? c.recFile : null, operator: opKey(c) ? byExt.get(opKey(c)!) ?? null : null, customer: pii && c.from ? store.customerByPhone(c.from)?.name ?? null : null })) });
      }
      if (req.method === "GET" && path === "/api/tasks") {
        if (!must("calls.view")) return;
        const names = new Map(store.userList().map((u) => [u.id, u.displayName]));
        return json(res, 200, { tasks: syncTasks().map((t) => ({ ...t, customerNumber: user.role === "viewer" ? mask(t.customerNumber) : t.customerNumber, assignedName: t.assignedTo ? names.get(t.assignedTo) ?? null : null })) });
      }
      if (req.method === "POST" && path.startsWith("/api/tasks/")) {
        if (!must("tasks.manage")) return;
        const key = decodeURIComponent(path.slice("/api/tasks/".length));
        const body = (await readBody(req)) as { status?: string; assignToMe?: boolean } | null;
        if (!store.listTasks().some((t) => t.callKey === key)) return json(res, 404, { error: "not_found" });
        if (body?.assignToMe) { store.assignTask(key, user.id); log(user, "task.assign", { key }); }
        if (body?.status !== undefined) {
          if (!["open", "done", "not_followed"].includes(String(body.status))) return json(res, 400, { error: "invalid status" });
          store.setTaskStatus(key, body.status as FollowUpTask["status"]);
          log(user, "task.status", { key, status: body.status });
        }
        return json(res, 200, { task: store.listTasks().find((t) => t.callKey === key) });
      }
      if (req.method === "GET" && path === "/api/operators") { if (!must("operators.view")) return; return json(res, 200, { operators: AI_OPERATOR_SEED }); }
      if (req.method === "GET" && path === "/api/audit") { if (!must("audit.view")) return; return json(res, 200, { audit: store.recentAudit(200) }); }
      if (req.method === "GET" && path === "/api/stream") {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive", "X-Accel-Buffering": "no" }); // no-buffering hint for nginx-style proxies
        res.write(": ok\n\n");
        const mine = [...streams].filter(([, u]) => u.id === user.id);
        if (mine.length >= 10) { streams.delete(mine[0][0]); mine[0][0].end(); } // at most 10 live streams per user: the oldest is dropped
        streams.set(res, user);
        req.on("close", () => streams.delete(res));
        return;
      }

      // ---- customers and call notes ----
      const phones = (xs: unknown) => {
        if (!Array.isArray(xs)) return null;
        const out = xs.map((x) => normalizePhone(String(x)));
        return out.every((x) => x) ? [...new Set(out as string[])] : null;
      };
      if (path === "/api/customers" && req.method === "GET") {
        if (!must("customers.view")) return;
        const q = (url.searchParams.get("q") ?? "").trim();
        const qn = normalizePhone(q);
        return json(res, 200, { customers: q.length >= 2 ? store.customerSearch(qn && /^\d{6,}$/.test(qn) ? qn : q, 30) : [] });
      }
      if (path === "/api/customers" && req.method === "POST") {
        if (!must("customers.write")) return;
        const b = (await readBody(req)) as Record<string, any> | null;
        const ph = phones(b?.phones);
        if (!b || !String(b.name ?? "").trim() || String(b.name).length > 120 || !ph || !ph.length || String(b.note ?? "").length > 2000) return json(res, 400, { error: "invalid customer (name and at least one valid phone required)" });
        try {
          const c = store.customerCreate({ name: String(b.name).trim(), phones: ph, note: String(b.note ?? "") });
          log(user, "customer.create", { id: c.id });
          return json(res, 201, { customer: c });
        } catch (e) { if (e instanceof DuplicateError) return json(res, 409, { error: "phone already belongs to a customer" }); throw e; }
      }
      const cm = /^\/api\/customers\/([\w-]+)$/.exec(path);
      if (cm && req.method === "GET") {
        if (!must("customers.view")) return;
        const c = store.customerGet(cm[1]);
        if (!c) return json(res, 404, { error: "not_found" });
        const mine = calls().filter((x) => x.from && c.phones.includes(x.from)).slice(0, 30);
        return json(res, 200, { customer: c, calls: mine, notes: store.notesForCustomer(c.id) });
      }
      if (cm && req.method === "PUT") {
        if (!must("customers.write")) return;
        const b = (await readBody(req)) as Record<string, any> | null;
        const p: Parameters<AppStore["customerUpdate"]>[1] = {};
        if (b?.name !== undefined) { if (!String(b.name).trim() || String(b.name).length > 120) return json(res, 400, { error: "invalid name" }); p.name = String(b.name).trim(); }
        if (b?.note !== undefined) { if (String(b.note).length > 2000) return json(res, 400, { error: "note too long" }); p.note = String(b.note); }
        if (b?.phones !== undefined) { const ph = phones(b.phones); if (!ph || !ph.length) return json(res, 400, { error: "invalid phones" }); p.phones = ph; }
        try {
          const c = store.customerUpdate(cm[1], p);
          if (!c) return json(res, 404, { error: "not_found" });
          log(user, "customer.update", { id: c.id, fields: Object.keys(p) });
          return json(res, 200, { customer: c });
        } catch (e) { if (e instanceof DuplicateError) return json(res, 409, { error: "phone already belongs to another customer" }); throw e; }
      }
      const nm = /^\/api\/calls\/([^/]+)\/notes$/.exec(path);
      if (nm) {
        if (!must(req.method === "POST" ? "notes.write" : "customers.view")) return;
        const key = decodeURIComponent(nm[1]);
        const call = calls().find((c) => c.callKey === key);
        if (!call) return json(res, 404, { error: "call_not_found" });
        if (req.method === "GET") return json(res, 200, { notes: store.notesForCall(key) });
        if (req.method === "POST") {
          const b = (await readBody(req)) as Record<string, any> | null;
          if (!b || !String(b.text ?? "").trim() || String(b.text).length > 2000 || !OUTCOMES.includes(b.outcome)) return json(res, 400, { error: "invalid note (text and outcome required)" });
          let customerId: string | null = null;
          if (b.customerId) { if (!store.customerGet(String(b.customerId))) return json(res, 400, { error: "unknown customer" }); customerId = String(b.customerId); }
          const note = store.noteAdd({ callKey: key, customerId, userId: user.id, text: String(b.text).trim(), outcome: b.outcome });
          if (b.outcome === "needs_followup") {
            store.addTasks([{ callKey: key, customerNumber: call.from, lineNumber: call.to, status: "open", createdAt: new Date(), assignedTo: user.id }]);
            store.assignTask(key, user.id);
          }
          log(user, "call.note", { key, outcome: b.outcome });
          bus.emit("change");
          return json(res, 201, { note });
        }
      }

      // ---- approved-answers knowledge base ----
      if (path === "/api/kb" && req.method === "GET") { if (!must("kb.view")) return; return json(res, 200, { entries: store.kbList() }); }
      if (path === "/api/kb" && req.method === "POST") {
        if (!must("kb.edit")) return;
        const b = (await readBody(req)) as { intent?: string; language?: string; text?: string } | null;
        if (!b || !/^[a-z_]{2,40}$/.test(b.intent ?? "") || !LANG.test(b.language ?? "") || !b.text?.trim() || b.text.length > 2000) return json(res, 400, { error: "invalid entry" });
        const e = store.kbCreate({ intent: b.intent!, language: b.language!, text: b.text.trim() });
        log(user, "kb.create", { id: e.id, intent: e.intent, language: e.language });
        return json(res, 201, { entry: e });
      }
      const kbm = /^\/api\/kb\/([\w-]+)(?:\/(approve|retire|history))?$/.exec(path);
      if (kbm) {
        const [, id, act] = kbm;
        const cur = store.kbList().find((x) => x.id === id);
        if (!cur) return json(res, 404, { error: "not_found" });
        if (req.method === "GET" && act === "history") { if (!must("kb.view")) return; return json(res, 200, { history: store.kbHistory(id) }); }
        if (req.method === "PUT" && !act) {
          if (!must("kb.edit")) return;
          const b = (await readBody(req)) as { text?: string } | null;
          if (!b?.text?.trim() || b.text.length > 2000) return json(res, 400, { error: "invalid text" });
          log(user, "kb.update", { id });
          return json(res, 200, { entry: store.kbUpdate(id, b.text.trim()) });
        }
        if (req.method === "POST" && act === "approve") {
          if (!must("kb.approve")) return;
          if (cur.status !== "draft") return json(res, 409, { error: "only drafts can be approved" });
          log(user, "kb.approve", { id, version: cur.version });
          return json(res, 200, { entry: store.kbSetStatus(id, "approved") });
        }
        if (req.method === "POST" && act === "retire") {
          if (!must("kb.approve")) return;
          log(user, "kb.retire", { id });
          return json(res, 200, { entry: store.kbSetStatus(id, "retired") });
        }
      }
      if (path === "/api/ai/decide" && req.method === "POST") {
        if (!must("ai.decide")) return;
        const b = (await readBody(req)) as { intent?: string | null; confidence?: number; language?: string } | null;
        if (!b || typeof b.confidence !== "number" || !LANG.test(b.language ?? "")) return json(res, 400, { error: "invalid input" });
        const kb: ApprovedAnswer[] = store.kbList().map((e) => ({ id: e.id, intent: e.intent, language: e.language, text: e.text, approved: e.status === "approved" }));
        return json(res, 200, { decision: decideTurn({ intent: b.intent ?? null, confidence: b.confidence, language: b.language!, kb }) });
      }

      // ---- audio library ----
      if (path === "/api/audio" && req.method === "GET") { if (!must("audio.view")) return; return json(res, 200, { audio: store.audioList(), categories: AUDIO_CATEGORIES }); }
      if (path === "/api/audio" && req.method === "POST") {
        if (!must("audio.manage")) return;
        const q = url.searchParams, title = (q.get("title") ?? "").trim(), category = q.get("category") ?? "", language = q.get("language") ?? "";
        const replace = q.get("replace");
        const prev = replace ? store.audioGet(replace) : null;
        if (replace && !prev) return json(res, 404, { error: "not_found" });
        if (!prev && (!title || title.length > 120 || !(AUDIO_CATEGORIES as readonly string[]).includes(category) || !LANG.test(language))) return json(res, 400, { error: "invalid metadata" });
        let buf: Buffer;
        try { buf = await readRaw(req, 10 * 1024 * 1024); } catch { return json(res, 413, { error: "file too large (max 10 MB)" }); }
        const kind = detectAudio(buf);
        if (!kind) return json(res, 415, { error: "only MP3 or WAV audio is accepted" });
        const id = prev?.id ?? randomUUID(), version = (prev?.version ?? 0) + 1, file = `${id}-v${version}.${kind.ext}`, at = new Date().toISOString();
        mkdirSync(audioDir, { recursive: true });
        writeFileSync(join(audioDir, file), buf);
        const meta: AudioMeta = prev
          ? { ...prev, version, files: [...prev.files, file], mime: kind.mime, size: buf.length, updatedAt: at }
          : { id, title, category: category as AudioMeta["category"], language, version, files: [file], mime: kind.mime, size: buf.length, active: false, createdAt: at, updatedAt: at };
        store.audioSave(meta);
        log(user, "audio.upload", { id, version, size: buf.length });
        return json(res, 201, { audio: meta });
      }
      const am = /^\/api\/audio\/([\w-]+)\/(file|active)$/.exec(path);
      if (am) {
        const m = store.audioGet(am[1]);
        if (!m) return json(res, 404, { error: "not_found" });
        if (am[2] === "file" && req.method === "GET") {
          if (!must("audio.view")) return;
          const file = m.files[Number(url.searchParams.get("v") ?? m.version) - 1];
          if (!file || !existsSync(join(audioDir, file))) return json(res, 404, { error: "version_not_found" });
          res.writeHead(200, { "Content-Type": file.endsWith(".wav") ? "audio/wav" : "audio/mpeg", "Cache-Control": "no-store" });
          return void createReadStream(join(audioDir, file)).pipe(res);
        }
        if (am[2] === "active" && req.method === "POST") {
          if (!must("audio.manage")) return;
          const b = (await readBody(req)) as { active?: boolean } | null;
          if (typeof b?.active !== "boolean") return json(res, 400, { error: "invalid input" });
          store.audioSave({ ...m, active: b.active, updatedAt: new Date().toISOString() });
          log(user, "audio.active", { id: m.id, active: b.active });
          return json(res, 200, { audio: store.audioGet(m.id) });
        }
      }

      // ---- settings (business hours, routing rules, language policy, retention) ----
      const settingsView = () => ({
        businessHours: store.settingGet("businessHours"), // null = not configured (no default is assumed)
        routingRules: store.settingGet("routingRules") ?? DEFAULT_RULES, routingRulesAreDefault: store.settingGet("routingRules") === null,
        languagePolicy: store.settingGet("languagePolicy") ?? DEFAULT_LANGUAGE_POLICY,
        retention: store.settingGet("retention") ?? { eventsDays: null, auditDays: null },
      });
      if (req.method === "GET" && path === "/api/settings") { if (!must("settings.view")) return; return json(res, 200, settingsView()); }
      const sm = /^\/api\/settings\/(\w+)$/.exec(path);
      if (sm && (req.method === "PUT" || req.method === "DELETE")) {
        if (!must("settings.manage")) return;
        if (!(SETTING_KEYS as string[]).includes(sm[1])) return json(res, 404, { error: "unknown setting" });
        const key = sm[1] as SettingKey;
        if (req.method === "DELETE") { store.settingDelete(key); log(user, "settings.reset", { key }); return json(res, 200, settingsView()); }
        const v = validateSetting(key, await readBody(req));
        if (!v.ok) return json(res, 400, { error: v.error });
        store.settingSet(key, v.value);
        log(user, "settings.update", { key });
        return json(res, 200, settingsView());
      }
      if (req.method === "POST" && path === "/api/routing/test") {
        if (!must("settings.view")) return;
        const b = (await readBody(req)) as Record<string, any> | null;
        const at = b?.at ? new Date(b.at) : new Date();
        if (Number.isNaN(at.getTime())) return json(res, 400, { error: "invalid time" });
        const hours = store.settingGet("businessHours") as BusinessHours | null, stored = store.settingGet("routingRules") as RoutingRule[] | null;
        const r = route({ now: at, intent: b?.intent ?? null, wantsHuman: !!b?.wantsHuman, aiAvailable: b?.aiAvailable !== false, aiConfidence: typeof b?.aiConfidence === "number" ? b.aiConfidence : null, hours }, stored ?? DEFAULT_RULES);
        return json(res, 200, { ...r, businessHoursConfigured: !!hours, usingDefaultRules: !stored });
      }
      if (req.method === "POST" && path === "/api/admin/purge") {
        if (!must("settings.manage")) return;
        return json(res, 200, { purged: purge() });
      }

      // ---- AI operator simulator ----
      if (req.method === "POST" && path === "/api/ai/sim") {
        if (!must("ai.decide")) return;
        const b = (await readBody(req)) as Record<string, any> | null;
        for (const [k, v] of sims) if (Date.now() - v.at > 30 * 60_000) sims.delete(k);
        const policy = (store.settingGet("languagePolicy") as typeof DEFAULT_LANGUAGE_POLICY | null) ?? DEFAULT_LANGUAGE_POLICY;
        const summaryOf = (x: ConversationSession) => ({ ...x.summary(), simulation: true });
        if (!b?.sessionId) {
          const operator = AI_OPERATOR_SEED.find((o) => o.id === b?.operatorId) ?? AI_OPERATOR_SEED[0];
          if (sims.size >= 200) return json(res, 429, { error: "too many simulator sessions" });
          const kb: ApprovedAnswer[] = store.kbList().map((e) => ({ id: e.id, intent: e.intent, language: e.language, text: e.text, approved: e.status === "approved" }));
          const pref = typeof b?.language === "string" && LANG.test(b.language) ? b.language : null;
          const sess = new ConversationSession({ operator, policy, kb, customerPreferredLanguage: pref });
          const id = randomUUID();
          sims.set(id, { s: sess, owner: user.id, at: Date.now() });
          return json(res, 200, { sessionId: id, actions: sess.start(), summary: summaryOf(sess) });
        }
        const cur = sims.get(String(b.sessionId));
        if (!cur || cur.owner !== user.id) return json(res, 404, { error: "session_not_found" });
        const u = b.utterance as Record<string, any> | undefined;
        if (!u || typeof u.text !== "string" || u.text.length > 1000 || (u.intent != null && !/^[a-z_]{2,40}$/.test(String(u.intent))) || typeof u.confidence !== "number" || u.confidence < 0 || u.confidence > 1) return json(res, 400, { error: "invalid utterance" });
        const nlu: NluResult = {
          text: u.text, intent: u.intent ?? null, confidence: u.confidence, wantsHuman: !!u.wantsHuman,
          language: u.language && LANG.test(String(u.language.language)) && typeof u.language.confidence === "number" ? { language: u.language.language, confidence: u.language.confidence } : undefined,
          confirmation: typeof u.confirmation === "boolean" ? u.confirmation : null,
        };
        cur.at = Date.now();
        return json(res, 200, { sessionId: b.sessionId, actions: cur.s.handle(nlu), summary: summaryOf(cur.s) });
      }

      // ---- Novatel connection + webhook key (admin, editable in the dashboard) ----
      if (path === "/api/connection" && req.method === "GET") {
        if (!must("settings.manage")) return;
        const c = storedConn(), envNv = !!cfg.novatel;
        return json(res, 200, {
          webhook: { baseUrl: "https://parskalas.ir", paths: ["/api/navatel/Voip/Call", "/api/navatel/Voip/Answer", "/api/navatel/Voip/Endcall"], path: "/api/navatel/Voip/Call", source: cfg.webhook?.apiKey ? "env" : "settings", key: user?.role === "superadmin" ? getWebhookKey() : null },
          novatel: envNv ? { source: "env", configured: true } : { source: c?.token ? "settings" : "none", configured: !!c?.token, baseUrl: c?.baseUrl ?? "https://matama-net.ir", tenant: c?.tenant ?? "matama.sgas.ir", adminPhone: c?.adminPhone ?? "", tokenHint: c?.token ? "••••" + c.token.slice(-4) : null },
        });
      }
      if (path === "/api/connection" && req.method === "PUT") {
        if (!must("settings.manage")) return;
        if (cfg.novatel) return json(res, 409, { error: "managed_by_environment" });
        const b = (await readBody(req)) as Record<string, any> | null, c = storedConn();
        const baseUrl = String(b?.baseUrl ?? c?.baseUrl ?? "https://matama-net.ir").trim().replace(/\/+$/, "");
        const tenant = String(b?.tenant ?? c?.tenant ?? "matama.sgas.ir").trim(), phoneIn = String(b?.adminPhone ?? c?.adminPhone ?? "").trim();
        const token = typeof b?.token === "string" && b.token.trim() ? b.token.trim() : c?.token ?? "";
        const admin = phoneIn ? normalizePhone(phoneIn) : "";
        if (baseUrl.toLowerCase() === "https://parskalas.ir") return json(res, 400, { error: "parskalas.ir is the webhook receiver, not the Matama API; use the Matama API address (currently https://matama-net.ir)" });
        if (!/^https:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(baseUrl) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(baseUrl)) return json(res, 400, { error: "baseUrl must be an https address like https://matama-net.ir" });
        if (!/^[\w.-]{0,64}$/.test(tenant)) return json(res, 400, { error: "invalid tenant" });
        if (phoneIn && (!admin || !/^\d{6,15}$/.test(admin))) return json(res, 400, { error: "invalid admin phone" });
        if (token && (token.length < 8 || token.length > 512 || /\s/.test(token))) return json(res, 400, { error: "invalid token" });
        store.settingSet("novatel", { baseUrl, token, tenant, adminPhone: admin ?? "" });
        log(user, "connection.update", { tokenChanged: token !== (c?.token ?? ""), baseUrl });
        return json(res, 200, { ok: true });
      }
      if (path === "/api/connection/webhook-key" && req.method === "POST") {
        if (!must("settings.manage")) return;
        if (cfg.webhook?.apiKey) return json(res, 409, { error: "managed_by_environment" });
        store.settingSet("webhookKey", randomBytes(24).toString("hex"));
        log(user, "webhook.key.rotate");
        return json(res, 200, { key: getWebhookKey() });
      }
      if (path === "/api/connection/test" && req.method === "POST") {
        if (!must("settings.manage")) return;
        const nv0 = novatel();
        if (!nv0) {
          console.warn("[matama-connection-test] skipped: connection is not configured");
          return json(res, 503, { error: "not_connected" });
        }
        const n = new Date();
        try {
          const filter = { from_date: `${stamp(n).slice(0, 10)} 00:00:00`, to_date: stamp(n) };
          // Verify both documented history endpoints. This is a connectivity check only:
          // response schemas are not assumed and no provider data is imported here.
          await nv0.cdrLogs(filter, 0);
          await nv0.cdrFullLogs(filter, 0);
          const origin = new URL(storedConn()?.baseUrl ?? "https://matama-net.ir").origin;
          log(user, "matama.connection.test", { ok: true, origin, tenantConfigured: Boolean(storedConn()?.tenant), checks: ["cdrLogs", "cdrFullLogs"] });
          console.info("[matama-connection-test] success", JSON.stringify({ origin, tenantConfigured: Boolean(storedConn()?.tenant), checks: ["cdrLogs", "cdrFullLogs"] }));
          return json(res, 200, { ok: true, checks: { cdrLogs: true, cdrFullLogs: true } });
        } catch (e) {
          const httpError = e instanceof NovatelApiError;
          const detail = {
            kind: httpError ? "http" : "network",
            status: httpError ? e.status : null,
            origin: httpError ? e.origin : (storedConn()?.baseUrl ?? "https://matama-net.ir"),
            endpoint: httpError ? e.endpoint : "/cdr/api/v2/cdr/cdrLogs/{tenant}/0",
            contentType: httpError ? e.contentType : null,
            requestId: httpError ? e.requestId : null,
            tenantConfigured: Boolean(storedConn()?.tenant),
            errorName: e instanceof Error ? e.name : "UnknownError",
            errorMessage: httpError ? "Matama returned an HTTP error" : "Network request failed",
          };
          log(user, "matama.connection.test.failed", {
            kind: detail.kind, status: detail.status, origin: detail.origin,
            endpoint: detail.endpoint, contentType: detail.contentType,
            requestId: detail.requestId, tenantConfigured: detail.tenantConfigured,
            errorName: detail.errorName,
          });
          console.error("[matama-connection-test] failed", JSON.stringify(detail));
          return json(res, 200, {
            ok: false,
            status: detail.status,
            error: httpError ? "matama_http_error" : "network",
            diagnostic: detail,
          });
        }
      }

      // ---- reports ----
      if (req.method === "GET" && (path === "/api/reports/summary" || path === "/api/reports/calls.csv")) {
        if (!must("reports.view")) return;
        const today = stamp(new Date()).slice(0, 10);
        const from = url.searchParams.get("from") ?? today, to = url.searchParams.get("to") ?? today;
        const D = /^\d{4}-\d{2}-\d{2}$/;
        if (!D.test(from) || !D.test(to) || from > to || (Date.parse(to) - Date.parse(from)) / 86_400_000 > 366) return json(res, 400, { error: "invalid range (YYYY-MM-DD, at most 366 days)" });
        const dir = url.searchParams.get("direction"), outcome = url.searchParams.get("outcome"), opId = url.searchParams.get("operator");
        const users = store.userList(), byExt = new Map(users.filter((u) => u.extension).map((u) => [u.extension!, u]));
        const opUser = opId ? users.find((u) => u.id === opId) : null;
        if (opId && !opUser) return json(res, 400, { error: "unknown operator" });
        const rows = calls()
          .filter((c) => c.startedAt && stamp(c.startedAt).slice(0, 10) >= from && stamp(c.startedAt).slice(0, 10) <= to)
          .filter((c) => !dir || c.direction === dir)
          .filter((c) => !outcome || c.outcome === outcome)
          .map((c) => ({ c, op: opKey(c) ? byExt.get(opKey(c)!) ?? null : null }))
          .filter((r) => !opUser || r.op?.id === opUser.id);
        if (path === "/api/reports/calls.csv") {
          // cells starting with = + - @ are prefixed so spreadsheets never run them as formulas
          const cell = (v: unknown) => { let t = v == null ? "" : String(v); if (/^[=+\-@\t\r]/.test(t)) t = "'" + t; return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
          const lines = [["start", "from", "to", "direction", "outcome", "wait_seconds", "talk_seconds", "operator", "customer"].join(",")];
          for (const { c, op } of rows) lines.push([c.startedAt ? stamp(c.startedAt) : "", user.role === "viewer" ? mask(c.from) : c.from, c.to, c.direction, c.outcome, c.waitSeconds, c.talkSeconds, op?.displayName, user.role !== "viewer" && c.from ? store.customerByPhone(c.from)?.name : ""].map(cell).join(","));
          log(user, "report.export", { from, to, rows: rows.length });
          res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="calls-${from}_${to}.csv"`, "Cache-Control": "no-store" });
          return void res.end("\uFEFF" + lines.join("\r\n") + "\r\n");
        }
        const keys = new Set(rows.map((r) => r.c.callKey));
        const tasks = store.listTasks().filter((t) => keys.has(t.callKey));
        const notes: Record<string, number> = {};
        for (const k of keys) for (const n of store.notesForCall(k)) notes[n.outcome] = (notes[n.outcome] ?? 0) + 1;
        const sm = summarize(rows, (c) => stamp(c.startedAt!).slice(0, 10));
        return json(res, 200, {
          range: { from, to, timeZone: tz }, filters: { direction: dir, outcome, operator: opId },
          ...sm,
          followUp: { open: tasks.filter((t) => t.status === "open").length, done: tasks.filter((t) => t.status === "done").length, notFollowed: tasks.filter((t) => t.status === "not_followed").length },
          notesByOutcome: notes,
        });
      }

      if (req.method === "GET" && path === "/api/cdr/history") {
        if (!must("settings.manage")) return;
        const from = url.searchParams.get("from") ?? undefined;
        const to = url.searchParams.get("to") ?? undefined;
        const validDate = (v: unknown) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v + "T00:00:00Z").toISOString().slice(0, 10) === v;
        if ((from || to) && (!validDate(from) || !validDate(to) || from! > to!)) return json(res, 400, { error: "from and to must be valid YYYY-MM-DD dates" });
        const pages = store.cdrPageList(from, to);
        log(user, "matama.cdr.history.view", { pages: pages.length, rangeFiltered: Boolean(from && to) });
        return json(res, 200, { pages, count: pages.length, schemaStatus: "raw_payload_preserved_unmapped" });
      }
      // ---- Matama CDR archive: preserve provider payloads until the real schema is verified ----
      if (req.method === "POST" && path === "/api/cdr/sync") {
        if (!must("settings.manage")) return;
        const cdrClient = novatel();
        if (!cdrClient) return json(res, 503, { error: "not_connected", detail: "the Novatel connection is not configured (Settings > Novatel connection)" });
        const b = (await readBody(req)) as { from?: string; to?: string; offsets?: number[] } | null;
        const validDate = (v: unknown) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v + "T00:00:00Z").toISOString().slice(0, 10) === v;
        if (!b || !validDate(b.from) || !validDate(b.to) || b.from! > b.to! || (Date.parse(b.to!)-Date.parse(b.from!))/86_400_000 > 366) {
          return json(res, 400, { error: "invalid range (YYYY-MM-DD, maximum 366 days)" });
        }
        const offsets = b.offsets === undefined ? [0] : b.offsets;
        if (!Array.isArray(offsets) || offsets.length < 1 || offsets.length > 20 || offsets.some((x) => !Number.isSafeInteger(x) || x < 0 || x > 100000) || new Set(offsets).size !== offsets.length) {
          return json(res, 400, { error: "offsets must contain 1-20 unique non-negative integers" });
        }
        const filter = { from_date: b.from + " 00:00:00", to_date: b.to + " 23:59:59" };
        const fetched: Array<{ source: "cdrLogs" | "cdrFullLogs"; offset: number }> = [];
        const failures: Array<{ source: "cdrLogs" | "cdrFullLogs"; offset: number; status: number | null }> = [];
        for (const source of ["cdrLogs", "cdrFullLogs"] as const) {
          for (const offset of offsets) {
            try {
              const payload = source === "cdrLogs" ? await cdrClient.cdrLogs(filter, offset) : await cdrClient.cdrFullLogs(filter, offset);
              store.cdrPageSave({ source, from: b.from!, to: b.to!, offset, payload });
              fetched.push({ source, offset });
            } catch (e) {
              failures.push({ source, offset, status: e instanceof NovatelApiError ? e.status : null });
            }
          }
        }
        log(user, "matama.cdr.sync", { from: b.from, to: b.to, offsets, savedPages: fetched.length, failedPages: failures.length });
        return json(res, failures.length && !fetched.length ? 502 : 200, {
          ok: failures.length === 0,
          range: { from: b.from, to: b.to },
          savedPages: fetched.length,
          failedPages: failures.length,
          fetched,
          failures,
          schemaStatus: "raw_payload_preserved_unmapped",
        });
      }
      // ---- Novatel-backed ----
      const nv = novatel();
      if (!nv) return json(res, 503, { error: "not_connected", detail: "the Novatel connection is not configured (Settings > Novatel connection)" });
      if (req.method === "GET" && path === "/api/missed") {
        if (!must("calls.view")) return;
        const n = new Date();
        return json(res, 200, await nv.missedCalls({ from_date: `${stamp(n).slice(0, 10)} 00:00:00`, to_date: stamp(n), limit: 50 }, Number(url.searchParams.get("offset") ?? 0) || 0));
      }
      if (req.method === "GET" && path === "/api/voicemail") {
        if (!must("recordings.listen")) return;
        const boxes = await nv.voicemailBoxes();
        log(user, "voicemail.boxes.view", { count: Array.isArray(boxes) ? boxes.length : 0 });
        return json(res, 200, { boxes });
      }
      const voicemailMessagesPrefix = "/api/voicemail/";
      if (req.method === "GET" && path.startsWith(voicemailMessagesPrefix) && path.endsWith("/messages")) {
        if (!must("recordings.listen")) return;
        const voicemailUuid = path.slice(voicemailMessagesPrefix.length, -"/messages".length);
        if (!/^[0-9a-f-]{36}$/i.test(voicemailUuid)) return json(res, 404, { error: "not_found" });
        const messages = await nv.voicemailMessages(voicemailUuid);
        log(user, "voicemail.messages.view", { voicemailUuid, count: Array.isArray(messages) ? messages.length : 0 });
        return json(res, 200, { messages });
      }
      if (req.method === "POST" && path === "/api/click2dial") {
        if (!must("click2dial")) return;
        const admin = adminPhone();
        if (!admin) return json(res, 503, { error: "not_connected", detail: "the PBX admin phone is not configured" });
        const b = (await readBody(req)) as { to?: string; from?: string } | null;
        const to = b?.to ? normalizePhone(b.to) : null;
        // the operator's own extension is used; only admins/supervisors may dial from another number
        const from = user.extension ?? (can(user.role, "users.manage") || user.role === "supervisor" ? b?.from : undefined);
        if (!from || !/^\d{2,15}$/.test(from) || !to) return json(res, 400, { error: "invalid from/to (your user needs an extension)" });
        const out = await nv.click2dial({ from, to, admin });
        log(user, "click2dial", { from, to });
        return json(res, 200, { ok: true, response: out.slice(0, 500) });
      }
      if (req.method === "GET" && path.startsWith("/api/recordings/")) {
        if (!must("recordings.listen")) return;
        let rec: string;
        try { rec = decodeURIComponent(path.slice("/api/recordings/".length)); } catch { return json(res, 400, { error: "invalid recording path" }); }
        const parts = rec.split("/");
        if (!parts.length || parts.some((part) => !part || part === "." || part === ".." || !/^[\w.-]+$/.test(part))) {
          return json(res, 400, { error: "invalid recording path" });
        }
        const r = await nv.downloadRecording(rec);
        log(user, "recording.download", { rec });
        res.writeHead(200, { "Content-Type": r.contentType, "Cache-Control": "no-store" });
        return void (r.body ? Readable.fromWeb(r.body as never).pipe(res) : res.end());
      }
      return json(res, 404, { error: "not_found" });
    } catch (e) {
      if (res.headersSent) return void res.end();
      if (e instanceof NovatelApiError) return json(res, 502, { error: "novatel_error", status: e.status });
      return json(res, 500, { error: "internal" });
    }
  });
  server.on("close", () => clearInterval(heartbeat));
  return { server, store, purge, setupToken: () => setupToken };
}
