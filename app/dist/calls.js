import { orderEvents } from "./webhook.js";
const at = (e) => e.eventTime ?? e.receivedAt;
const secs = (a, b) => a && b ? Math.max(0, Math.round((b.getTime() - a.getTime()) / 1000)) : null;
const first = (xs) => xs.find((x) => x !== null && x !== undefined) ?? null;
export function assembleCalls(events) {
    const groups = new Map();
    for (const e of events) {
        const key = e.linkedId ?? e.callID;
        (groups.get(key) ?? groups.set(key, []).get(key)).push(e);
    }
    return [...groups.entries()].map(([callKey, evs]) => {
        const ord = orderEvents(evs);
        const ringing = ord.find((e) => e.eventType === "ringing");
        const answer = ord.find((e) => e.eventType === "answer" || e.state === "answered");
        const hangup = [...ord].reverse().find((e) => e.eventType === "hangup");
        const startedAt = ringing ? at(ringing) : ord.length ? at(ord[0]) : null;
        const answeredAt = answer ? at(answer) : null;
        const endedAt = hangup ? at(hangup) : null;
        let outcome;
        if (answer)
            outcome = "answered";
        else if (hangup)
            outcome = hangup.state === "missed" ? "missed" : "unanswered";
        else
            outcome = "in_progress";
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
export const followUpRequired = (c) => c.direction === "in" && (c.outcome === "missed" || c.outcome === "unanswered");
/** One open task per unanswered inbound call; calls that already have a task are skipped, so reruns are safe. */
export function tasksForMissedCalls(calls, existingCallKeys, now = new Date()) {
    return calls
        .filter((c) => followUpRequired(c) && !existingCallKeys.has(c.callKey))
        .map((c) => ({ callKey: c.callKey, customerNumber: c.from, lineNumber: c.to, status: "open", createdAt: now }));
}
