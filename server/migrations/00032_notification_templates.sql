-- +goose Up
-- The notification template library (#628, T16 §4.11, T11 §4.6): an organisation's named Go
-- template sources that contact point overrides and other entries call with {{template}}. Each
-- entry is one mutable, audited row (T11-005, T11-017): version moves on every save, and id is new
-- on each create, so "<id>.<version>" (the ETag and the render cache's key) never names two
-- bodies. New, empty table only (T11-013): no backfill, no rewrite. The previous release neither
-- reads nor writes it, so it serves this schema; an override calling a library entry falls back to
-- the default there (template_fallback exec). There is no Down section (T11-012); the reverse
-- drops the table.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

CREATE TABLE notification_templates (org_id uuid NOT NULL REFERENCES orgs (id),
  name text NOT NULL CHECK (name ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$'),
  id uuid NOT NULL,
  body text NOT NULL CHECK (octet_length(body) BETWEEN 1 AND 65536),
  version bigint NOT NULL CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, name), UNIQUE (org_id, id));

-- RLS template (T11-003).
ALTER TABLE notification_templates ENABLE ROW LEVEL SECURITY;  ALTER TABLE notification_templates FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON notification_templates USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
GRANT SELECT, INSERT, UPDATE, DELETE ON notification_templates TO pulsus_app;
