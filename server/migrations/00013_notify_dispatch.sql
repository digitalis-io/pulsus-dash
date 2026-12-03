-- +goose Up
-- The notification dispatcher (#601, T11 §4.6, T16 §4.8, ADR-0076): the episodes it folds from
-- the alert_events outbox, its aggregation groups, the nflog of what it sent with the lineages
-- that key it, the per-organisation enablement time and default-route revision, a per-rule
-- notify revision and the outbox's visibility stamp. Two nullable or constant-default columns,
-- two triggers, six new empty tables and one partial index on the small outbox: no backfill and
-- no rewrite (T11-012, T11-013). A schema-12 binary serves this schema: it never reads the new
-- columns, and the triggers record its rule and contact-point writes too.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

-- Bumped by pulsus_notify_revision whenever a rule's head changes its notify setting: a group
-- whose recorded revision differs starts a fresh lineage (T16-029). A constant default: metadata
-- only (T11-012).
ALTER TABLE alert_rules ADD COLUMN notify_revision bigint NOT NULL DEFAULT 0;
-- Set by the evaluator to clock_timestamp() as the last statement before COMMIT of the tick
-- transaction: GroupWait runs from it. NULL (rows written before this migration, or by a schema-12
-- leader during the rollout window) reads as created_at.
ALTER TABLE alert_events ADD COLUMN visible_at timestamptz;

-- +goose StatementBegin
-- The head's spec notify (default true) differs from the old head's: notify_revision + 1. Runs
-- as the invoker, inside the writer's organisation-bound transaction.
CREATE FUNCTION pulsus_notify_revision() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  old_notify boolean;
  new_notify boolean;
BEGIN
  IF NEW.head_version IS NOT DISTINCT FROM OLD.head_version THEN
    RETURN NEW;
  END IF;
  SELECT COALESCE((v.spec->>'notify')::boolean, true) INTO old_notify FROM public.alert_rule_versions v
   WHERE v.org_id = OLD.org_id AND v.rule_id = OLD.id AND v.version = OLD.head_version;
  SELECT COALESCE((v.spec->>'notify')::boolean, true) INTO new_notify FROM public.alert_rule_versions v
   WHERE v.org_id = NEW.org_id AND v.rule_id = NEW.id AND v.version = NEW.head_version;
  IF COALESCE(old_notify, true) IS DISTINCT FROM COALESCE(new_notify, true) THEN
    NEW.notify_revision := NEW.notify_revision + 1;
  END IF;
  RETURN NEW;
END $$;
-- +goose StatementEnd
CREATE TRIGGER alert_rules_notify_revision BEFORE UPDATE OF head_version ON alert_rules
  FOR EACH ROW EXECUTE FUNCTION pulsus_notify_revision();

-- The organisation's default-route revision (ADR-0076): bumped by pulsus_route_revision.
CREATE TABLE notify_route_state (org_id uuid PRIMARY KEY, revision bigint NOT NULL);

-- +goose StatementBegin
-- A contact point that is or was the live default (is_default and not deleted): an insert, a
-- delete, or a change of is_default, deleted_at or the integrations' (uid, disabled) list bumps
-- its organisation's route revision. Runs as the invoker under the writer's RLS binding.
CREATE FUNCTION pulsus_route_revision() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  was_default boolean := false;
  now_default boolean := false;
  org uuid;
  changed boolean := true;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    was_default := OLD.is_default AND OLD.deleted_at IS NULL;
    org := OLD.org_id;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    now_default := NEW.is_default AND NEW.deleted_at IS NULL;
    org := NEW.org_id;
  END IF;
  IF NOT (was_default OR now_default) THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    changed := OLD.is_default IS DISTINCT FROM NEW.is_default OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at
      OR (SELECT COALESCE(jsonb_agg(jsonb_build_array(x.e->'uid', COALESCE(x.e->'disabled', 'false'::jsonb)) ORDER BY x.n), '[]'::jsonb)
            FROM jsonb_array_elements(OLD.integrations) WITH ORDINALITY AS x(e, n))
         IS DISTINCT FROM
         (SELECT COALESCE(jsonb_agg(jsonb_build_array(x.e->'uid', COALESCE(x.e->'disabled', 'false'::jsonb)) ORDER BY x.n), '[]'::jsonb)
            FROM jsonb_array_elements(NEW.integrations) WITH ORDINALITY AS x(e, n));
  END IF;
  IF changed THEN
    INSERT INTO public.notify_route_state AS s (org_id, revision) VALUES (org, 1)
      ON CONFLICT (org_id) DO UPDATE SET revision = s.revision + 1;
  END IF;
  RETURN NULL;
END $$;
-- +goose StatementEnd
CREATE TRIGGER contact_points_route_revision AFTER INSERT OR UPDATE OR DELETE ON contact_points
  FOR EACH ROW EXECUTE FUNCTION pulsus_route_revision();

-- The time the dispatcher first ingested for the organisation: only events before it are
-- clamped to it (the backlog of a first enablement is not paged late).
CREATE TABLE dispatch_state (org_id uuid PRIMARY KEY, enabled_at timestamptz NOT NULL);

-- One aggregation group per rule on the default route (until #575): its next deadline, the
-- ingestion cutoff of the deadline in progress, and the receiver and revisions as of its last
-- decision. fencing is the leader token of its last write.
CREATE TABLE notify_groups (org_id uuid NOT NULL,
  group_hash bytea NOT NULL CHECK (octet_length(group_hash) = 32),
  route_id text NOT NULL, group_key text NOT NULL, rule_id uuid NOT NULL,
  next_flush_at timestamptz NOT NULL, cutoff_event_id bigint,
  receiver uuid, notify_revision bigint, route_revision bigint,
  created_at timestamptz NOT NULL, fencing bigint NOT NULL,
  PRIMARY KEY (org_id, group_hash));
CREATE INDEX notify_groups_due ON notify_groups (org_id, next_flush_at);

-- Episodes: one active run of a fingerprint (rule id ‖ labels_hash) in one state, never
-- overwritten. origin is the opening event's coalesce(visible_at, created_at).
CREATE TABLE notify_alerts (org_id uuid NOT NULL, group_hash bytea NOT NULL,
  alert_key bytea NOT NULL CHECK (octet_length(alert_key) = 24), starts_at timestamptz NOT NULL,
  state text NOT NULL CHECK (state IN ('firing','nodata','error')), rule_id uuid NOT NULL,
  labels jsonb NOT NULL, ends_at timestamptz CHECK (ends_at >= starts_at), event_id bigint NOT NULL,
  origin timestamptz NOT NULL,
  PRIMARY KEY (org_id, group_hash, alert_key, starts_at));

-- A lineage is one receiver's run of notifications for one group, with a random id: an nflog
-- key is never reused, and a replayed sequence number collides.
CREATE TABLE nflog_lineages (org_id uuid NOT NULL, id uuid NOT NULL, receiver uuid NOT NULL,
  group_hash bytea NOT NULL, last_seq bigint NOT NULL, closed_at timestamptz,
  PRIMARY KEY (org_id, id));
CREATE UNIQUE INDEX nflog_lineages_open ON nflog_lineages (org_id, receiver, group_hash) WHERE closed_at IS NULL;

-- One row per decision that sent (or recorded) a notification: firing and resolved are the sent
-- identities [{"k": hex(key), "s": state, "t": start ms}].
CREATE TABLE nflog (org_id uuid NOT NULL, lineage_id uuid NOT NULL, seq bigint NOT NULL CHECK (seq >= 1),
  idem_key bytea NOT NULL CHECK (octet_length(idem_key) = 32), route_id text NOT NULL, group_key text NOT NULL,
  firing jsonb NOT NULL, resolved jsonb NOT NULL,
  firing_set_hash bytea NOT NULL, resolved_set_hash bytea NOT NULL,
  reason text NOT NULL CHECK (reason IN ('first','new_alerts','some_resolved','all_resolved','repeat','reset')),
  jobs bigint NOT NULL, window_start timestamptz NOT NULL, sent_at timestamptz NOT NULL, fence bigint NOT NULL,
  PRIMARY KEY (org_id, lineage_id, seq), UNIQUE (org_id, idem_key));

-- RLS template (T11-003) on the six new tables. The triggers run as the org-bound invoker.
ALTER TABLE notify_route_state ENABLE ROW LEVEL SECURITY;  ALTER TABLE notify_route_state FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON notify_route_state USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
ALTER TABLE dispatch_state ENABLE ROW LEVEL SECURITY;  ALTER TABLE dispatch_state FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON dispatch_state USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
ALTER TABLE notify_groups ENABLE ROW LEVEL SECURITY;  ALTER TABLE notify_groups FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON notify_groups USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
ALTER TABLE notify_alerts ENABLE ROW LEVEL SECURITY;  ALTER TABLE notify_alerts FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON notify_alerts USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
ALTER TABLE nflog_lineages ENABLE ROW LEVEL SECURITY;  ALTER TABLE nflog_lineages FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON nflog_lineages USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
ALTER TABLE nflog ENABLE ROW LEVEL SECURITY;  ALTER TABLE nflog FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON nflog USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());

-- The dispatcher's read of pending events per rule. alert_events is small (consumed rows are
-- pruned after 7 days): a plain build under the 5 s lock timeout; an evaluator commit it blocks
-- fails and is retried.
-- squawk-ignore require-concurrent-index-creation
CREATE INDEX alert_events_pending ON alert_events (org_id, rule_id, id) WHERE consumed_at IS NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON notify_groups, notify_alerts, nflog_lineages TO pulsus_app;
GRANT SELECT, INSERT, UPDATE ON notify_route_state, dispatch_state TO pulsus_app;
GRANT SELECT, INSERT, DELETE ON nflog TO pulsus_app;          -- rows are never updated
GRANT DELETE ON alert_events TO pulsus_app;                   -- consumed events are pruned
