-- +goose Up
-- How far the lines are that the servers write of the audit log, if an operator has turned them on (log.audit; ENT-019, T11-017, docs/operations/audit-lines.md). PostgreSQL stays the original.
-- Expand only (T11-012): one empty table. A schema-59 binary beside it doesn't know it, and what it writes into the log is written as lines as well. There is no Down section (T11-012).
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

-- last_at: every entry up to this time has its line, or is from before the lines began; -infinity: the log was empty then. No two entries of a log have one time.
-- claim, claim_until: the server that writes the next lines, and until when the others leave them to it.
CREATE TABLE audit_line_cursors (org_id uuid PRIMARY KEY REFERENCES orgs (id), last_at timestamptz NOT NULL, claim uuid, claim_until timestamptz, CHECK ((claim IS NULL) = (claim_until IS NULL)));
ALTER TABLE audit_line_cursors ENABLE ROW LEVEL SECURITY;  ALTER TABLE audit_line_cursors FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON audit_line_cursors USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
GRANT SELECT, INSERT, UPDATE ON audit_line_cursors TO pulsus_app;
