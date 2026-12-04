-- +goose Up
-- The pipeline-health watchdog (#577 part A, T11 §4.6, T16-011, T16-017, ADR-0078): the leader
-- lease's vacancy stamp, the dispatcher's progress stamp and its capability, the watchdog's
-- alerts, per-organisation state, lanes and their receivers' state, the integrations' health and
-- outcome log, and the trigger that records every finished notification job's outcome. Three
-- nullable column adds (metadata only, no default, T11-012), six new empty tables, one partial
-- index on a new table and one trigger: no backfill and no rewrite. A schema-16 binary serves this
-- schema: it never reads the new columns, its releases leave vacant_since alone (the watchdog
-- stamps the vacancy at its first observation), and the trigger records its workers' outcomes
-- too. There is no Down section (T11-012); the reverse is dropping the trigger, its function, the
-- six tables and the four columns, which loses only the watchdog's own state.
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
  clear_since timestamptz, resolved_at timestamptz, detail jsonb NOT NULL,
  PRIMARY KEY (org_id, kind, subject));

-- The organisation's watchdog state: its row lock admits one replica per pass (FOR UPDATE SKIP
-- LOCKED); the time of the last pass, the fallback the lanes belong to, and why nothing is sent.
CREATE TABLE pipeline_notify_state (org_id uuid PRIMARY KEY, checked_at timestamptz,
  fallback_uid text, blocked text CHECK (blocked IN ('no_fallback','no_destination')));

-- One lane per fallback integration: its lineage, cadence and the one outstanding job.
CREATE TABLE pipeline_lanes (org_id uuid NOT NULL, fallback_uid text NOT NULL, integration_uid text NOT NULL,
  retired boolean NOT NULL DEFAULT false, lineage_id uuid, seq bigint NOT NULL DEFAULT 0, first_key bytea,
  job_id uuid, job_members jsonb,  -- [{"k","s","st"}]: kind, subject, sent state
  job_outcome text, job_done_at timestamptz,  -- copied by the trigger; survives job pruning
  last_sent_at timestamptz, PRIMARY KEY (org_id, fallback_uid, integration_uid));
CREATE INDEX pipeline_lanes_job ON pipeline_lanes (org_id, job_id) WHERE job_id IS NOT NULL;

-- What a lane's receiver holds of each alert, advanced only from a delivered job.
CREATE TABLE pipeline_member_sent (org_id uuid NOT NULL, fallback_uid text NOT NULL, integration_uid text NOT NULL,
  kind text NOT NULL, subject text NOT NULL, sent_state text NOT NULL CHECK (sent_state IN ('firing','resolved')),
  delivered_at timestamptz NOT NULL, PRIMARY KEY (org_id, fallback_uid, integration_uid, kind, subject));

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
-- row). For every terminal status the job's lane, if any, gets a copy of the outcome. Runs as the
-- invoker, inside the worker's (or the watchdog's) organisation-bound transaction, for workers of
-- every release.
CREATE FUNCTION pulsus_integration_outcome() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  result text;
  n bigint;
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
  UPDATE public.pipeline_lanes SET job_outcome = NEW.status, job_done_at = NEW.done_at
   WHERE org_id = NEW.org_id AND job_id = NEW.id;
  RETURN NULL;
END $$;
-- +goose StatementEnd
CREATE TRIGGER delivery_jobs_integration_outcome AFTER UPDATE OF status ON delivery_jobs
  FOR EACH ROW WHEN (OLD.status = 'pending' AND NEW.status <> 'pending' AND NEW.kind = 'notification')
  EXECUTE FUNCTION pulsus_integration_outcome();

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
