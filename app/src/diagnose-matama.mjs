import { DatabaseSync } from "node:sqlite";
import { NovatelClient, NovatelApiError } from "./client.ts";

const dbFile = process.env.DATABASE_FILE || "/opt/callcenter/data/callcenter.db";
const db = new DatabaseSync(dbFile);
const row = db.prepare("SELECT doc FROM settings WHERE key = ?").get("novatel");
const saved = row?.doc ? JSON.parse(row.doc) : null;
const configuredBaseUrl = process.env.NOVATEL_API_BASE_URL || saved?.baseUrl || "https://matama-net.ir";
const baseUrl = String(configuredBaseUrl).replace(/\/+$/, "").toLowerCase() === "https://parskalas.ir"
  ? "https://matama-net.ir"
  : String(configuredBaseUrl).replace(/\/+$/, "");
const tokenSource = process.env.NOVATEL_API_TOKEN ? "environment" : saved?.token ? "dashboard-settings" : "missing";
const token = process.env.NOVATEL_API_TOKEN || saved?.token || "";
const configuredTenant = process.env.NOVATEL_TENANT || saved?.tenant || "";
const tenant = !configuredTenant || configuredTenant === "982153467" ? "matama.sgas.ir" : configuredTenant;
if (!token) {
  console.error(JSON.stringify({ ok: false, error: "matama_not_configured", dbFile }));
  db.close();
  process.exit(2);
}

const parts = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Tehran", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
}).formatToParts(new Date());
const p = Object.fromEntries(parts.map(x => [x.type, x.value]));
const today = `${p.year}-${p.month}-${p.day}`;
const filter = { from_date: `${today} 00:00:00`, to_date: `${today} ${p.hour}:${p.minute}:${p.second}`, limit: 1 };
let responseMeta = {};
const fetchImpl = async (url, init) => {
  const res = await fetch(url, init);
  responseMeta = {
    status: res.status,
    contentType: res.headers.get("content-type"),
    requestId: res.headers.get("x-request-id") || res.headers.get("request-id"),
    server: res.headers.get("server"),
  };
  // Extract only short, sanitized validation hints from JSON errors; never log raw provider bodies.
  if (!res.ok && (responseMeta.contentType || "").includes("json")) {
    try {
      const body = await res.clone().json();
      if (body && typeof body === "object" && !Array.isArray(body)) {
        const hints = {};
        for (const key of ["code", "error", "message", "detail", "status", "title"]) {
          const value = body[key];
          if (typeof value === "string" || typeof value === "number") {
            const safe = String(value)
              .replace(/[\w.+-]+@[\w.-]+/g, "REDACTED")
              .replace(/\b\d{5,}\b/g, "REDACTED")
              .replace(/[A-Za-z0-9_-]{32,}/g, "REDACTED")
              .slice(0, 160);
            if (/^[\p{L}\p{N}\s_.,:;(){}'"\/-]+$/u.test(safe)) hints[key] = safe;
          } else if (Array.isArray(value)) hints[key] = `array(${value.length})`;
          else if (value && typeof value === "object") hints[key] = "object";
        }
        if (Object.keys(hints).length) responseMeta.errorHints = hints;
        responseMeta.bodyKeys = Object.keys(body).slice(0, 30);
      }
    } catch { /* non-JSON or unreadable error body */ }
  }
  return res;
};
const rawFetch = async (url, init = {}) => {
  const headers = new Headers(init.headers);
  headers.set("Authorization", token);
  return fetchImpl(url, { ...init, headers });
};
const client = new NovatelClient({ baseUrl, token, tenant, timeoutMs: 12000, maxRetries: 0, fetchImpl: rawFetch });
const bearerFetch = async (url, init = {}) => {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token}`);
  return fetchImpl(url, { ...init, headers });
};
const bearerClient = new NovatelClient({ baseUrl, token, tenant, timeoutMs: 12000, maxRetries: 0, fetchImpl: bearerFetch });
const origin = new URL(baseUrl).origin;
const tenantDomainClient = new NovatelClient({ baseUrl: "https://matama.sgas.ir", token, tenant, timeoutMs: 12000, maxRetries: 0, fetchImpl: rawFetch });
const probes = [
  { name: "missedCalls", endpoint: "/cdr/api/v1/cdr/canceled/noanswer/cumulative/0", run: () => client.missedCalls(filter, 0) },
  { name: "cdrLogs", endpoint: `/cdr/api/v2/cdr/cdrLogs/${encodeURIComponent(tenant)}/0`, run: () => client.cdrLogs(filter, 0) },
  { name: "cdrFullLogs", endpoint: `/cdr/api/v2/cdr/cdrFullLogs/${encodeURIComponent(tenant)}/0`, run: () => client.cdrFullLogs(filter, 0) },
  { name: "operatorStats", endpoint: "/cdr/api/v1/cdr/operator/stats", run: () => client.operatorStats({ from_date: filter.from_date, to_date: filter.to_date }) },
  { name: "tenantDomainOriginCdrLogs", endpoint: `/cdr/api/v2/cdr/cdrLogs/${encodeURIComponent(tenant)}/0`, origin: "https://matama.sgas.ir", run: () => tenantDomainClient.cdrLogs(filter, 0) },
  { name: "cdrLogsBearer", endpoint: `/cdr/api/v2/cdr/cdrLogs/${encodeURIComponent(tenant)}/0`, auth: "Bearer", run: () => bearerClient.cdrLogs(filter, 0) },
  { name: "missedCallsBearer", endpoint: "/cdr/api/v1/cdr/canceled/noanswer/cumulative/0", auth: "Bearer", run: () => bearerClient.missedCalls(filter, 0) },
];
const shape = value => {
  if (Array.isArray(value)) return { kind: "array", count: value.length, firstItemKeys: value[0] && typeof value[0] === "object" ? Object.keys(value[0]).slice(0, 30) : [] };
  if (value && typeof value === "object") {
    const out = { kind: "object", keys: Object.keys(value).slice(0, 40) };
    for (const key of ["Data", "data", "rows", "items", "TotalCount"]) {
      if (Array.isArray(value[key])) out[key + "Count"] = value[key].length;
    }
    return out;
  }
  return { kind: typeof value };
};
const insertAudit = db.prepare("INSERT INTO audit (at, action, detail) VALUES (?, ?, ?)");
const results = [];
for (const probe of probes) {
  responseMeta = {};
  let result;
  try {
    const value = await probe.run();
    result = { name: probe.name, ok: true, endpoint: probe.endpoint, origin: probe.origin || origin, ...responseMeta, shape: shape(value) };
  } catch (error) {
    const http = error instanceof NovatelApiError;
    result = {
      name: probe.name, ok: false, endpoint: probe.endpoint, origin: probe.origin || origin, auth: probe.auth || "raw",
      status: http ? error.status : responseMeta.status || null,
      contentType: http ? error.contentType : responseMeta.contentType || null,
      requestId: http ? error.requestId : responseMeta.requestId || null,
      server: responseMeta.server || null,
      errorHints: responseMeta.errorHints || null,
      bodyKeys: responseMeta.bodyKeys || null,
      errorName: error instanceof Error ? error.name : "UnknownError",
    };
  }
  insertAudit.run(new Date().toISOString(), "matama.diagnostic.probe", JSON.stringify({
    by: "system:live-diagnostic", name: result.name, ok: result.ok,
    endpoint: result.endpoint, origin: result.origin, status: result.status || 200,
    contentType: result.contentType || null, requestId: result.requestId || null,
    server: result.server || null, errorHints: result.errorHints || null,
    bodyKeys: result.bodyKeys || null, errorName: result.errorName || null,
    shape: result.shape || null,
  }));
  results.push(result);
  console.log(JSON.stringify(result));
}
let jwtInfo = { format: "not-three-part-jwt", hasExp: false, expired: null, expAt: null, hasIat: false, hasNbf: false };
const tokenParts = token.split(".");
if (tokenParts.length === 3) {
  try {
    const claims = JSON.parse(Buffer.from(tokenParts[1], "base64url").toString("utf8"));
    const nowSec = Math.floor(Date.now() / 1000);
    const exp = Number.isFinite(Number(claims.exp)) ? Number(claims.exp) : null;
    jwtInfo = {
      format: "three-part-jwt",
      hasExp: exp !== null,
      expired: exp === null ? null : exp <= nowSec,
      expAt: exp === null ? null : new Date(exp * 1000).toISOString(),
      hasIat: Number.isFinite(Number(claims.iat)),
      hasNbf: Number.isFinite(Number(claims.nbf)),
      notBeforeActive: Number.isFinite(Number(claims.nbf)) ? Number(claims.nbf) <= nowSec : null,
    };
  } catch {
    jwtInfo = { format: "three-part-but-invalid-payload", hasExp: false, expired: null, expAt: null, hasIat: false, hasNbf: false };
  }
}
insertAudit.run(new Date().toISOString(), "matama.diagnostic.token", JSON.stringify({ by: "system:live-diagnostic", ...jwtInfo }));
console.log(JSON.stringify({ tokenDiagnostics: { ...jwtInfo, source: tokenSource, configured: Boolean(token), rawAuthorizationHeader: true, bearerPrefixUsed: false } }));
db.close();
console.log(JSON.stringify({ summary: "completed", probes: results.length, passed: results.filter(x => x.ok).length, failed: results.filter(x => !x.ok).length, dateRange: filter }));
