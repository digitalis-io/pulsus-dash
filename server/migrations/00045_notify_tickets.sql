-- +goose Up
-- The ticket of each alert group at a receiver that makes the ticket's id itself (#757, ADR-0088, T11
-- §4.6). create_at is stamped before every create is sent, in the transaction of its mark, so a create
-- whose answer is lost is looked for before another one is sent. ticket_key names the contact point, the
-- group's incident key and the site. A new table: metadata only (T11-012, T11-013, T11-014). A schema-44
-- binary serves this schema: it never reads the table, and refuses the kind. There is no Down section
-- (T11-012); the reverse drops the table.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

CREATE TABLE notify_tickets (org_id uuid NOT NULL,
  ticket_key bytea NOT NULL CHECK (octet_length(ticket_key) = 32),
  contact_point_id uuid NOT NULL, integration_uid text NOT NULL,
  external_id text, external_key text,   -- the receiver's id and key
  create_at timestamptz,                 -- a create may be under way or its answer lost, since then
  closed_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, ticket_key));
ALTER TABLE notify_tickets ENABLE ROW LEVEL SECURITY;  ALTER TABLE notify_tickets FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON notify_tickets USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
GRANT SELECT, INSERT, UPDATE, DELETE ON notify_tickets TO pulsus_app;
