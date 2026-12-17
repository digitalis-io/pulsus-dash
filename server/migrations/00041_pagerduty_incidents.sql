-- +goose Up
-- The PagerDuty incidents this server opened and still owes a resolve (#754 code review r1, T16
-- §4.9, T11 §4.6). One row per alert group and destination: the contact point and integration
-- that triggered, the dedup key it sent, and the destination it sent to (the routing-key secret's
-- ref, owner and rotated_at, and the region). The worker writes a row when a trigger is marked and
-- deletes it when a resolve to that destination is delivered. When the group's lineage is retired,
-- or the integration is removed, disabled or given another key, the row is orphaned and a resolve
-- job bound to the recorded destination is queued (resolve_job). A routing key that a save would
-- replace or clear while a row still needs it is first copied to an organisation-owned secret the
-- row then owns (retained), deleted with the row. New, empty table only (T11-013): no backfill,
-- no rewrite. The previous release neither reads nor writes it and fails pagerduty jobs as an
-- unsupported kind, so it serves this schema. There is no Down section (T11-012); the reverse
-- drops the table.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

-- state: open (a trigger was marked; the next resolve to this destination closes it), orphaned
-- (owed a resolve by resolve_job; a trigger to the same destination adopts it back to open),
-- resolving (resolve_job is sending; a trigger to the same destination waits for it).
CREATE TABLE pagerduty_incidents (org_id uuid NOT NULL REFERENCES orgs (id), id uuid NOT NULL,
  contact_point_id uuid NOT NULL, integration_uid text NOT NULL,
  group_key text NOT NULL, group_hash bytea NOT NULL CHECK (octet_length(group_hash) = 32),
  dedup_key text NOT NULL CHECK (dedup_key ~ '^[0-9a-f]{64}$'),
  secret_id uuid NOT NULL, secret_table text NOT NULL CHECK (secret_table IN ('contact_points', 'orgs')),
  secret_owner uuid NOT NULL, secret_field text NOT NULL, secret_rotated_at timestamptz NOT NULL,
  region text NOT NULL CHECK (region IN ('us', 'eu')),
  state text NOT NULL CHECK (state IN ('open', 'orphaned', 'resolving')),
  resolve_job uuid,
  retained boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((state = 'open') = (resolve_job IS NULL)),
  PRIMARY KEY (org_id, id));
CREATE UNIQUE INDEX pagerduty_incidents_dest ON pagerduty_incidents (org_id, contact_point_id, integration_uid, group_hash, secret_id,
  secret_rotated_at, region);
CREATE INDEX pagerduty_incidents_group ON pagerduty_incidents (org_id, contact_point_id, group_hash);

-- RLS template (T11-003).
ALTER TABLE pagerduty_incidents ENABLE ROW LEVEL SECURITY;  ALTER TABLE pagerduty_incidents FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON pagerduty_incidents USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
GRANT SELECT, INSERT, UPDATE, DELETE ON pagerduty_incidents TO pulsus_app;
