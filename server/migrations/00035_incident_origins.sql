-- +goose Up
-- Incident origins and merges (#693 part 1, T16 §4.6.2, T11 §4.5, ADR-0081): the incidents' merge
-- (merged_into, the survivor: always a root, one hop) and their latest stage-1 origin, each
-- member's role, the stage-1 results table (written by T15 on any replica, read, stamped and
-- deleted by the grouper), and the resolve guard extended to merged incidents. Metadata, one new
-- empty table and one function replaced (T11-012): nullable columns, a constant default, NOT VALID
-- constraints (validated by the next release, T11-013), no backfill and no rewrite. A schema-34
-- binary serves this schema: it never reads the results (they wait), its upserts list their
-- columns (the role and the origin stay), and the guard keeps a merged incident resolved and
-- merged against its re-entry. The merged incidents' index is a follow-up built concurrently by
-- migrate. There is no Down section (T11-012); the reverse drops the table, the columns and the
-- constraints and restores migration 34's guard.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

-- merged_into: the incident this one merged into (null: not merged); origin_*: the latest origin a
-- stage-1 result set (unit, entity, explained entities, the result's event time).
ALTER TABLE incidents ADD COLUMN merged_into uuid, ADD COLUMN origin_unit text, ADD COLUMN origin_entity_key text,
  ADD COLUMN origin_explained text[], ADD COLUMN origin_at timestamptz;
ALTER TABLE incidents ADD CONSTRAINT incidents_merged_into FOREIGN KEY (org_id, merged_into) REFERENCES incidents (org_id, id) NOT VALID;
ALTER TABLE incidents ADD CONSTRAINT incidents_origin CHECK (
  (origin_unit IS NULL) = (origin_at IS NULL)
  AND (origin_unit IS NULL OR char_length(origin_unit) BETWEEN 1 AND 200)
  AND (origin_explained IS NULL OR cardinality(origin_explained) <= 500)
  AND (merged_into IS NULL OR (status = 'resolved' AND merged_into <> id))) NOT VALID;

-- A member's role in its incident's origin analysis.
ALTER TABLE incident_alerts ADD COLUMN role text NOT NULL DEFAULT 'none';
ALTER TABLE incident_alerts ADD CONSTRAINT incident_alerts_role CHECK (role IN ('origin', 'victim', 'none')) NOT VALID;

-- The stage-1 results (ADR-0081): at is the event time, set once by the grouper's first read.
CREATE TABLE incident_origin_results (org_id uuid NOT NULL, id bigint GENERATED ALWAYS AS IDENTITY,
  incident_id uuid NOT NULL, unit text NOT NULL CHECK (char_length(unit) BETWEEN 1 AND 200),
  entity_key text CHECK (entity_key <> '' AND char_length(entity_key) <= 256),
  explained text[] NOT NULL CHECK (cardinality(explained) <= 500),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  at timestamptz,
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, incident_id) REFERENCES incidents (org_id, id));

-- RLS template (T11-003).
ALTER TABLE incident_origin_results ENABLE ROW LEVEL SECURITY;  ALTER TABLE incident_origin_results FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON incident_origin_results USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
GRANT SELECT, INSERT, DELETE ON incident_origin_results TO pulsus_app;
GRANT UPDATE (at) ON incident_origin_results TO pulsus_app;

-- +goose StatementBegin
-- The resolve guard (#695 §3.1), generalised (#693 §3.1): an incident is frozen once a human
-- resolved it (resolved_by) or it merged into another (merged_into). An update of a frozen incident
-- keeps its status, its resolve time and its resolver, and its merge (re-pointed to another
-- incident, never cleared); a merged incident also keeps its ack (acked_at, acked_by), which a
-- previous release's reopen of it, or its ack clearing, would otherwise clear; a member of a frozen incident is never inserted (the statement skips
-- the row) and never changed, moved out or moved in (the update keeps the row as it was). The
-- grouper writes a merge's members before it sets merged_into, so the guard never stops it. Runs as
-- the invoker.
CREATE OR REPLACE FUNCTION public.pulsus_incident_resolve_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_TABLE_NAME = 'incidents' THEN
    IF OLD.resolved_by IS NOT NULL OR OLD.merged_into IS NOT NULL THEN
      NEW.status := 'resolved';
      NEW.resolved_at := OLD.resolved_at;
      NEW.resolved_by := OLD.resolved_by;
      NEW.merged_into := coalesce(NEW.merged_into, OLD.merged_into);
      IF OLD.merged_into IS NOT NULL THEN
        NEW.acked_at := OLD.acked_at;
        NEW.acked_by := OLD.acked_by;
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF EXISTS (SELECT 1 FROM public.incidents i WHERE i.org_id = NEW.org_id AND i.id = NEW.incident_id
               AND (i.resolved_by IS NOT NULL OR i.merged_into IS NOT NULL)) THEN
      RETURN NULL;
    END IF;
    RETURN NEW;
  END IF;
  -- An update is refused when the row is in a frozen incident before or after it (a member is
  -- never moved out of one, nor into one).
  IF EXISTS (SELECT 1 FROM public.incidents i WHERE (i.resolved_by IS NOT NULL OR i.merged_into IS NOT NULL)
             AND ((i.org_id = OLD.org_id AND i.id = OLD.incident_id) OR (i.org_id = NEW.org_id AND i.id = NEW.incident_id))) THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END $$;
-- +goose StatementEnd
