-- +goose Up
-- Saved queries (SRF-083, T11 §4.3, T11-028): what a query page shows, under a name, for its owner alone or for everybody.
-- Expand only (T11-012): one empty table. A schema-53 binary beside it doesn't know it. There is no Down section
-- (T11-012); the reverse drops the table.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

-- owner_id: whose Personal area it is in; null: Shared. created_by_*: who made it, written once and never changed.
-- etag starts at the time in ms and each change adds 1, so that one of a deleted row never fits the next of its uid.
CREATE TABLE saved_queries (org_id uuid NOT NULL REFERENCES orgs (id), id uuid NOT NULL,
  uid text NOT NULL CHECK (uid ~ '^[a-z0-9-]{1,40}$'),
  owner_id uuid,
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  lang text NOT NULL CHECK (lang IN ('promql', 'logql')),
  created_by_kind text NOT NULL CHECK (created_by_kind IN ('local', 'user', 'service_account')), created_by uuid,
  spec jsonb NOT NULL, etag bigint NOT NULL CHECK (etag >= 1),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by_kind text NOT NULL CHECK (updated_by_kind IN ('local', 'user', 'service_account')), updated_by uuid,
  PRIMARY KEY (org_id, id), UNIQUE (org_id, uid));
CREATE INDEX saved_queries_area ON saved_queries (org_id, owner_id);

-- RLS template (T11-003), and the policy by viewer of migration 50 beside it. The owner isn't bound by the second: turning
-- sign-in on shares the local principal's rows.
ALTER TABLE saved_queries ENABLE ROW LEVEL SECURITY;  ALTER TABLE saved_queries FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON saved_queries USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
CREATE POLICY viewer ON saved_queries AS RESTRICTIVE TO pulsus_app
  USING (owner_id IS NULL OR (SELECT public.pulsus_viewer()) IN ('system', owner_id::text));
GRANT SELECT, INSERT, UPDATE, DELETE ON saved_queries TO pulsus_app;
