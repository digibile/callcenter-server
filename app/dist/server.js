import { createServer } from "node:http";
/** Reference receiver without a framework. In the platform, mount WebhookProcessor.handle in the existing Backend router. */
export function createWebhookServer(processor, maxBodyBytes = 64 * 1024) {
    return createServer((req, res) => {
        const url = req.url ?? "";
        // Per the guide the path is /api/navatel/Voip/Call with an optional /answer or /hangup suffix.
        if (req.method !== "POST" || !url.startsWith("/api/navatel/Voip/Call")) {
            res.writeHead(404).end();
            return;
        }
        const chunks = [];
        let size = 0;
        let aborted = false;
        req.on("data", (c) => {
            size += c.length;
            if (size > maxBodyBytes) {
                aborted = true;
                res.writeHead(413).end();
                req.destroy();
                return;
            }
            chunks.push(c);
        });
        req.on("end", async () => {
            if (aborted)
                return;
            let body;
            try {
                body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            }
            catch {
                res.writeHead(400, { "Content-Type": "application/json" }).end('{"ok":false,"error":"invalid json"}');
                return;
            }
            const r = await processor.handle({ headers: req.headers, body, sourceIp: req.socket.remoteAddress });
            res.writeHead(r.status, { "Content-Type": "application/json" }).end(JSON.stringify(r.body));
        });
    });
}
/** For tests only. Not for production. */
export class InMemoryEventStore {
    events = new Map();
    async insertIfNew(ev) {
        if (this.events.has(ev.dedupeKey))
            return false;
        this.events.set(ev.dedupeKey, ev);
        return true;
    }
    list() {
        return [...this.events.values()];
    }
}
