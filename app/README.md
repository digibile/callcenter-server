# novatel-integration

Standalone integration layer for the Novatel/Matama cloud PBX, written to the two official guides
(Matama CCaaS API v1, Mordad 1405; AI-platform connection guide, Tir 1405). **It makes no changes to the
platform's code or database.** `db/schema.sql` is a proposal only.

## Contents
- `src/client.ts`: REST client (CDR, advanced CDR, operator stats, missed calls, click-to-dial, recording download, voicemail)
- `src/webhook.ts`: webhook processor (ApiKey, optional IP allowlist, validation, raw-event persistence, dedupe, ordering)
- `src/server.ts`: reference HTTP receiver + in-memory store (for tests)
- `src/phone.ts`: phone normalisation (Iranian formats + international numbers with "+"/"00")
- `src/calls.ts`: assembles webhook events into call records (wait/talk time, outcome, recording) and one follow-up task per unanswered inbound call
- `src/language.ts`: conversation-language choice (stored preference, detection, confirmation, handoff)
- `src/routing.ts`: declarative routing rules + business hours (time zone aware); default rules follow the project brief
- `src/ai.ts`: STT/TTS adapter interfaces (no provider bound; unconnected engines throw), approved-answer guard (handoff on low confidence, sensitive topics, unapproved/untranslated answers)
- `src/app.ts` + `src/main.ts` + `public/dashboard.html`: runnable app: admin dashboard + operator panel (login/roles, live calls and screen-pop via webhook + SSE, customers, call notes/outcomes, follow-up tasks, presence, missed calls and click-to-dial through the Novatel API, recording playback through an audited proxy). Novatel secrets stay on the server
- Knowledge base (draft -> approved -> retired, edit resets to draft, history) and `POST /api/ai/decide` (the answer guard over approved entries) live in `app.ts` + `store.ts`
- `install.sh`, `deploy/` (nginx example, backup script), `src/backup.ts`: server install, HTTPS proxy config and online SQLite backup
- `src/audio-codec.ts`, `src/adapters.ts`, `src/text-fa.ts`, `tools/eval-stt.ts`, `tools/gen-voices.ts`, `docs/VOICE-ENGINE.fa.md`: speech-engine evaluation kit (G.711/WAV helpers, generic HTTP STT/TTS adapters, WER/CER on phone-simulated audio, voice sample generator)
- `src/store.ts`: `AppStore` interface + `SqliteStore` (Node built-in `node:sqlite`, experimental in Node 22); `MemoryStore` is an in-memory SQLite
- `src/auth.ts`: password hashing, session tokens, role/permission matrix
- `src/audio.ts`: audio library rules (categories from the brief, MP3/WAV content sniffing); files on disk, metadata + versions in the store
- `src/operators.ts`: AI operator profiles + seed of 20 drafts (10 female voice, 10 male voice), none connected
- `db/schema.sql`: proposed events table (not applied)

See `INSTALL.fa.md` for the step-by-step server install (`sudo ./install.sh`). Manual run:

## Browser demo (no server)
`call-center-demo.html` is a single file: open it in a browser (tested from `file://` in Chromium). It runs the real dashboard and operator panel against an in-browser backend (`demo/backend.js`) that reuses the same pure modules as the server (calls, routing, language, agent, settings, reports, permissions). Data is sample data kept in memory; there is no Novatel connection. Rebuild after code changes with `node demo/build.mjs` (needs the `typescript` package).

## First-run wizard and cPanel
Without `ADMIN_USERNAME`/`ADMIN_PASSWORD` the app starts in setup mode: every page shows a wizard, and the first admin is created only with a one-time token written to `data/SETUP_TOKEN.txt` (deleted after setup). The webhook key and the Novatel connection (API URL, tenant, admin phone, token) are then managed in the dashboard (Settings, admin only); environment values still win. `node tools/build-dist.mjs` compiles `src/` to `dist/` (plain JS, Node 22.13+), and `app.cjs` is the Passenger/cPanel startup file. See `docs/INSTALL-cPanel.fa.md`.

## Run the app
    export WEBHOOK_API_KEY=...                    # required: Novatel webhook key
    export ADMIN_USERNAME=admin ADMIN_PASSWORD=...  # first start only (while there are no users); password >= 10 chars
    export NOVATEL_API_TOKEN=... NOVATEL_TENANT=... NOVATEL_ADMIN_PHONE=...   # optional: without them Novatel-backed widgets say "not connected"
    npm start                                      # http://localhost:8080  (admin dashboard "/", operator panel "/panel")
Point Novatel's call webhook at `https://<host>/api/navatel/Voip/Call` (optional `/answer`, `/hangup` suffix) with header `ApiKey: $WEBHOOK_API_KEY`.

- **Users and roles** (admin, supervisor, operator, viewer) are local, with scrypt-hashed passwords, 12 h sessions, login throttling and a permission matrix (`src/auth.ts`). Each operator gets their Novatel **extension**: it is used as the `from` of click-to-dial and to route the incoming-call screen-pop.
- **Voice** still happens on the operator's Novatel phone (IP phone / softphone). Click-to-dial makes Novatel ring that phone and bridge the customer. A browser (WebRTC) softphone is not built.
- Data (events, customers, notes, tasks, users, audit) is stored in SQLite at `DATABASE_FILE` (default `./data/callcenter.db`) and survives restarts; `STORAGE=memory` disables persistence. `src/store.ts` defines `AppStore`: replace `SqliteStore` with an implementation on the platform's own database (and its customer/user tables) when integrating.

## Reports and deployment
- `GET /api/reports/summary` and `/api/reports/calls.csv` (filters: `from`, `to` as `YYYY-MM-DD` in the server time zone, `operator`, `direction`, `outcome`): totals, answer rate, average wait (answered calls only) and abandon time, per-operator and per-day breakdowns, follow-up status, note outcomes. CSV export is audited and neutralises spreadsheet formulas.
- Operator attribution assumes inbound calls arrive with `to` = the operator's extension and outbound calls leave with `from` = the extension. Confirm with Novatel on the first real calls.
- `GET /healthz` is public and returns `{ok:true}` only. `Dockerfile` and `docker-compose.yml` are provided but were NOT built or run in the sandbox. Always put TLS in front of the app.

## Settings, routing and retention
- `GET/PUT/DELETE /api/settings[/:key]` (admin edits, supervisor views): `businessHours` (no default is assumed; until set nothing counts as out-of-hours), `routingRules` (data, validated; defaults follow the project brief), `languagePolicy`, `retention`. `POST /api/routing/test` runs the real routing engine with the stored settings.
- Retention: `eventsDays` (30-3650) and `auditDays` (90-3650); a daily purge and `POST /api/admin/purge` delete older events/audit rows. Empty = keep forever. Customers and notes are never purged automatically. Purges are audited.
- Routing rules are executed by this app only for the test endpoint and for future AI-agent traffic; actual call routing on the PBX is still configured in Novatel (its API exposes no routing control).

## AI operator engine
- `src/agent.ts`: `ConversationSession` decides what an AI operator says or does per caller utterance: AI-disclosing greeting, optional recording notice (only if the organisation configures one), language choice with confirmation, answers only from approved same-language knowledge, reprompt then hand-over on misunderstanding/silence/turn limit, immediate hand-over for sensitive topics, explicit requests, unsupported languages. `audioTurn()` wires STT -> NLU -> engine -> TTS through the `SttAdapter`, `NluAdapter`, `TtsAdapter` interfaces; no provider is bound yet and unconnected adapters throw `NotConnectedError`.
- Built-in phrases exist for fa and en only; any other language is handed to a human until phrases are added to `PHRASES`.
- `POST /api/ai/sim` + the dashboard simulator exercise the engine with the real knowledge base and language policy; the tester plays the speech/NLU role. It is a simulator, not a live AI.

## Security notes (from the full review)
- Report-only users (`viewer`) get masked phone numbers, no customer names, no recording file names and cannot read call notes. Operators do not receive recording file names (only supervisors/admins can listen).
- Users can change their own password (`POST /api/me/password`, needs the current one); other sessions are signed out. Logout, deactivation and password/role changes end live streams; at most 10 live streams per user.
- Behind a proxy set `TRUST_PROXY=1` only if the proxy overwrites `X-Forwarded-For`; otherwise leave it unset.
- Known limits: CSP must allow inline scripts (single-file pages); `node:sqlite` is experimental; one process, no HA; no 2FA; users/customers live in this app until it is integrated with the platform.

## Tests
    npm i && npm run typecheck && npm test      # Node >= 22.18

## Not implemented yet (needs Novatel's answers or the platform's code)
- Live call control (transfer, hold, audio injection), IVR and queue management: not covered by the documented APIs
- SIP registration / media / AI voice agent (a separate service, per the design)
- Linking to customer records, RBAC, audit log: need the platform's schema
- Response schema of cdrLogs/cdrFullLogs/operator-stats and the click2dial response: undocumented, so left as `unknown`
- The webhook ApiKey is the only documented authentication; ask Novatel for source IPs / signing
