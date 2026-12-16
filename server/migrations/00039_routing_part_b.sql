-- +goose Up
-- Notification routing part B (#635, T16 §4.8, T11 §4.6, ADR-0077 §2 and §8): the routes each rule
-- was placed at (rule_routes, used-by), the versioned inhibition sources (inhibit_sources), the rule
-- placement plan a chunked switch applies (cut_plan), the members an nflog row carries while
-- inhibited, the time a rule version took effect, the inhibition of a copy, and the durable cut of
-- a chunked switch with the sources' backfill flag. Three new tables, nullable or constant-default
-- columns, three stamp triggers, the sources guard and the dispatch guard replaced (T11-012): metadata only, no rewrite and no
-- backfill. There is no Down section (T11-012); the reverse drops the tables, the columns, the
-- stamp triggers and their functions and restores migration 17's pulsus_dispatch_guard.
--
-- A schema-38 binary serves this schema: its dispatcher marks its writes '2', which the guard lets
-- through except while an organisation is in a chunked switch (dispatch_state.cut_target set); its
-- strict parser refuses a policy with inhibitRules, so its leader never routes such an
-- organisation; it never reads the new tables or columns.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

-- The routes of the routed version each rule's episodes were placed at (§4.3), seen_at moved at
-- most hourly; read by used-by as "observed".
CREATE TABLE rule_routes (org_id uuid NOT NULL REFERENCES orgs (id), rule_id uuid NOT NULL,
  route_id text NOT NULL, seen_at timestamptz NOT NULL, PRIMARY KEY (org_id, rule_id, route_id));
CREATE INDEX rule_routes_route ON rule_routes (org_id, route_id);

-- The inhibition sources (§4.1): each episode's instance labels and state, versioned over
-- [effective_from, effective_to) (NULL: open); the versions of one alert key never overlap.
CREATE TABLE inhibit_sources (org_id uuid NOT NULL REFERENCES orgs (id), alert_key bytea NOT NULL,
  starts_at timestamptz NOT NULL, effective_from timestamptz NOT NULL, effective_to timestamptz,
  rule_id uuid NOT NULL, state text NOT NULL, labels jsonb NOT NULL,
  PRIMARY KEY (org_id, alert_key, starts_at, effective_from));
CREATE INDEX inhibit_sources_to ON inhibit_sources (org_id, effective_to);

-- A chunked switch's placement plan (§4.4, A1-3), built from one repeatable-read snapshot and
-- applied chunk by chunk: one row per copy of an open episode (op keep, add, drop or end), with an
-- added copy's group and, at an incident node, its incident or its rule fallback; ends_at is an
-- ended copy's end.
CREATE TABLE cut_plan (org_id uuid NOT NULL REFERENCES orgs (id), target bigint NOT NULL,
  alert_key bytea NOT NULL, starts_at timestamptz NOT NULL, group_hash bytea NOT NULL,
  op text NOT NULL CHECK (op IN ('keep', 'add', 'drop', 'end')), route_ids text[], group_key text,
  ref text, group_labels jsonb, next_flush_at timestamptz, incident_id uuid, fallback boolean,
  ends_at timestamptz, PRIMARY KEY (org_id, target, alert_key, starts_at, group_hash));
-- The members a row keeps as sent while they are inhibited (§4.2): resolved once they end.
ALTER TABLE nflog ADD COLUMN carried jsonb NOT NULL DEFAULT '[]';
-- When a rule version took effect (a row trigger's post-lock stamp); NULL on older rows reads as
-- created_at.
ALTER TABLE alert_rule_versions ADD COLUMN effective_at timestamptz;
-- The inhibition rule a copy was inhibited by at its group's last decision (NULL: not inhibited).
ALTER TABLE notify_alerts ADD COLUMN inhibited_by text;
-- The durable cut of a chunked switch (§4.4): target P, boundary B, E_B and the last alert key
-- placed, cut_planned once its plan is written; sources_ready once inhibit_sources was
-- backfilled for the organisation.
ALTER TABLE dispatch_state ADD COLUMN cut_target bigint, ADD COLUMN cut_b timestamptz,
  ADD COLUMN cut_eb bigint, ADD COLUMN cut_cursor bytea,
  ADD COLUMN sources_ready boolean NOT NULL DEFAULT false, ADD COLUMN cut_planned boolean NOT NULL DEFAULT false;

ALTER TABLE rule_routes ENABLE ROW LEVEL SECURITY;  ALTER TABLE rule_routes FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON rule_routes USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
ALTER TABLE inhibit_sources ENABLE ROW LEVEL SECURITY;  ALTER TABLE inhibit_sources FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON inhibit_sources USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
ALTER TABLE cut_plan ENABLE ROW LEVEL SECURITY;  ALTER TABLE cut_plan FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON cut_plan USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
GRANT SELECT, INSERT, UPDATE, DELETE ON rule_routes, inhibit_sources, cut_plan TO pulsus_app;

-- +goose StatementBegin
-- A new rule version's effective_at: the time after the rule row's lock (any release's writer), so
-- a dispatcher deadline that holds the row FOR SHARE sees the version committed, or stamped later.
CREATE FUNCTION pulsus_rule_version_effective() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.effective_at IS NULL THEN
    PERFORM 1 FROM public.alert_rules r WHERE r.org_id = NEW.org_id AND r.id = NEW.rule_id FOR UPDATE;
    NEW.effective_at := clock_timestamp();
  END IF;
  RETURN NEW;
END $$;
-- +goose StatementEnd
CREATE TRIGGER alert_rule_versions_effective BEFORE INSERT ON alert_rule_versions
  FOR EACH ROW EXECUTE FUNCTION pulsus_rule_version_effective();

-- +goose StatementBegin
-- A rule's deletion stamped after its row's lock: a deleted_at written as the transaction's time
-- (now(), every release's delete) becomes clock_timestamp(); an explicit other time is kept.
CREATE FUNCTION pulsus_rule_deleted_stamp() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.deleted_at = now() THEN
    NEW.deleted_at := clock_timestamp();
  END IF;
  RETURN NEW;
END $$;
-- +goose StatementEnd
CREATE TRIGGER alert_rules_deleted_stamp BEFORE UPDATE OF deleted_at ON alert_rules
  FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL) EXECUTE FUNCTION pulsus_rule_deleted_stamp();

-- +goose StatementBegin
-- A restore's recorded deletion ends after the rule row's lock: a restored_at written as the
-- transaction's time becomes clock_timestamp(); an explicit other time is kept.
CREATE FUNCTION pulsus_rule_restored_stamp() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.restored_at = now() THEN
    PERFORM 1 FROM public.alert_rules r WHERE r.org_id = NEW.org_id AND r.id = NEW.rule_id FOR UPDATE;
    NEW.restored_at := greatest(clock_timestamp(), NEW.deleted_at);
  END IF;
  RETURN NEW;
END $$;
-- +goose StatementEnd
CREATE TRIGGER alert_rule_deletions_restored_stamp BEFORE INSERT ON alert_rule_deletions
  FOR EACH ROW EXECUTE FUNCTION pulsus_rule_restored_stamp();

-- +goose StatementBegin
-- The dispatcher of this release marks its write transactions '3' and passes; the previous
-- release's ('2') passes too, except for an organisation in a chunked switch (cut_target set),
-- which it would route by the old version; any other write keeps migration 17's check.
CREATE OR REPLACE FUNCTION pulsus_dispatch_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  org uuid;
  mark text := current_setting('pulsus.dispatcher', true);
BEGIN
  IF mark IS DISTINCT FROM '3' THEN
    IF TG_OP = 'DELETE' THEN
      org := OLD.org_id;
    ELSE
      org := NEW.org_id;
    END IF;
    IF mark = '2' THEN
      IF EXISTS (SELECT 1 FROM public.dispatch_state s WHERE s.org_id = org AND s.cut_target IS NOT NULL) THEN
        RAISE EXCEPTION 'the dispatcher of an earlier release cannot write an organisation in a chunked policy switch' USING ERRCODE = 'P0001';
      END IF;
    ELSE
      PERFORM pg_advisory_xact_lock_shared(hashtextextended('pulsus.routing:' || org::text, 0));
      IF EXISTS (SELECT 1 FROM public.notification_policies p WHERE p.org_id = org) THEN
        RAISE EXCEPTION 'the dispatcher of an earlier release cannot write a routed organisation''s state' USING ERRCODE = 'P0001';
      END IF;
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END $$;
-- +goose StatementEnd
CREATE TRIGGER inhibit_sources_dispatch_guard BEFORE INSERT OR UPDATE OR DELETE ON inhibit_sources
  FOR EACH ROW EXECUTE FUNCTION pulsus_dispatch_guard();
CREATE TRIGGER cut_plan_dispatch_guard BEFORE INSERT OR UPDATE OR DELETE ON cut_plan
  FOR EACH ROW EXECUTE FUNCTION pulsus_dispatch_guard();

-- +goose StatementBegin
-- The sources guard (A1-1): once this release has backfilled an organisation's inhibition sources
-- (dispatch_state.sources_ready), a write of its episodes or a consumption of its outbox by a
-- transaction not marked as this release's dispatcher (pulsus.dispatch_writer = 'sources_v1', set
-- with the dispatcher's mark) fails (P0001): a previous release's leader would fold or end episodes
-- without their source versions. Its whole transaction rolls back and is retried; the organisation
-- waits for an upgraded leader. Runs as the invoker.
CREATE FUNCTION pulsus_sources_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  org uuid;
BEGIN
  IF current_setting('pulsus.dispatch_writer', true) IS DISTINCT FROM 'sources_v1' THEN
    IF TG_OP = 'DELETE' THEN
      org := OLD.org_id;
    ELSE
      org := NEW.org_id;
    END IF;
    IF EXISTS (SELECT 1 FROM public.dispatch_state s WHERE s.org_id = org AND s.sources_ready) THEN
      RAISE EXCEPTION 'the dispatcher of an earlier release cannot write an organisation whose inhibition sources are tracked' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END $$;
-- +goose StatementEnd
CREATE TRIGGER alert_events_sources_guard BEFORE UPDATE OF consumed_at ON alert_events
  FOR EACH ROW WHEN (OLD.consumed_at IS NULL AND NEW.consumed_at IS NOT NULL) EXECUTE FUNCTION pulsus_sources_guard();
CREATE TRIGGER notify_alerts_sources_guard BEFORE INSERT OR UPDATE OR DELETE ON notify_alerts
  FOR EACH ROW EXECUTE FUNCTION pulsus_sources_guard();
