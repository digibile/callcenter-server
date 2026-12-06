import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { resolve, dirname } from "node:path";

const envText = readFileSync("/opt/callcenter/.env", "utf8");
const env = Object.fromEntries(envText.split(/\r?\n/).filter(x => /^[A-Za-z_][A-Za-z0-9_]*=/.test(x)).map(x => { const i=x.indexOf("="); return [x.slice(0,i),x.slice(i+1)]; }));
const dbFile = resolve(env.DATABASE_FILE || "/opt/callcenter/data/callcenter.db");
const db = new DatabaseSync(dbFile, { readOnly: true });
const setting = db.prepare("SELECT doc FROM settings WHERE key = ?").get("webhookKey");
const storedKey = setting ? (() => { try { return JSON.parse(setting.doc); } catch { return null; } })() : null;
const envKey = Boolean(env.WEBHOOK_API_KEY);
const configuredKey = envKey || (typeof storedKey === "string" && storedKey.length > 0);
const events = db.prepare("SELECT doc FROM events ORDER BY id DESC").all();
const parsed = events.map(r => { try { return JSON.parse(r.doc); } catch { return null; } }).filter(Boolean);
const counts = {};
for (const e of parsed) counts[e.eventType || "unknown"] = (counts[e.eventType || "unknown"] || 0) + 1;
const audits = db.prepare("SELECT at, action, detail FROM audit WHERE action LIKE 'webhook.%' ORDER BY id DESC LIMIT 20").all().map(r => {
  let d={}; try { d=r.detail ? JSON.parse(r.detail) : {}; } catch {}
  return { at:r.at, action:r.action, status:d.status ?? null, error:d.error ?? null, duplicate:d.duplicate ?? null, eventType:d.eventType ?? null, direction:d.direction ?? null };
});
const last = parsed[0] || null;
console.log(JSON.stringify({
  checkedAt:new Date().toISOString(),
  service:"callcenter",
  database:dbFile,
  webhook:{ endpoint:"/api/navatel/Voip/Call", keyConfigured:configuredKey, keySource:envKey?"environment":(configuredKey?"dashboard-settings":"missing"), allowedIpRestriction:(env.WEBHOOK_ALLOWED_IPS||"").split(",").map(x=>x.trim()).filter(Boolean).length>0, allowedIpCount:(env.WEBHOOK_ALLOWED_IPS||"").split(",").map(x=>x.trim()).filter(Boolean).length },
  events:{ total:parsed.length, byType:counts, lastReceivedAt:last?.receivedAt ?? null, lastEventType:last?.eventType ?? null },
  recentWebhookAudit:audits
},null,2));
db.close();
