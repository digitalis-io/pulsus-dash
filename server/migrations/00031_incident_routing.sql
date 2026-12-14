-- +goose Up
-- Incident routing (#694, T16 §4.6.1 and §4.8.1, T11 §4.5 and §4.13.1, ADR-0080): the grouper
-- stamps the state transitions it folds with their incident (the only UPDATE pulsus_app may run on
-- alert_transitions, and on that one column), persists the evaluator's frontier beside its
-- watermark, and the dispatcher records each incident's group key per receiver reference and its
-- rule fallback groups. Metadata, two new empty tables and one column grant: no backfill and no
-- lock on an existing table's data (T11-012, T11-013). A schema-30 binary reads and writes none of
-- it. There is no Down section (T11-012); the reverse drops the two tables and the column and
-- revokes the grant.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

-- The grouper's stamp (T11 §4.13.1): incident_id is written once, by the grouper.
GRANT UPDATE (incident_id) ON alert_transitions TO pulsus_app;

-- The evaluator's frontier the grouper last used (exclusive: every transition event timed before it
-- is settled); null: none yet.
ALTER TABLE incident_grouper_state ADD COLUMN frontier timestamptz;

-- An incident's group key per receiver reference, decided by its first placed episode there.
CREATE TABLE incident_routes (org_id uuid NOT NULL, incident_id uuid NOT NULL,
  ref text NOT NULL CHECK (char_length(ref) BETWEEN 1 AND 200), group_key text NOT NULL,
  created_at timestamptz NOT NULL, fencing bigint NOT NULL,
  PRIMARY KEY (org_id, incident_id, ref),
  FOREIGN KEY (org_id, incident_id) REFERENCES incidents (org_id, id));

-- An episode placed in its rule's fallback group (no incident at placement), per receiver
-- reference; kept 7 days (the dispatcher's retention).
CREATE TABLE incident_route_fallbacks (org_id uuid NOT NULL, rule_id uuid NOT NULL,
  labels_hash bytea NOT NULL CHECK (octet_length(labels_hash) = 8), starts_at timestamptz NOT NULL,
  ref text NOT NULL, group_key text NOT NULL, created_at timestamptz NOT NULL,
  PRIMARY KEY (org_id, rule_id, labels_hash, starts_at, ref));
CREATE INDEX incident_route_fallbacks_created ON incident_route_fallbacks (org_id, created_at);

-- RLS template (T11-003) on both tables.
ALTER TABLE incident_routes ENABLE ROW LEVEL SECURITY;  ALTER TABLE incident_routes FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON incident_routes USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
ALTER TABLE incident_route_fallbacks ENABLE ROW LEVEL SECURITY;  ALTER TABLE incident_route_fallbacks FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON incident_route_fallbacks USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
GRANT SELECT, INSERT ON incident_routes TO pulsus_app;
GRANT SELECT, INSERT, DELETE ON incident_route_fallbacks TO pulsus_app;
