/* In-browser demo backend. It mirrors the server's API (src/app.ts) and reuses the SAME pure modules
   (calls, routing, language, agent, settings, reports, auth permissions, phone, audio) compiled from src/.
   Data lives in memory only and there is no Novatel connection. */
const D = (() => {
  const { assembleCalls, tasksForMissedCalls } = M.calls, { summarize } = M.reports, { normalizePhone } = M.phone;
  const { can, PERMISSIONS } = M.auth, { AI_OPERATOR_SEED } = M.operators, { detectAudio, AUDIO_CATEGORIES } = M.audio;
  const { DEFAULT_RULES, route } = M.routing, { DEFAULT_LANGUAGE_POLICY, SETTING_KEYS, validateSetting } = M.settings;
  const { ConversationSession } = M.agent, { decideTurn } = M.ai;
  const TZ = "Asia/Tehran", PW = "demo-pass-1234";
  const uid = () => (crypto.randomUUID ? crypto.randomUUID() : "id-" + Math.random().toString(16).slice(2) + Date.now().toString(16));
  const iso = (d = new Date()) => d.toISOString();
  const S = { users: [], sessions: new Map(), customers: [], notes: [], noteSeq: 1, events: [], tasks: [], kb: [], kbHist: {}, audio: [], audioFiles: {}, settings: {}, audit: [], presence: new Map(), streams: [], sims: new Map(), seen: new Set() };
  const stamp = (d) => new Intl.DateTimeFormat("sv-SE", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).format(d);
  const log = (u, action, detail) => S.audit.push({ at: iso(), action, detail: { by: u ? u.username : null, ...(detail || {}) } });
  const J = (status, body) => ({ status, kind: "json", body });
  const pub = (u) => ({ id: u.id, username: u.username, displayName: u.displayName, role: u.role, extension: u.extension, active: u.active, createdAt: u.createdAt });
  const mask = (n) => (n ? (n.length > 6 ? n.slice(0, 4) + "***" + n.slice(-3) : "***") : n);
  const LANG = /^[a-z]{2}(-[A-Za-z]{2})?$/;

  function addUser(username, displayName, role, extension, password) {
    const u = { id: uid(), username, displayName, role, extension: extension || null, active: true, password, createdAt: iso() };
    S.users.push(u); return u;
  }
  // ---- events -> calls ----
  function ingest(b) {
    const ev = {
      dedupeKey: [b.callID, b.linkedId || "", b.eventType, b.state || "", b.eventTime || ""].join("|"), receivedAt: new Date(),
      eventTime: b.eventTime ? M.webhook.parseEventTime(b.eventTime) : null, raw: b, callID: String(b.callID), linkedId: b.linkedId ? String(b.linkedId) : null,
      eventType: b.eventType, state: b.state || null, direction: b.direction || null,
      sourceNorm: b.source ? normalizePhone(b.source) : null, destinationNorm: b.destination ? normalizePhone(b.destination) : null,
      recFile: b.rec_file || null, duration: typeof b.duration === "number" ? b.duration : null, sourceIp: null,
    };
    if (S.seen.has(ev.dedupeKey)) return false;
    S.seen.add(ev.dedupeKey); S.events.push(ev); syncTasks();
    if (b.eventType === "ringing" && b.direction === "in") {
      const to = b.destination ? normalizePhone(b.destination) : null, from = b.source ? normalizePhone(b.source) : null;
      incoming({ callKey: b.linkedId || b.callID, from, to, customer: from ? customerByPhone(from) : null, at: iso() }, to);
    }
    broadcast("data: changed\n\n"); return true;
  }
  const calls = () => assembleCalls(S.events).sort((a, b) => ((b.startedAt && b.startedAt.getTime()) || 0) - ((a.startedAt && a.startedAt.getTime()) || 0));
  function syncTasks() {
    const have = new Set(S.tasks.map((t) => t.callKey));
    for (const t of tasksForMissedCalls(calls(), have)) S.tasks.push({ ...t, assignedTo: null });
    return S.tasks;
  }
  const customerByPhone = (p) => S.customers.find((c) => c.phones.includes(p)) || null;
  const opKey = (c) => (c.direction === "out" ? c.from : c.to);
  function broadcast(text) { for (const s of S.streams) s.send(text); }
  function incoming(payload, toExt) {
    const t = S.streams.filter((s) => s.user.extension && s.user.extension === toExt);
    const list = t.length ? t : S.streams.filter((s) => s.user.role !== "viewer");
    for (const s of list) s.send("event: incoming\ndata: " + JSON.stringify(payload) + "\n\n");
  }
  function closeStreams(userId) { S.streams = S.streams.filter((s) => { if (s.user.id === userId) { s.close(); return false; } return true; }); }

  // ---- demo controls (what Novatel's webhook would send) ----
  let last = null, n = 100;
  function simulate(kind) {
    const now = () => stamp(new Date()).replace(" ", " ") + "Z".replace("Z", "");
    const ts = () => new Date().toISOString().slice(0, 19).replace("T", " ") + "Z";
    if (kind === "ring101" || kind === "ring102") {
      const to = kind === "ring101" ? "101" : "102", known = kind === "ring101";
      last = { key: "demo" + ++n, to, src: known ? "09123456781" : "0912" + (1000000 + Math.floor(Math.random() * 8999999)) };
      ingest({ callID: last.key, linkedId: last.key, source: last.src, destination: to, direction: "in", eventType: "ringing", eventTime: ts() }); return last;
    }
    if (!last) return null;
    const base = { callID: last.key, linkedId: last.key, source: last.src, destination: last.to, direction: "in" };
    if (kind === "answer") ingest({ ...base, eventType: "answer", state: "answered", eventTime: ts() });
    if (kind === "hangup") ingest({ ...base, eventType: "hangup", state: "answered", eventTime: ts(), rec_file: "demo-" + last.key + ".mp3" });
    if (kind === "miss") ingest({ ...base, eventType: "hangup", state: "missed", eventTime: ts() });
    return last;
  }

  // ---- seed ----
  function seed() {
    S.users = []; S.customers = []; S.events = []; S.tasks = []; S.kb = []; S.audit = []; S.notes = []; S.seen = new Set();
    addUser("admin", "مدیرکل نمایشی", "admin", null, PW); addUser("sup", "محمد سرپرست", "supervisor", null, PW);
    addUser("sara", "سارا احمدی", "operator", "101", PW); addUser("reza", "رضا کریمی", "operator", "102", PW); addUser("view1", "گزارش‌گیر", "viewer", null, PW);
    S.customers.push({ id: uid(), name: "رضا محمدی", phones: ["989123456781"], note: "مشتری آزمایشی؛ ترجیح تماس صبح", createdAt: iso(), updatedAt: iso() });
    S.customers.push({ id: uid(), name: "Sara Khan", phones: ["442079460958"], note: "English speaker", createdAt: iso(), updatedAt: iso() });
    const mk = (intent, language, text, status) => { const e = { id: uid(), intent, language, text, status, version: 1, updatedAt: iso(), approvedAt: status === "approved" ? iso() : null }; S.kb.push(e); };
    mk("services", "fa", "خدمات ما شامل مشاوره، ثبت درخواست و پیگیری پرونده است.", "approved");
    mk("services", "en", "Our services include consulting, request registration and case follow-up.", "approved");
    mk("followup", "fa", "برای پیگیری پرونده شماره پیگیری خود را اعلام کنید.", "draft");
    const t0 = Date.now();
    const call = (k, to, src, minsAgo, ring, talk, miss) => {
      const T = (sec) => new Date(t0 - minsAgo * 60000 + sec * 1000).toISOString().slice(0, 19).replace("T", " ") + "Z";
      const base = { callID: k, linkedId: k, source: src, destination: to, direction: "in" };
      ingest({ ...base, eventType: "ringing", eventTime: T(0) });
      if (miss) ingest({ ...base, eventType: "hangup", state: "missed", eventTime: T(28) });
      else { ingest({ ...base, eventType: "answer", state: "answered", eventTime: T(ring) }); ingest({ ...base, eventType: "hangup", state: "answered", eventTime: T(ring + talk), rec_file: "rec-" + k + ".mp3" }); }
    };
    call("c1", "101", "09123456781", 95, 8, 95); call("c2", "101", "09305550001", 80, 15, 40); call("c3", "102", "09125550002", 70, 12, 160);
    call("c4", "102", "+442079460958", 55, 5, 70); call("c5", "101", "09125550003", 40, 0, 0, true); call("c6", "102", "09125550004", 25, 0, 0, true);
    S.audit = []; log(null, "demo.seed");
  }
  seed();

  // ---- router ----
  async function api(req) {
    const url = new URL(req.url, "http://demo"), path = url.pathname, method = (req.method || "GET").toUpperCase();
    const q = url.searchParams, hdr = req.headers || {};
    const jbody = () => { try { return JSON.parse(req.body ? new TextDecoder().decode(req.body) : "null"); } catch { return null; } };
    if (method === "POST" && path === "/api/login") {
      const b = jbody() || {}, u = S.users.find((x) => x.username.toLowerCase() === String(b.username || "").toLowerCase());
      if (!u || !u.active || u.password !== b.password) { S.audit.push({ at: iso(), action: "login.failed", detail: { username: b.username || null } }); return J(401, { error: "invalid_credentials" }); }
      const token = uid() + uid(); S.sessions.set(token, u.id); log(u, "login");
      D.lastLogin = { u: u.username, p: b.password };
      return J(200, { token, user: pub(u), permissions: PERMISSIONS[u.role] });
    }
    const m = /^Bearer (.+)$/.exec(hdr.Authorization || hdr.authorization || "");
    const token = m && m[1], user = token && S.users.find((x) => x.id === S.sessions.get(token) && x.active);
    if (!user) return J(401, { error: "unauthorized" });
    const need = (p) => (can(user.role, p) ? null : J(403, { error: "forbidden", need: p }));
    let f;
    if (method === "POST" && path === "/api/logout") { S.sessions.delete(token); S.presence.delete(user.id); closeStreams(user.id); return J(200, { ok: true }); }
    if (method === "GET" && path === "/api/me") return J(200, { user: pub(user), permissions: PERMISSIONS[user.role], presence: S.presence.get(user.id) || null });
    if (method === "PUT" && path === "/api/me/presence") {
      const b = jbody(); if (!b || !["available", "busy", "break", "offline"].includes(String(b.status))) return J(400, { error: "invalid status" });
      S.presence.set(user.id, { status: b.status, at: iso() }); broadcast("data: changed\n\n"); return J(200, { ok: true });
    }
    if (method === "POST" && path === "/api/me/password") {
      const b = jbody() || {};
      if (b.current !== user.password) return J(403, { error: "wrong_current_password" });
      if (String(b.newPassword || "").length < 10 || b.newPassword === b.current) return J(400, { error: "new password must be at least 10 characters and different" });
      user.password = b.newPassword; for (const [t, id] of [...S.sessions]) if (id === user.id && t !== token) S.sessions.delete(t);
      log(user, "password.change"); return J(200, { ok: true });
    }
    if (method === "GET" && path === "/api/presence") {
      if ((f = need("operators.view"))) return f;
      return J(200, { presence: S.users.filter((u) => u.active && u.role !== "viewer").map((u) => ({ id: u.id, name: u.displayName, role: u.role, extension: u.extension, status: (S.presence.get(u.id) || {}).status || "offline", at: (S.presence.get(u.id) || {}).at || null })) });
    }
    // users
    if (path === "/api/users" && method === "GET") { if ((f = need("users.manage"))) return f; return J(200, { users: S.users.map(pub) }); }
    if (path === "/api/users" && method === "POST") {
      if ((f = need("users.manage"))) return f;
      const b = jbody() || {}, ext = b.extension ? String(b.extension) : null;
      if (!/^[A-Za-z0-9._-]{3,40}$/.test(b.username || "") || !String(b.displayName || "").trim() || !["admin", "supervisor", "operator", "viewer"].includes(b.role) || String(b.password || "").length < 10 || (ext && !/^\d{2,15}$/.test(ext))) return J(400, { error: "invalid user" });
      if (S.users.some((u) => u.username.toLowerCase() === b.username.toLowerCase())) return J(409, { error: "username taken" });
      const u = addUser(b.username, String(b.displayName).trim(), b.role, ext, b.password); log(user, "user.create", { id: u.id, role: u.role }); return J(201, { user: pub(u) });
    }
    let mm;
    if ((mm = /^\/api\/users\/([\w-]+)$/.exec(path)) && method === "PUT") {
      if ((f = need("users.manage"))) return f;
      const t = S.users.find((u) => u.id === mm[1]); if (!t) return J(404, { error: "not_found" });
      const b = jbody() || {}, p = {};
      if (b.displayName !== undefined) p.displayName = String(b.displayName).trim();
      if (b.role !== undefined) { if (!["admin", "supervisor", "operator", "viewer"].includes(b.role)) return J(400, { error: "invalid role" }); p.role = b.role; }
      if (b.extension !== undefined) { if (b.extension && !/^\d{2,15}$/.test(String(b.extension))) return J(400, { error: "invalid extension" }); p.extension = b.extension ? String(b.extension) : null; }
      if (b.active !== undefined) p.active = !!b.active;
      if (b.password !== undefined) { if (String(b.password).length < 10) return J(400, { error: "password too short" }); p.password = String(b.password); }
      const loses = t.role === "admin" && ((p.role && p.role !== "admin") || p.active === false);
      if (loses && S.users.filter((u) => u.role === "admin" && u.active).length <= 1) return J(409, { error: "at least one active admin is required" });
      Object.assign(t, p);
      if (p.active === false || p.password || p.role) { for (const [tk, id] of [...S.sessions]) if (id === t.id) S.sessions.delete(tk); closeStreams(t.id); }
      log(user, "user.update", { id: t.id, fields: Object.keys(p) }); return J(200, { user: pub(t) });
    }
    // status / calls / tasks
    if (method === "GET" && path === "/api/status") {
      if ((f = need("calls.view"))) return f;
      const last = S.events.reduce((a, e) => (!a || e.receivedAt > a ? e.receivedAt : a), null);
      return J(200, { novatelConfigured: false, clickToDialConfigured: false, webhookEvents: S.events.length, lastEventAt: last, storage: "memory", timeZone: TZ });
    }
    if (method === "GET" && path === "/api/calls") {
      if ((f = need("calls.view"))) return f;
      const byExt = new Map(S.users.filter((u) => u.extension).map((u) => [u.extension, u.displayName])), pii = user.role !== "viewer";
      return J(200, { calls: calls().slice(0, 200).map((c) => ({ ...c, from: pii ? c.from : mask(c.from), recFile: can(user.role, "recordings.listen") ? c.recFile : null, operator: opKey(c) ? byExt.get(opKey(c)) || null : null, customer: pii && c.from ? (customerByPhone(c.from) || {}).name || null : null })) });
    }
    if (method === "GET" && path === "/api/tasks") {
      if ((f = need("calls.view"))) return f;
      const names = new Map(S.users.map((u) => [u.id, u.displayName]));
      return J(200, { tasks: syncTasks().map((t) => ({ ...t, customerNumber: user.role === "viewer" ? mask(t.customerNumber) : t.customerNumber, assignedName: t.assignedTo ? names.get(t.assignedTo) || null : null })) });
    }
    if (method === "POST" && path.startsWith("/api/tasks/")) {
      if ((f = need("tasks.manage"))) return f;
      const key = decodeURIComponent(path.slice(11)), t = S.tasks.find((x) => x.callKey === key), b = jbody() || {};
      if (!t) return J(404, { error: "not_found" });
      if (b.assignToMe) { t.assignedTo = user.id; log(user, "task.assign", { key }); }
      if (b.status !== undefined) { if (!["open", "done", "not_followed"].includes(String(b.status))) return J(400, { error: "invalid status" }); t.status = b.status; log(user, "task.status", { key, status: b.status }); }
      return J(200, { task: t });
    }
    if (method === "GET" && path === "/api/operators") { if ((f = need("operators.view"))) return f; return J(200, { operators: AI_OPERATOR_SEED }); }
    if (method === "GET" && path === "/api/audit") { if ((f = need("audit.view"))) return f; return J(200, { audit: S.audit.slice(-200) }); }
    if (method === "GET" && path === "/api/stream") return { status: 200, kind: "stream", user };
    // customers + notes
    const phones = (xs) => { if (!Array.isArray(xs)) return null; const o = xs.map((x) => normalizePhone(String(x))); return o.every(Boolean) ? [...new Set(o)] : null; };
    if (path === "/api/customers" && method === "GET") {
      if ((f = need("customers.view"))) return f;
      const s = (q.get("q") || "").trim(), qn = normalizePhone(s), key = qn && /^\d{6,}$/.test(qn) ? qn : s.toLowerCase();
      return J(200, { customers: s.length >= 2 ? S.customers.filter((c) => c.name.toLowerCase().includes(key) || c.phones.some((p) => p.includes(key))).slice(0, 30) : [] });
    }
    if (path === "/api/customers" && method === "POST") {
      if ((f = need("customers.write"))) return f;
      const b = jbody() || {}, ph = phones(b.phones);
      if (!String(b.name || "").trim() || String(b.name).length > 120 || !ph || !ph.length || String(b.note || "").length > 2000) return J(400, { error: "invalid customer" });
      if (ph.some((p) => customerByPhone(p))) return J(409, { error: "phone already belongs to a customer" });
      const c = { id: uid(), name: String(b.name).trim(), phones: ph.sort(), note: String(b.note || ""), createdAt: iso(), updatedAt: iso() }; S.customers.push(c); log(user, "customer.create", { id: c.id }); return J(201, { customer: c });
    }
    if ((mm = /^\/api\/customers\/([\w-]+)$/.exec(path))) {
      const c = S.customers.find((x) => x.id === mm[1]);
      if (method === "GET") { if ((f = need("customers.view"))) return f; if (!c) return J(404, { error: "not_found" }); return J(200, { customer: c, calls: calls().filter((x) => x.from && c.phones.includes(x.from)).slice(0, 30), notes: S.notes.filter((n) => n.customerId === c.id).slice(-100).reverse() }); }
      if (method === "PUT") {
        if ((f = need("customers.write"))) return f; if (!c) return J(404, { error: "not_found" });
        const b = jbody() || {};
        if (b.name !== undefined) { if (!String(b.name).trim() || String(b.name).length > 120) return J(400, { error: "invalid name" }); c.name = String(b.name).trim(); }
        if (b.note !== undefined) { if (String(b.note).length > 2000) return J(400, { error: "note too long" }); c.note = String(b.note); }
        if (b.phones !== undefined) { const ph = phones(b.phones); if (!ph || !ph.length) return J(400, { error: "invalid phones" }); if (ph.some((p) => { const o = customerByPhone(p); return o && o.id !== c.id; })) return J(409, { error: "phone already belongs to another customer" }); c.phones = ph.sort(); }
        c.updatedAt = iso(); log(user, "customer.update", { id: c.id }); return J(200, { customer: c });
      }
    }
    if ((mm = /^\/api\/calls\/([^/]+)\/notes$/.exec(path))) {
      if ((f = need(method === "POST" ? "notes.write" : "customers.view"))) return f;
      const key = decodeURIComponent(mm[1]), call = calls().find((c) => c.callKey === key);
      if (!call) return J(404, { error: "call_not_found" });
      if (method === "GET") return J(200, { notes: S.notes.filter((x) => x.callKey === key) });
      const b = jbody() || {};
      if (!String(b.text || "").trim() || String(b.text).length > 2000 || !["resolved", "needs_followup", "transferred", "no_answer", "wrong_number", "other"].includes(b.outcome)) return J(400, { error: "invalid note" });
      let cid = null; if (b.customerId) { if (!S.customers.some((c) => c.id === b.customerId)) return J(400, { error: "unknown customer" }); cid = b.customerId; }
      const note = { id: S.noteSeq++, callKey: key, customerId: cid, userId: user.id, userName: user.displayName, text: String(b.text).trim(), outcome: b.outcome, at: iso() }; S.notes.push(note);
      if (b.outcome === "needs_followup") { let t = S.tasks.find((x) => x.callKey === key); if (!t) { t = { callKey: key, customerNumber: call.from, lineNumber: call.to, status: "open", createdAt: new Date() }; S.tasks.push(t); } t.assignedTo = user.id; }
      log(user, "call.note", { key, outcome: b.outcome }); broadcast("data: changed\n\n"); return J(201, { note });
    }
    // knowledge base
    if (path === "/api/kb" && method === "GET") { if ((f = need("kb.view"))) return f; return J(200, { entries: S.kb }); }
    if (path === "/api/kb" && method === "POST") {
      if ((f = need("kb.edit"))) return f; const b = jbody() || {};
      if (!/^[a-z_]{2,40}$/.test(b.intent || "") || !LANG.test(b.language || "") || !String(b.text || "").trim() || b.text.length > 2000) return J(400, { error: "invalid entry" });
      const e = { id: uid(), intent: b.intent, language: b.language, text: b.text.trim(), status: "draft", version: 1, updatedAt: iso(), approvedAt: null }; S.kb.push(e); log(user, "kb.create", { id: e.id }); return J(201, { entry: e });
    }
    if ((mm = /^\/api\/kb\/([\w-]+)(?:\/(approve|retire|history))?$/.exec(path))) {
      const e = S.kb.find((x) => x.id === mm[1]); if (!e) return J(404, { error: "not_found" });
      if (method === "GET" && mm[2] === "history") { if ((f = need("kb.view"))) return f; return J(200, { history: S.kbHist[e.id] || [] }); }
      if (method === "PUT" && !mm[2]) {
        if ((f = need("kb.edit"))) return f; const b = jbody() || {}; if (!String(b.text || "").trim() || b.text.length > 2000) return J(400, { error: "invalid text" });
        (S.kbHist[e.id] = S.kbHist[e.id] || []).push({ version: e.version, text: e.text, at: e.updatedAt }); Object.assign(e, { text: b.text.trim(), version: e.version + 1, status: "draft", approvedAt: null, updatedAt: iso() }); log(user, "kb.update", { id: e.id }); return J(200, { entry: e });
      }
      if (method === "POST" && mm[2] === "approve") { if ((f = need("kb.approve"))) return f; if (e.status !== "draft") return J(409, { error: "only drafts can be approved" }); e.status = "approved"; e.approvedAt = iso(); log(user, "kb.approve", { id: e.id }); return J(200, { entry: e }); }
      if (method === "POST" && mm[2] === "retire") { if ((f = need("kb.approve"))) return f; e.status = "retired"; e.approvedAt = null; log(user, "kb.retire", { id: e.id }); return J(200, { entry: e }); }
    }
    const kbA = () => S.kb.map((e) => ({ id: e.id, intent: e.intent, language: e.language, text: e.text, approved: e.status === "approved" }));
    if (path === "/api/ai/decide" && method === "POST") {
      if ((f = need("ai.decide"))) return f; const b = jbody() || {};
      if (typeof b.confidence !== "number" || !LANG.test(b.language || "")) return J(400, { error: "invalid input" });
      return J(200, { decision: decideTurn({ intent: b.intent == null ? null : b.intent, confidence: b.confidence, language: b.language, kb: kbA() }) });
    }
    if (path === "/api/ai/sim" && method === "POST") {
      if ((f = need("ai.decide"))) return f; const b = jbody() || {}, policy = S.settings.languagePolicy || DEFAULT_LANGUAGE_POLICY;
      const sum = (x) => ({ ...x.summary(), simulation: true });
      if (!b.sessionId) {
        const op = AI_OPERATOR_SEED.find((o) => o.id === b.operatorId) || AI_OPERATOR_SEED[0];
        const sess = new ConversationSession({ operator: op, policy, kb: kbA(), customerPreferredLanguage: typeof b.language === "string" && LANG.test(b.language) ? b.language : null });
        const id = uid(); S.sims.set(id, { s: sess, owner: user.id }); return J(200, { sessionId: id, actions: sess.start(), summary: sum(sess) });
      }
      const cur = S.sims.get(String(b.sessionId)); if (!cur || cur.owner !== user.id) return J(404, { error: "session_not_found" });
      const u = b.utterance;
      if (!u || typeof u.text !== "string" || u.text.length > 1000 || (u.intent != null && !/^[a-z_]{2,40}$/.test(String(u.intent))) || typeof u.confidence !== "number" || u.confidence < 0 || u.confidence > 1) return J(400, { error: "invalid utterance" });
      const nlu = { text: u.text, intent: u.intent == null ? null : u.intent, confidence: u.confidence, wantsHuman: !!u.wantsHuman, language: u.language && LANG.test(String(u.language.language)) && typeof u.language.confidence === "number" ? { language: u.language.language, confidence: u.language.confidence } : undefined, confirmation: typeof u.confirmation === "boolean" ? u.confirmation : null };
      return J(200, { sessionId: b.sessionId, actions: cur.s.handle(nlu), summary: sum(cur.s) });
    }
    // audio
    if (path === "/api/audio" && method === "GET") { if ((f = need("audio.view"))) return f; return J(200, { audio: S.audio, categories: AUDIO_CATEGORIES }); }
    if (path === "/api/audio" && method === "POST") {
      if ((f = need("audio.manage"))) return f;
      const title = (q.get("title") || "").trim(), category = q.get("category") || "", language = q.get("language") || "", rep = q.get("replace"), prev = rep ? S.audio.find((a) => a.id === rep) : null;
      if (rep && !prev) return J(404, { error: "not_found" });
      if (!prev && (!title || title.length > 120 || !AUDIO_CATEGORIES.includes(category) || !LANG.test(language))) return J(400, { error: "invalid metadata" });
      const buf = new Uint8Array(req.body || new ArrayBuffer(0)); if (buf.length > 10 * 1024 * 1024) return J(413, { error: "file too large (max 10 MB)" });
      const kind = detectAudio(buf); if (!kind) return J(415, { error: "only MP3 or WAV audio is accepted" });
      const id = prev ? prev.id : uid(), version = (prev ? prev.version : 0) + 1, at = iso();
      (S.audioFiles[id] = S.audioFiles[id] || {})[version] = { data: buf.slice().buffer, mime: kind.mime };
      let meta; if (prev) { Object.assign(prev, { version, mime: kind.mime, size: buf.length, updatedAt: at, files: [...prev.files, id + "-v" + version + "." + kind.ext] }); meta = prev; }
      else { meta = { id, title, category, language, version, files: [id + "-v1." + kind.ext], mime: kind.mime, size: buf.length, active: false, createdAt: at, updatedAt: at }; S.audio.push(meta); }
      log(user, "audio.upload", { id, version }); return J(201, { audio: meta });
    }
    if ((mm = /^\/api\/audio\/([\w-]+)\/(file|active)$/.exec(path))) {
      const a = S.audio.find((x) => x.id === mm[1]); if (!a) return J(404, { error: "not_found" });
      if (mm[2] === "file" && method === "GET") { if ((f = need("audio.view"))) return f; const v = Number(q.get("v") || a.version), fl = (S.audioFiles[a.id] || {})[v]; if (!fl) return J(404, { error: "version_not_found" }); return { status: 200, kind: "bin", mime: fl.mime, body: fl.data.slice(0) }; }
      if (mm[2] === "active" && method === "POST") { if ((f = need("audio.manage"))) return f; const b = jbody() || {}; if (typeof b.active !== "boolean") return J(400, { error: "invalid input" }); a.active = b.active; a.updatedAt = iso(); return J(200, { audio: a }); }
    }
    // settings
    const sv = () => ({ businessHours: S.settings.businessHours || null, routingRules: S.settings.routingRules || DEFAULT_RULES, routingRulesAreDefault: !S.settings.routingRules, languagePolicy: S.settings.languagePolicy || DEFAULT_LANGUAGE_POLICY, retention: S.settings.retention || { eventsDays: null, auditDays: null } });
    if (method === "GET" && path === "/api/settings") { if ((f = need("settings.view"))) return f; return J(200, sv()); }
    if ((mm = /^\/api\/settings\/(\w+)$/.exec(path)) && (method === "PUT" || method === "DELETE")) {
      if ((f = need("settings.manage"))) return f; if (!SETTING_KEYS.includes(mm[1])) return J(404, { error: "unknown setting" });
      if (method === "DELETE") { delete S.settings[mm[1]]; log(user, "settings.reset", { key: mm[1] }); return J(200, sv()); }
      const v = validateSetting(mm[1], jbody()); if (!v.ok) return J(400, { error: v.error }); S.settings[mm[1]] = v.value; log(user, "settings.update", { key: mm[1] }); return J(200, sv());
    }
    if (method === "POST" && path === "/api/routing/test") {
      if ((f = need("settings.view"))) return f; const b = jbody() || {}, at = b.at ? new Date(b.at) : new Date(); if (isNaN(at.getTime())) return J(400, { error: "invalid time" });
      const r = route({ now: at, intent: b.intent == null ? null : b.intent, wantsHuman: !!b.wantsHuman, aiAvailable: b.aiAvailable !== false, aiConfidence: typeof b.aiConfidence === "number" ? b.aiConfidence : null, hours: S.settings.businessHours || null }, S.settings.routingRules || DEFAULT_RULES);
      return J(200, { ...r, businessHoursConfigured: !!S.settings.businessHours, usingDefaultRules: !S.settings.routingRules });
    }
    if (method === "POST" && path === "/api/admin/purge") { if ((f = need("settings.manage"))) return f; return J(200, { purged: { events: 0, audit: 0 } }); }
    // connection (demo: nothing is ever really connected)
    if (path === "/api/connection" && method === "GET") { if ((f = need("settings.manage"))) return f; const c = S.conn || {}; return J(200, { webhook: { path: "/api/navatel/Voip/Call", source: "settings", key: S.whKey || (S.whKey = "demo-webhook-key-" + uid().slice(0, 8)) }, novatel: { source: "none", configured: false, baseUrl: c.baseUrl || "https://matama-net.ir", tenant: c.tenant || "", adminPhone: c.adminPhone || "", tokenHint: c.token ? "••••" + c.token.slice(-4) : null } }); }
    if (path === "/api/connection" && method === "PUT") { if ((f = need("settings.manage"))) return f; const b = jbody() || {}; S.conn = { ...(S.conn || {}), baseUrl: b.baseUrl, tenant: b.tenant, adminPhone: b.adminPhone, ...(b.token ? { token: String(b.token) } : {}) }; return J(200, { ok: true }); }
    if (path === "/api/connection/webhook-key" && method === "POST") { if ((f = need("settings.manage"))) return f; S.whKey = "demo-webhook-key-" + uid().slice(0, 8); return J(200, { key: S.whKey }); }
    if (path === "/api/connection/test" && method === "POST") { if ((f = need("settings.manage"))) return f; return J(200, { ok: false, error: "network" }); }
    // reports
    if (method === "GET" && (path === "/api/reports/summary" || path === "/api/reports/calls.csv")) {
      if ((f = need("reports.view"))) return f;
      const today = stamp(new Date()).slice(0, 10), from = q.get("from") || today, to = q.get("to") || today, Dre = /^\d{4}-\d{2}-\d{2}$/;
      if (!Dre.test(from) || !Dre.test(to) || from > to || (Date.parse(to) - Date.parse(from)) / 86400000 > 366) return J(400, { error: "invalid range (YYYY-MM-DD, at most 366 days)" });
      const dir = q.get("direction"), outc = q.get("outcome"), opId = q.get("operator"), byExt = new Map(S.users.filter((u) => u.extension).map((u) => [u.extension, u])), opUser = opId ? S.users.find((u) => u.id === opId) : null;
      if (opId && !opUser) return J(400, { error: "unknown operator" });
      const rows = calls().filter((c) => c.startedAt && stamp(c.startedAt).slice(0, 10) >= from && stamp(c.startedAt).slice(0, 10) <= to).filter((c) => !dir || c.direction === dir).filter((c) => !outc || c.outcome === outc)
        .map((c) => ({ c, op: opKey(c) ? byExt.get(opKey(c)) || null : null })).filter((r) => !opUser || (r.op && r.op.id === opUser.id));
      if (path.endsWith(".csv")) {
        const cell = (v) => { let t = v == null ? "" : String(v); if (/^[=+\-@\t\r]/.test(t)) t = "'" + t; return /[",\n\r]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
        const lines = [["start", "from", "to", "direction", "outcome", "wait_seconds", "talk_seconds", "operator", "customer"].join(",")];
        for (const { c, op } of rows) lines.push([c.startedAt ? stamp(c.startedAt) : "", user.role === "viewer" ? mask(c.from) : c.from, c.to, c.direction, c.outcome, c.waitSeconds, c.talkSeconds, op && op.displayName, user.role !== "viewer" && c.from ? (customerByPhone(c.from) || {}).name : ""].map(cell).join(","));
        log(user, "report.export", { from, to, rows: rows.length });
        return { status: 200, kind: "bin", mime: "text/csv; charset=utf-8", body: new TextEncoder().encode("\uFEFF" + lines.join("\r\n") + "\r\n").buffer };
      }
      const sm = summarize(rows, (c) => stamp(c.startedAt).slice(0, 10)), keys = new Set(rows.map((r) => r.c.callKey)), tasks = S.tasks.filter((t) => keys.has(t.callKey)), notes = {};
      for (const n of S.notes) if (keys.has(n.callKey)) notes[n.outcome] = (notes[n.outcome] || 0) + 1;
      return J(200, { range: { from, to, timeZone: TZ }, filters: { direction: dir, outcome: outc, operator: opId }, ...sm, followUp: { open: tasks.filter((t) => t.status === "open").length, done: tasks.filter((t) => t.status === "done").length, notFollowed: tasks.filter((t) => t.status === "not_followed").length }, notesByOutcome: notes });
    }
    // Novatel-backed endpoints are not connected in the demo
    if (path === "/api/missed" || path === "/api/click2dial" || path.startsWith("/api/recordings/")) {
      if (path === "/api/click2dial" && (f = need("click2dial"))) return f; if (path.startsWith("/api/recordings/") && (f = need("recordings.listen"))) return f;
      return J(503, { error: "not_connected", detail: "demo: no Novatel connection" });
    }
    return J(404, { error: "not_found" });
  }
  return { api, ingest, simulate, seed, S, lastLogin: null, addStream(s) { S.streams.push(s); if (S.streams.filter((x) => x.user.id === s.user.id).length > 10) { const o = S.streams.find((x) => x.user.id === s.user.id); S.streams = S.streams.filter((x) => x !== o); o.close(); } }, removeStream(s) { S.streams = S.streams.filter((x) => x !== s); }, PW };
})();
