import { orderEvents, type StoredEvent } from "./webhook.ts";

// Assumptions (the guide does not settle them; confirm with Novatel):
//  - events of one call share `linkedId` (X-CID); when absent, `callID` is the key
//  - "missed" and "unanswered" both mean the inbound call was not answered by anyone

export type CallOutcome = "in_progress" | "answered" | "missed" | "unanswered";

export type CallRecord = {
  callKey: string;
  callIds: string[];
  direction: string | null;
  from: string | null; // normalised
  to: string | null; // normalised
  startedAt: Date | null;
  answeredAt: Date | null;
  endedAt: Date | null;
  waitSeconds: number | null;
  talkSeconds: number | null;
  reportedDuration: number | null; // duration as reported by Novatel
  outcome: CallOutcome;
  recFile: string | null;
  eventCount: number;
};

const at = (e: StoredEvent) => e.eventTime ?? e.receivedAt;
const secs = (a: Date | null, b: Date | null) =>
  a && b ? Math.max(0, Math.round((b.getTime() - a.getTime()) / 1000)) : null;
const first = <T>(xs: (T | null)[]): T | null => xs.find((x) => x !== null && x !== undefined) ?? null;

export function assembleCalls(events: StoredEvent[]): CallRecord[] {
  const groups = new Map<string, StoredEvent[]>();
  for (const e of events) {
    const key = e.linkedId ?? e.callID;
    (groups.get(key) ?? groups.set(key, []).get(key)!).push(e);
  }
  return [...groups.entries()].map(([callKey, evs]) => {
    const ord = orderEvents(evs);
    const ringing = ord.find((e) => e.eventType === "ringing");
    const answer = ord.find((e) => e.eventType === "answer" || e.state === "answered");
    const hangup = [...ord].reverse().find((e) => e.eventType === "hangup");
    const startedAt = ringing ? at(ringing) : ord.length ? at(ord[0]) : null;
    const answeredAt = answer ? at(answer) : null;
    const endedAt = hangup ? at(hangup) : null;
    let outcome: CallOutcome;
    if (answer) outcome = "answered";
    else if (hangup) outcome = hangup.state === "missed" ? "missed" : "unanswered";
    else outcome = "in_progress";
    return {
      callKey,
      callIds: [...new Set(ord.map((e) => e.callID))],
      direction: first(ord.map((e) => e.direction)),
      from: first(ord.map((e) => e.sourceNorm)),
      to: first(ord.map((e) => e.destinationNorm)),
      startedAt,
      answeredAt,
      endedAt,
      waitSeconds: secs(startedAt, answeredAt ?? endedAt),
      talkSeconds: secs(answeredAt, endedAt),
      reportedDuration: hangup?.duration ?? null,
      outcome,
      recFile: first([...ord].reverse().map((e) => e.recFile)),
      eventCount: ord.length,
    };
  });
}

/** An inbound call nobody answered must be followed up. */
export const followUpRequired = (c: CallRecord) =>
  c.direction === "in" && (c.outcome === "missed" || c.outcome === "unanswered");

export type FollowUpTask = {
  callKey: string;
  customerNumber: string | null;
  lineNumber: string | null;
  status: "open" | "done" | "not_followed";
  createdAt: Date;
  assignedTo?: string | null; // user id
};

/** One open task per unanswered inbound call; calls that already have a task are skipped, so reruns are safe. */
export function tasksForMissedCalls(calls: CallRecord[], existingCallKeys: Set<string>, now = new Date()): FollowUpTask[] {
  return calls
    .filter((c) => followUpRequired(c) && !existingCallKeys.has(c.callKey))
    .map((c) => ({ callKey: c.callKey, customerNumber: c.from, lineNumber: c.to, status: "open" as const, createdAt: now }));
}
