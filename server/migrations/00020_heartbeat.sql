-- +goose Up
-- The heartbeat (#645, ALR-070, T16-018, T11 §4.6, ADR-0079): the contact points' heartbeat flag
-- and its CHECK against the fallback flag, the delivery jobs' parked send time and its CHECK, the
-- groups' CHECK refusing the heartbeat's route, the dispatcher's per-organisation schedule state,
-- the leader's report of the deployment heartbeat, and the definer that lists the organisations
-- with a heartbeat point. Two constant-default or nullable column adds (metadata only, T11-012),
-- three NOT VALID CHECKs (no scan; migrate's follow-up validates them), two new empty tables and
-- one function: no backfill and no rewrite. A schema-19 binary serves this schema: it never
-- writes is_heartbeat or send_at and never reads the new tables; its claim (due_at only) reaches a
-- parked job only after the job expired. There is no Down section (T11-012); the reverse is
-- dropping the function, the two tables, the three CHECKs and the two columns, which loses only
-- the heartbeat's own state.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

-- One heartbeat point per organisation (the follow-up unique index contact_points_heartbeat),
-- never the fallback too.
ALTER TABLE contact_points ADD COLUMN is_heartbeat boolean NOT NULL DEFAULT false;
ALTER TABLE contact_points ADD CONSTRAINT contact_points_heartbeat_not_fallback
  CHECK (NOT (is_heartbeat AND is_fallback)) NOT VALID;

-- A heartbeat send's due time (its target). Its due_at is past its expires_at, so a worker that
-- claims by due_at only (schema 19) reaches it only once it expired; no write may un-park it.
ALTER TABLE delivery_jobs ADD COLUMN send_at timestamptz;
ALTER TABLE delivery_jobs ADD CONSTRAINT delivery_jobs_parked
  CHECK (send_at IS NULL OR due_at > expires_at) NOT VALID;

-- The heartbeat is never a dispatcher group, under any release.
ALTER TABLE notify_groups ADD CONSTRAINT notify_groups_no_heartbeat CHECK (route_id <> '@heartbeat') NOT VALID;

-- The dispatcher's schedule per organisation: the newest tick routed and its event, the last
-- target scheduled and the tick that scheduled it, the last enqueue and its job count, when a
-- tick was last found stale, why nothing is scheduled, and the writer's token.
CREATE TABLE heartbeat_state (org_id uuid PRIMARY KEY REFERENCES orgs (id),
  routed_tick_at timestamptz, routed_event_id bigint, sched_at timestamptz, sched_tick_at timestamptz,
  enqueued_at timestamptz, jobs bigint, stale_at timestamptz,
  blocked text CHECK (blocked IN ('no_destination')), fencing bigint NOT NULL);

-- The leader's last report of the deployment heartbeat (bootstrap organisation): the API reads it,
-- never its own configuration.
CREATE TABLE deployment_heartbeat (org_id uuid PRIMARY KEY REFERENCES orgs (id),
  state text NOT NULL CHECK (state IN ('unconfigured','pending','conflict','provisioned')),
  reason text, reported_at timestamptz NOT NULL, fencing bigint NOT NULL);

-- RLS template (T11-003) on both tables.
ALTER TABLE heartbeat_state ENABLE ROW LEVEL SECURITY;  ALTER TABLE heartbeat_state FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON heartbeat_state USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
ALTER TABLE deployment_heartbeat ENABLE ROW LEVEL SECURITY;  ALTER TABLE deployment_heartbeat FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON deployment_heartbeat USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
GRANT SELECT, INSERT, UPDATE, DELETE ON heartbeat_state, deployment_heartbeat TO pulsus_app;

-- +goose StatementBegin
-- The organisations with a live heartbeat contact point, ids only, as rules_for_eval() reads: the
-- list of organisations under pulsus.rules_for_eval, then each organisation's contact points under
-- its own pulsus.org_id and the org_isolation policy.
CREATE FUNCTION public.heartbeat_org_ids() RETURNS SETOF uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  prev_org text := pg_catalog.current_setting('pulsus.org_id', true);
  org_ids uuid[];
  o uuid;
BEGIN
  PERFORM pg_catalog.set_config('pulsus.rules_for_eval', 'on', true);
  SELECT pg_catalog.array_agg(x.id ORDER BY x.id) INTO org_ids FROM public.orgs x WHERE x.deleted_at IS NULL;
  PERFORM pg_catalog.set_config('pulsus.rules_for_eval', '', true);
  FOREACH o IN ARRAY COALESCE(org_ids, '{}'::uuid[]) LOOP
    PERFORM pg_catalog.set_config('pulsus.org_id', o::text, true);
    IF EXISTS (SELECT 1 FROM public.contact_points c WHERE c.org_id = o AND c.is_heartbeat AND c.deleted_at IS NULL) THEN
      RETURN NEXT o;
    END IF;
  END LOOP;
  PERFORM pg_catalog.set_config('pulsus.org_id', COALESCE(prev_org, ''), true);
END $$;
-- +goose StatementEnd
REVOKE ALL ON FUNCTION public.heartbeat_org_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.heartbeat_org_ids() TO pulsus_app;
