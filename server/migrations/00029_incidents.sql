-- +goose Up
-- Incident grouping (#678, T16 §4.6, T11 §4.5): the per-organisation sequence that numbers
-- incidents (INC-n), the incidents and their alerts, and the grouper's cursor, watermark and held
-- events. New, empty tables only: no backfill and no lock on an existing table's data (T11-012,
-- T11-013). The previous release never reads or writes them, so it serves this schema; its outbox
-- prune ignores the grouper's cursor, which is harmless within the 7-day keep. There is no Down
-- section (T11-012); the reverse drops the five tables.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

-- next is the next number to hand out; kind 'incident' is INC-n (its INV-n will share n, IA-009).
CREATE TABLE org_sequences (org_id uuid NOT NULL REFERENCES orgs (id),
  kind text NOT NULL CHECK (kind IN ('incident')), next bigint NOT NULL CHECK (next >= 1),
  PRIMARY KEY (org_id, kind));

-- opened_at and last_onset_at are the earliest and the latest member onset; last_activity_at the
-- latest onset or leave; resolved_at is set exactly while the incident is resolved.
CREATE TABLE incidents (org_id uuid NOT NULL REFERENCES orgs (id), id uuid NOT NULL,
  number bigint NOT NULL CHECK (number >= 1),
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  severity text NOT NULL CHECK (severity IN ('SEV1','SEV2','SEV3','SEV4')),
  status text NOT NULL CHECK (status IN ('open','resolved')), owner_team_id uuid,
  opened_at timestamptz NOT NULL, last_onset_at timestamptz NOT NULL,
  last_activity_at timestamptz NOT NULL, resolved_at timestamptz,
  CHECK ((status = 'resolved') = (resolved_at IS NOT NULL)),
  PRIMARY KEY (org_id, id), UNIQUE (org_id, number));
CREATE INDEX incidents_team_opened ON incidents (org_id, owner_team_id, opened_at);
CREATE INDEX incidents_open ON incidents (org_id, last_activity_at) WHERE status = 'open';
CREATE INDEX incidents_resolved ON incidents (org_id, resolved_at) WHERE status = 'resolved';

-- One row per alert and incident: entity_key is the alert's entity_id label (null: none);
-- last_enter_at the newest Enter applied; active while the alert is in the incident's open span.
-- sticky marks a human merge or split (T16-012), never set by the grouper.
CREATE TABLE incident_alerts (org_id uuid NOT NULL, incident_id uuid NOT NULL, rule_id uuid NOT NULL,
  labels_hash bytea NOT NULL CHECK (octet_length(labels_hash) = 8),
  entity_key text CHECK (entity_key <> ''),
  joined_at timestamptz NOT NULL, last_enter_at timestamptz NOT NULL,
  active boolean NOT NULL, left_at timestamptz,
  sticky boolean NOT NULL DEFAULT false,
  CHECK (active = (left_at IS NULL)), PRIMARY KEY (org_id, incident_id, rule_id, labels_hash),
  FOREIGN KEY (org_id, incident_id) REFERENCES incidents (org_id, id));
CREATE INDEX incident_alerts_entity ON incident_alerts (org_id, entity_key, incident_id) WHERE entity_key IS NOT NULL;
CREATE INDEX incident_alerts_active ON incident_alerts (org_id, rule_id) WHERE active;

-- The grouper's cursor over the outbox (after_id) and the event time of the last event it read
-- (cursor_at), its watermark (null: nothing settled yet), the term that wrote it, its first visit
-- (created_at) and its last visit (updated_at); failed_at is set by the outbox prune at its hard cap and cleared by the
-- grouper's recovery; history before gap_until may be incomplete.
CREATE TABLE incident_grouper_state (org_id uuid PRIMARY KEY REFERENCES orgs (id),
  after_id bigint NOT NULL CHECK (after_id >= 0), cursor_at timestamptz, watermark timestamptz,
  fencing bigint NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL,
  failed_at timestamptz, gap_until timestamptz);

-- The events read but not yet folded (at most L of event time past the watermark).
CREATE TABLE incident_grouper_pending (org_id uuid NOT NULL, event_id bigint NOT NULL,
  at timestamptz NOT NULL, rule_id uuid NOT NULL, labels_hash bytea NOT NULL, body jsonb NOT NULL,
  PRIMARY KEY (org_id, event_id));

-- RLS template (T11-003) on all five tables.
ALTER TABLE org_sequences ENABLE ROW LEVEL SECURITY;  ALTER TABLE org_sequences FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON org_sequences USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
ALTER TABLE incidents ENABLE ROW LEVEL SECURITY;  ALTER TABLE incidents FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON incidents USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
ALTER TABLE incident_alerts ENABLE ROW LEVEL SECURITY;  ALTER TABLE incident_alerts FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON incident_alerts USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
ALTER TABLE incident_grouper_state ENABLE ROW LEVEL SECURITY;  ALTER TABLE incident_grouper_state FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON incident_grouper_state USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
ALTER TABLE incident_grouper_pending ENABLE ROW LEVEL SECURITY;  ALTER TABLE incident_grouper_pending FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON incident_grouper_pending USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
GRANT SELECT, INSERT, UPDATE ON org_sequences, incidents, incident_alerts, incident_grouper_state TO pulsus_app;
GRANT SELECT, INSERT, DELETE ON incident_grouper_pending TO pulsus_app;
