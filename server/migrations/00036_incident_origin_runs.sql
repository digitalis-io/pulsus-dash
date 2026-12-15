-- +goose Up
-- Stage-1 run records and the clear (#706, T15 §4.2, T16 §4.6.2, T11 §4.5, ADR-0082): one row per
-- incident, the inputs hash, engine version, degradation and unit of its latest stage-1 run, written
-- with its result in the run's fenced transaction; the results' onset (the origin episode's start,
-- checked by the grouper at fold); and the results' unit CHECK replaced so a clear (unit '', no
-- entity, nothing explained) is admitted. Metadata and one new empty table (T11-012): a nullable
-- column, a NOT VALID constraint (validated by the next release, T11-013), no backfill and no
-- rewrite. A schema-35 binary serves this schema: it never reads the run records, deletes a clear
-- as undecodable (decode) and applies a result without the onset check; this release's next run
-- writes the clear again (ADR-0082 decision B). There is no Down section (T11-012); the reverse
-- drops the table and the column and restores migration 35's unit CHECK.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

-- One incident's latest stage-1 run: unit null when it had no candidate.
CREATE TABLE incident_origin_runs (org_id uuid NOT NULL, incident_id uuid NOT NULL,
  inputs_hash bytea NOT NULL CHECK (octet_length(inputs_hash) = 32),
  engine_version text NOT NULL CHECK (char_length(engine_version) BETWEEN 1 AND 32),
  degraded boolean NOT NULL,
  unit text CHECK (char_length(unit) BETWEEN 1 AND 200),
  fencing bigint NOT NULL,
  ran_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (org_id, incident_id),
  FOREIGN KEY (org_id, incident_id) REFERENCES incidents (org_id, id));

-- RLS template (T11-003).
ALTER TABLE incident_origin_runs ENABLE ROW LEVEL SECURITY;  ALTER TABLE incident_origin_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON incident_origin_runs USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
GRANT SELECT, INSERT, UPDATE, DELETE ON incident_origin_runs TO pulsus_app;

-- onset: the origin episode's start (ADR-0082), checked at fold; a clear: unit '', nothing else.
-- The dropped CHECK is replaced by a wider one in the same statement (a schema-35 binary never
-- writes a unit the new one refuses).
-- squawk-ignore ban-drop-constraint
ALTER TABLE incident_origin_results ADD COLUMN onset timestamptz, DROP CONSTRAINT incident_origin_results_unit_check,
  ADD CONSTRAINT incident_origin_results_unit CHECK (char_length(unit) <= 200
    AND (unit <> '' OR (entity_key IS NULL AND cardinality(explained) = 0))) NOT VALID;
