import type { CallRecord } from "./calls.ts";

export type ReportRow = { c: CallRecord; op: { id: string; displayName: string; extension: string | null } | null };

const avg = (xs: (number | null)[]) => {
  const v = xs.filter((x): x is number => x != null);
  return v.length ? Math.round(v.reduce((a, b) => a + b, 0) / v.length) : null;
};
const missed = (r: ReportRow) => r.c.outcome === "missed" || r.c.outcome === "unanswered";

export function stat(rs: ReportRow[]) {
  return {
    calls: rs.length,
    answered: rs.filter((r) => r.c.outcome === "answered").length,
    missed: rs.filter(missed).length,
    avgWaitSeconds: avg(rs.filter((r) => r.c.outcome === "answered").map((r) => r.c.waitSeconds)), // time to answer, answered calls only
    avgAbandonSeconds: avg(rs.filter(missed).map((r) => r.c.waitSeconds)), // how long unanswered callers waited
    avgTalkSeconds: avg(rs.map((r) => r.c.talkSeconds)),
    totalTalkSeconds: rs.reduce((a, r) => a + (r.c.talkSeconds ?? 0), 0),
  };
}

function group<K extends string>(rows: ReportRow[], key: (r: ReportRow) => K) {
  const m = new Map<K, ReportRow[]>();
  for (const r of rows) { const k = key(r); m.set(k, [...(m.get(k) ?? []), r]); }
  return m;
}

/** Totals, per-operator and per-day breakdowns. `dayOf` maps a call to its calendar day in the configured time zone. */
export function summarize(rows: ReportRow[], dayOf: (c: CallRecord) => string) {
  const total = stat(rows);
  return {
    totals: {
      ...total,
      inbound: rows.filter((r) => r.c.direction === "in").length,
      outbound: rows.filter((r) => r.c.direction === "out").length,
      inProgress: rows.filter((r) => r.c.outcome === "in_progress").length,
      answerRate: total.calls ? Math.round((1000 * total.answered) / total.calls) / 10 : null,
    },
    byOperator: [...group(rows, (r) => r.op?.displayName ?? "").entries()]
      .map(([name, rs]) => ({ name: name || null, extension: rs[0].op?.extension ?? null, ...stat(rs) }))
      .sort((a, b) => b.calls - a.calls),
    byDay: [...group(rows, (r) => dayOf(r.c)).entries()]
      .map(([date, rs]) => { const s = stat(rs); return { date, calls: rs.length, answered: s.answered, missed: s.missed }; })
      .sort((a, b) => a.date.localeCompare(b.date)),
  };
}
