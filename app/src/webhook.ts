import { createHash, timingSafeEqual } from "node:crypto";
import type { EventType, WebhookPayload } from "./types.ts";
import { normalizePhone } from "./phone.ts";

export type StoredEvent = {
  dedupeKey: string;
  receivedAt: Date; // when we received it
  eventTime: Date | null; // when it occurred, per Novatel (null if unparseable)
  raw: unknown; // original body, kept for audit
  callID: string;
  linkedId: string | null;
  eventType: EventType;
  state: string | null;
  direction: string | null;
  sourceNorm: string | null;
  destinationNorm: string | null;
  recFile: string | null;
  duration: number | null;
  sourceIp: string | null;
};

/** Persistence port. Implement it on the platform's database; the SQL proposal is in db/schema.sql. */
export interface EventStore {
  /** Returns false when dedupeKey already exists (duplicate delivery). Must be atomic. */
  insertIfNew(ev: StoredEvent): Promise<boolean>;
}

export type WebhookConfig = {
  /** The shared secret Novatel sends in the ApiKey header. A function is re-read on every request (key stored in settings, rotated from the dashboard). */
  apiKey: string | (() => string | null);
  allowedIps?: string[];
};

export type WebhookResult = { status: number; body: { ok: boolean; duplicate?: boolean; error?: string } };

const EVENT_TYPES: EventType[] = ["ringing", "answer", "hangup"];

/** Event order inside one call; used to sort when delivery arrives out of order. */
export const EVENT_RANK: Record<EventType, number> = { ringing: 0, answer: 1, hangup: 2 };

function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

/** Parses "2025-11-16 10:20:00Z" and ISO forms. Returns null when invalid. */
export function parseEventTime(s?: string): Date | null {
  if (!s) return null;
  const d = new Date(s.trim().replace(" ", "T"));
  return Number.isNaN(d.getTime()) ? null : d;
}

/** The guide documents no event ID, so one is derived from the identifying fields. */
export function dedupeKey(p: WebhookPayload): string {
  return createHash("sha256")
    .update([p.callID, p.linkedId ?? "", p.eventType, p.state ?? "", p.eventTime ?? ""].join("|"))
    .digest("hex");
}

export class WebhookProcessor {
  private cfg: WebhookConfig;
  private store: EventStore;
  constructor(cfg: WebhookConfig, store: EventStore) {
    if (typeof cfg.apiKey === "string" && !cfg.apiKey) throw new Error("WEBHOOK_API_KEY is required");
    this.cfg = cfg;
    this.store = store;
  }

  async handle(input: {
    headers: Record<string, string | string[] | undefined>;
    body: unknown;
    sourceIp?: string;
  }): Promise<WebhookResult> {
    const { allowedIps } = this.cfg;
    if (allowedIps?.length && (!input.sourceIp || !allowedIps.includes(input.sourceIp))) {
      return { status: 403, body: { ok: false, error: "forbidden" } };
    }
    const expected = typeof this.cfg.apiKey === "function" ? this.cfg.apiKey() : this.cfg.apiKey;
    if (!expected) return { status: 503, body: { ok: false, error: "setup_required" } };
    const hdr = input.headers["apikey"];
    const key = Array.isArray(hdr) ? hdr[0] : hdr;
    if (!key || !safeEqual(key, expected)) {
      return { status: 401, body: { ok: false, error: "unauthorized" } };
    }

    const p = input.body as Partial<WebhookPayload> | null;
    if (!p || typeof p !== "object" || !p.callID || !EVENT_TYPES.includes(p.eventType as EventType)) {
      return { status: 400, body: { ok: false, error: "invalid payload" } };
    }
    const payload = p as WebhookPayload;

    const ev: StoredEvent = {
      dedupeKey: dedupeKey(payload),
      receivedAt: new Date(),
      eventTime: parseEventTime(payload.eventTime),
      raw: input.body,
      callID: String(payload.callID),
      linkedId: payload.linkedId ? String(payload.linkedId) : null,
      eventType: payload.eventType,
      state: payload.state ?? null,
      direction: payload.direction ?? null,
      sourceNorm: payload.source ? normalizePhone(payload.source) : null,
      destinationNorm: payload.destination ? normalizePhone(payload.destination) : null,
      recFile: payload.rec_file || null,
      duration: typeof payload.duration === "number" ? payload.duration : null,
      sourceIp: input.sourceIp ?? null,
    };

    try {
      const inserted = await this.store.insertIfNew(ev);
      // Duplicates return 200 so Novatel does not keep retrying them.
      return { status: 200, body: { ok: true, duplicate: !inserted } };
    } catch {
      // 5xx lets Novatel retry, if it does. Retry behavior is undocumented.
      return { status: 500, body: { ok: false, error: "storage failure" } };
    }
  }
}

/** Sorts one call's events by occurrence time, then by lifecycle rank. */
export function orderEvents<T extends Pick<StoredEvent, "eventTime" | "receivedAt" | "eventType">>(evs: T[]): T[] {
  return [...evs].sort((a, b) => {
    const ta = (a.eventTime ?? a.receivedAt).getTime();
    const tb = (b.eventTime ?? b.receivedAt).getTime();
    return ta - tb || EVENT_RANK[a.eventType] - EVENT_RANK[b.eventType];
  });
}
