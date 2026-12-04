-- PROPOSAL ONLY: not applied. Requires approval and review against the platform's
-- existing schema (customers, users) before any migration. PostgreSQL syntax.
CREATE TABLE IF NOT EXISTS telephony_call_events (
  id            BIGSERIAL PRIMARY KEY,
  dedupe_key    CHAR(64) NOT NULL UNIQUE,          -- guards against duplicate deliveries
  call_id       TEXT NOT NULL,
  linked_id     TEXT,
  event_type    TEXT NOT NULL CHECK (event_type IN ('ringing','answer','hangup')),
  state         TEXT,
  direction     TEXT,
  source_norm   TEXT,
  destination_norm TEXT,
  rec_file      TEXT,
  duration_sec  INTEGER,
  event_time    TIMESTAMPTZ,                       -- occurrence time, per Novatel
  received_at   TIMESTAMPTZ NOT NULL DEFAULT now(), -- receive time
  source_ip     TEXT,
  raw           JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tce_call ON telephony_call_events (call_id, event_time);
CREATE INDEX IF NOT EXISTS idx_tce_linked ON telephony_call_events (linked_id);
-- customer_id link intentionally omitted: depends on the platform's real customer schema.
