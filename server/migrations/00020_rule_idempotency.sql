-- +goose Up
-- Idempotency-Key on alert rule create (#629, T11 §4.6, T16 §5.1): one row per key an
-- organisation sent with a create in the last 24 hours, with the SHA-256 of the canonical spec it
-- carried, the rule it made and the create's 201 answer (uid, ETag and body as sent), replayed
-- verbatim for the key's lifetime whatever happens to the rule since. One new, empty table and its index: no backfill and no lock on an
-- existing table (T11-012, T11-013). A schema-19 binary serves this schema: it never reads the
-- table, and its creates take no key. There is no Down section (T11-012); the reverse is dropping
-- the table, which loses only the keys' replays.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
-- A row older than 24 hours is expired: a create with its key replaces it, and each keyed create
-- deletes up to 100 of the organisation's other expired rows. The foreign key is checked at
-- COMMIT, because the create claims its key before it inserts the rule; the answer columns are
-- written later in the same transaction, so a committed row always has them.
CREATE TABLE alert_rule_idempotency (org_id uuid NOT NULL REFERENCES orgs (id),
  idem_key text NOT NULL CHECK (char_length(idem_key) BETWEEN 1 AND 255 AND idem_key ~ '^[!-~]+$'),
  request_hash bytea NOT NULL CHECK (octet_length(request_hash) = 32),
  rule_id uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  rule_uid text CHECK (rule_uid ~ '^[a-z0-9-]{1,40}$'), etag bigint CHECK (etag >= 1), response bytea,
  CHECK ((rule_uid IS NULL) = (response IS NULL) AND (etag IS NULL) = (response IS NULL)),
  PRIMARY KEY (org_id, idem_key),
  FOREIGN KEY (org_id, rule_id) REFERENCES alert_rules (org_id, id) DEFERRABLE INITIALLY DEFERRED);
CREATE INDEX alert_rule_idempotency_created ON alert_rule_idempotency (org_id, created_at);

-- RLS template (T11-003)
ALTER TABLE alert_rule_idempotency ENABLE ROW LEVEL SECURITY;  ALTER TABLE alert_rule_idempotency FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON alert_rule_idempotency USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());

GRANT SELECT, INSERT, UPDATE, DELETE ON alert_rule_idempotency TO pulsus_app;  -- derived, expiring rows
