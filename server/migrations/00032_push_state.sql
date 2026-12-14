-- +goose Up
-- The push integration's subscription state (#662, T16 §4.9, T11 §4.6): the last outcome of a
-- push send per integration and the endpoint version it used (the endpoint secret's ref and
-- rotated_at). A 404 or 410 records 'gone', and later notification jobs on that version fail
-- unsent; any newer endpoint (a save that sets it again) is a new version. New, empty table and
-- sequence only (T11-013), and one nullable column without a default on notification_deliveries
-- (metadata only, T11-014): no backfill, no rewrite. The previous release neither reads nor
-- writes any of them (its inserts leave send_seq NULL), so it serves this schema; it fails push
-- jobs as an unsupported kind. There is no Down section (T11-012); the reverse drops the table,
-- the sequence and the column.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

-- send_seq orders the outcomes of one version: the larger wins. status is the answer recorded:
-- a 2xx for 'ok', 404 or 410 for 'gone'.
CREATE TABLE push_subscription_state (org_id uuid NOT NULL REFERENCES orgs (id),
  contact_point_id uuid NOT NULL, integration_uid text NOT NULL,
  endpoint_ref uuid NOT NULL, endpoint_rotated_at timestamptz NOT NULL,
  send_seq bigint NOT NULL, job_id uuid NOT NULL, attempt bigint NOT NULL,
  state text NOT NULL CHECK (state IN ('ok', 'gone')),
  status smallint NOT NULL CHECK (status BETWEEN 200 AND 299 OR status IN (404, 410)),
  PRIMARY KEY (org_id, contact_point_id, integration_uid));

-- RLS template (T11-003).
ALTER TABLE push_subscription_state ENABLE ROW LEVEL SECURITY;  ALTER TABLE push_subscription_state FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON push_subscription_state USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
GRANT SELECT, INSERT, UPDATE, DELETE ON push_subscription_state TO pulsus_app;

-- The send order: one value per push attempt, taken in its mark transaction immediately before
-- the mark. It holds no tenant data and is never reset.
CREATE SEQUENCE push_send_seq AS bigint;
GRANT USAGE ON SEQUENCE push_send_seq TO pulsus_app;

-- The push attempt's send sequence (#662); NULL for every other kind and every earlier row.
ALTER TABLE notification_deliveries ADD COLUMN send_seq bigint;
