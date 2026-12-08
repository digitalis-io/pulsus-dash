-- +goose Up
-- The pipeline-health watchdog (#577 part A, T11 §4.6, T16-011, T16-017, ADR-0078): the leader
-- lease's vacancy stamp, the dispatcher's progress stamp and its capability, the watchdog's
-- alerts, per-organisation state, lanes and their receivers' state, the integrations' health and
-- outcome log, the trigger that records every finished notification job's outcome, the
-- contact points' fallback generation and its trigger, and the definer that orders the
-- organisations for the watchdog. Four nullable column adds and one constant-default column add
-- (metadata only, T11-012), six new empty tables, one partial index on a new table, two triggers,
-- one function and one policy: no backfill and no rewrite. A schema-18 binary serves this schema:
-- it never reads the new columns, its releases leave vacant_since alone (the watchdog stamps the
-- vacancy at its first observation), and both triggers record its writes too. There is no Down
-- section (T11-012); the reverse is dropping the triggers, their functions, the definer and its
-- policy, the six tables and the five columns, which loses only the watchdog's own state.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

-- When the alerting/leader lease became vacant: stamped by a graceful release (its now()) and by
-- the watchdog's first observation of an expired lease (expires_at, or now() for a lease never
-- held or released by an older binary). Stale once older than acquired_at.
ALTER TABLE job_leases ADD COLUMN vacant_since timestamptz;

-- The dispatcher's progress stamp: written true with the term's token at its first fenced write
-- per organisation in a term, then at the end of each completed flush pass (at most every 10 s).
-- NULL capability (an older leader's row) or another token is never judged by the watchdog.
ALTER TABLE dispatch_state ADD COLUMN flush_stamp_capable boolean, ADD COLUMN flush_progress_at timestamptz,
  ADD COLUMN flush_progress_token bigint;

-- One row per pipeline condition the watchdog found: firing, or resolved and kept while a
-- receiver is still owed its resolution. clear_since starts integration_failing's 10-minute hold.
CREATE TABLE pipeline_alerts (org_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('rule_not_evaluating','evaluation_stalled','no_leader',
    'outbox_stalled','dispatch_stalled','integration_failing')),
  subject text NOT NULL CHECK (char_length(subject) BETWEEN 1 AND 200),
  state text NOT NULL CHECK (state IN ('firing','resolved')), since timestamptz NOT NULL,
  episode bigint NOT NULL CHECK (episode >= 1),  -- a refire after a resolution is a new episode
  clear_since timestamptz, resolved_at timestamptz, detail jsonb NOT NULL,
  PRIMARY KEY (org_id, kind, subject, episode));

-- The organisation's watchdog state: its row lock admits one replica per pass (FOR UPDATE SKIP
-- LOCKED); the time of the last visit attempt (stamped and committed before the visit, so one
-- that fails or times out still moves the organisation behind the others), of the last completed
-- pass, the fallback the lanes belong to, and why nothing is sent.
CREATE TABLE pipeline_notify_state (org_id uuid PRIMARY KEY, attempted_at timestamptz, checked_at timestamptz,
  fallback_uid text, fallback_generation bigint, blocked text CHECK (blocked IN ('no_fallback','no_destination')));

-- One lane per fallback integration: its lineage, cadence and the one outstanding job.
CREATE TABLE pipeline_lanes (org_id uuid NOT NULL, fallback_uid text NOT NULL, fallback_generation bigint NOT NULL,
  integration_uid text NOT NULL,
  retired boolean NOT NULL DEFAULT false, lineage_id uuid, seq bigint NOT NULL DEFAULT 0, first_key bytea,
  job_id uuid, job_members jsonb,  -- [{"k","s","st"}]: kind, subject, sent state
  job_outcome text, job_done_at timestamptz,  -- copied by the trigger; survives job pruning
  job_unknown boolean NOT NULL DEFAULT false,  -- a send may have reached the receiver, or a delivered body dropped members
  last_sent_at timestamptz, PRIMARY KEY (org_id, fallback_uid, fallback_generation, integration_uid));
CREATE INDEX pipeline_lanes_job ON pipeline_lanes (org_id, job_id) WHERE job_id IS NOT NULL;

-- What a lane's receiver holds of each alert, advanced only from a delivered job.
-- maybe_firing: a firing whose job's outcome is unknown (a send may have reached the receiver): it
-- is owed a resolution like a delivered firing.
CREATE TABLE pipeline_member_sent (org_id uuid NOT NULL, fallback_uid text NOT NULL, fallback_generation bigint NOT NULL,
  integration_uid text NOT NULL, kind text NOT NULL, subject text NOT NULL, episode bigint NOT NULL,
  sent_state text NOT NULL CHECK (sent_state IN ('firing','maybe_firing','resolved')), delivered_at timestamptz NOT NULL,
  PRIMARY KEY (org_id, fallback_uid, fallback_generation, integration_uid, kind, subject, episode));

-- Each integration's run of consecutive failed notification jobs (the trigger is its only writer)
-- and the last 16 minutes of outcomes (the exact 15-minute ratio). Both start empty.
CREATE TABLE pipeline_integration_health (org_id uuid NOT NULL, contact_point_id uuid NOT NULL,
  integration_uid text NOT NULL, consecutive_failures bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (org_id, contact_point_id, integration_uid));
CREATE TABLE pipeline_integration_outcomes (org_id uuid NOT NULL, job_id uuid NOT NULL,
  contact_point_id uuid NOT NULL, integration_uid text NOT NULL, at timestamptz NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('delivered','failed')), PRIMARY KEY (org_id, job_id));

-- +goose StatementBegin
-- A notification job leaving pending: delivered counts delivered; failed (at any attempt count) and
-- expired after a send count failed; an unsent expiry counts nothing. The outcome is logged once
-- per job, and only a new log row moves the run (concurrent completions serialise on the health
-- row). For every terminal status the job's lane, if any, gets a copy of the outcome, marked unknown
-- when a send may have reached the receiver or a delivered meta body dropped alerts. Runs as the
-- invoker, inside the worker's (or the watchdog's) organisation-bound transaction, for workers of
-- every release.
CREATE FUNCTION pulsus_integration_outcome() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  result text;
  n bigint;
  unknown boolean;
BEGIN
  IF NEW.status = 'delivered' THEN
    result := 'delivered';
  ELSIF NEW.status = 'failed' OR (NEW.status = 'expired' AND NEW.attempt >= 1) THEN
    result := 'failed';
  END IF;
  IF result IS NOT NULL THEN
    INSERT INTO public.pipeline_integration_outcomes (org_id, job_id, contact_point_id, integration_uid, at, outcome)
      VALUES (NEW.org_id, NEW.id, NEW.contact_point_id, NEW.integration_uid, NEW.done_at, result)
      ON CONFLICT DO NOTHING;
    GET DIAGNOSTICS n = ROW_COUNT;
    IF n > 0 THEN
      INSERT INTO public.pipeline_integration_health AS h (org_id, contact_point_id, integration_uid, consecutive_failures)
        VALUES (NEW.org_id, NEW.contact_point_id, NEW.integration_uid, CASE WHEN result = 'delivered' THEN 0 ELSE 1 END)
        ON CONFLICT (org_id, contact_point_id, integration_uid) DO UPDATE
        SET consecutive_failures = CASE WHEN result = 'delivered' THEN 0 ELSE h.consecutive_failures + 1 END;
    END IF;
  END IF;
  unknown := NEW.status <> 'delivered' AND (NEW.lost_resends > 0 OR (NEW.status = 'expired' AND NEW.attempt >= 1));
  -- A delivered meta body that carries fewer alerts than the job (an older worker applied a
  -- maxAlerts lowered after the enqueue): no member is known delivered. An unreadable body too.
  IF NEW.status = 'delivered' AND NEW.integration_kind = 'webhook' AND NEW.payload->>'groupKey' = '@meta'
     AND EXISTS (SELECT 1 FROM public.pipeline_lanes l WHERE l.org_id = NEW.org_id AND l.job_id = NEW.id) THEN
    BEGIN
      unknown := pg_catalog.jsonb_array_length(pg_catalog.convert_from(NEW.body, 'UTF8')::jsonb -> 'alerts')
        < pg_catalog.jsonb_array_length(NEW.payload -> 'alerts');
    EXCEPTION WHEN OTHERS THEN
      unknown := true;
    END;
    unknown := coalesce(unknown, true);
  END IF;
  UPDATE public.pipeline_lanes SET job_outcome = NEW.status, job_done_at = NEW.done_at, job_unknown = unknown
   WHERE org_id = NEW.org_id AND job_id = NEW.id;
  RETURN NULL;
END $$;
-- +goose StatementEnd
CREATE TRIGGER delivery_jobs_integration_outcome AFTER UPDATE OF status ON delivery_jobs
  FOR EACH ROW WHEN (OLD.status = 'pending' AND NEW.status <> 'pending' AND NEW.kind = 'notification')
  EXECUTE FUNCTION pulsus_integration_outcome();

-- Each time a contact point becomes the fallback (false → true, or inserted as it) its generation
-- moves on: the watchdog keys its lanes by (uid, generation), so A → B → A between two visits is
-- a new lane. A constant default: metadata only. The trigger also records an older writer's change.
ALTER TABLE contact_points ADD COLUMN fallback_generation bigint NOT NULL DEFAULT 0;
-- +goose StatementBegin
CREATE FUNCTION pulsus_fallback_generation() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.is_fallback AND (TG_OP = 'INSERT' OR NOT OLD.is_fallback) THEN
    NEW.fallback_generation := CASE WHEN TG_OP = 'INSERT' THEN NEW.fallback_generation ELSE OLD.fallback_generation END + 1;
  END IF;
  RETURN NEW;
END $$;
-- +goose StatementEnd
CREATE TRIGGER contact_points_fallback_generation BEFORE INSERT OR UPDATE OF is_fallback ON contact_points
  FOR EACH ROW EXECUTE FUNCTION pulsus_fallback_generation();

-- RLS template (T11-003) on the six new tables.
ALTER TABLE pipeline_alerts ENABLE ROW LEVEL SECURITY;  ALTER TABLE pipeline_alerts FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON pipeline_alerts USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
ALTER TABLE pipeline_notify_state ENABLE ROW LEVEL SECURITY;  ALTER TABLE pipeline_notify_state FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON pipeline_notify_state USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
ALTER TABLE pipeline_lanes ENABLE ROW LEVEL SECURITY;  ALTER TABLE pipeline_lanes FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON pipeline_lanes USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
ALTER TABLE pipeline_member_sent ENABLE ROW LEVEL SECURITY;  ALTER TABLE pipeline_member_sent FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON pipeline_member_sent USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
ALTER TABLE pipeline_integration_health ENABLE ROW LEVEL SECURITY;  ALTER TABLE pipeline_integration_health FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON pipeline_integration_health USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
ALTER TABLE pipeline_integration_outcomes ENABLE ROW LEVEL SECURITY;  ALTER TABLE pipeline_integration_outcomes FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON pipeline_integration_outcomes USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());

GRANT SELECT, INSERT, UPDATE, DELETE ON pipeline_alerts, pipeline_notify_state, pipeline_lanes, pipeline_member_sent,
  pipeline_integration_health, pipeline_integration_outcomes TO pulsus_app;

-- The watchdog's organisation order (#577 review r1 #6, r2 #1): every live organisation, the one
-- attempted longest ago (never first) first, so a pass that runs out of time resumes with the
-- organisations it left, and one whose visit fails or times out every time goes behind them. Ids only. The two policies hold for pulsus_owner only while the function sets
-- pulsus.rules_for_eval, as rules_for_eval() does.
CREATE POLICY pipeline_order ON pipeline_notify_state FOR SELECT TO pulsus_owner
  USING (pg_catalog.current_setting('pulsus.rules_for_eval', true) = 'on');
-- +goose StatementBegin
CREATE FUNCTION public.pipeline_org_ids() RETURNS SETOF uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  ids uuid[];
BEGIN
  PERFORM pg_catalog.set_config('pulsus.rules_for_eval', 'on', true);
  SELECT pg_catalog.array_agg(o.id ORDER BY s.attempted_at ASC NULLS FIRST, o.id) INTO ids
    FROM public.orgs o LEFT JOIN public.pipeline_notify_state s ON s.org_id = o.id WHERE o.deleted_at IS NULL;
  PERFORM pg_catalog.set_config('pulsus.rules_for_eval', '', true);
  RETURN QUERY SELECT u FROM pg_catalog.unnest(COALESCE(ids, '{}'::uuid[])) AS u;
END $$;
-- +goose StatementEnd
REVOKE ALL ON FUNCTION public.pipeline_org_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pipeline_org_ids() TO pulsus_app;
