// Declarative routing rules (data, not code) so managers can edit them without a deploy.
export type BusinessHours = {
  timeZone: string; // e.g. "Asia/Tehran"
  weekly: Partial<Record<0 | 1 | 2 | 3 | 4 | 5 | 6, [string, string][]>>; // 0 = Sunday; ["08:00","16:00"]
};

const DAY: Record<string, 0 | 1 | 2 | 3 | 4 | 5 | 6> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** Working days and hours are deliberately NOT defaulted: they must come from the organisation. */
export function isOpen(h: BusinessHours, d: Date): boolean {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: h.timeZone, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  const hhmm = `${get("hour")}:${get("minute")}`;
  return (h.weekly[DAY[get("weekday")]] ?? []).some(([a, b]) => hhmm >= a && hhmm < b);
}

export type RouteAction =
  | { type: "ai"; role: "general" | "services" | "followup" | "support" }
  | { type: "human"; queue: string }
  | { type: "out_of_hours" }; // play the out-of-hours message and register a call-back request

export type CallContext = {
  now: Date;
  intent?: string | null;
  wantsHuman?: boolean;
  aiAvailable: boolean;
  aiConfidence?: number | null;
  hours: BusinessHours | null;
};

export type RoutingRule = {
  id: string;
  priority: number; // higher first
  match: {
    intent?: string[];
    wantsHuman?: boolean;
    outOfHours?: boolean;
    aiUnavailable?: boolean;
    lowConfidence?: boolean;
  };
  action: RouteAction;
};

/** Starting rules taken from the project brief (section 12); a manager edits them as data. */
export const DEFAULT_RULES: RoutingRule[] = [
  { id: "out-of-hours", priority: 100, match: { outOfHours: true }, action: { type: "out_of_hours" } },
  { id: "wants-human", priority: 90, match: { wantsHuman: true }, action: { type: "human", queue: "human-general" } },
  { id: "ai-down", priority: 80, match: { aiUnavailable: true }, action: { type: "human", queue: "human-general" } },
  { id: "low-confidence", priority: 70, match: { lowConfidence: true }, action: { type: "human", queue: "human-general" } },
  { id: "complaint", priority: 60, match: { intent: ["complaint"] }, action: { type: "human", queue: "human-complaints" } },
  { id: "services", priority: 50, match: { intent: ["services"] }, action: { type: "ai", role: "services" } },
  { id: "followup", priority: 50, match: { intent: ["followup"] }, action: { type: "ai", role: "followup" } },
  { id: "support", priority: 50, match: { intent: ["support"] }, action: { type: "ai", role: "support" } },
  { id: "default", priority: 0, match: {}, action: { type: "ai", role: "general" } },
];

export function route(ctx: CallContext, rules: RoutingRule[] = DEFAULT_RULES, lowConfidenceBelow = 0.6): { ruleId: string; action: RouteAction } {
  const facts = {
    outOfHours: ctx.hours ? !isOpen(ctx.hours, ctx.now) : false, // no hours configured: cannot be "out of hours"
    wantsHuman: !!ctx.wantsHuman,
    aiUnavailable: !ctx.aiAvailable,
    lowConfidence: ctx.aiConfidence != null && ctx.aiConfidence < lowConfidenceBelow,
  };
  for (const r of [...rules].sort((a, b) => b.priority - a.priority)) {
    const m = r.match;
    if (m.outOfHours !== undefined && m.outOfHours !== facts.outOfHours) continue;
    if (m.wantsHuman !== undefined && m.wantsHuman !== facts.wantsHuman) continue;
    if (m.aiUnavailable !== undefined && m.aiUnavailable !== facts.aiUnavailable) continue;
    if (m.lowConfidence !== undefined && m.lowConfidence !== facts.lowConfidence) continue;
    if (m.intent && !(ctx.intent && m.intent.includes(ctx.intent))) continue;
    return { ruleId: r.id, action: r.action };
  }
  return { ruleId: "fallback", action: { type: "human", queue: "human-general" } };
}
