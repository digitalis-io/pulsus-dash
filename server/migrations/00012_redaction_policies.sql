-- +goose Up
-- The tenant redaction policy (#604, T11 §4.7, T18-024): one versioned document per organisation
-- that adds protected keys, detectors and RE2 rules to the built-in floor of every outbound
-- notification. A new, empty table: no backfill and no lock on an existing table (T11-012,
-- T11-013). No row means the built-in default.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
CREATE TABLE redaction_policies (org_id uuid PRIMARY KEY REFERENCES orgs (id),
  version bigint NOT NULL CHECK (version >= 1),
  schema_version bigint NOT NULL CHECK (schema_version >= 1),
  -- The server stores the canonical document, at most 65 536 bytes; jsonb's text adds at most one
  -- space per separator, so twice that bounds it.
  doc jsonb NOT NULL CHECK (octet_length(doc::text) <= 131072),
  updated_at timestamptz NOT NULL, updated_by_kind text NOT NULL, updated_by uuid);

-- RLS template (T11-003)
ALTER TABLE redaction_policies ENABLE ROW LEVEL SECURITY;  ALTER TABLE redaction_policies FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON redaction_policies USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());

GRANT SELECT, INSERT, UPDATE ON redaction_policies TO pulsus_app;   -- never deleted
-- The delivery worker refreshes the time of a job's one redaction_unavailable decision row on
-- each failed policy read (#604 §4), so the health window keeps counting it. A privilege only.
GRANT UPDATE (at) ON notification_deliveries TO pulsus_app;
