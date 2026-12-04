-- +goose Up
-- The alert state and history read side (#576 part A, T11 §4.13.6, T16 §4.7, ADR-0012): two
-- derived tables kept 13 months (class 13, monthly), written by the delivery worker when it
-- freezes a notification's body. notification_job_log is one row per frozen notification job;
-- alert_notifications one row per alert the frozen body actually carries. An invoker trigger on
-- delivery_jobs keeps each log row's outcome, attempts and finish time current, whichever binary
-- retries, finishes or prunes the job. The alerting maintenance functions are replaced with the
-- same signatures to keep the two new class-13 parents. New, empty tables, one trigger and two
-- replaced functions: metadata only, no backfill and no lock on an existing table's data
-- (T11-012, T11-013). The index of the transitions' rule reads and the partial index of the live
-- instances are built concurrently by migrate after the migrations (ensureFollowUpIndexes). A
-- schema-16 binary serves this schema: it never reads the new tables, and its job updates fire the
-- trigger too. There is no Down section (T11-012): the reverse is dropping the trigger, its
-- function and the two tables, which loses only history.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

-- at is the job's delivery_jobs.created_at, so a log row and its members share one leaf and are
-- dropped together. alerts is the payload's alert count, truncated the alerts the integration's
-- selection or the body limit dropped. outcome mirrors the job's status (pending reads retrying).
CREATE TABLE notification_job_log (org_id uuid NOT NULL, rclass bigint NOT NULL, at timestamptz NOT NULL,
  job_id uuid NOT NULL, contact_point_id uuid NOT NULL, integration_uid text NOT NULL, integration_kind text NOT NULL,
  route_id text NOT NULL, reason text NOT NULL, alerts bigint NOT NULL, truncated bigint NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('retrying','delivered','failed','expired')),
  attempts bigint NOT NULL, frozen_at timestamptz NOT NULL, finished_at timestamptz,
  PRIMARY KEY (org_id, rclass, at, job_id)) PARTITION BY LIST (rclass);
CREATE TABLE notification_job_log_r13 PARTITION OF notification_job_log FOR VALUES IN (13) PARTITION BY RANGE (at);
-- The attempts route finds a job's log row by its id alone.
CREATE INDEX notification_job_log_job ON notification_job_log (org_id, job_id);

-- One row per (job, alert) in the frozen body: the alert's rule, labels_hash and episode start,
-- what it was sent as and the episode's state.
CREATE TABLE alert_notifications (org_id uuid NOT NULL, rclass bigint NOT NULL, at timestamptz NOT NULL,
  job_id uuid NOT NULL, rule_id uuid NOT NULL, labels_hash bytea NOT NULL CHECK (octet_length(labels_hash) = 8),
  starts_at timestamptz NOT NULL, sent_as text NOT NULL CHECK (sent_as IN ('firing','resolved')),
  alert_state text NOT NULL CHECK (alert_state IN ('firing','nodata','error')),
  PRIMARY KEY (org_id, rclass, at, job_id, rule_id, labels_hash, starts_at)) PARTITION BY LIST (rclass);
CREATE TABLE alert_notifications_r13 PARTITION OF alert_notifications FOR VALUES IN (13) PARTITION BY RANGE (at);
CREATE INDEX alert_notifications_instance ON alert_notifications (org_id, rule_id, labels_hash, at);
-- The rule page's keyset (rule_id fixed): the whole sort order, so a page reads no row past it.
CREATE INDEX alert_notifications_rule ON alert_notifications (org_id, rule_id, at, job_id, labels_hash, starts_at);

-- RLS template (T11-003) with the alert_history floor (T11-010) on the parents and _r13; the
-- leaves get theirs from the maintenance function.
ALTER TABLE notification_job_log ENABLE ROW LEVEL SECURITY;  ALTER TABLE notification_job_log FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON notification_job_log
  USING (org_id = pulsus_org() AND at >= pulsus_floor('alert_history')) WITH CHECK (org_id = pulsus_org());
ALTER TABLE notification_job_log_r13 ENABLE ROW LEVEL SECURITY;  ALTER TABLE notification_job_log_r13 FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON notification_job_log_r13
  USING (org_id = pulsus_org() AND at >= pulsus_floor('alert_history')) WITH CHECK (org_id = pulsus_org());
ALTER TABLE alert_notifications ENABLE ROW LEVEL SECURITY;  ALTER TABLE alert_notifications FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON alert_notifications
  USING (org_id = pulsus_org() AND at >= pulsus_floor('alert_history')) WITH CHECK (org_id = pulsus_org());
ALTER TABLE alert_notifications_r13 ENABLE ROW LEVEL SECURITY;  ALTER TABLE alert_notifications_r13 FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON alert_notifications_r13
  USING (org_id = pulsus_org() AND at >= pulsus_floor('alert_history')) WITH CHECK (org_id = pulsus_org());

-- +goose StatementBegin
-- Keeps a notification job's log row current: the outcome (a pending job reads retrying), the
-- attempts started and the finish time, on every change of the job's status, attempt or done_at,
-- by any binary. Runs as the invoker, inside the writer's organisation-bound transaction (RLS):
-- a job without a log row (a test, a job never frozen, one frozen by an older worker) updates
-- nothing.
CREATE FUNCTION pulsus_notification_job_log() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  UPDATE public.notification_job_log
     SET outcome = CASE NEW.status WHEN 'pending' THEN 'retrying' ELSE NEW.status END,
         attempts = NEW.attempt, finished_at = NEW.done_at
   WHERE org_id = NEW.org_id AND rclass = 13 AND at = NEW.created_at AND job_id = NEW.id;
  RETURN NULL;
END $$;
-- +goose StatementEnd
CREATE TRIGGER delivery_jobs_job_log AFTER UPDATE OF status, attempt, done_at ON delivery_jobs
  FOR EACH ROW
  WHEN ((OLD.status, OLD.attempt, OLD.done_at) IS DISTINCT FROM (NEW.status, NEW.attempt, NEW.done_at) AND NEW.kind = 'notification')
  EXECUTE FUNCTION pulsus_notification_job_log();

-- +goose StatementBegin
-- The state of an alerting leaf (as pulsus_audit_leaf_state): a relation is accepted only if it
-- is an ordinary table, a direct child of parent, owned by pulsus_owner, with exactly [lo, hi).
-- Replaced by migration 17 to accept the two history parents (#576).
CREATE OR REPLACE FUNCTION public.pulsus_alerting_leaf_state(parent text, leaf text, lo timestamptz, hi timestamptz) RETURNS text
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp SET "TimeZone" = 'UTC' SET "DateStyle" = 'ISO, YMD' AS $$
DECLARE
  rel regclass := pg_catalog.to_regclass('public.' || leaf);
  want text := pg_catalog.format('FOR VALUES FROM (%L) TO (%L)', lo::text, hi::text);
  ok boolean;
BEGIN
  IF parent NOT IN ('alert_transitions_r13', 'rule_eval_stats_r30', 'notification_deliveries_r13',
                    'notification_job_log_r13', 'alert_notifications_r13') THEN
    RAISE EXCEPTION 'unknown alerting parent %', parent USING ERRCODE = '22023';
  END IF;
  IF rel IS NULL THEN RETURN 'absent'; END IF;
  SELECT c.relkind = 'r' AND c.relispartition
     AND c.relowner = 'pulsus_owner'::pg_catalog.regrole
     AND i.inhparent = pg_catalog.to_regclass('public.' || parent)
     AND pg_catalog.pg_get_expr(c.relpartbound, c.oid) = want
    INTO ok
    FROM pg_catalog.pg_class c LEFT JOIN pg_catalog.pg_inherits i ON i.inhrelid = c.oid
   WHERE c.oid = rel;
  RETURN CASE WHEN ok THEN 'ok' ELSE 'collision' END;     -- NULL (no pg_inherits row) → collision
END $$;
-- +goose StatementEnd
-- +goose StatementBegin
-- Keeps the class-13 transitions, delivery, job log and notification leaves (monthly, current +
-- 3) and the class-30 stats leaves (daily, current + 7), and drops leaves whose whole range is
-- older than 13 months and 30 days (T11-008, T11-021). Replaced by migration 17 to add the job log
-- and notification leaves (#576). Definer: trusted search_path, every object schema-qualified.
CREATE OR REPLACE FUNCTION public.pulsus_alerting_partitions_maintain(OUT created int, OUT dropped int)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '5s'
  SET "TimeZone" = 'UTC' AS $$
DECLARE
  month0 date := pg_catalog.date_trunc('month', pg_catalog.now() AT TIME ZONE 'UTC')::date;
  day0 date := (pg_catalog.now() AT TIME ZONE 'UTC')::date;
  lo date; hi date; leaf text; st text; r record; spec record;
BEGIN
  created := 0; dropped := 0;
  PERFORM pg_catalog.pg_advisory_xact_lock(8103502347670585348);   -- "pulsus" + 4
  FOR spec IN SELECT * FROM (VALUES
      ('alert_transitions_r13', 'at', 'alert_history', 'month', 3, 'YYYY_MM', pg_catalog.make_interval(months => 13)),
      ('rule_eval_stats_r30', 'hour', 'eval_health', 'day', 7, 'YYYY_MM_DD', pg_catalog.make_interval(days => 30)),
      ('notification_deliveries_r13', 'at', 'alert_history', 'month', 3, 'YYYY_MM', pg_catalog.make_interval(months => 13)),
      ('notification_job_log_r13', 'at', 'alert_history', 'month', 3, 'YYYY_MM', pg_catalog.make_interval(months => 13)),
      ('alert_notifications_r13', 'at', 'alert_history', 'month', 3, 'YYYY_MM', pg_catalog.make_interval(months => 13)))
      AS s(parent, col, domain, grain, ahead, fmt, keep) LOOP
    FOR i IN 0..spec.ahead LOOP                                       -- create ahead (T11-021)
      IF spec.grain = 'month' THEN
        lo := (month0 + pg_catalog.make_interval(months => i))::date; hi := (lo + interval '1 month')::date;
      ELSE
        lo := day0 + i; hi := lo + 1;
      END IF;
      leaf := spec.parent || '_' || pg_catalog.to_char(lo, spec.fmt);
      st := public.pulsus_alerting_leaf_state(spec.parent, leaf, lo::timestamp AT TIME ZONE 'UTC', hi::timestamp AT TIME ZONE 'UTC');
      IF st = 'collision' THEN
        RAISE EXCEPTION 'alerting_partition_collision: public.% exists but is not the expected partition', leaf
          USING ERRCODE = 'PD001';
      END IF;
      CONTINUE WHEN st = 'ok';
      EXECUTE pg_catalog.format('CREATE TABLE public.%I PARTITION OF public.%I FOR VALUES FROM (%L) TO (%L)',
        leaf, spec.parent, lo::timestamp AT TIME ZONE 'UTC', hi::timestamp AT TIME ZONE 'UTC');
      EXECUTE pg_catalog.format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', leaf);
      EXECUTE pg_catalog.format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', leaf);
      EXECUTE pg_catalog.format('CREATE POLICY org_isolation ON public.%I USING (org_id = public.pulsus_org() AND %I >= public.pulsus_floor(%L)) WITH CHECK (org_id = public.pulsus_org())',
        leaf, spec.col, spec.domain);
      EXECUTE pg_catalog.format('REVOKE ALL ON public.%I FROM PUBLIC, pulsus_app', leaf);
      created := created + 1;
    END LOOP;
    FOR r IN SELECT c.relname FROM pg_catalog.pg_inherits i JOIN pg_catalog.pg_class c ON c.oid = i.inhrelid
             WHERE i.inhparent = pg_catalog.to_regclass('public.' || spec.parent)
               AND c.relname ~ ('^' || spec.parent || CASE spec.grain WHEN 'month' THEN '_[0-9]{4}_[0-9]{2}$' ELSE '_[0-9]{4}_[0-9]{2}_[0-9]{2}$' END) LOOP
      lo := pg_catalog.to_date(pg_catalog.substr(r.relname, pg_catalog.length(spec.parent) + 2), spec.fmt);
      hi := CASE spec.grain WHEN 'month' THEN (lo + interval '1 month')::date ELSE lo + 1 END;
      CONTINUE WHEN hi::timestamp AT TIME ZONE 'UTC' > pg_catalog.now() - spec.keep;   -- whole range expired (T11-008)
      IF public.pulsus_alerting_leaf_state(spec.parent, r.relname, lo::timestamp AT TIME ZONE 'UTC', hi::timestamp AT TIME ZONE 'UTC') <> 'ok' THEN
        RAISE EXCEPTION 'alerting_partition_collision: public.% exists but is not the expected partition', r.relname
          USING ERRCODE = 'PD001';
      END IF;
      EXECUTE pg_catalog.format('ALTER TABLE public.%I DETACH PARTITION public.%I', spec.parent, r.relname);
      EXECUTE pg_catalog.format('DROP TABLE public.%I', r.relname);
      dropped := dropped + 1;
    END LOOP;
  END LOOP;
END $$;
-- +goose StatementEnd

REVOKE ALL ON notification_job_log_r13, alert_notifications_r13 FROM PUBLIC, pulsus_app;
-- Members are inserted once, at the freeze, and never updated; log rows have only their outcome
-- columns updated (by the trigger, as the writer).
GRANT SELECT, INSERT ON alert_notifications TO pulsus_app;
GRANT SELECT, INSERT ON notification_job_log TO pulsus_app;
GRANT UPDATE (outcome, attempts, finished_at) ON notification_job_log TO pulsus_app;
