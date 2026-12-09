-- +goose Up
-- Idempotency-Key on the alert rule batch create (#527, T11 §4.6, T16 §5.1, §5.3): one row per key
-- an organisation sent with a POST …/rules/batch in the last 24 hours, with the SHA-256 of the
-- batch's canonical specs in order, the rules it made (request order) and its 201 answer, replayed
-- verbatim for the key's lifetime whatever happens to the rules since. A batch key never shares a
-- live key with a single create: both creates take the key's advisory lock and refuse a key live in
-- the other table (422). One new, empty table and its index: no backfill and no lock on an existing
-- table (T11-012, T11-013). A schema-25 binary serves this schema: it never reads the table, and its
-- create claims keys in alert_rule_idempotency as before (keys are random per submission, so it
-- never meets a batch's). There is no Down section (T11-012); the reverse is dropping the table,
-- which loses only the batch keys' replays.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
-- A row older than 24 hours is expired: a batch with its key replaces it, and each keyed create or
-- batch deletes up to 100 of the organisation's other expired rows. The answer columns are written
-- later in the batch's transaction, so a committed row always has them.
CREATE TABLE alert_rule_batch_idempotency (org_id uuid NOT NULL REFERENCES orgs (id),
  idem_key text NOT NULL CHECK (char_length(idem_key) BETWEEN 1 AND 255 AND idem_key ~ '^[!-~]+$'),
  request_hash bytea NOT NULL CHECK (octet_length(request_hash) = 32),
  created_at timestamptz NOT NULL DEFAULT now(),
  rule_uids text[] CHECK (rule_uids IS NULL OR cardinality(rule_uids) BETWEEN 1 AND 8), response bytea,
  CHECK ((rule_uids IS NULL) = (response IS NULL)),
  PRIMARY KEY (org_id, idem_key));
CREATE INDEX alert_rule_batch_idempotency_created ON alert_rule_batch_idempotency (org_id, created_at);

-- RLS template (T11-003)
ALTER TABLE alert_rule_batch_idempotency ENABLE ROW LEVEL SECURITY;  ALTER TABLE alert_rule_batch_idempotency FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON alert_rule_batch_idempotency USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());

GRANT SELECT, INSERT, UPDATE, DELETE ON alert_rule_batch_idempotency TO pulsus_app;  -- derived, expiring rows
