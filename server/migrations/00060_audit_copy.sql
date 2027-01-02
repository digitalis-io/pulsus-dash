-- +goose Up
-- How far the copy of the audit log is that the servers send to a PulsusDB, if an operator has turned it on (ENT-019, T11-017, docs/operations/audit-copy.md). PostgreSQL stays the original.
-- Expand only (T11-012): one empty table, and one more word in a check. A schema-59 binary beside it doesn't know it, and what it writes into the log is copied as well. There is no Down section (T11-012).
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

-- last_at, last_id: every entry up to this one is sent or skipped; -infinity and null: the log was empty when the copy began.
-- from_at: last_at when the copy began, so that nobody takes an entry from before for one that was sent.
-- claim, claim_until: the server that sends now, and how long it has the copy to itself.
-- retry_at, failing_since, failures, last_error: nobody asks the source before then; since when it goes wrong, how often in a row, and why, without an address.
-- skipped: entries that were never sent, as they were too old or the source didn't take them.
CREATE TABLE audit_export_cursors (
  org_id uuid NOT NULL REFERENCES orgs (id),
  sink text NOT NULL CHECK (sink IN ('pulsusdb')),
  last_at timestamptz NOT NULL, last_id uuid,
  from_at timestamptz NOT NULL,
  claim uuid, claim_until timestamptz,
  retry_at timestamptz, failing_since timestamptz, failures bigint NOT NULL DEFAULT 0, last_error text,
  skipped bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (org_id, sink),
  CHECK ((claim IS NULL) = (claim_until IS NULL)));
ALTER TABLE audit_export_cursors ENABLE ROW LEVEL SECURITY;  ALTER TABLE audit_export_cursors FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON audit_export_cursors USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
GRANT SELECT, INSERT, UPDATE ON audit_export_cursors TO pulsus_app;

-- The watchdog's audit_copy_behind (T19-011): NOT VALID, so no row is scanned; every row that is there satisfies it.
-- squawk-ignore ban-drop-constraint
ALTER TABLE pipeline_alerts DROP CONSTRAINT pipeline_alerts_kind_check;
ALTER TABLE pipeline_alerts ADD CONSTRAINT pipeline_alerts_kind_check CHECK (kind IN ('rule_not_evaluating',
  'evaluation_stalled','no_leader','outbox_stalled','dispatch_stalled','integration_failing','rate_limits_inactive','audit_copy_behind')) NOT VALID;
